#!/bin/sh
# Nightly backups, run by the "backup" service of docker-compose.yml (postgres:17-alpine, busybox sh).
#
# Once a day: a compressed database dump and an archive of the uploads volume (avatars, chat
# photos, bug screenshots). A dump only gets its final name after it has been checked, so a
# failed run never leaves a fresh-looking file behind and the admin panel's "stale backup"
# warning stays honest. The result of the last run is written to status.json.
#
# Optional off-VM copy to an S3-compatible bucket (Yandex Object Storage):
#   BACKUP_S3_BUCKET        a PRIVATE bucket used only for backups (never the public avatars bucket)
#   BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY   (default: S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY)
#   BACKUP_PASSPHRASE       encrypts the off-VM copies (AES-256); strongly recommended
# Restore: see cloud/docs/SECURITY.md.
set -eu

DIR="${BACKUP_DIR:-/backups}"
UPLOADS="${BACKUP_UPLOADS_DIR:-/uploads}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
UPLOADS_KEEP="${BACKUP_UPLOADS_KEEP:-2}"
PGHOST="${PGHOST:-postgres}"
PGUSER="${PGUSER:-unishare}"
PGDATABASE="${PGDATABASE:-unishare}"
export PGHOST PGUSER PGDATABASE

S3_ENDPOINT="${S3_ENDPOINT:-https://storage.yandexcloud.net}"
S3_REGION="${S3_REGION:-ru-central1}"
S3_KEY="${BACKUP_S3_ACCESS_KEY_ID:-${S3_ACCESS_KEY_ID:-}}"
S3_SECRET="${BACKUP_S3_SECRET_ACCESS_KEY:-${S3_SECRET_ACCESS_KEY:-}}"
BUCKET="${BACKUP_S3_BUCKET:-}"

log() { echo "$(date -u +%FT%TZ) backup: $*"; }

# JSON string escaping for the few characters an error message can contain.
json() { printf '%s' "$1" | tr '\n\r\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g'; }

write_status() {
  # $1 ok (true|false), $2 error text
  tmp="$DIR/.status.json.tmp"
  cat > "$tmp" <<EOF
{
  "ok": $1,
  "finishedAt": "$(date -u +%FT%TZ)",
  "database": { "file": "$(json "${DB_FILE:-}")", "sizeBytes": ${DB_SIZE:-0} },
  "uploads": "$(json "${UPLOADS_RESULT:-not run}")",
  "offsite": "$(json "${OFFSITE_RESULT:-disabled}")",
  "error": "$(json "$2")"
}
EOF
  chmod 644 "$tmp"
  mv "$tmp" "$DIR/status.json"
}

# Records a failed run. Always returns 0: the caller decides what happens next.
fail() {
  log "FAILED: $1"
  rm -f "$DIR"/.*.tmp 2>/dev/null || true
  write_status false "$1"
}

dump_database() {
  stamp="$1"
  tmp="$DIR/.unishare-$stamp.sql.gz.tmp"
  # pg_dump compresses the plain dump itself: no pipe, so its exit code is the result.
  pg_dump --no-owner --format=plain --compress=6 --file="$tmp" || { fail "pg_dump failed"; return 1; }
  gzip -t "$tmp" || { fail "the dump is not a valid gzip file"; return 1; }
  DB_SIZE=$(wc -c < "$tmp" | tr -d ' ')
  [ "$DB_SIZE" -ge 2048 ] || { fail "the dump is only $DB_SIZE bytes"; return 1; }
  # A complete plain dump ends with this marker and contains the users table.
  zcat "$tmp" | tail -n 8 | grep -q "PostgreSQL database dump complete" || { fail "the dump is truncated"; return 1; }
  zcat "$tmp" | grep -q "^CREATE TABLE public.users " || { fail "the dump has no users table"; return 1; }
  # Readable by root only: the app container mounts this folder to list names and sizes, not contents.
  chmod 600 "$tmp"
  DB_FILE="unishare-$stamp.sql.gz"
  mv "$tmp" "$DIR/$DB_FILE"
  log "database dump $DB_FILE ($DB_SIZE bytes)"
}

archive_uploads() {
  stamp="$1"
  UPLOADS_FILE=""
  if [ ! -d "$UPLOADS" ] || [ -z "$(ls -A "$UPLOADS" 2>/dev/null)" ]; then
    UPLOADS_RESULT="nothing to archive"
    return 0
  fi
  # The archive lands on the same disk as the database: skip it rather than fill the disk.
  need_kb=$(du -sk "$UPLOADS" | cut -f1)
  free_kb=$(df -Pk "$DIR" | awk 'NR==2 {print $4}')
  if [ "$free_kb" -lt $((need_kb + 1048576)) ]; then
    UPLOADS_RESULT="skipped: not enough free disk space (${need_kb} KB needed, ${free_kb} KB free)"
    log "$UPLOADS_RESULT"
    return 0
  fi
  tmp="$DIR/.uploads-$stamp.tar.gz.tmp"
  if ! tar -czf "$tmp" -C "$UPLOADS" . 2>/dev/null; then
    # Files can change while tar reads them; the archive is still usable if it lists cleanly.
    log "tar reported changes while archiving"
  fi
  if ! tar -tzf "$tmp" >/dev/null 2>&1; then
    rm -f "$tmp"
    UPLOADS_RESULT="failed: the archive does not list"
    log "$UPLOADS_RESULT"
    return 0
  fi
  chmod 600 "$tmp"
  UPLOADS_FILE="uploads-$stamp.tar.gz"
  mv "$tmp" "$DIR/$UPLOADS_FILE"
  UPLOADS_RESULT="$UPLOADS_FILE ($(wc -c < "$DIR/$UPLOADS_FILE" | tr -d ' ') bytes)"
  log "uploads archive $UPLOADS_RESULT"
  # Keep the newest few: these are full copies.
  ls -1t "$DIR"/uploads-*.tar.gz 2>/dev/null | tail -n +$((UPLOADS_KEEP + 1)) | while read -r old; do rm -f "$old"; done
}

need_tool() {
  command -v "$1" >/dev/null 2>&1 && return 0
  apk add --no-cache "$1" >/dev/null 2>&1 || true
  command -v "$1" >/dev/null 2>&1
}

# Uploads one file to the bucket; encrypted first when BACKUP_PASSPHRASE is set.
offsite_copy() {
  file="$1"
  name="$(basename "$file")"
  source="$file"
  if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
    need_tool openssl || { echo "openssl is not available"; return 1; }
    source="$DIR/.$name.enc.tmp"
    openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$file" -out "$source" || return 1
    name="$name.enc"
  fi
  # Credentials go through stdin, not the command line.
  if printf 'user = "%s:%s"\n' "$S3_KEY" "$S3_SECRET" | curl -fsS -K - --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
    --retry 2 --max-time 1800 -T "$source" "${S3_ENDPOINT%/}/${BUCKET}/backups/${name}" >/dev/null; then
    result=0
  else
    result=1
  fi
  [ "$source" = "$file" ] || rm -f "$source"
  return $result
}

offsite() {
  if [ -z "$BUCKET" ] || [ -z "$S3_KEY" ] || [ -z "$S3_SECRET" ]; then
    OFFSITE_RESULT="disabled (set BACKUP_S3_BUCKET to copy backups off this VM)"
    return 0
  fi
  if ! need_tool curl; then
    OFFSITE_RESULT="failed: curl is not available in the backup container"
    log "$OFFSITE_RESULT"
    return 0
  fi
  sent=""
  for file in "$DIR/$DB_FILE" ${UPLOADS_FILE:+"$DIR/$UPLOADS_FILE"}; do
    if offsite_copy "$file"; then
      sent="$sent $(basename "$file")"
    else
      OFFSITE_RESULT="failed: could not upload $(basename "$file") to $BUCKET"
      log "$OFFSITE_RESULT"
      return 0
    fi
  done
  if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
    OFFSITE_RESULT="uploaded to $BUCKET, encrypted:$sent"
  else
    OFFSITE_RESULT="uploaded to $BUCKET WITHOUT encryption (set BACKUP_PASSPHRASE):$sent"
  fi
  log "$OFFSITE_RESULT"
}

run_once() {
  stamp="$(date -u +%F)"
  DB_FILE=""; DB_SIZE=0; UPLOADS_RESULT="not run"; OFFSITE_RESULT="disabled"; UPLOADS_FILE=""
  mkdir -p "$DIR"
  dump_database "$stamp" || return 1
  archive_uploads "$stamp"
  offsite
  find "$DIR" -name "unishare-*.sql.gz" -mtime +"$KEEP_DAYS" -delete
  rm -f "$DIR"/.*.tmp 2>/dev/null || true
  write_status true ""
}

if [ "${1:-}" = "once" ]; then
  run_once
  exit $?
fi

# One good dump per (UTC) day. Checked every hour, so a failed run is retried soon
# and a container restart does not redo or overwrite today's dump.
while true; do
  today="$DIR/unishare-$(date -u +%F).sql.gz"
  if [ ! -s "$today" ]; then
    run_once || true
  fi
  sleep 3600
done
