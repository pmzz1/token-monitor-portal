#!/usr/bin/env bash
set -euo pipefail

# Host-side deployment & rollback compatibility gate for token-monitor-portal.
# Ensures no older portal image can start against a newer registry.db schema/privacy version.

COMPOSE_FILE="${COMPOSE_FILE:-/opt/token-monitor-hub/docker-compose.yml}"
DB_PATH="${DB_PATH:-/opt/token-monitor-hub/portal-data/registry.db}"
TARGET_IMAGE="${1:-local/token-monitor-portal:v1}"
APP_SCHEMA_VERSION="${APP_SCHEMA_VERSION:-2}"

if [[ -f "${DB_PATH}" ]]; then
  MIN_COMPAT=$(python3 - "${DB_PATH}" <<'PY'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
try:
    cur = db.execute("SELECT value FROM meta WHERE key = 'min_compatible_schema_version'")
    row = cur.fetchone()
    print(int(row[0]) if row else 0)
except sqlite3.OperationalError:
    print(0)
finally:
    db.close()
PY
)
  if (( APP_SCHEMA_VERSION < MIN_COMPAT )); then
    echo "ERROR: Refusing to launch ${TARGET_IMAGE} (schema ${APP_SCHEMA_VERSION}) against ${DB_PATH} requiring >= ${MIN_COMPAT}." >&2
    echo "Use a compatible portal image or execute the verified Owner-only emergency rollback." >&2
    exit 1
  fi
fi

PORTAL_IMAGE="${TARGET_IMAGE}" docker compose -f "${COMPOSE_FILE}" up -d --no-deps token-monitor-portal
echo "Deployed ${TARGET_IMAGE} (schema ${APP_SCHEMA_VERSION} >= DB requirement)."
