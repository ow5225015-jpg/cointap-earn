# CoinTap Earn — Telegram Mini App backend

Zero-dependency Node.js server (built-ins only) that serves the CoinTap Earn
Mini App and its JSON API. Deploy-ready for Render free tier; runs anywhere
Node ≥ 18 runs.

## Economy (agreed rates — keep honest)

| Rule | Value |
|---|---|
| Rewarded ads | max **50 / user / day**, 25s min between claims |
| Per ad | **1 coin** |
| Rate | **1000 coins = 1 USDT** |
| Daily check-in | +4 coins, once/day |
| Arrow level clear | +2 coins (20s cooldown, max 50/day) |
| Referral | inviter earns **10% of friend's coin earnings forever** (fractional accumulator, no rounding loss) + **20 coin bonus** when friend reaches 20 total ads |
| Withdraw | min **1000 coins (1 USDT)**, USDT on **TON / BEP20 / TRC20**, manual payout by Sami after review |
| Join tasks | join each Telegram channel = **+10 coins**, once per channel |
| User fees | **none, ever** |

Ad revenue reality: Adsgram CPM is roughly $0.5–1.5 per 1000 views, so
1 coin/ad ≈ the user's fair share. Do not raise rewards above ad revenue —
the bot would owe money it never earned.

## Files

- `server.js` — whole backend (auth, API, store, static serving)
- `public/index.html` — Mini App frontend (Telegram + Adsgram aware, demo fallback)
- `data/db.json` — created at runtime (gitignored)
- `render.yaml` — optional Render blueprint
- `.env.example` — env var list (placeholders only)

## Environment variables

| Var | Required | Notes |
|---|---|---|
| `PORT` | host sets it | default 3000 |
| `BOT_TOKEN` | **yes** | from BotFather. Secret — enter via host dashboard / secure entry, never in chat or git |
| `BOT_USERNAME` | yes | bot's @username without @ (used in invite links) |
| `ADMIN_TOKEN` | **yes** | long random string Sami invents; guards `/api/admin/*` |
| `ADSGRAM_SECRET` | for callback | long random string Sami invents; put in Adsgram Reward URL |
| `ADSGRAM_BLOCK_ID` | for real ads | from Adsgram publisher dashboard; without it ads are simulated |
| `DATA_FILE` | recommended | path to db.json on a **persistent** disk |
| `ALLOW_DEV_AUTH` | local only | `1` enables fake dev users. **Never set in production** |
| `AD_COOLDOWN_SECONDS` | no | default 25 |
| `CHANNEL_MAIN` | yes | main channel @username without @ (default `CoinTapEarnOfficial`) |
| `CHANNEL_PROOF` | yes | payment-proof channel @username without @ (default `CoinTapPaymentProof`) |

## Run locally

```bash
cd server
ALLOW_DEV_AUTH=1 ADMIN_TOKEN=devadmin ADSGRAM_SECRET=devsecret node server.js
# open http://localhost:3000  (demo mode in browser)
curl -X POST localhost:3000/api/me -H 'Content-Type: application/json' -d '{"devUserId":111}'
```

## Deploy on Render (free)

1. Push this `server/` folder to a GitHub repo (or use the blueprint `render.yaml`).
2. Render → New → Web Service → connect repo. Build command: `true` (nothing to build). Start command: `node server.js`.
3. Environment: add `BOT_TOKEN`, `ADMIN_TOKEN`, `ADSGRAM_SECRET`, `BOT_USERNAME` (and later `ADSGRAM_BLOCK_ID`). Do **not** set `ALLOW_DEV_AUTH`.
4. Deploy → you get `https://<name>.onrender.com`. Check `/healthz`.
5. ⚠️ **Persistence warning:** Render free tier disk is ephemeral — `data/db.json`
   is wiped on redeploy/restart, taking user balances with it. Before real
   users: either attach a Render persistent disk (paid) and set
   `DATA_FILE=/var/data/db.json`, or swap the store for Turso/Postgres
   (see Scaling). Free tier also sleeps when idle (first open is slow).

## BotFather setup (Sami, one step at a time)

1. Telegram → @BotFather → `/newbot` → name + username (must end in `bot`).
   BotFather gives the **BOT_TOKEN** — Sami pastes it only into the host's
   env settings (secure entry), never into chat.
2. `/mybots` → the bot → **Bot Settings → Menu Button** (or `/newapp` for a
   direct Mini App link) → set URL to the deployed `https://…onrender.com`.
3. Set `BOT_USERNAME` env to the chosen username so invite links are right.
   Invite links look like `https://t.me/<bot>?startapp=ref<telegramId>`;
   the `ref<id>` arrives as `start_param` and is applied on first `/api/me`.

## Channel join-gate + join tasks

Users must join **both** Telegram channels before they can earn or withdraw:
the main channel (`CHANNEL_MAIN`, default @CoinTapEarnOfficial) and the
payment-proof channel (`CHANNEL_PROOF`, default @CoinTapPaymentProof).
The Mini App shows a join-gate screen first; the backend also enforces it —
`/api/ad-claim`, `/api/checkin`, `/api/level-clear`, `/api/withdraw` (and the
Adsgram reward callback) return `403 {error:"join_required"}` until both
memberships verify. Each channel also has a one-time **+10 coin** join task
in the Tasks list (`POST /api/task-claim`).

⚠️ **The bot must be an ADMIN in both channels** or Telegram's
`getChatMember` membership check will fail (users then see "could not
verify" and stay gated). Setup: create both channels → channel settings →
Administrators → add the bot as admin (no special permissions needed beyond
being admin) → set `CHANNEL_MAIN` / `CHANNEL_PROOF` env to the exact
@usernames if they differ from the defaults.

## Adsgram setup (Sami)

1. Register as publisher at adsgram.ai with the Mini App URL; moderation
   needs the app live and working without ads first.
2. Create a **Reward** block → copy its **block ID** → set `ADSGRAM_BLOCK_ID`.
3. In the block settings set **Reward URL** to:
   `https://<your-host>/api/adsgram-reward?userid=[userId]&secret=<ADSGRAM_SECRET>`
   (keep `[userId]` exactly; Adsgram substitutes the Telegram id).
4. Crediting: the client also calls `/api/ad-claim` after the ad; the
   backend's 25s cooldown dedupes so one view is credited exactly once,
   whichever path lands first.
5. Adsgram pays Sami in USDT (TON by default); min withdrawal 10 USDT
   on the 1st–5th of the month. That revenue funds user withdraws.

## Paying withdraws manually (Sami)

```bash
# list pending requests
curl https://<host>/api/admin/withdraws?status=pending -H 'x-admin-token: <ADMIN_TOKEN>'
# send the USDT from your wallet to the request's address/network, then mark paid:
curl -X POST https://<host>/api/admin/withdraws/<id>/status \
  -H 'x-admin-token: <ADMIN_TOKEN>' -H 'Content-Type: application/json' -d '{"status":"paid"}'
# or reject (coins are auto-refunded to the user):
#   -d '{"status":"rejected"}'
```

Always double-check network + address before sending — crypto transfers
cannot be reversed. The network fee comes out of the payout amount.

## API summary

Auth: send Telegram `initData` in JSON body (`{"initData":"…"}`) or header
`x-telegram-init-data`. Validated with HMAC-SHA256 per Telegram spec,
24h freshness. Dev mode (`ALLOW_DEV_AUTH=1`): `{"devUserId":123,"startParam":"ref111"}`.

| Endpoint | What |
|---|---|
| `GET /api/config` | rates, bot username, Adsgram block id |
| `POST /api/me` | create/load user, apply referral, live channel-membership check, return profile |
| `POST /api/join-check` | recheck both channel memberships, return joined flags (`mainStatus`/`proofStatus` null = unknown, retry) |
| `POST /api/task-claim` | `{task:"main"\|"proof"}` verify membership live, credit +10 once (403 not joined, 409 already claimed, 503 unknown) |
| `POST /api/ad-claim` | credit 1 coin (50/day cap, 25s cooldown) |
| `GET /api/adsgram-reward?userid=[userId]&secret=…` | Adsgram server callback, same crediting |
| `POST /api/checkin` | +4 once/day |
| `POST /api/level-clear` | +2 (20s cooldown, 50/day) |
| `POST /api/withdraw` | `{coins?, network, address}` min 1000, deducts, creates pending request |
| `GET /api/admin/withdraws?status=pending` | admin list (`x-admin-token` header) |
| `POST /api/admin/withdraws/:id/status` | `{status:"paid"\|"rejected"}`; reject refunds |

## Security / anti-cheat notes

- initData signature + freshness checked on every authed call; users can
  only act as themselves.
- Ad crediting is rate-limited server-side (cap + cooldown) even if the
  client is modified; Adsgram callback needs the shared secret.
- Referral only applies on first join, no self-referral, bonus paid once.
- Join-gate is enforced server-side (not just UI): earning/withdraw endpoints
  recheck membership live before blocking; task rewards verify membership at
  claim time and pay once. Dev mode (`ALLOW_DEV_AUTH=1`) bypasses the gate.
- Withdraws are manual-review; address format checked per network.
- Known limits: a determined user can still farm with multiple Telegram
  accounts; watch the ledger/admin list for abuse before paying. Client
  `/api/ad-claim` trusts that an ad was shown — once Adsgram is live,
  prefer relying on the server Reward URL (the cooldown already dedupes;
  to go stricter, disable client claim when a block id is configured).

## Scaling (before real traffic)

The JSON store is single-process, whole-file writes — fine for an MVP /
closed test, not for thousands of users or multiple instances. Swap the
`store` section of `server.js` for Turso (libSQL, free tier, Sami already
has Turso from earlier projects) or Postgres: tables `users`, `withdraws`,
`ledger` map 1:1 to the JSON shapes. Also add: backups, an admin page,
and per-IP rate limiting at the host/CDN level.
