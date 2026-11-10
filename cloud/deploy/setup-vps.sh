#!/usr/bin/env bash
# One-command installer for an Ubuntu 22.04/24.04 VM (Yandex Cloud Compute,
# Timeweb Cloud, Selectel, VK Cloud...). Installs Docker, asks for the
# required settings, writes cloud/.env and starts UniShare with HTTPS.
#
#   curl -fsSL https://raw.githubusercontent.com/EgorChulanov/UniShare/main/cloud/deploy/setup-vps.sh | sudo bash
#   (or, inside a clone: sudo bash cloud/deploy/setup-vps.sh)
#
# Safe to run again on an installed server: .env is kept, the containers are
# rebuilt and the update script below is replaced with the current version.
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/EgorChulanov/UniShare.git}"
INSTALL_DIR="${INSTALL_DIR:-/opt/unishare}"
# A server that is already installed stays on the branch it tracks unless BRANCH says otherwise.
if [ -z "${BRANCH:-}" ] && [ -d "$INSTALL_DIR/.git" ]; then
  BRANCH="$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  if [ "$BRANCH" = "HEAD" ]; then BRANCH=""; fi
fi
BRANCH="${BRANCH:-main}"

say() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
# Non-interactive mode (cloud-init, CI): every answer comes from the
# environment, e.g. UNISHARE_DOMAIN, UNISHARE_TELEGRAM_BOT_TOKEN, UNISHARE_VK_APP_ID.
ask() {
  local prompt="$1" default="${2:-}" var="${3:-}" value=""
  if [ -n "$var" ] && [ -n "${!var:-}" ]; then printf '%s' "${!var}"; return; fi
  if [ "${NONINTERACTIVE:-0}" = "1" ] || [ ! -r /dev/tty ]; then printf '%s' "$default"; return; fi
  if [ -n "$default" ]; then read -r -p "$prompt [$default]: " value </dev/tty; else read -r -p "$prompt: " value </dev/tty; fi
  printf '%s' "${value:-$default}"
}

if [ "$(id -u)" -ne 0 ]; then echo "Run as root: sudo bash $0" >&2; exit 1; fi

say "Installing Docker"
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y ca-certificates curl git
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

say "Fetching UniShare"
if [ -d "$INSTALL_DIR/.git" ]; then
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" && git -C "$INSTALL_DIR" checkout "$BRANCH" && git -C "$INSTALL_DIR" pull --ff-only
else
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
fi
cd "$INSTALL_DIR/cloud"

if [ ! -f .env ]; then
  say "Configuration"
  public_ip="$(curl -fsS https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
  echo "You need a domain (A record → $public_ip) for HTTPS."
  echo "For a test you can use ${public_ip//./-}.sslip.io, but not for real users: that name belongs to whoever"
  echo "holds this IP address, so losing the address hands your site, bot webhook and sign-ins to the next owner."
  domain="$(ask "Domain" "${public_ip//./-}.sslip.io" UNISHARE_DOMAIN)"
  bot_token="$(ask "Telegram bot token from @BotFather (leave empty to skip)" "" UNISHARE_TELEGRAM_BOT_TOKEN)"
  bot_username="$(ask "Telegram bot username" "UniversalShareBot" UNISHARE_TELEGRAM_BOT_USERNAME)"
  vk_app_id="$(ask "VK Mini App ID (leave empty to skip)" "" UNISHARE_VK_APP_ID)"
  vk_secret=""
  if [ -n "$vk_app_id" ]; then vk_secret="$(ask "VK app secure key (Защищённый ключ)" "" UNISHARE_VK_APP_SECRET)"; fi
  rawg_key="$(ask "RAWG API key for game covers (optional)" "" UNISHARE_RAWG_API_KEY)"
  steam_key="$(ask "Steam Web API key for importing Steam libraries (optional; https://steamcommunity.com/dev/apikey, domain $domain)" "" UNISHARE_STEAM_API_KEY)"

  previous_umask="$(umask)"
  umask 077
  cat > .env <<EOF
PUBLIC_URL=https://$domain
DOMAIN=$domain
SESSION_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 18)
TELEGRAM_BOT_TOKEN=$bot_token
TELEGRAM_BOT_USERNAME=$bot_username
TELEGRAM_WEBHOOK_SECRET=${UNISHARE_TELEGRAM_WEBHOOK_SECRET:-$(openssl rand -hex 16)}
TELEGRAM_BOT_MODE=webhook
TELEGRAM_API_ROOT=${UNISHARE_TELEGRAM_API_ROOT:-}
VK_APP_ID=$vk_app_id
VK_APP_SECRET=$vk_secret
STORAGE_DRIVER=local
RAWG_API_KEY=$rawg_key
STEAM_API_KEY=$steam_key
SUPPORT_EMAIL=official@egorchulanov.ru
EOF
  umask "$previous_umask"
  echo "Saved $INSTALL_DIR/cloud/.env (edit it any time, then rerun this script)."
fi
chmod 600 .env

say "Building and starting containers"
cd deploy
docker compose --env-file ../.env up -d --build

# ── Automatic updates ────────────────────────────────────────────────────────
# The timer runs as root and deploys whatever is on the tracked branch, so anyone
# who can push to that branch can change this server. Keep the branch protected
# (see cloud/docs/SECURITY.md). The script itself guards against a broken commit:
# it builds first, dumps the database, checks health and rolls back on failure.
if [ "${AUTO_UPDATE:-1}" = "1" ]; then
  say "Enabling auto-update from GitHub (branch $BRANCH, every 5 minutes)"
  repo_slug="$(printf '%s' "$REPO_URL" | sed -E 's#^https://github.com/##; s#\.git$##')"
  # Settings of the update script. REQUIRE_CI=1 deploys a commit only after its
  # "test" job on GitHub Actions passed (the repository must be public).
  require_ci="${UNISHARE_REQUIRE_CI:-}"
  if [ -z "$require_ci" ] && [ -f /etc/unishare-update.env ]; then
    require_ci="$(grep '^REQUIRE_CI=' /etc/unishare-update.env | cut -d= -f2 || true)"
  fi
  cat > /etc/unishare-update.env <<EOF
INSTALL_DIR=$INSTALL_DIR
BRANCH=$BRANCH
REPO_SLUG=$repo_slug
REQUIRE_CI=${require_ci:-0}
EOF
  cat > /usr/local/bin/unishare-update <<'UPDATE'
#!/bin/bash
# Deploys new commits of the tracked branch. Installed by cloud/deploy/setup-vps.sh.
#
# Order matters: build the new image while the old containers keep serving, dump the
# database (migrations cannot be undone), switch over, check health, and go back to
# the previous image and commit when the new one does not come up.
set -euo pipefail
umask 077
. /etc/unishare-update.env

exec 9>/run/unishare-update.lock
flock -n 9 || exit 0

STATE=/var/lib/unishare
mkdir -p "$STATE"
cd "$INSTALL_DIR"
git fetch --quiet origin "$BRANCH"
current="$(git rev-parse HEAD)"
target="$(git rev-parse "origin/$BRANCH")"
if [ "$current" = "$target" ]; then exit 0; fi
# A commit that already failed here is not retried every five minutes; a new commit is.
if [ "$(cat "$STATE/failed" 2>/dev/null || true)" = "$target" ]; then exit 0; fi

compose() { (cd "$INSTALL_DIR/cloud/deploy" && docker compose --env-file ../.env "$@"); }

if [ "${REQUIRE_CI:-0}" = "1" ]; then
  runs="$(curl -fsS -m 20 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$REPO_SLUG/commits/$target/check-runs?check_name=test" || true)"
  if ! printf '%s' "$runs" | grep -q '"conclusion": *"success"' \
    || printf '%s' "$runs" | grep -Eq '"conclusion": *"(failure|cancelled|timed_out|action_required)"'; then
    echo "UniShare: ${target:0:7} has no green CI run (yet); not deploying"
    exit 0
  fi
fi

# 1. A dump of the database as it is now, kept outside Docker (the three newest stay).
if compose ps --status running --services 2>/dev/null | grep -qx postgres; then
  dump="$STATE/pre-update-$(date -u +%Y%m%dT%H%M%SZ)-${current:0:7}.sql.gz"
  if compose exec -T postgres pg_dump -U unishare -d unishare --no-owner -Z 6 > "$dump.tmp" && [ "$(stat -c %s "$dump.tmp")" -ge 2048 ]; then
    mv "$dump.tmp" "$dump"
    ls -1t "$STATE"/pre-update-*.sql.gz | tail -n +4 | xargs -r rm -f
  else
    rm -f "$dump.tmp"
    echo "UniShare: could not dump the database before the update; not deploying ${target:0:7}" >&2
    exit 1
  fi
fi

# 2. Remember the running image, move to the new commit and build it.
if docker image inspect unishare-app:latest >/dev/null 2>&1; then docker tag unishare-app:latest unishare-app:previous; fi
git reset --quiet --hard "$target"

rollback() {
  echo "UniShare: update to ${target:0:7} failed ($1); back to ${current:0:7}" >&2
  echo "$target" > "$STATE/failed"
  git reset --quiet --hard "$current"
  if docker image inspect unishare-app:previous >/dev/null 2>&1; then docker tag unishare-app:previous unishare-app:latest; fi
  compose up -d --no-build --remove-orphans || true
  exit 1
}

# The old containers keep serving while this runs, and keep serving if it fails.
compose build app || rollback "the build failed"

# 3. Switch over and wait for the app to answer.
compose up -d --no-build --remove-orphans || rollback "the containers did not start"
healthy=0
for _ in $(seq 1 40); do
  if compose exec -T app wget -qO- http://127.0.0.1:8080/health >/dev/null 2>&1; then healthy=1; break; fi
  sleep 3
done
if [ "$healthy" != "1" ]; then rollback "the health check failed"; fi

# 4. The proxy keeps running through updates. When the Caddyfile changed, restart it,
#    but only after the new file validates: a bad Caddyfile must not take the site down.
wanted="$(sha256sum "$INSTALL_DIR/cloud/deploy/Caddyfile" | cut -d' ' -f1)"
running="$(compose exec -T caddy sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1 || true)"
if [ -n "$running" ] && [ "$wanted" != "$running" ]; then
  domain="$(grep '^DOMAIN=' "$INSTALL_DIR/cloud/.env" | cut -d= -f2-)"
  if docker run --rm -e DOMAIN="$domain" -v "$INSTALL_DIR/cloud/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" \
    caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
    compose restart caddy
    echo "UniShare: Caddy restarted with the new Caddyfile"
  else
    echo "UniShare: cloud/deploy/Caddyfile does not validate; the proxy keeps its previous configuration" >&2
  fi
fi

rm -f "$STATE/failed"
docker image prune -f >/dev/null
echo "UniShare updated to $(git rev-parse --short HEAD)"
UPDATE
  chmod 755 /usr/local/bin/unishare-update
  cat > /etc/systemd/system/unishare-update.service <<'UNIT'
[Unit]
Description=Update UniShare from GitHub
After=docker.service network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/unishare-update
UNIT
  cat > /etc/systemd/system/unishare-update.timer <<'UNIT'
[Unit]
Description=Check GitHub for UniShare updates

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now unishare-update.timer
fi

say "Waiting for the app"
for _ in $(seq 1 60); do
  if docker compose --env-file ../.env exec -T app wget -qO- http://127.0.0.1:8080/health >/dev/null 2>&1; then break; fi
  sleep 3
done
docker compose --env-file ../.env ps

domain="$(grep '^DOMAIN=' ../.env | cut -d= -f2)"

# The proxy is not recreated by "up" when only the Caddyfile changed: restart it here, after a check.
if docker run --rm -e DOMAIN="$domain" -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  wanted="$(sha256sum Caddyfile | cut -d' ' -f1)"
  running="$(docker compose --env-file ../.env exec -T caddy sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1 || true)"
  if [ -n "$running" ] && [ "$wanted" != "$running" ]; then docker compose --env-file ../.env restart caddy; fi
else
  echo "WARNING: cloud/deploy/Caddyfile does not validate; the proxy keeps its previous configuration." >&2
fi

cat <<EOF

✅ UniShare is running: https://$domain
   Logs:     cd $INSTALL_DIR/cloud/deploy && docker compose --env-file ../.env logs -f app
   Update:   automatic every 5 minutes from GitHub branch "$BRANCH" (journalctl -u unishare-update), or: sudo unishare-update
             A failed update rolls back to the previous image; a database dump from before each update is in /var/lib/unishare.
             To deploy only commits whose CI passed: set REQUIRE_CI=1 in /etc/unishare-update.env
   Backups:  docker volume "unishare_backups" (nightly dump + uploads archive, 14 days; status.json says how the last run went).
             They stay on this VM until BACKUP_S3_BUCKET is set in .env (see cloud/docs/SECURITY.md).

The Telegram bot (commands, menu button and webhook) is configured automatically on start.
EOF
case "$domain" in
  *.sslip.io | *.nip.io) echo "NOTE: $domain is a test name tied to this IP address. Move to your own domain before inviting users (cloud/docs/SECURITY.md)." ;;
esac
