#!/usr/bin/env bash
# Install PostgreSQL 17 tools from PostgreSQL's own signed package source (Supabase runs Postgres 17, and an
# older pg_dump refuses to copy it). Free. Safe to run on every deploy: it does nothing once installed.
#   install-pg.sh [package]     default: postgresql-client-17 (the copy tools only, no database server)
set -euo pipefail
pkg="${1:-postgresql-client-17}"
dpkg -s "$pkg" >/dev/null 2>&1 && exit 0
export DEBIAN_FRONTEND=noninteractive
list=/etc/apt/sources.list.d/pgdg.list
if [ ! -f "$list" ] && [ ! -f /etc/apt/sources.list.d/pgdg.sources ]; then
  . /etc/os-release
  install -d -m 755 /usr/share/postgresql-common/pgdg
  curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > "$list"
fi
apt-get update -q >/dev/null
apt-get install -y -q "$pkg" >/dev/null
echo "installed $pkg"
