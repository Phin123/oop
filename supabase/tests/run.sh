#!/usr/bin/env bash
# Runs the schema tests on a throwaway PostgreSQL cluster.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
if [ -z "${TEST_DATABASE_HOST:-}" ]; then exec "$here/with-db.sh" "$here/run.sh"; fi
out=$("$PG_BIN_DIR/psql" -h "$TEST_DATABASE_HOST" -U postgres -d oop -qXAt -v ON_ERROR_STOP=1 \
  -f "$here/schema_test.sql" 2>&1) || { echo "$out" | grep -E 'ERROR|ok -'; exit 1; }
echo "$out" | sed -n 's/^.*NOTICE:  //p'
echo "$(echo "$out" | grep -c 'ok - ') checks passed on $("$PG_BIN_DIR/postgres" --version)"
