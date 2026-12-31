'use strict';
/*
 * CoinTap Earn — Telegram Mini App backend (MVP)
 * Zero npm dependencies: Node built-ins only (http, crypto, fs, path, url).
 *
 * Economy (agreed, honest rates — do not inflate):
 *   max 100 rewarded ads / user / day, 1 ad = 2 coins, 1000 coins = 1 USDT,
 *   withdraw min 1000 coins via USDT TON / BEP20 / TRC20, daily check-in +8,
 *   Arrow level clear +4, referral = 10% of friend's coin earnings forever
 *   (VIP-boosted to 15%) + 100 coin bonus when a friend becomes ACTIVE
 *   (joined both channels + watched 20 ads). Daily mining 10..1000 coins by
 *   VIP level, VIP earned by active friends only (VIP20 = 700). No user fees.
 * Join-gate: users must join both Telegram channels (CHANNEL_MAIN +
 *   CHANNEL_PROOF) before earning/withdrawing; each join task pays +20 once.
 *
 * Store: Turso/libSQL kv table holding the whole db as one JSON blob when
 * TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are set (survives redeploys on
 * Render's ephemeral disk); otherwise a JSON file with atomic writes.
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// ---------- config ----------
const PORT = parseInt(process.env.PORT || '3000', 10);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_USERNAME = process.env.BOT_USERNAME || 'CoinTapEarn11Bot';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const ADSGRAM_SECRET = process.env.ADSGRAM_SECRET || '';
const ADSGRAM_BLOCK_ID = process.env.ADSGRAM_BLOCK_ID || '69286'; // CoinTap Earn Rewarded (not secret)
const ALLOW_DEV_AUTH = process.env.ALLOW_DEV_AUTH === '1';
// Telegram channels users must join before entering the app (join-gate +
// join tasks). Usernames without @; env-configurable in case they differ.
const CHANNEL_MAIN = String(process.env.CHANNEL_MAIN || 'CoinTapEarnOfficial').replace(/^@/, '');
const CHANNEL_PROOF = String(process.env.CHANNEL_PROOF || 'CoinTapPaymentProof').replace(/^@/, '');
const CHANNELS = {
  main: { username: CHANNEL_MAIN, link: 'https://t.me/' + CHANNEL_MAIN },
  proof: { username: CHANNEL_PROOF, link: 'https://t.me/' + CHANNEL_PROOF },
};
const SUPPORT_USERNAME = 'samiix';
const SUPPORT_LINK = 'https://t.me/' + SUPPORT_USERNAME;
const PUBLIC_URL = String(process.env.PUBLIC_URL || 'https://cointap-earn.onrender.com').replace(/\/+$/, '');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL || '';
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const PUBLIC_DIR = __dirname;

const MAX_ADS_PER_DAY = 100;
const COINS_PER_AD = 2;
const CHECKIN_COINS = 8;
const LEVEL_COINS = 4;
const MAX_LEVEL_CREDITS_PER_DAY = 50;
const REFERRAL_RATE = 0.10;          // 10% of friend's earnings, forever
const REFERRAL_BONUS_COINS = 100;     // when friend becomes ACTIVE (both channels + 20 ads)
const REFERRAL_BONUS_ADS = 20;
const WITHDRAW_MIN_COINS = 1000;     // = 1 USDT
const WITHDRAW_INVITE_REQUIRED = 10; // active friends needed to unlock withdraw
const STREAK_MILESTONES = { 3: 20, 7: 50, 14: 120, 30: 300 }; // day -> bonus coins
const LEADERBOARD_PRIZES = [500, 300, 150]; // weekly top inviters #1/#2/#3
const JOIN_TASK_COINS = 20;          // per channel join task, once each
const AD_COOLDOWN_MS = (parseFloat(process.env.AD_COOLDOWN_SECONDS || '25')) * 1000;
const LEVEL_COOLDOWN_MS = 20 * 1000;
const INITDATA_MAX_AGE_S = 24 * 60 * 60;
// Honest Mining + VIP: VIP is EARNED by ACTIVE friends only (never bought,
// no guaranteed USDT mining). Active friend = invited by you, joined BOTH
// channels and watched >= 20 ads. Computed dynamically from db.users so the
// count can never drift from a stored counter. VIP20 = 700 active friends,
// mining 1000 coins/day (1 USDT); free mining 10 coins/day (0.01 USDT).
const VIP_THRESHOLDS = [0,1,2,3,5,8,12,18,25,35,50,70,95,125,165,215,280,360,450,550,700];
const MINING_COINS_BY_VIP = [10,12,16,20,26,32,40,50,64,80,100,126,158,200,252,316,400,502,632,796,1000];
const VIP_MAX = 20;
function isActiveFriend(f) {
  return !!(f && f.joinedMain && f.joinedProof && (f.totalAds || 0) >= REFERRAL_BONUS_ADS);
}
function activeFriends(u) {
  let n = 0;
  for (const id in db.users) {
    const f = db.users[id];
    if (f.referrerId === u.id && isActiveFriend(f)) n += 1;
  }
  return n;
}
function vipLevel(u) {
  const af = activeFriends(u);
  let lvl = 0;
  for (let n = 1; n <= VIP_MAX; n++) { if (af >= VIP_THRESHOLDS[n]) lvl = n; else break; }
  return lvl;
}
function referralRateFor(u) { return REFERRAL_RATE + vipLevel(u) * 0.0025; } // 10% -> 15% at VIP20

// ---------- daily streak ----------
// Consecutive UTC days with a check-in. Milestone bonus once per milestone
// per streak run; missing a day resets the run (and milestone eligibility).
function dateStrOffset(days) {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function effectiveStreak(u) {
  if (!u.streakLastDate) return 0;
  return (u.streakLastDate === todayUTC() || u.streakLastDate === dateStrOffset(-1))
    ? (u.streakDays || 0) : 0;
}
function streakInfo(u) {
  const days = effectiveStreak(u);
  let next = null;
  for (const d of Object.keys(STREAK_MILESTONES).map(Number).sort((a, b) => a - b)) {
    if (days < d) { next = { day: d, coins: STREAK_MILESTONES[d], daysLeft: d - days }; break; }
  }
  return { days, lastDate: u.streakLastDate || null, nextMilestone: next,
    milestones: Object.keys(STREAK_MILESTONES).map((d) => ({ day: +d, coins: STREAK_MILESTONES[d] })) };
}
// Called on the day's check-in credit. Returns bonus coins credited (0 if none).
function updateStreak(u) {
  const t = todayUTC();
  if (u.streakLastDate === t) return 0;
  if (u.streakLastDate === dateStrOffset(-1)) u.streakDays = (u.streakDays || 0) + 1;
  else { u.streakDays = 1; u.streakMilestonesPaid = []; }
  u.streakLastDate = t;
  const bonus = STREAK_MILESTONES[u.streakDays] || 0;
  if (bonus && !u.streakMilestonesPaid.includes(u.streakDays)) {
    u.streakMilestonesPaid.push(u.streakDays);
    creditCoins(u, bonus, 'streak_bonus', true);
    return bonus;
  }
  return 0;
}

// ---------- weekly leaderboard (Mon-Sun UTC) ----------
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
function weekStartMs(date) {
  const d = date ? new Date(date) : new Date();
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}
function weekKey(startMs) { return new Date(startMs).toISOString().slice(0, 10); }
function maskName(u) {
  const name = String(u.firstName || u.username || '').trim();
  if (name.length >= 2) return name.slice(0, 2) + '***';
  if (name.length === 1) return name + '***';
  return 'User \u2022\u2022' + String(u.id).slice(-2);
}
const EARN_EXCLUDE = { admin_adjust: 1, withdraw_refund: 1 };
function leaderboardBoards(startMs) {
  const endMs = startMs + WEEK_MS;
  const inviters = {}, earners = {};
  for (const id in db.users) {
    const f = db.users[id];
    if (f.referrerId && f.activeAt && !f.banned && db.users[f.referrerId] && !db.users[f.referrerId].banned) {
      const t = Date.parse(f.activeAt);
      if (t >= startMs && t < endMs) inviters[f.referrerId] = (inviters[f.referrerId] || 0) + 1;
    }
  }
  for (const l of db.ledger) {
    if (!(l.delta > 0) || EARN_EXCLUDE[l.reason]) continue;
    const t = Date.parse(l.createdAt);
    if (t < startMs || t >= endMs) continue;
    const u = db.users[l.userId];
    if (!u || u.banned) continue;
    earners[l.userId] = (earners[l.userId] || 0) + l.delta;
  }
  const board = (scores, field) => Object.keys(scores)
    .map((id) => ({ userId: id, name: maskName(db.users[id]), [field]: scores[id] }))
    .sort((a, b) => b[field] - a[field] || (a.userId < b.userId ? -1 : 1));
  return { inviters: board(inviters, 'activeFriends'), earners: board(earners, 'coinsEarned') };
}
function leaderboardPayload(u) {
  const startMs = weekStartMs();
  const boards = leaderboardBoards(startMs);
  const rankOf = (list) => {
    if (!u) return null;
    const i = list.findIndex((e) => e.userId === u.id);
    return i < 0 ? null : i + 1;
  };
  const scoreOf = (list, field) => {
    if (!u) return 0;
    const e = list.find((x) => x.userId === u.id);
    return e ? e[field] : 0;
  };
  return {
    weekStart: weekKey(startMs), weekEnd: weekKey(startMs + 6 * 24 * 60 * 60 * 1000),
    prizes: LEADERBOARD_PRIZES,
    topInviters: boards.inviters.slice(0, 10),
    topEarners: boards.earners.slice(0, 10),
    you: u ? {
      inviterRank: rankOf(boards.inviters), activeFriendsThisWeek: scoreOf(boards.inviters, 'activeFriends'),
      earnerRank: rankOf(boards.earners), coinsEarnedThisWeek: scoreOf(boards.earners, 'coinsEarned'),
    } : null,
  };
}
// Pay previous week's top-3 inviters once (Mon settlement). Idempotent via
// db.meta.lastSettledWeek + per-week/rank ledger check. First run only arms
// the marker (no retroactive prizes for weeks before this feature).
function settleLeaderboard() {
  if (!db.meta || typeof db.meta !== 'object') db.meta = {};
  const prevStart = weekStartMs() - WEEK_MS;
  if (!db.meta.lastSettledWeek) {
    db.meta.lastSettledWeek = weekKey(prevStart);
    saveDb();
    return [];
  }
  const paid = [];
  let startMs = Date.parse(db.meta.lastSettledWeek + 'T00:00:00Z') + WEEK_MS;
  for (let guard = 0; startMs <= prevStart && guard < 52; guard++, startMs += WEEK_MS) {
    const key = weekKey(startMs);
    const top = leaderboardBoards(startMs).inviters.slice(0, 3);
    top.forEach((entry, i) => {
      const already = db.ledger.some((l) => l.reason === 'leaderboard_prize' &&
        l.meta && l.meta.week === key && l.meta.rank === i + 1);
      if (already || !db.users[entry.userId]) return;
      const winner = db.users[entry.userId];
      winner.coins += LEADERBOARD_PRIZES[i];
      ledger(winner.id, LEADERBOARD_PRIZES[i], 'leaderboard_prize',
        { week: key, rank: i + 1, activeFriends: entry.activeFriends });
      paid.push({ userId: winner.id, week: key, rank: i + 1, coins: LEADERBOARD_PRIZES[i] });
    });
    db.meta.lastSettledWeek = key;
  }
  if (paid.length || startMs > prevStart) saveDb();
  return paid;
}

// ---------- store (Turso kv blob, or JSON file with atomic writes) ----------
// With TURSO_DATABASE_URL + TURSO_AUTH_TOKEN set, the whole db lives as one
// JSON blob in Turso table kv(k='db', v=<json>) via the libSQL HTTP pipeline
// API (zero deps, global fetch). In-memory `db` stays the working copy and
// every saveDb() persists the blob, debounced/coalesced, last-write-wins.
// Without the env vars (local dev/tests) the original file store is used.
// If Turso is configured but unreachable at startup, fall back to the file
// store (store='file-fallback') so the bot still boots.
let db = { users: {}, withdraws: [], ledger: [], meta: {} };
let store = 'file'; // 'turso' | 'file' | 'file-fallback'
function normalizeDb(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stored db is not an object');
  }
  db = Object.assign({ users: {}, withdraws: [], ledger: [], meta: {} }, parsed);
  if (!db.users || typeof db.users !== 'object' || Array.isArray(db.users)) db.users = {};
  if (!Array.isArray(db.withdraws)) db.withdraws = [];
  if (!Array.isArray(db.ledger)) db.ledger = [];
  if (!db.meta || typeof db.meta !== 'object' || Array.isArray(db.meta)) db.meta = {};
}
function loadDbFile() {
  try {
    normalizeDb(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('db load error:', e.message);
  }
}
function writeDbFile() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

// ----- Turso / libSQL HTTP pipeline -----
function tursoBaseUrl() {
  return String(TURSO_DATABASE_URL).trim()
    .replace(/^libsql:\/\//i, 'https://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/+$/, '');
}
function tursoTextArg(value) { return { type: 'text', value: String(value) }; }
// POST {base}/v2/pipeline. Returns the results array; throws on HTTP error,
// timeout, or any per-request error result. Never logs the auth token.
async function tursoPipeline(requests, timeoutMs) {
  if (typeof fetch !== 'function') throw new Error('global fetch unavailable (need Node >= 18)');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 10000);
  let resp;
  try {
    resp = await fetch(tursoBaseUrl() + '/v2/pipeline', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + TURSO_AUTH_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests: requests.concat([{ type: 'close' }]) }),
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error(e && e.name === 'AbortError'
      ? 'turso request timed out' : 'turso request failed: ' + (e && e.message));
  } finally {
    clearTimeout(timer);
  }
  const text = await resp.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* handled below */ }
  if (!resp.ok) {
    throw new Error('turso HTTP ' + resp.status + (text ? ': ' + text.slice(0, 200) : ''));
  }
  if (!data || !Array.isArray(data.results)) throw new Error('turso: malformed pipeline response');
  for (const r of data.results) {
    if (r && r.type === 'error') {
      throw new Error('turso SQL error: ' + ((r.error && r.error.message) || 'unknown'));
    }
  }
  return data.results;
}
function tursoUpsertBlob(blob) {
  return tursoPipeline([{
    type: 'execute',
    stmt: {
      sql: 'INSERT INTO kv (k, v) VALUES (?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      args: [tursoTextArg('db'), tursoTextArg(blob)],
    },
  }], 10000);
}
// Coalesced async persist: mutations during an in-flight write just set
// tursoDirty again and the loop writes the newest blob next (last-write-wins).
let tursoDirty = false;
let tursoWritePromise = null;
function flushTurso() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (tursoWritePromise) return tursoWritePromise;
  if (!tursoDirty) return Promise.resolve(true);
  tursoWritePromise = (async () => {
    let ok = true;
    try {
      while (tursoDirty) {
        tursoDirty = false;
        const blob = JSON.stringify(db);
        try {
          await tursoUpsertBlob(blob);
        } catch (e1) {
          console.error('turso save error (retrying once):', e1.message);
          try {
            await new Promise((resolve) => setTimeout(resolve, 500));
            await tursoUpsertBlob(JSON.stringify(db)); // newest state on retry
          } catch (e2) {
            console.error('turso save error (giving up until next save):', e2.message);
            tursoDirty = true; // next saveDb()/shutdown flush retries
            ok = false;
            break;
          }
        }
      }
    } finally {
      tursoWritePromise = null;
    }
    return ok;
  })();
  return tursoWritePromise;
}
async function initStore() {
  if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN) {
    store = 'file';
    loadDbFile();
    return;
  }
  try {
    const results = await tursoPipeline([
      { type: 'execute', stmt: { sql: 'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)', args: [] } },
      { type: 'execute', stmt: { sql: 'SELECT v FROM kv WHERE k = ?', args: [tursoTextArg('db')] } },
    ], 10000);
    const rows = (results[1] && results[1].response && results[1].response.result &&
      results[1].response.result.rows) || [];
    const cell = rows.length && rows[0] && rows[0][0];
    const blob = cell && cell.value != null ? String(cell.value) : null;
    store = 'turso';
    if (blob) {
      normalizeDb(JSON.parse(blob));
      console.log('  store: turso (loaded db blob, ' +
        Object.keys(db.users).length + ' users)');
    } else {
      // First run against an empty Turso db: seed from the local file if one
      // exists (preserves balances from the pre-Turso deploy), then persist.
      loadDbFile();
      console.log('  store: turso (empty; seeding from file, ' +
        Object.keys(db.users).length + ' users)');
      tursoDirty = true;
      await flushTurso();
    }
  } catch (e) {
    console.error('turso load failed, falling back to file store:', e.message);
    store = 'file-fallback';
    db = { users: {}, withdraws: [], ledger: [], meta: {} };
    loadDbFile();
  }
}

let saveTimer = null;
function saveDb() {
  if (store === 'turso') {
    tursoDirty = true;
    if (saveTimer || tursoWritePromise) return; // flush loop picks up latest
    saveTimer = setTimeout(() => { saveTimer = null; flushTurso(); }, 50);
    return;
  }
  // Debounced atomic write: write temp file in same dir, then rename.
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { writeDbFile(); } catch (e) { console.error('db save error:', e.message); }
  }, 50);
}
function saveDbSync() {
  if (store === 'turso') {
    // No sync HTTP: mark dirty and hand back the flush promise (shutdown
    // handler awaits it with a timeout).
    tursoDirty = true;
    return flushTurso();
  }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  writeDbFile();
  return Promise.resolve(true);
}

// ---------- helpers ----------
const todayUTC = () => new Date().toISOString().slice(0, 10);
const nowISO = () => new Date().toISOString();
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function ledger(userId, delta, reason, meta) {
  db.ledger.push({
    id: crypto.randomUUID(), userId: String(userId), delta,
    reason, meta: meta || null, createdAt: nowISO(),
  });
  if (db.ledger.length > 200000) db.ledger = db.ledger.slice(-100000);
}
function getOrCreateUser(id, profile) {
  const key = String(id);
  let u = db.users[key];
  if (!u) {
    u = {
      id: key,
      username: (profile && profile.username) || null,
      firstName: (profile && profile.first_name) || null,
      coins: 0,               // spendable integer coins
      adsToday: 0, adsDate: todayUTC(), totalAds: 0, lastAdAt: 0,
      levelCreditsToday: 0, levelDate: todayUTC(), lastLevelAt: 0,
      lastCheckinDate: null,
      lastMiningDate: null,   // daily mining claim (UTC date)
      referrerId: null,       // who invited this user
      referralAcc: 0,         // fractional 10% accumulator (no rounding loss)
      referralEarned: 0,      // lifetime referral coins earned (incl. fractional)
      friends: 0,             // users who joined via this user's link
      activeBonusPaid: false, // +100 active-friend bonus already paid to referrer
      joinedMain: false, joinedProof: false,     // channel membership (join-gate)
      claimedMain: false, claimedProof: false,   // join-task rewards claimed
      banned: false,
      streakDays: 0, streakLastDate: null, streakMilestonesPaid: [],
      activeAt: null, // when this user first became an ACTIVE friend
      createdAt: nowISO(), lastSeenAt: nowISO(),
    };
    db.users[key] = u;
  } else if (profile) {
    if (profile.username) u.username = profile.username;
    if (profile.first_name) u.first_name = profile.first_name;
  }
  // Migrate users created before the join-gate existed.
  if (u.joinedMain === undefined) u.joinedMain = false;
  if (u.joinedProof === undefined) u.joinedProof = false;
  if (u.claimedMain === undefined) u.claimedMain = false;
  if (u.claimedProof === undefined) u.claimedProof = false;
  if (u.lastMiningDate === undefined) u.lastMiningDate = null;
  if (u.activeBonusPaid === undefined) u.activeBonusPaid = !!u.bonusPaid; // migrate old +20 flag
  if (u.lastSeenAt === undefined) u.lastSeenAt = u.createdAt || null;
  if (u.banned === undefined) u.banned = false;
  if (u.streakDays === undefined) { // seed from last check-in so streaks survive deploy
    u.streakDays = u.lastCheckinDate ? 1 : 0;
    u.streakLastDate = u.lastCheckinDate || null;
    u.streakMilestonesPaid = [];
  }
  if (!Array.isArray(u.streakMilestonesPaid)) u.streakMilestonesPaid = [];
  if (u.activeAt === undefined) u.activeAt = isActiveFriend(u) ? (u.createdAt || null) : null;
  return u;
}
function resetDaily(u) {
  const t = todayUTC();
  if (u.adsDate !== t) { u.adsDate = t; u.adsToday = 0; }
  if (u.levelDate !== t) { u.levelDate = t; u.levelCreditsToday = 0; }
}
// Credit coins to a user; optionally pay their referrer 10% (fractional acc).
function creditCoins(u, amount, reason, payReferral) {
  u.coins += amount;
  ledger(u.id, amount, reason);
  if (payReferral && u.referrerId && db.users[u.referrerId]) {
    const ref = db.users[u.referrerId];
    const share = amount * referralRateFor(ref); // referrer's VIP-boosted rate
    ref.referralAcc += share;
    ref.referralEarned += share;
    const whole = Math.floor(ref.referralAcc + 1e-9);
    if (whole >= 1) {
      ref.referralAcc -= whole;
      ref.coins += whole;
      ledger(ref.id, whole, 'referral_share', { from: u.id, via: reason });
    }
  }
}
// +100 coins to the inviter the first time a friend becomes ACTIVE
// (joined both channels + watched 20 ads). Once per friend, ever.
// Called after ad crediting, join refresh and join-task claim so whichever
// condition completes last triggers it. Returns true if paid now.
function maybeAwardActiveBonus(u) {
  if (isActiveFriend(u) && !u.activeAt) { u.activeAt = nowISO(); saveDb(); }
  if (u.activeBonusPaid || !u.referrerId || !db.users[u.referrerId]) return false;
  if (!isActiveFriend(u)) return false;
  u.activeBonusPaid = true;
  creditCoins(db.users[u.referrerId], REFERRAL_BONUS_COINS, 'active_friend_bonus', false);
  saveDb();
  return true;
}
// Auto-credit (Sami: no Claim buttons - coins go straight to balance).
// Amounts credited by THIS request, so the frontend can toast once.
function emptyAutoCredited() {
  return { joinMain: 0, joinProof: 0, mining: 0, checkin: 0, streakBonus: 0 };
}
// Join-task coins: credit +20 per channel as soon as membership is
// confirmed, once ever per channel (claimed flags guard double credit).
function autoCreditJoinTasks(u, auto) {
  if (u.banned) return;
  if (u.joinedMain && !u.claimedMain) {
    u.claimedMain = true;
    creditCoins(u, JOIN_TASK_COINS, 'join_task_main', true);
    auto.joinMain += JOIN_TASK_COINS;
  }
  if (u.joinedProof && !u.claimedProof) {
    u.claimedProof = true;
    creditCoins(u, JOIN_TASK_COINS, 'join_task_proof', true);
    auto.joinProof += JOIN_TASK_COINS;
  }
}
// Daily mining + check-in: auto-credit once per UTC day, only after the
// join gate is passed (both channels joined) so nobody farms unjoined.
function autoCreditDaily(u, auto) {
  if (u.banned || !gatePassed(u)) return;
  resetDaily(u);
  const t = todayUTC();
  if (u.lastCheckinDate !== t) {
    u.lastCheckinDate = t;
    creditCoins(u, CHECKIN_COINS, 'daily_checkin', true);
    auto.checkin += CHECKIN_COINS;
    auto.streakBonus += updateStreak(u);
  }
  if (u.lastMiningDate !== t) {
    const amount = MINING_COINS_BY_VIP[vipLevel(u)];
    u.lastMiningDate = t;
    creditCoins(u, amount, 'daily_mining', true);
    auto.mining += amount;
  }
}
function publicUser(u, autoCredited) {
  resetDaily(u);
  const vip = vipLevel(u);
  const af = activeFriends(u);
  return {
    id: u.id, username: u.username, firstName: u.firstName,
    coins: u.coins, usdt: +(u.coins / 1000).toFixed(4),
    adsToday: u.adsToday, maxAdsPerDay: MAX_ADS_PER_DAY, totalAds: u.totalAds,
    friends: u.friends, referralEarned: +u.referralEarned.toFixed(2),
    checkedInToday: u.lastCheckinDate === todayUTC(),
    streak: streakInfo(u),
    vipLevel: vip, activeFriends: af, withdrawInviteRequired: WITHDRAW_INVITE_REQUIRED,
    nextVipFriends: vip >= VIP_MAX ? null : VIP_THRESHOLDS[vip + 1],
    vipPoints: af, // compat alias = active friends
    nextVipPoints: vip >= VIP_MAX ? null : VIP_THRESHOLDS[vip + 1],
    miningCoins: MINING_COINS_BY_VIP[vip],
    minedToday: u.lastMiningDate === todayUTC(),
    referralRate: +referralRateFor(u).toFixed(4),
    banned: !!u.banned,
    support: { username: SUPPORT_USERNAME, link: SUPPORT_LINK },
    joinedMain: !!u.joinedMain, joinedProof: !!u.joinedProof,
    claimedMain: !!u.claimedMain, claimedProof: !!u.claimedProof,
    channels: CHANNELS, taskRewardCoins: JOIN_TASK_COINS,
    autoCredited: autoCredited || emptyAutoCredited(),
    inviteLink: 'https://t.me/' + BOT_USERNAME + '?startapp=ref' + u.id,
  };
}

// ---------- Telegram initData validation ----------
function validateInitData(initData) {
  if (!BOT_TOKEN) return { error: 'BOT_TOKEN not configured on server' };
  if (!initData || typeof initData !== 'string') return { error: 'missing initData' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { error: 'missing hash' };
  params.delete('hash');
  const pairs = [];
  for (const [k, v] of params.entries()) pairs.push(k + '=' + v);
  pairs.sort();
  const dataCheckString = pairs.join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (!timingSafeEqualStr(computed, hash)) return { error: 'invalid initData signature' };
  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > INITDATA_MAX_AGE_S) {
    return { error: 'initData expired' };
  }
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch (e) { /* ignore */ }
  if (!user || !user.id) return { error: 'no user in initData' };
  return { user, startParam: params.get('start_param') || null };
}

// Resolve authenticated user from request body/headers. Returns {user} or {error,status}.
function authenticate(req, body) {
  const initData = (body && body.initData) || req.headers['x-telegram-init-data'];
  if (initData) {
    const v = validateInitData(initData);
    if (v.error) return { error: v.error, status: 401 };
    return { profile: v.user, startParam: v.startParam };
  }
  if (ALLOW_DEV_AUTH) {
    const devId = (body && body.devUserId) || req.headers['x-dev-user-id'];
    if (devId) {
      return {
        profile: { id: devId, username: 'dev' + devId, first_name: 'Dev' },
        startParam: (body && body.startParam) || null,
      };
    }
  }
  return { error: 'unauthorized: send Telegram initData', status: 401 };
}
function applyReferral(u, startParam) {
  if (u.referrerId || !startParam) return;
  const m = /^ref(\d+)$/.exec(String(startParam).trim());
  if (!m) return;
  const refId = m[1];
  if (refId === u.id || !db.users[refId]) return;
  u.referrerId = refId;
  db.users[refId].friends += 1;
  ledger(refId, 0, 'referral_joined', { friend: u.id });
}

// ---------- Telegram channel membership (join-gate) ----------
// Returns true (joined), false (not joined) or null (unknown: no token /
// API error / channel not found). Bot must be ADMIN in both channels for
// getChatMember to work reliably.
function checkMembership(channelUsername, userId) {
  if (ALLOW_DEV_AUTH) return Promise.resolve(true); // never hard-block dev
  if (!BOT_TOKEN) return Promise.resolve(null);
  const pathQ = '/bot' + BOT_TOKEN + '/getChatMember?chat_id=' +
    encodeURIComponent('@' + channelUsername) + '&user_id=' + encodeURIComponent(userId);
  return new Promise((resolve) => {
    const req = https.get({ hostname: 'api.telegram.org', path: pathQ, timeout: 5000 }, (resp) => {
      let data = '';
      resp.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
      resp.on('end', () => {
        let j = null;
        try { j = JSON.parse(data); } catch (e) { /* ignore */ }
        if (!j) return resolve(null);
        if (j.ok && j.result) {
          const st = j.result.status;
          if (st === 'member' || st === 'administrator' || st === 'creator') return resolve(true);
          if (st === 'restricted') return resolve(!!j.result.is_member);
          return resolve(false); // left / kicked
        }
        const desc = String(j.description || '').toLowerCase();
        if (desc.includes('user not found') || desc.includes('participant_id_invalid')) {
          return resolve(false);
        }
        return resolve(null); // chat not found, bot not admin, rate limit, etc.
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
// Recheck both channels live; update stored flags only on a definite answer.
async function refreshJoins(u) {
  const [main, proof] = await Promise.all([
    checkMembership(CHANNEL_MAIN, u.id),
    checkMembership(CHANNEL_PROOF, u.id),
  ]);
  if (main !== null) u.joinedMain = main;
  if (proof !== null) u.joinedProof = proof;
  const autoCredited = emptyAutoCredited();
  autoCreditJoinTasks(u, autoCredited); // +20/channel straight to balance
  maybeAwardActiveBonus(u); // joining the 2nd channel may complete "active"
  saveDb();
  return { main, proof, autoCredited };
}
function gatePassed(u) {
  return ALLOW_DEV_AUTH || (!!u.joinedMain && !!u.joinedProof);
}
// Server-side join-gate: earning/withdraw endpoints call this first. If the
// stored flags say not joined, recheck live once (user may have just joined)
// before blocking. Returns true if the request was blocked (403 sent).
async function enforceJoinGate(u, res) {
  if (gatePassed(u)) return false;
  await refreshJoins(u);
  if (gatePassed(u)) return false;
  sendJson(res, 403, {
    error: 'join_required',
    message: 'Join both Telegram channels to use CoinTap Earn',
    channels: CHANNELS, user: publicUser(u),
  });
  return true;
}

// ---------- core crediting paths ----------
function creditAd(u, source) {
  resetDaily(u);
  const now = Date.now();
  if (u.adsToday >= MAX_ADS_PER_DAY) {
    return { credited: false, reason: 'daily_cap', adsToday: u.adsToday };
  }
  if (now - (u.lastAdAt || 0) < AD_COOLDOWN_MS) {
    return {
      credited: false, reason: 'cooldown',
      retryAfterSeconds: Math.ceil((AD_COOLDOWN_MS - (now - u.lastAdAt)) / 1000),
      adsToday: u.adsToday,
    };
  }
  u.lastAdAt = now;
  u.adsToday += 1;
  u.totalAds += 1;
  creditCoins(u, COINS_PER_AD, 'ad_reward', true);
  // Active-friend bonus: 20th ad may complete "active" -> inviter +100 once.
  const bonusPaidNow = maybeAwardActiveBonus(u);
  saveDb();
  return { credited: true, source, adsToday: u.adsToday, totalAds: u.totalAds, bonusPaidNow };
}

// ---------- http plumbing ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, X-Telegram-Init-Data, X-Dev-User-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 65536) req.destroy();
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html'
    : pathname === '/admin' ? 'admin.html'
    : pathname.replace(/^\/+/, '');
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      // SPA fallback to index.html
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, index) => {
        if (e2) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(index);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(content);
  });
}
function requireAdmin(req, res) {
  if (!ADMIN_TOKEN) { sendJson(res, 503, { error: 'ADMIN_TOKEN not configured' }); return false; }
  const token = req.headers['x-admin-token'] || '';
  if (!timingSafeEqualStr(token, ADMIN_TOKEN)) {
    sendJson(res, 401, { error: 'bad admin token' }); return false;
  }
  return true;
}
const NETWORKS = {
  TON: /^[A-Za-z0-9_-]{40,60}$/,
  BEP20: /^0x[a-fA-F0-9]{40}$/,
  TRC20: /^T[a-zA-Z0-9]{33}$/,
};
function normalizeNetwork(raw) {
  const s = String(raw || '').toUpperCase();
  if (s.includes('BEP20') || s.includes('BSC')) return 'BEP20';
  if (s.includes('TRC20') || s.includes('TRON')) return 'TRC20';
  if (s.includes('TON')) return 'TON';
  return null;
}

// ---------- Telegram bot webhook (/start welcome) ----------
// Secret derived from the bot token: only Telegram (given it via setWebhook)
// and this server know it. Never logged.
const WEBHOOK_SECRET = BOT_TOKEN
  ? crypto.createHmac('sha256', 'CoinTapWebhook').update(BOT_TOKEN).digest('hex').slice(0, 48)
  : '';
function tgApi(method, payload) {
  if (!BOT_TOKEN) return Promise.resolve(null);
  const body = JSON.stringify(payload || {});
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.telegram.org', path: '/bot' + BOT_TOKEN + '/' + method,
      method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (resp) => {
      let data = '';
      resp.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
      resp.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, description: 'network: bad response ' + resp.statusCode }); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}
async function sendWelcome(chatId, firstName) {
  const safe = String(firstName || '').replace(/[<>&]/g, '');
  const name = safe ? ', ' + safe : '';
  const text =
    '🪙 <b>Welcome to CoinTap Earn' + name + '!</b>\n\n' +
    'Watch ads, earn coins and withdraw real USDT.\n\n' +
    '📺 1 ad = 2 coins (up to 100 ads/day = 200 coins/day)\n' +
    '💵 1000 coins = 1 USDT\n' +
    '✅ Daily check-in: +8 coins\n' +
    '👥 Invite friends: earn 10% of their earnings forever + 100 coins per active friend\n' +
    '🏦 Withdraw USDT via TON, BEP20 or TRC20\n' +
    '🆘 Support: @' + SUPPORT_USERNAME + '\n\n' +
    'Tap <b>Open CoinTap Earn</b> below to start earning 👇';
  return tgApi('sendMessage', {
    chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [
      [{ text: '🪙 Open CoinTap Earn', web_app: { url: PUBLIC_URL } }],
      [{ text: '📢 Official Channel', url: CHANNELS.main.link },
       { text: '🧾 Payment Proof', url: CHANNELS.proof.link }],
      [{ text: '🆘 Support @' + SUPPORT_USERNAME, url: SUPPORT_LINK }],
    ] },
  });
}
async function setupBotWebhook() {
  if (!BOT_TOKEN || ALLOW_DEV_AUTH) return;
  const me = await tgApi('getMe', {});
  console.log('  telegram getMe:', me && me.ok
    ? 'ok @' + ((me.result && me.result.username) || '?')
    : 'FAILED ' + ((me && me.description) || 'no response'));
  const delays = [5000, 10000, 20000, 40000, 60000];
  for (let attempt = 1; attempt <= 6; attempt++) {
    const r = await tgApi('setWebhook', {
      url: PUBLIC_URL + '/api/telegram-webhook',
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ['message'],
      drop_pending_updates: false,
    });
    console.log('  telegram webhook attempt ' + attempt + '/6:',
      r && r.ok ? 'set' : 'FAILED ' + ((r && r.description) || 'no response'));
    if (r && r.ok) break;
    if (attempt <= delays.length) {
      await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
    }
  }
  await tgApi('setMyCommands', { commands: [
    { command: 'start', description: 'Open CoinTap Earn and start earning' },
  ] });
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});

  try {
    if (pathname === '/healthz') return sendJson(res, 200, { ok: true, store });

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        botUsername: BOT_USERNAME,
        support: { username: SUPPORT_USERNAME, link: SUPPORT_LINK },
        adsgramBlockId: ADSGRAM_BLOCK_ID || null,
        channels: CHANNELS,
        taskRewardCoins: JOIN_TASK_COINS,
        withdrawInviteRequired: WITHDRAW_INVITE_REQUIRED,
        rates: {
          maxAdsPerDay: MAX_ADS_PER_DAY, coinsPerAd: COINS_PER_AD,
          coinsPerUsdt: 1000, withdrawMinCoins: WITHDRAW_MIN_COINS,
          withdrawInviteRequired: WITHDRAW_INVITE_REQUIRED,
          checkinCoins: CHECKIN_COINS, levelCoins: LEVEL_COINS,
          referralRate: REFERRAL_RATE, referralBonusCoins: REFERRAL_BONUS_COINS,
          joinTaskCoins: JOIN_TASK_COINS,
          miningFreeCoins: MINING_COINS_BY_VIP[0],
          miningMaxCoins: MINING_COINS_BY_VIP[VIP_MAX], vipMax: VIP_MAX,
          streakMilestones: STREAK_MILESTONES, leaderboardPrizes: LEADERBOARD_PRIZES,
        },
      });
    }

    if (pathname === '/api/leaderboard' && req.method === 'GET') {
      settleLeaderboard();
      const auth = authenticate(req, {});
      let me = null;
      if (!auth.error) {
        me = getOrCreateUser(auth.profile.id, auth.profile);
        me.lastSeenAt = nowISO();
      }
      return sendJson(res, 200, leaderboardPayload(me));
    }

    // Adsgram server reward callback:
    //   GET /api/adsgram-reward?userid=[userId]&secret=ADSGRAM_SECRET
    // Adsgram replaces [userId] with the Telegram user id. Same crediting
    // path as /api/ad-claim; the 25s cooldown dedupes client+server double
    // credit for the same ad view.
    if (pathname === '/api/adsgram-reward' && req.method === 'GET') {
      if (!ADSGRAM_SECRET) return sendJson(res, 503, { error: 'ADSGRAM_SECRET not configured' });
      const secret = url.searchParams.get('secret') || '';
      if (!timingSafeEqualStr(secret, ADSGRAM_SECRET)) {
        return sendJson(res, 401, { error: 'bad secret' });
      }
      const userid = url.searchParams.get('userid');
      if (!userid || !/^\d+$/.test(userid)) return sendJson(res, 400, { error: 'bad userid' });
      const u = getOrCreateUser(userid);
      if (u.banned) return sendJson(res, 403, { error: 'banned', credited: false, support: SUPPORT_LINK });
      if (!gatePassed(u)) await refreshJoins(u);
      if (!gatePassed(u)) {
        return sendJson(res, 403, { error: 'join_required', credited: false, channels: CHANNELS });
      }
      const result = creditAd(u, 'adsgram_callback');
      return sendJson(res, 200, Object.assign({ ok: true }, result, { user: publicUser(u) }));
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!requireAdmin(req, res)) return;
      if (pathname === '/api/admin/users' && req.method === 'GET') {
        const users = Object.values(db.users).map((u) => {
          resetDaily(u);
          return {
            id: u.id, username: u.username || null, firstName: u.firstName || null,
            coins: u.coins, usdt: +(u.coins / 1000).toFixed(4),
            adsToday: u.adsToday, totalAds: u.totalAds,
            friends: u.friends, activeFriends: activeFriends(u), vipLevel: vipLevel(u),
            referralEarned: +Number(u.referralEarned || 0).toFixed(2),
            referrerId: u.referrerId || null,
            joinedMain: !!u.joinedMain, joinedProof: !!u.joinedProof, banned: !!u.banned,
            streakDays: effectiveStreak(u), streakLastDate: u.streakLastDate || null,
            createdAt: u.createdAt || null, lastSeenAt: u.lastSeenAt || null,
          };
        }).sort((a, b) => b.coins - a.coins);
        return sendJson(res, 200, { users });
      }
      if (pathname === '/api/admin/stats' && req.method === 'GET') {
        const users = Object.values(db.users);
        return sendJson(res, 200, {
          totalUsers: users.length,
          totalCoins: users.reduce((a, u) => a + (u.coins || 0), 0),
          totalAds: users.reduce((a, u) => a + (u.totalAds || 0), 0),
          pendingWithdraws: db.withdraws.filter((w) => w.status === 'pending').length,
          paidWithdraws: db.withdraws.filter((w) => w.status === 'paid').length,
          rejectedWithdraws: db.withdraws.filter((w) => w.status === 'rejected').length,
        });
      }
      const detM = /^\/api\/admin\/users\/([^/]+)\/detail$/.exec(pathname);
      if (detM && req.method === 'GET') {
        const target = db.users[decodeURIComponent(detM[1])];
        if (!target) return sendJson(res, 404, { error: 'user not found' });
        resetDaily(target);
        const brief = (x) => x ? {
          id: x.id, username: x.username || null, firstName: x.firstName || null,
          coins: x.coins, usdt: +(x.coins / 1000).toFixed(4),
          totalAds: x.totalAds || 0, banned: !!x.banned,
        } : null;
        const friends = Object.values(db.users)
          .filter((f) => f.referrerId === target.id)
          .map((f) => { resetDaily(f); return Object.assign(brief(f), {
            adsToday: f.adsToday, joinedMain: !!f.joinedMain, joinedProof: !!f.joinedProof,
            active: isActiveFriend(f), bonusPaid: !!f.activeBonusPaid,
            createdAt: f.createdAt || null, lastSeenAt: f.lastSeenAt || null,
          }); })
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const history = db.ledger.filter((l) => l.userId === target.id)
          .slice().reverse(); // newest first, full history
        const byType = {};
        for (const l of history) {
          if (!byType[l.reason]) byType[l.reason] = { type: l.reason, total: 0, count: 0 };
          byType[l.reason].total += l.delta;
          byType[l.reason].count += 1;
        }
        const vip = vipLevel(target);
        return sendJson(res, 200, {
          user: Object.assign(brief(target), {
            adsToday: target.adsToday, maxAdsPerDay: MAX_ADS_PER_DAY,
            friends: target.friends, activeFriends: activeFriends(target),
            vipLevel: vip, nextVipFriends: vip >= VIP_MAX ? null : VIP_THRESHOLDS[vip + 1],
            miningCoins: MINING_COINS_BY_VIP[vip],
            minedToday: target.lastMiningDate === todayUTC(),
            checkedInToday: target.lastCheckinDate === todayUTC(),
            streak: streakInfo(target),
            referralEarned: +Number(target.referralEarned || 0).toFixed(2),
            referralRate: +referralRateFor(target).toFixed(4),
            referrerId: target.referrerId || null,
            joinedMain: !!target.joinedMain, joinedProof: !!target.joinedProof,
            claimedMain: !!target.claimedMain, claimedProof: !!target.claimedProof,
            createdAt: target.createdAt || null, lastSeenAt: target.lastSeenAt || null,
          }),
          referrer: brief(target.referrerId ? db.users[target.referrerId] : null),
          friends,
          rewardsByType: Object.values(byType).sort((a, b) => b.total - a.total),
          ledger: history,
          ledgerCount: history.length,
          withdraws: db.withdraws.filter((w) => w.userId === target.id)
            .slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        });
      }
      const adjM = /^\/api\/admin\/users\/([^/]+)\/adjust$/.exec(pathname);
      if (adjM && req.method === 'POST') {
        const body = await readBody(req);
        const target = db.users[decodeURIComponent(adjM[1])];
        if (!target) return sendJson(res, 404, { error: 'user not found' });
        const amount = Number(body.amount);
        if (!Number.isInteger(amount) || amount === 0) {
          return sendJson(res, 400, { error: 'amount must be a non-zero integer number of coins' });
        }
        if (target.coins + amount < 0) {
          return sendJson(res, 400, { error: 'insufficient balance: adjustment would make balance negative', coins: target.coins });
        }
        const reason = String(body.reason || '').trim().slice(0, 200);
        target.coins += amount;
        ledger(target.id, amount, 'admin_adjust', { reason });
        saveDb();
        return sendJson(res, 200, { user: publicUser(target), adjusted: amount, reason });
      }
      const banM = /^\/api\/admin\/users\/([^/]+)\/ban$/.exec(pathname);
      if (banM && req.method === 'POST') {
        const body = await readBody(req);
        const target = db.users[decodeURIComponent(banM[1])];
        if (!target) return sendJson(res, 404, { error: 'user not found' });
        target.banned = body.banned === undefined ? !target.banned : !!body.banned;
        ledger(target.id, 0, target.banned ? 'admin_ban' : 'admin_unban',
          { reason: String(body.reason || '').trim().slice(0, 200) });
        saveDb();
        return sendJson(res, 200, { user: publicUser(target), banned: !!target.banned });
      }
      if (pathname === '/api/admin/withdraws' && req.method === 'GET') {
        const status = url.searchParams.get('status');
        const list = db.withdraws.filter((w) => !status || w.status === status);
        return sendJson(res, 200, { withdraws: list });
      }
      const m = /^\/api\/admin\/withdraws\/([^/]+)\/status$/.exec(pathname);
      if (m && req.method === 'POST') {
        const body = await readBody(req);
        const w = db.withdraws.find((x) => x.id === m[1]);
        if (!w) return sendJson(res, 404, { error: 'withdraw not found' });
        if (w.status !== 'pending') return sendJson(res, 409, { error: 'already ' + w.status });
        if (body.status !== 'paid' && body.status !== 'rejected') {
          return sendJson(res, 400, { error: "status must be 'paid' or 'rejected'" });
        }
        w.status = body.status;
        w.resolvedAt = nowISO();
        if (body.status === 'rejected') {
          const u = getOrCreateUser(w.userId);
          u.coins += w.coins;
          ledger(u.id, w.coins, 'withdraw_refund', { withdrawId: w.id });
        } else {
          ledger(w.userId, 0, 'withdraw_paid', { withdrawId: w.id, coins: w.coins });
        }
        saveDb();
        return sendJson(res, 200, { withdraw: w });
      }
      return sendJson(res, 404, { error: 'unknown admin route' });
    }

    // Telegram webhook: /start (and any message) -> welcome + Open button.
    if (pathname === '/api/telegram-webhook' && req.method === 'POST') {
      const secret = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      if (!WEBHOOK_SECRET || !timingSafeEqualStr(secret, WEBHOOK_SECRET)) {
        return sendJson(res, 401, { error: 'bad webhook secret' });
      }
      const update = await readBody(req);
      const msg = update && update.message;
      if (msg && msg.chat && msg.from && !msg.from.is_bot) {
        const isNew = !db.users[String(msg.from.id)];
        const u = getOrCreateUser(msg.from.id, msg.from);
        u.lastSeenAt = nowISO();
        const m = /^\/start(?:@\w+)?\s+(\S+)/.exec(String(msg.text || ''));
        if (isNew && m) applyReferral(u, m[1]);
        saveDb();
        await sendWelcome(msg.chat.id, msg.from.first_name);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname.startsWith('/api/') && req.method === 'POST') {
      const body = await readBody(req);
      const auth = authenticate(req, body);
      if (auth.error) return sendJson(res, auth.status || 401, { error: auth.error });
      const isNew = !db.users[String(auth.profile.id)];
      const u = getOrCreateUser(auth.profile.id, auth.profile);
      u.lastSeenAt = nowISO();
      if (isNew) applyReferral(u, auth.startParam);

      // Banned users can still load /api/me (frontend shows suspended
      // message) but every earning/withdraw endpoint is blocked.
      if (u.banned && pathname !== '/api/me' && pathname !== '/api/join-check' && pathname !== '/api/leaderboard') {
        return sendJson(res, 403, {
          error: 'banned',
          message: 'Your account is suspended. Need help? Message support @' + SUPPORT_USERNAME,
          support: { username: SUPPORT_USERNAME, link: SUPPORT_LINK },
          user: publicUser(u),
        });
      }
      if (pathname === '/api/leaderboard') {
        settleLeaderboard();
        return sendJson(res, 200, Object.assign(leaderboardPayload(u), { user: publicUser(u) }));
      }
      if (pathname === '/api/me') {
        settleLeaderboard(); // Monday prize settlement check
        const st = await refreshJoins(u); // live membership + join auto-credit
        const autoCredited = st.autoCredited;
        autoCreditDaily(u, autoCredited); // mining + check-in, gate passed only
        saveDb();
        return sendJson(res, 200, { user: publicUser(u, autoCredited) });
      }
      if (pathname === '/api/join-check') {
        const status = await refreshJoins(u);
        return sendJson(res, 200, {
          joinedMain: !!u.joinedMain, joinedProof: !!u.joinedProof,
          // null = membership unknown (no token / API error): frontend
          // keeps the gate up and offers retry instead of unlocking.
          mainStatus: status.main, proofStatus: status.proof,
          gatePassed: gatePassed(u),
          channels: CHANNELS, user: publicUser(u, status.autoCredited),
        });
      }
      if (pathname === '/api/task-claim') {
        const task = body.task;
        if (task !== 'main' && task !== 'proof') {
          return sendJson(res, 400, { error: "task must be 'main' or 'proof'" });
        }
        const claimedKey = task === 'main' ? 'claimedMain' : 'claimedProof';
        const joinedKey = task === 'main' ? 'joinedMain' : 'joinedProof';
        if (u[claimedKey]) {
          // Already auto-credited on join - harmless idempotent no-op.
          return sendJson(res, 200, { credited: false, reason: 'already_credited', task, coins: 0, user: publicUser(u) });
        }
        const member = await checkMembership(CHANNELS[task].username, u.id);
        if (member === null) {
          return sendJson(res, 503, {
            credited: false, error: 'membership_unknown', task,
            channel: CHANNELS[task], user: publicUser(u),
          });
        }
        u[joinedKey] = member;
        if (!member) {
          saveDb();
          return sendJson(res, 403, {
            credited: false, error: 'not_joined', task,
            channel: CHANNELS[task], user: publicUser(u),
          });
        }
        const autoCredited = emptyAutoCredited();
        autoCreditJoinTasks(u, autoCredited);
        maybeAwardActiveBonus(u);
        saveDb();
        return sendJson(res, 200, {
          credited: true, task, coins: JOIN_TASK_COINS, user: publicUser(u, autoCredited),
        });
      }
      if (pathname === '/api/ad-claim') {
        if (await enforceJoinGate(u, res)) return;
        const result = creditAd(u, 'client_claim');
        const status = result.credited ? 200 : (result.reason === 'cooldown' ? 429 : 409);
        return sendJson(res, status, Object.assign({}, result, { user: publicUser(u) }));
      }
      if (pathname === '/api/checkin') {
        if (await enforceJoinGate(u, res)) return;
        resetDaily(u);
        if (u.lastCheckinDate === todayUTC()) {
          return sendJson(res, 409, { credited: false, reason: 'already_checked_in', user: publicUser(u) });
        }
        u.lastCheckinDate = todayUTC();
        creditCoins(u, CHECKIN_COINS, 'daily_checkin', true);
        const streakBonus = updateStreak(u);
        saveDb();
        return sendJson(res, 200, { credited: true, coins: CHECKIN_COINS, streakBonus, user: publicUser(u) });
      }
      if (pathname === '/api/mining-claim') {
        if (await enforceJoinGate(u, res)) return;
        resetDaily(u);
        if (u.lastMiningDate === todayUTC()) {
          return sendJson(res, 409, { credited: false, reason: 'already_mined', user: publicUser(u) });
        }
        const amount = MINING_COINS_BY_VIP[vipLevel(u)];
        u.lastMiningDate = todayUTC();
        creditCoins(u, amount, 'daily_mining', true);
        saveDb();
        return sendJson(res, 200, { credited: true, coins: amount, user: publicUser(u) });
      }
      if (pathname === '/api/level-clear') {
        if (await enforceJoinGate(u, res)) return;
        resetDaily(u);
        const now = Date.now();
        if (u.levelCreditsToday >= MAX_LEVEL_CREDITS_PER_DAY) {
          return sendJson(res, 409, { credited: false, reason: 'daily_cap', user: publicUser(u) });
        }
        if (now - (u.lastLevelAt || 0) < LEVEL_COOLDOWN_MS) {
          return sendJson(res, 429, { credited: false, reason: 'cooldown', user: publicUser(u) });
        }
        u.lastLevelAt = now;
        u.levelCreditsToday += 1;
        creditCoins(u, LEVEL_COINS, 'arrow_level_clear', true);
        saveDb();
        return sendJson(res, 200, { credited: true, coins: LEVEL_COINS, user: publicUser(u) });
      }
      if (pathname === '/api/withdraw') {
        if (await enforceJoinGate(u, res)) return;
        const afCount = activeFriends(u);
        if (afCount < WITHDRAW_INVITE_REQUIRED) {
          return sendJson(res, 403, { error: 'invite_required', activeFriends: afCount, required: WITHDRAW_INVITE_REQUIRED, user: publicUser(u) });
        }
        const network = normalizeNetwork(body.network);
        const address = String(body.address || '').trim();
        const amount = body.coins != null ? Math.floor(Number(body.coins)) : u.coins;
        if (!network) return sendJson(res, 400, { error: 'network must be TON, BEP20 or TRC20' });
        if (!NETWORKS[network].test(address)) {
          return sendJson(res, 400, { error: 'address format does not look like a ' + network + ' address' });
        }
        if (!Number.isFinite(amount) || amount < WITHDRAW_MIN_COINS) {
          return sendJson(res, 400, { error: 'minimum withdraw is ' + WITHDRAW_MIN_COINS + ' coins (1 USDT)' });
        }
        if (amount > u.coins) {
          return sendJson(res, 400, { error: 'insufficient balance', coins: u.coins });
        }
        u.coins -= amount;
        const w = {
          id: crypto.randomUUID(), userId: u.id, coins: amount,
          usdt: +(amount / 1000).toFixed(4), network, address,
          status: 'pending', createdAt: nowISO(), resolvedAt: null,
        };
        db.withdraws.push(w);
        ledger(u.id, -amount, 'withdraw_request', { withdrawId: w.id, network });
        saveDb();
        return sendJson(res, 200, { withdraw: w, user: publicUser(u) });
      }
      return sendJson(res, 404, { error: 'unknown api route' });
    }

    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown api route' });
    return serveStatic(req, res, pathname);
  } catch (e) {
    console.error('request error:', e);
    return sendJson(res, 500, { error: 'internal error' });
  }
});

// Only start listening after the initial store load attempt, so no request
// can be served (or overwrite Turso) from an unloaded empty db.
initStore().catch((e) => {
  console.error('store init error, continuing with file store:', e.message);
  if (store === 'turso') store = 'file-fallback';
  loadDbFile();
}).then(() => {
  server.listen(PORT, () => {
    console.log('CoinTap Earn server listening on :' + PORT);
    console.log('  dev auth:', ALLOW_DEV_AUTH ? 'ON (ALLOW_DEV_AUTH=1) — never in production' : 'off');
    console.log('  bot token:', BOT_TOKEN ? 'set' : 'MISSING (set BOT_TOKEN)');
    console.log('  adsgram block:', ADSGRAM_BLOCK_ID || 'not set (simulated ads)');
    console.log('  channels (join-gate): @' + CHANNEL_MAIN + ' + @' + CHANNEL_PROOF +
      ' (bot must be admin in both)');
    console.log('  store:', store, store === 'turso' ? '(Turso kv blob)' : '(' + DATA_FILE + ')');
    try { settleLeaderboard(); } catch (e) { console.error('leaderboard settle error:', e.message); }
    setupBotWebhook().catch((e) => console.error('webhook setup error:', e.message));
  });
});
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    // Flush pending writes; Turso flush is async so cap the wait at 5s.
    await Promise.race([
      Promise.resolve(saveDbSync()),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  } catch (e) { console.error('db save on shutdown error:', e.message); }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
