# Token Monitor Portal

Multi-tenant invite key gateway, privacy-first minimal usage store, and public usage leaderboard portal for [Token Monitor](https://github.com/pmzz1/token-monitor).

## Features

- **Zero-risk Owner Hub passthrough**: Sits in front of an existing single-tenant `token-monitor-hub` container without modifying its storage or protocol; the owner keeps their original Hub secret while the portal admin panel uses an independent password.
- **2-field invite key issuance**: Friends enter only a display nickname and an admin-issued invite code to receive a one-time `tm_u_...` Bearer key and join the leaderboard (visibility toggleable anytime).
- **Default minimal privacy mode (`sync_mode = 'minimal'`)**:
  - Backed by a closed-schema `MinimalTenantStore` (does not route through full Hub).
  - Stores only canonicalized model names (capped at 32 entries including `Other`), exact wire-decimal `BigInt` token counts and micro-USD (`10^-6 USD`) costs, daily summary buckets (up to 370 days), and receipt timestamps.
  - Device IDs are one-way HMAC-anonymized (`dev_<16hex>`) with no reverse map. Conversation titles/content, sessions, project names, limits/emails/balances, hostnames, OS metadata, and sync settings are dropped before persistence.
  - Desktop read endpoints return empty remote device views so local token totals are never double-counted.
- **Opt-in multi-device full sync (`sync_mode = 'full'`)**:
  - Disabled by default at registration; users can opt in when registering or later in settings.
  - Runs isolated vendored Hub instances with `syncSessionTitles: false`, exact `8,388,608`-byte UTF-8 pre-commit quota enforcement, bounded LRU concurrency, and crash-safe durable `downgrade_pending` / `upgrade_pending` state transitions.
- **Safe custom avatars**:
  - Client-side `160x160` square PNG cropping paired with a pure-Node `worker_threads` W3C PNG parser, unfilter, and canonical 8-bit RGBA re-encoder that strips `eXIf`/`tEXt` and all ancillary chunks (`<= 160x160`, `<= 256 KiB`).
  - Visibility-gated public serving (`/portal/avatars/:id.png`) with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Clean pop-punk zine frontend**:
  - Light/dark theme, strict `>= 14px` global typography floor, zero external font CDNs (`style-src 'self'; font-src 'self'`), zero `innerHTML`, pure `BigInt` display formatting, and real-time SSE updates.
- **Operational hardening**:
  - Built for Node.js 22+ (`node:sqlite` WAL mode), `read_only: true` Docker rootfs, non-root `USER 1000:1000`, `flock -n` single-coordinator lock, closed-schema request logging, and single-flight consistent backups via loopback `127.0.0.1:17322/internal/backup/run` (`backupPublishGate` + monotonic `policy_backup_rev`).

## Requirements

- Node.js `>= 22.22.0` (uses built-in `node:sqlite` and `JSON.parse` reviver `context.source`)
- Docker / Docker Compose (for containerized deployment)

## Quick Start (Local Development)

```bash
npm ci
npm test
```

To run locally against a test Hub:

```bash
cp .env.example .env
# Edit .env with local paths and secrets
npm start
```

## Docker Deployment

1. Prepare host directories with strict permissions (matching container UID `1000:1000`):

```bash
sudo install -d -m 0700 -o 1000 -g 1000 ./portal-data
sudo install -d -m 0700 -o 1000 -g 1000 ./secrets
# Write ./secrets/owner_hub_secret and ./secrets/portal_admin_password
sudo chown 1000:1000 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0400 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0500 ./secrets
```

2. Build and deploy using `docker-compose.example.yml` as a template, and place behind a reverse proxy (Nginx / Cloudflare) that:
   - Restricts public access to `/portal/api/ready` (`return 404;`)
   - Disables request/response buffering (`proxy_buffering off; proxy_request_buffering off;`) for SSE and bounded body streaming
   - Passes validated client IP in `X-Real-IP` over a trusted internal bridge listed in `TRUSTED_INGRESS_CIDRS`
   - Bypasses CDN caching on `/portal/*` and `/api/*`

3. Trigger consistent backups from cron via loopback inside the container:

```bash
docker compose exec -T token-monitor-portal node /app/scripts/trigger-backup.js </dev/null
```

## Testing

The automated suite in `tests/portal.test.js` covers 9 integration and security suites (exact wire-decimal `BigInt` precision, invite race conditions, minimal privacy disk canary, capacity fixtures and post-unlink crash recovery, backup ABA detection and fail-closed restore reconciliation, W3C PNG filter/chunk canonicalization, avatar stale-auth conditional commit, exact 8 MiB full-mode quota, and frontend CSP / `>= 14px` typography floor):

```bash
npm test
```

## License

MIT — see [LICENSE](./LICENSE).
