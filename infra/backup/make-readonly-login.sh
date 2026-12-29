#!/usr/bin/env bash
# The backup's read-only database login. No administrator password is needed on any box, and the login's own
# password is generated on the box, written only into shared.env and never shown: the database is given just its
# SCRAM verifier (the one-way form it would store anyway).
#
#   make-readonly-login.sh prepare <pooler-host> <project-ref> [port]
#       writes BACKUP_DATABASE_URL into shared.env and prints the SQL an administrator runs once (Supabase SQL
#       editor or connector). Running it again re-keys the login.
#   make-readonly-login.sh check
#       connects with the saved setting and says whether the login works and can only read.
set -euo pipefail
umask 077
shared="${SHARED_ENV_PATH:-/opt/stillafloat/shared.env}"
psql=/usr/lib/postgresql/17/bin/psql

case "${1:-}" in
  prepare)
    host="${2:?pooler host}"; project="${3:?project ref}"; port="${4:-5432}"
    [[ "$host" =~ ^[a-z0-9.-]+$ && "$project" =~ ^[a-z0-9]+$ && "$port" =~ ^[0-9]+$ ]] || { echo "that does not look like a pooler host, project ref and port" >&2; exit 1; }
    new=$(openssl rand -hex 24)
    verifier=$(NEW="$new" python3 - <<'PY'
import base64, hashlib, hmac, os
salt = os.urandom(16)
salted = hashlib.pbkdf2_hmac("sha256", os.environ["NEW"].encode(), salt, 4096)
key = lambda label: hmac.new(salted, label, hashlib.sha256).digest()
b64 = lambda b: base64.b64encode(b).decode()
print(f"SCRAM-SHA-256$4096:{b64(salt)}${b64(hashlib.sha256(key(b'Client Key')).digest())}:{b64(key(b'Server Key'))}")
PY
)
    touch "$shared"
    cp -p "$shared" "$shared.bak-$(date -u +%Y%m%d%H%M%S)-backup"
    # Supabase's pooler names a login "<role>.<project>"
    { grep -v '^BACKUP_DATABASE_URL=' "$shared" || true; echo "BACKUP_DATABASE_URL=postgresql://saf_backup.$project:$new@$host:$port/postgres"; } > "$shared.tmp"
    mv "$shared.tmp" "$shared"
    chmod 600 "$shared"
    cat <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'saf_backup') THEN CREATE ROLE saf_backup LOGIN BYPASSRLS; END IF;
END \$\$;
ALTER ROLE saf_backup WITH LOGIN BYPASSRLS PASSWORD '$verifier';
ALTER ROLE saf_backup SET default_transaction_read_only = on;
GRANT pg_read_all_data TO saf_backup;
SQL
    ;;
  check)
    [ -x "$psql" ] || { echo "install the Postgres tools first (infra/backup/install-pg.sh)"; exit 1; }
    url=$(grep '^BACKUP_DATABASE_URL=' "$shared" | tail -1 | cut -d= -f2-) || true
    [ -n "$url" ] || { echo "no BACKUP_DATABASE_URL in shared.env"; exit 1; }
    # split into the variables psql reads, so the password is never on a command line
    eval "$(URL="$url" python3 - <<'PY'
import os, shlex
from urllib.parse import urlsplit
u = urlsplit(os.environ["URL"])
for k, v in {"PGHOST": u.hostname, "PGPORT": str(u.port), "PGUSER": u.username, "PGPASSWORD": u.password,
             "PGDATABASE": u.path.lstrip("/"), "PGSSLMODE": "require"}.items():
    print(f"export {k}={shlex.quote(v)}")
PY
)"
    "$psql" -X -q -A -t -v ON_ERROR_STOP=1 -c "select 'login works; read-only: ' || current_setting('default_transaction_read_only') || '; public tables: ' || (select count(*) from pg_tables where schemaname='public') || '; sign-in records readable: ' || (select count(*) >= 0 from auth.users)::text"
    ;;
  *)
    sed -n 2,11p "$0"; exit 2
    ;;
esac
