#!/usr/bin/env bash
# Starts a throwaway PostgreSQL (15+) cluster with the migrations applied, then runs the given
# command with TEST_DATABASE_HOST (socket directory) set. Database "oop" is migrated.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
bin=${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}
work=$(mktemp -d)
as() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
if [ "$(id -u)" = 0 ]; then chown postgres "$work"; fi
trap 'as "$bin/pg_ctl" -D "$work/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
(
  cd "$work"
  as "$bin/initdb" -D "$work/db" -U postgres -A trust >/dev/null
  as "$bin/pg_ctl" -D "$work/db" -w -l "$work/log" \
    -o "-k $work -c listen_addresses='' -c fsync=off -c max_connections=200" start >/dev/null
  as "$bin/createdb" -h "$work" -U postgres oop
  for f in "$here/shim.sql" "$here"/../migrations/*.sql; do
    as "$bin/psql" -h "$work" -U postgres -d oop -qX -v ON_ERROR_STOP=1 -c 'set client_min_messages = warning' -f - < "$f"
  done
)
chmod 755 "$work"
export TEST_DATABASE_HOST=$work PG_BIN_DIR=$bin
"$@"
