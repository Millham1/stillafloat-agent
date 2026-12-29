#!/usr/bin/env bash
# Create (or re-key) the backup's read-only database login and put its connection string in the box's shared.env.
#
# Reads ONE line on stdin: an administrator connection string (postgresql://postgres.<ref>:<password>@<pooler>:5432/postgres).
# It is used once and never written anywhere. The new login's password is generated here, on the box, and is never
# shown: it exists only inside shared.env. Run on the box itself:  make-readonly-login.sh < (the string)
set -euo pipefail
umask 077
shared="${SHARED_ENV_PATH:-/opt/stillafloat/shared.env}"
psql=/usr/lib/postgresql/17/bin/psql
[ -x "$psql" ] || { echo "install the Postgres tools first (infra/backup/install-pg.sh)"; exit 1; }
IFS= read -r admin
[ -n "$admin" ] || { echo "nothing was given"; exit 1; }

# split the address into the variables psql reads, so no password is ever on a command line
eval "$(ADMIN_URL="$admin" python3 - <<'PY'
import os, shlex
from urllib.parse import urlsplit, unquote
u = urlsplit(os.environ["ADMIN_URL"])
if u.scheme not in ("postgres", "postgresql") or not (u.hostname and u.username and u.password):
    raise SystemExit("echo 'that is not a complete postgres:// connection string' >&2; exit 1")
for k, v in {"PGHOST": u.hostname, "PGPORT": str(u.port or 5432), "PGUSER": unquote(u.username),
             "PGPASSWORD": unquote(u.password), "PGDATABASE": u.path.lstrip("/") or "postgres", "PGSSLMODE": "require"}.items():
    print(f"export {k}={shlex.quote(v)}")
PY
)"

new=$(openssl rand -hex 24)
# The database is given only the password's SCRAM verifier (what it would store anyway), never the password,
# so the password cannot turn up in a statement log.
verifier=$(NEW="$new" python3 - <<'PY'
import base64, hashlib, hmac, os
salt = os.urandom(16)
salted = hashlib.pbkdf2_hmac("sha256", os.environ["NEW"].encode(), salt, 4096)
key = lambda label: hmac.new(salted, label, hashlib.sha256).digest()
b64 = lambda b: base64.b64encode(b).decode()
print(f"SCRAM-SHA-256$4096:{b64(salt)}${b64(hashlib.sha256(key(b'Client Key')).digest())}:{b64(key(b'Server Key'))}")
PY
)
# fed on stdin, not as an argument, so it is not visible in the process list
"$psql" -X -q -v ON_ERROR_STOP=1 >/dev/null <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'saf_backup') THEN CREATE ROLE saf_backup LOGIN BYPASSRLS; END IF;
END \$\$;
ALTER ROLE saf_backup WITH LOGIN BYPASSRLS PASSWORD '$verifier';
ALTER ROLE saf_backup SET default_transaction_read_only = on;
GRANT pg_read_all_data TO saf_backup;
SQL

# Supabase's pooler names a login "<role>.<project>"
project="${PGUSER#*.}"
login=saf_backup; [ "$project" != "$PGUSER" ] && login="saf_backup.$project"
url="postgresql://$login:$new@$PGHOST:$PGPORT/$PGDATABASE"

# the pooler can take a few seconds to learn a new login
ok=""
for _ in 1 2 3 4 5 6; do
  if PGUSER="$login" PGPASSWORD="$new" "$psql" -X -q -A -t -c 'select 1' >/dev/null 2>&1; then ok=1; break; fi
  sleep 10
done
[ -n "$ok" ] || { echo "the new login was created but cannot connect; shared.env was not changed"; exit 1; }

touch "$shared"
cp -p "$shared" "$shared.bak-$(date -u +%Y%m%d%H%M%S)-backup"
{ grep -v '^BACKUP_DATABASE_URL=' "$shared" || true; echo "BACKUP_DATABASE_URL=$url"; } > "$shared.tmp"
mv "$shared.tmp" "$shared"
chmod 600 "$shared"
echo "read-only backup login is in place and connects (setting length ${#url})"
