#!/usr/bin/env bash
# Encrypted Postgres backup (used by .github/workflows/db-backup.yml; restore steps in docs/BACKUP.md).
#
#   SUPABASE_DB_URL     connection string (Supabase "Session pooler" URI). Never printed.
#   BACKUP_PASSPHRASE   gpg symmetric passphrase (at least 20 characters). Never printed.
#   OUT_DIR             where the encrypted file goes (default ./backup).
#   PG_BIN              directory of the pg_dump/pg_restore to use (default: from PATH). Its major version must be
#                       at least the server's.
#   EXPECTED_TABLES     space-separated tables that must be in the dump (default: the app's core tables).
#   NONEMPTY_TABLES     tables that must have at least one row (default: schema_migrations publishers).
#
# Dumps the public schema (all app tables, including schema_migrations) in pg_dump's compressed custom format,
# without owners or grants, so it restores into a fresh Supabase project. Then encrypts it with gpg (AES256),
# checks that it decrypts and lists, and deletes the plaintext. Exits non-zero on any failure, including an empty dump.
set -euo pipefail
umask 077

fail() { echo "::error::db-backup: $*" >&2; exit 1; }

[ -n "${SUPABASE_DB_URL:-}" ] || fail "SUPABASE_DB_URL is not set (add it as a repository secret)."
[ -n "${BACKUP_PASSPHRASE:-}" ] || fail "BACKUP_PASSPHRASE is not set (add it as a repository secret)."
[ "${#BACKUP_PASSPHRASE}" -ge 20 ] || fail "BACKUP_PASSPHRASE is too short (use at least 20 random characters)."

bin() { if [ -n "${PG_BIN:-}" ]; then echo "$PG_BIN/$1"; else command -v "$1"; fi; }
PG_DUMP=$(bin pg_dump) || fail "pg_dump not found."
PG_RESTORE=$(bin pg_restore) || fail "pg_restore not found."
command -v gpg >/dev/null || fail "gpg not found."

OUT_DIR=${OUT_DIR:-backup}
EXPECTED_TABLES=${EXPECTED_TABLES:-"schema_migrations publishers reports report_recommendations"}
NONEMPTY_TABLES=${NONEMPTY_TABLES:-"schema_migrations publishers"}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME="publishing-widget-db-$STAMP.dump"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT_DIR"

echo "db-backup: $("$PG_DUMP" --version)"
echo "db-backup: dumping schema public..."
# The connection string goes to libpq only; it is never echoed (no set -x).
if ! "$PG_DUMP" --dbname="$SUPABASE_DB_URL" --format=custom --compress=9 --schema=public --no-owner --no-privileges \
  --file="$WORK/$NAME" 2>"$WORK/pg_dump.err"; then
  # libpq errors name host and user, never the password; the workflow also masks every part of the URL.
  cat "$WORK/pg_dump.err" >&2
  fail "pg_dump failed."
fi
[ -s "$WORK/$NAME" ] || fail "pg_dump produced an empty file."

# The dump must list, contain table data, and include the app's core tables.
"$PG_RESTORE" --list "$WORK/$NAME" >"$WORK/toc.txt" || fail "pg_restore cannot read the dump."
tables=$(grep -c ' TABLE public ' "$WORK/toc.txt" || true)
data=$(grep -c ' TABLE DATA public ' "$WORK/toc.txt" || true)
[ "$tables" -gt 0 ] && [ "$data" -gt 0 ] || fail "the dump has no tables or no table data (tables=$tables, data=$data)."
for table in $EXPECTED_TABLES; do
  grep -Eq " TABLE DATA public $table( |\$)" "$WORK/toc.txt" || fail "table $table is missing from the dump."
done
# Rows, counted in the dump itself (an empty table still has a TABLE DATA entry): COPY lines up to "\.".
count_rows() { "$PG_RESTORE" --data-only "$@" --file=- "$WORK/$NAME" | awk '/^COPY /{c=1;next} /^\\\.$/{c=0;next} c{n++} END{print n+0}'; }
for table in $NONEMPTY_TABLES; do
  rows=$(count_rows --table="$table") || fail "could not read rows of $table from the dump."
  [ "$rows" -gt 0 ] || fail "table $table is empty in the dump: refusing to treat this as a good backup."
done
total_rows=$(count_rows) || fail "could not count rows in the dump."
[ "$total_rows" -gt 0 ] || fail "the dump contains no rows at all."
size=$(wc -c <"$WORK/$NAME")
echo "db-backup: dump ok: $tables tables, $total_rows rows, $size bytes."

# Encrypt (AES256, strong key derivation). The passphrase reaches gpg on a file descriptor, never argv or a file.
gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 \
  --s2k-mode 3 --s2k-digest-algo SHA512 --s2k-count 65011712 --compress-algo none \
  --output "$OUT_DIR/$NAME.gpg" "$WORK/$NAME" 3< <(printf '%s' "$BACKUP_PASSPHRASE") || fail "gpg encryption failed."
[ -s "$OUT_DIR/$NAME.gpg" ] || fail "the encrypted file is empty."

# Round trip: the encrypted file must decrypt to a readable dump.
gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 --decrypt "$OUT_DIR/$NAME.gpg" 3< <(printf '%s' "$BACKUP_PASSPHRASE") \
  | "$PG_RESTORE" --list >/dev/null || fail "the encrypted file does not decrypt to a readable dump."

rm -f "$WORK/$NAME"
(cd "$OUT_DIR" && sha256sum "$NAME.gpg" >"$NAME.gpg.sha256")
echo "db-backup: wrote $OUT_DIR/$NAME.gpg ($(wc -c <"$OUT_DIR/$NAME.gpg") bytes) and its .sha256."
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "stamp=$STAMP" >>"$GITHUB_OUTPUT"; fi
