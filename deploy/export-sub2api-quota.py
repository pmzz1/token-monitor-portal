#!/usr/bin/env python3
"""Host timer for the public quota card. Set SUB2API_RANK_KEY_ID to a row
number to opt a single shared key into anonymous weekly usage reporting.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from datetime import datetime, timezone

DOCKER_BIN = "/usr/bin/docker"
PG_CONTAINER = "sub2api-postgres"
PG_USER = "sub2api"
PG_DB = "sub2api"
TMP_PATH = "/opt/token-monitor-hub/data/.sub2api-quota.json.tmp"
OUT_PATH = "/opt/token-monitor-hub/data/sub2api-quota.json"
OUT_UID = 1000
OUT_GID = 1000
OUT_MODE = 0o644
MAX_GROUPS = 100
MAX_UNCHANGED_AGE_SEC = 300

# Both totals use the same account windows and PostgreSQL snapshot. Raw network
# and session values stay inside the query. The local join handles are never
# included in the file mounted by the portal.
QUERY_SQL = """
WITH eligible AS (
  SELECT
    a.id,
    a.priority,
    CASE LOWER(TRIM(COALESCE(a.credentials->>'plan_type', '')))
      WHEN 'pro' THEN 'Pro 200'
      WHEN 'plus' THEN 'Plus'
      WHEN 'team' THEN 'Team'
      ELSE 'OpenAI'
    END AS label,
    CASE
      WHEN pg_input_is_valid(NULLIF(BTRIM(COALESCE(a.extra->>'codex_7d_used_percent', '')), ''), 'numeric')
        THEN NULLIF(BTRIM(a.extra->>'codex_7d_used_percent'), '')::numeric
      WHEN pg_input_is_valid(NULLIF(BTRIM(COALESCE(a.extra->>'codex_primary_used_percent', '')), ''), 'numeric')
        THEN NULLIF(BTRIM(a.extra->>'codex_primary_used_percent'), '')::numeric
      ELSE 0::numeric
    END AS raw_pct,
    GREATEST(
      60,
      COALESCE(
        NULLIF(
          CASE
            WHEN pg_input_is_valid(NULLIF(BTRIM(COALESCE(a.extra->>'codex_7d_window_minutes', '')), ''), 'integer')
              THEN NULLIF(BTRIM(a.extra->>'codex_7d_window_minutes'), '')::integer
            ELSE NULL
          END,
          0
        ),
        NULLIF(
          CASE
            WHEN pg_input_is_valid(NULLIF(BTRIM(COALESCE(a.extra->>'codex_primary_window_minutes', '')), ''), 'integer')
              THEN NULLIF(BTRIM(a.extra->>'codex_primary_window_minutes'), '')::integer
            ELSE NULL
          END,
          0
        ),
        10080
      )
    ) AS win_mins,
    CASE
      WHEN pg_input_is_valid(NULLIF(BTRIM(COALESCE(a.extra->>'codex_7d_reset_at', '')), ''), 'timestamptz')
        THEN NULLIF(BTRIM(a.extra->>'codex_7d_reset_at'), '')::timestamptz
      ELSE NULL::timestamptz
    END AS reset_at
  FROM accounts a
  WHERE a.deleted_at IS NULL
    AND a.status = 'active'
    AND a.schedulable = true
    AND (a.extra ? 'codex_7d_used_percent' OR a.extra ? 'codex_primary_used_percent')
),
windows AS NOT MATERIALIZED (
  SELECT
    e.id,
    e.priority,
    e.label,
    CASE
      WHEN e.reset_at IS NOT NULL AND e.reset_at <= now() THEN 0::numeric
      ELSE LEAST(100::numeric, GREATEST(0::numeric, e.raw_pct))
    END AS weekly_used_percent,
    CASE
      WHEN e.reset_at IS NOT NULL AND e.reset_at <= now() THEN e.reset_at
      WHEN e.reset_at IS NOT NULL AND e.reset_at > now() THEN e.reset_at - make_interval(mins => e.win_mins)
      ELSE now() - make_interval(mins => e.win_mins)
    END AS window_start
  FROM eligible e
),
scoped AS (
  SELECT u.id, u.account_id, u.api_key_id = :'rank_id'::bigint AS ranked,
         u.ip_address, u.session_id,
         COALESCE(u.input_tokens, 0)::bigint
         + COALESCE(u.output_tokens, 0)::bigint
         + COALESCE(u.cache_creation_tokens, 0)::bigint
         + COALESCE(u.cache_read_tokens, 0)::bigint AS tokens
  FROM windows w
  JOIN usage_logs u ON u.account_id = w.id
    AND u.created_at >= w.window_start
    AND u.created_at >= now() - interval '15 days'
),
usage_groups AS (
  SELECT account_id, ranked,
         CASE WHEN ranked THEN NULLIF(BTRIM(ip_address::text), '') END AS source,
         CASE WHEN ranked THEN NULLIF(BTRIM(session_id::text), '') END AS session_ref,
         MIN(id) AS first_seen, SUM(tokens) AS tokens
  FROM scoped
  GROUP BY 1, 2, 3, 4
),
links AS (
  SELECT CASE WHEN source IS NOT NULL THEN MIN(first_seen) OVER (PARTITION BY source) END AS src,
         CASE WHEN session_ref IS NOT NULL THEN MIN(first_seen) OVER (PARTITION BY session_ref) END AS ref,
         tokens
  FROM usage_groups WHERE ranked
),
items AS (
  SELECT
    w.id,
    w.priority,
    w.label,
    w.weekly_used_percent,
    COALESCE(SUM(u.tokens), 0)::text AS used_tokens
  FROM windows w
  LEFT JOIN usage_groups u ON u.account_id = w.id
  GROUP BY w.id, w.priority, w.label, w.weekly_used_percent
)
SELECT json_build_object(
  'items', COALESCE((
    SELECT json_agg(json_build_object(
      'label', label, 'usedTokens', used_tokens, 'weeklyUsedPercent', weekly_used_percent
    ) ORDER BY priority, id) FROM items
  ), '[]'::json),
  'links', COALESCE((
    SELECT json_agg(json_build_array(src, ref, tokens)) FROM links
  ), '[]'::json)
);
""".strip()


def normalize_percent(value: object) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"invalid weeklyUsedPercent type: {type(value).__name__}")
    clamped = max(0.0, min(100.0, float(value)))
    if clamped.is_integer():
        return int(clamped)
    return round(clamped, 4)


def build_ranking(links: list) -> list[dict[str, int | str]]:
    """Merge networks linked by a shared session, including transitive moves."""
    parent = {}
    sessions = {}

    def root(src):
        while parent[src] != src:
            parent[src] = parent[parent[src]]
            src = parent[src]
        return src

    for src, ref, _ in links:
        if src is None:
            continue
        parent.setdefault(src, src)
        if ref is not None:
            a, b = root(src), root(sessions.setdefault(ref, src))
            parent[max(a, b)] = min(a, b)

    # Order labels by first appearance in the current window, irrespective of
    # usage rank. Missing sources never form a bridge between unrelated groups.
    groups = sorted({root(src) for src in parent})
    labels = {src: i for i, src in enumerate(groups[:MAX_GROUPS], 1)}
    totals = {}
    for src, ref, tokens in links:
        if src is None:
            src = sessions.get(ref)
        group = labels.get(root(src), 0) if src is not None else 0
        totals[group] = totals.get(group, 0) + tokens
    return [
        {"group": group, "usedTokens": str(tokens)}
        for group, tokens in sorted(totals.items(), key=lambda item: (-item[1], item[0]))
        if tokens > 0
    ]


def fetch_quota(rank_id: int) -> dict:
    proc = subprocess.run(
        [
            DOCKER_BIN,
            "exec", "-i",
            "-e",
            "PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=10000",
            PG_CONTAINER,
            "psql",
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            PG_USER,
            "-d",
            PG_DB,
            "-At", "-v", f"rank_id={rank_id}",
        ],
        input=QUERY_SQL,
        check=True,
        capture_output=True,
        text=True,
        timeout=15,
    )
    raw = proc.stdout.strip()
    if not raw:
        raise ValueError("empty SQL output")
    parsed = json.loads(raw)

    sanitized: list[dict[str, object]] = []
    for entry in parsed["items"]:
        if not isinstance(entry, dict):
            raise ValueError("expected JSON object entry")
        label = entry.get("label")
        used_tokens = entry.get("usedTokens")
        weekly_pct = entry.get("weeklyUsedPercent")
        if not isinstance(label, str) or label not in {"Pro 200", "Plus", "Team", "OpenAI"}:
            raise ValueError("unexpected label value")
        if not isinstance(used_tokens, str) or not used_tokens.isdigit():
            raise ValueError("unexpected usedTokens value")
        sanitized.append(
            {
                "label": label,
                "usedTokens": used_tokens,
                "weeklyUsedPercent": normalize_percent(weekly_pct),
            }
        )
    payload = {"items": sanitized}
    if rank_id > 0:
        payload["ranking"] = build_ranking(parsed["links"])
    return payload


def canonical_effective_json(payload: dict[str, object]) -> str:
    effective = {k: v for k, v in payload.items() if k != "updatedAt"}
    return json.dumps(effective, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def should_write_output(
    payload: dict[str, object],
    out_path: str = OUT_PATH,
    *,
    now_ts: float | None = None,
    max_unchanged_age_sec: float = MAX_UNCHANGED_AGE_SEC,
) -> bool:
    if now_ts is None:
        now_ts = datetime.now(timezone.utc).timestamp()
    try:
        st = os.stat(out_path)
    except OSError:
        return True
    if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
        return True
    age_sec = now_ts - st.st_mtime
    if age_sec >= max_unchanged_age_sec or age_sec < -5.0:
        return True
    try:
        with open(out_path, "r", encoding="utf-8") as fh:
            existing = json.load(fh)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return True
    if not isinstance(existing, dict):
        return True
    updated_at = existing.get("updatedAt")
    if not isinstance(updated_at, str) or not updated_at.strip():
        return True
    return canonical_effective_json(existing) != canonical_effective_json(payload)


def write_atomic(payload: dict[str, object]) -> None:
    encoded = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    fd = os.open(TMP_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, OUT_MODE)
    try:
        os.write(fd, encoded)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(TMP_PATH, OUT_MODE)
    os.chown(TMP_PATH, OUT_UID, OUT_GID)
    os.replace(TMP_PATH, OUT_PATH)


def main() -> int:
    rank_id = int(os.environ.get("SUB2API_RANK_KEY_ID", "0"))
    quota = fetch_quota(rank_id)
    now = datetime.now(timezone.utc)
    payload = {
        "schemaVersion": 2,
        "updatedAt": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        **quota,
    }
    if should_write_output(payload, OUT_PATH, now_ts=now.timestamp()):
        write_atomic(payload)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"export-sub2api-quota error: {type(exc).__name__}", file=sys.stderr)
        raise SystemExit(1)
