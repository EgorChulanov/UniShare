# UniShare security notes

How the cloud server (`cloud/`) is protected, what the owner still has to do by hand, and how to report a problem. Code wins over this page: every claim below has a test in `server/test/security.test.ts` unless it says otherwise.

## Threat model

**What is worth stealing or breaking**

- Accounts. A session token gives full access to a profile, its chats and photos. Sign-in comes from Telegram (`initData`, signed with the bot token) or VK (launch params, signed with the app's secure key), so those two secrets are the keys to every account.
- Private chats and chat photos.
- Reputation: ratings, reviews, reports and bans.
- The admin panel (bans, user data, bug reports).
- The server itself: one VM runs the app, PostgreSQL, uploads and backups. Whoever controls the deployed Git branch or the VM controls all of it.
- Availability. One Node process serves Telegram, VK and the website.

**Who we defend against**

| Attacker | What they can do | Main defences |
| --- | --- | --- |
| Anyone on the internet, no account | Send requests, open sockets, frame the site | Body limits before sign-in, request timeouts, signed webhooks, `frame-ancestors`, `/health` without details |
| A registered player | Everything a client can send, in parallel, with a modified client | Atomic rate limits, upload quotas, socket limits, host allowlists for images, content rules, reviews only after a real conversation |
| Someone who sends a victim a link | Deep links (`startapp=l_...`), a page that frames the app | Linking only after an explicit confirmation by the signed-in person, `frame-ancestors` |
| Someone who got a session token once | Reuse it | Unlink and "sign out everywhere" end sessions and close sockets, sessions die after 180 days |
| Someone with a leaked bot token or VK key | Forge sign-in for any user | Out of scope for code: rotate the secret (see the checklist) |
| Someone who can push to the deployed branch | Run code as root on the VM | Branch protection and CI gate (owner), build-then-switch with rollback |

**Out of scope:** a compromised Telegram or VK account of the user, malware on the user's device, and the cloud provider.

## What the server enforces

**Sign-in and sessions**
- A link token is never applied during sign-in. The second account signs in as itself, sees whose profile it is about to join (`GET /api/link/preview`) and confirms (`POST /api/link/confirm`). A merge happens only when the confirming account is empty by its data (no username, chats, likes, reviews, reports, blocks, no second sign-in method), and both accounts are active. A banned account cannot sign in, so it can never be merged or deleted this way. `onboardingComplete` cannot be set back to `false`.
- Sessions record the sign-in method that created them. Unlinking a method ends its sessions. `POST /api/auth/logout-all` ends the other sessions. Sessions expire after `SESSION_DAYS` (60) without use and after `SESSION_MAX_DAYS` (180) in any case. An account keeps at most 30 sessions per client (Telegram, VK, web), so Mini App launches never push out the website session.
- WebSockets close on logout, unlink, account deletion and ban, and every minute the open sockets are checked against the sessions table.
- VK: only `vk_user_id` is trusted. Launch params need `vk_ts` and are valid for `VK_LAUNCH_MAX_AGE` (24 hours). Name and photo from the client are plain text and a VK CDN URL or nothing.
- Telegram `initData` is valid for `TELEGRAM_INIT_DATA_MAX_AGE` (24 hours).

**Limits**
- Per-account write limits (messages 30/min, likes 40/min, swipes 120/min, reports 5/hour, reviews 10/hour, accepts 60/min) are taken in memory before any database call, so a parallel burst cannot pass them.
- WebSocket: 8 sockets per account, 4096 bytes per frame, 40 frames per 10 seconds (more are dropped, a flood closes the socket), one typing notice per chat every 2 seconds, and a client that stops reading is disconnected.
- Uploads: 20 chat photos per 10 minutes and 200 per day, 200 MB per day, at most 10 photos waiting to be sent; avatars 10 per hour. Photos that were uploaded and never sent are deleted after an hour. Uploads stop when the disk has less than `UPLOADS_MIN_FREE_MB` (500) free.
- A request body above 16 KB is read only for a signed-in caller. Sign-in bodies are capped at 32 KB. A request must arrive within 60 seconds.

**Invite program**
- Who invited whom is decided at sign-in from the signed identity; the client only names an invite code. One platform account counts once, ever (a keyed hash is kept, also for 180 days after an account is deleted or a sign-in method is unlinked), so rotating `SESSION_SECRET` resets that memory.
- Confirmations are capped per inviter (10 a day, 60 in 30 days), a banned invited account takes its invite back, and the feed boost is a fixed small ranking bonus that never bypasses blocks or bans. The inviter sees only public fields of invited people. Tests: `server/test/referrals.test.ts`.

**Content shown to other players**
- Game covers and avatars are loaded by everyone who sees a card, so they may only come from the hosts in `shared/src/image-hosts.ts` (store and catalog CDNs, Telegram, VK and Steam avatar CDNs) or from this server. The check runs on write and on read, so old rows are cleaned without a migration.
- Content rules (`content_rules` table) apply to username, status, skills description, messages, reviews, and to new skills, game names and subscription names.
- A review needs a chat where both people wrote at least once, and is refused after a block.

**Headers**
- `Content-Security-Policy`: who may frame the app is always enforced (`frame-ancestors`: this site, Telegram Web, vk.com and vk.ru). The rest of the policy starts in report-only mode. `X-Frame-Options` is not sent on purpose: it cannot express "Telegram and VK only".
- `style-src` allows inline styles. The glass library and Telegram's SDK insert `<style>` elements at runtime and take no nonce, so this cannot be avoided. Scripts are limited to this site, `telegram.org` and the one inline theme script (by hash). With `TELEGRAM_LOGIN_WIDGET=true` the policy also allows `eval`, because Telegram's widget calls its callback that way.
- `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `X-Content-Type-Options`, `Referrer-Policy`, and `Cache-Control: no-store` on API answers.

**Operations**
- `/health` answers `{"ok":true}` only. Bot routing state, the outbound probe, free disk space and policy violations are in `GET /api/admin/health` (admins).
- `/telegram/webhook` always checks a secret (derived from `SESSION_SECRET` when `TELEGRAM_WEBHOOK_SECRET` is missing). `/vk/callback` refuses events without `VK_CALLBACK_SECRET`.
- Settings from VM metadata (`unishare-env`) cannot change `NODE_ENV`, `DEV_AUTH`, `SESSION_SECRET`, `DATABASE_URL` and similar switches.
- A missing asset is a 404, never the app page, and the request path is never looked up on disk.

## Turning the full policy on

1. Deploy with the default (`CSP_MODE=report`). Browsers send what the policy would block to `/api/csp-report`.
2. Use the app for a few days in Telegram, in VK and on the website. Open `GET /api/admin/health` as an admin and read `csp.violations` (directive, origin, count). The server log has the same as `csp violation: ...` lines.
3. If an image host you trust is listed, add it with `CSP_IMG_SRC=https://host` or to `shared/src/image-hosts.ts`. If a site that should embed the app is blocked, add it with `CSP_FRAME_ANCESTORS` (for Odnoklassniki: `https://ok.ru https://*.ok.ru`).
4. Set `CSP_MODE=enforce` in `.env` and restart the app. `CSP_MODE=off` removes the policy, including the framing rule, and is meant for emergencies.

Checked in Chromium against a local server with `CSP_MODE=enforce`: feed, chats, a chat, a profile, My Profile with its sheets, AirShare and the legal pages, in dark and light, phone and desktop sizes, plus a launch framed by `web.telegram.org` (Telegram's SDK script loads) and one framed by `vk.com`, with no violations. Pages on other origins, `ok.ru` included, could not frame the app. Inline scripts of `index.html` are allowed by hash, computed at start, so editing them needs no change here. Not checked: the real Telegram and VK clients.

## Owner checklist

Things code cannot do. In order of importance.

1. **Rotate the Telegram bot token.** It was pasted into a chat. Whoever has it can sign in as any Telegram user, the admin included. In @BotFather: `/revoke`, choose the bot, put the new token into `/opt/unishare/cloud/.env` (`TELEGRAM_BOT_TOKEN=`) and restart: `cd /opt/unishare/cloud/deploy && docker compose --env-file ../.env up -d`. Existing sessions keep working. If the VK secure key was shared the same way, regenerate it in the VK app settings too.
2. **Rerun the installer once** so the server gets the new update script (rollback, database dump before each update, Caddyfile check): `sudo bash /opt/unishare/cloud/deploy/setup-vps.sh`. It keeps `.env` and the current branch.
3. **Move to your own domain.** `<ip>.sslip.io` belongs to whoever holds that IP address. If the VM loses the address, the next owner of it gets a valid certificate for your name, your bot webhook and your users' sign-ins. Buy a domain, point an A record at a reserved static IP, set `DOMAIN` and `PUBLIC_URL`, then update the Mini App URL in BotFather and in the VK app settings.
4. **Copy backups off the VM.** Create a private bucket in Yandex Object Storage used only for backups (not the avatars bucket, and never public), a service account that may only write to it, and set in `.env`: `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_PASSPHRASE` (keep a copy of the passphrase somewhere else: without it the copies cannot be read).
5. **Protect the branch the server follows.** The update timer runs as root and deploys that branch. In GitHub: branch protection, no force pushes, required status checks. Then set `REQUIRE_CI=1` in `/etc/unishare-update.env`: the server deploys a commit only after its `test` job passed. Better still, follow `main` instead of a working branch.
6. **Set the secrets the server warned about at start** (`docker compose logs app | grep "SECURITY WARNING"`). Typical: `TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 16)`, an `ADMIN_CLAIM_CODE` of 16 or more characters, and `VK_CALLBACK_SECRET` when VK community notifications are on (the same value goes into the community's Callback API settings).
7. **Remove secrets from the VM's user data** if it was created with `cloud-init.yaml`: they stay readable in the cloud console.
8. Turn the full policy on (previous section).
9. If the old Supabase and Firebase projects of the iOS app still exist, delete them or check their access rules: their client keys are in the Git history.

## Backups and restore

`deploy/backup.sh` runs in the `backup` container. Once a day it writes `unishare-YYYY-MM-DD.sql.gz` (kept 14 days) and `uploads-YYYY-MM-DD.tar.gz` (the two newest) into the `backups` volume. A dump gets its final name only after it passed checks (valid gzip, complete, contains the users table), so a failed run leaves no fresh file and the admin panel's stale-backup warning is truthful. `status.json` in the same volume says how the last run went.

Restore the database into a fresh stack:

```bash
cd /opt/unishare/cloud/deploy
docker compose --env-file ../.env stop app
docker compose --env-file ../.env exec -T postgres psql -U unishare -d postgres -c "drop database unishare" -c "create database unishare"
docker compose --env-file ../.env run --rm --no-deps -T --entrypoint sh backup -c 'zcat /backups/unishare-2026-11-10.sql.gz | psql -h postgres -U unishare -d unishare'
docker compose --env-file ../.env start app
```

An off-VM copy made with `BACKUP_PASSPHRASE` is decrypted with:

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass pass:"$BACKUP_PASSPHRASE" -in unishare-2026-11-10.sql.gz.enc -out unishare-2026-11-10.sql.gz
```

Try a restore once on a spare machine. A backup nobody has restored is a guess.

## Automatic updates

`unishare-update` (installed by `setup-vps.sh`, every 5 minutes) builds the new image while the old containers keep serving, dumps the database to `/var/lib/unishare`, switches over, waits for `/health`, and on any failure returns to the previous commit and image. A commit that failed is not retried until a new one arrives. A changed Caddyfile is validated before the proxy is restarted with it.

What it cannot do: undo a migration. Migrations are additive so far, which is why the previous image still runs after a rollback. Keep them that way, or restore the pre-update dump by hand.

## Known gaps

- The session token is in the WebSocket URL (`/api/ws?token=`). Nothing logs it today (Caddy has no access log, the app does not log requests). Do not turn on access logs without masking the query string.
- The website keeps the session token in `localStorage`. The policy above limits what an injected script could do with it once enforced.
- Uploaded images are checked by their first bytes, not decoded or re-encoded.
- Steam sign-in links whichever Steam account completes the login to the profile that started it, without a confirmation page (`routes/steam.ts`). Matters once `STEAM_API_KEY` is set.
- `DATABASE_SSL=true` does not verify the server certificate (`db.ts`). Fine for the bundled database, not for a managed one over the internet.
- The database pool has no statement timeout.
- Base images use moving tags (`node:22-alpine`, `postgres:17-alpine`, `caddy:2-alpine`), and the installer pipes `get.docker.com` into a shell.
- `npm audit` reports three moderate advisories in `@fastify/static`'s glob dependency. No request data reaches that code. CI fails on high or critical ones.

## Reporting a vulnerability

Write to **official@egorchulanov.ru** with "UniShare security" in the subject. Say what you found, how to reproduce it and what an attacker gains. Please do not test on other people's accounts or data, and give us a reasonable time to fix the problem before telling anyone else. We try to answer within a week.
