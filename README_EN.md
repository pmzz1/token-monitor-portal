<div align="center">
  <img src="./assets/banner.svg" alt="token-monitor-portal banner" width="100%" />

  <p>
    <a href="./README.md">简体中文</a> | <strong>English</strong>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Runtime-Node.js_%3E%3D_22.22.0-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.22.0" />
    <img src="https://img.shields.io/badge/Database-node%3Asqlite_(WAL)-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="node:sqlite WAL" />
    <img src="https://img.shields.io/badge/Vendored_Hub-v0.109.0-ff4d9d?style=flat-square" alt="Vendored Hub v0.109.0" />
    <img src="https://img.shields.io/badge/Container-Read--Only_Rootfs_(UID_1000)-475569?style=flat-square&logo=docker&logoColor=white" alt="Read-Only Rootfs" />
    <img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="License: MIT" />
  </p>
</div>

---

## Overview

`token-monitor-portal` is a **multi-tenant invite-key gateway, privacy-first minimal usage store, and real-time AI token usage leaderboard portal** built for [Token Monitor](https://github.com/pmzz1/token-monitor).

Designed as a zero-intrusion front-door gateway in front of an existing single-tenant `token-monitor-hub` deployment, it allows the server owner to keep their upstream Hub storage, protocol, and secret completely untouched while issuing invite codes for friends to self-provision `tm_u_...` Bearer keys and compete on a live token leaderboard—backed by strict schema-level privacy isolation.

---

## Key Features

- **Zero-Intrusion Owner Hub Passthrough**: Requests authenticated with the owner's original Hub secret are header-sanitized, verified in constant time, and forwarded straight to `OWNER_HUB_URL`. The portal admin console uses a separate password protected by exact `PUBLIC_ORIGIN` checks, `__Host-tm_admin` (`HttpOnly; SameSite=Strict`) cookies, and `X-CSRF-Token` validation.
- **Two-Field Self-Service Invite Issuance**: Invited members enter only a display nickname and an admin-issued invite code (supporting custom public codes, max-use limits, and expiration timestamps) to receive a one-time `tm_u_...` Bearer key. Members can rotate their key at any time (immediately terminating any active private SSE streams bound to the old key hash) and toggle public leaderboard visibility on demand.
- **Privacy-First Minimal Mode by Default (`sync_mode = 'minimal'`)**:
  - Backed by a closed-schema `MinimalTenantStore` (`1 MiB` hard per-tenant cap with deterministic compaction that trims daily buckets older than 30 days while preserving exact today, monthly, and all-time totals).
  - Persists only canonicalized model names (capped at 32 entries, folding the long tail into `Other`), exact wire-decimal `BigInt` token totals and micro-USD (`10^-6 USD`) costs parsed via Node.js 22.22+ `JSON.parse` reviver `context.source`, up to 370 daily summary buckets, and receipt timestamps.
  - One-way HMAC-SHA256 anonymizes device IDs (`dev_<16hex>`) with no reverse lookup table. Conversation titles/content, session lists, project paths, quota emails/balances, hostnames, and OS metadata are dropped prior to persistence. Desktop read endpoints return empty remote device views so local client totals are never double-counted.
- **Consent-Driven Multi-Device Full Sync (`sync_mode = 'full'`)**:
  - Disabled at registration by default; members must explicitly opt in against a versioned consent notice (**consent symmetry rule**: administrators cannot unilaterally enable full collection for any user—attempting to do so returns `403 member_consent_required`—though either party can downgrade back to `minimal` with automatic data scrubbing).
  - Managed by `FullTenantManager` over isolated vendored Hub instances (upstream `v0.109.0`, forced `syncSessionTitles: false`) with exact `8,388,608`-byte (`8 MiB`) pre-commit UTF-8 quota enforcement, bounded LRU idle eviction, crash-safe `downgrade_pending` / `upgrade_pending` transitions, and tombstone-first tenant deletion.
- **Worker-Isolated W3C PNG Avatar Re-Encoder**: Pairs client-side `160x160` square cropping with a pure-Node `worker_threads` W3C PNG parser, unfilter, and canonical 8-bit RGBA re-encoder that strips `eXIf`, `tEXt`, and all ancillary chunks (`<= 160x160`, `<= 256 KiB`). Public delivery at `/portal/avatars/:id.png` is gated by leaderboard visibility and served with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`.
- **Live Trend Leaderboard & Hardened Container Runtime**:
  - Zero external font CDNs (`style-src 'self'; font-src 'self'`), zero `innerHTML`, pure `BigInt` display formatting, and real-time SSE updates—featuring 14-day / 12-week / 12-month stacked AI-brand trend charts with clickable `K/M/B` bar details plus `7d / 14d / 30d` member trend switchers and 30-day model summaries.
  - Dual-listener isolation (public `:17321` vs loopback-only internal `:17322`), `flock -n` single-instance locking, `read_only: true` Docker rootfs, non-root `USER 1000:1000`, `cap_drop: [ALL]`, closed-label JSON request logging, and single-flight atomic backups via monotonic `policy_backup_rev` verification.

---

## System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Browsers"]
        OwnerCLI["Owner Token Monitor Client (Original Hub Secret)"]
        MinCLI["Member Client - Minimal Mode (tm_u_... Bearer Key)"]
        FullCLI["Member Client - Full-Sync Mode (tm_u_... Bearer Key)"]
        Viewer["Web Browser (Leaderboard / Member Drawer / Admin UI)"]
    end

    subgraph Ingress["Reverse Proxy & Trusted Bridge"]
        Proxy["Nginx / Cloudflare Proxy (Unbuffered SSE, Blocks /portal/api/ready)"]
    end

    subgraph Portal["token-monitor-portal Container (Node.js >= 22.22, UID 1000:1000)"]
        PubSrv["Public HTTP Listener (0.0.0.0:17321)"]
        Gateway["Multi-Tenant Auth & Header-Sanitizing Gateway (src/gateway.js)"]
        PortalAPI["Portal REST API & SSE Snapshot Engine (src/server.js + src/snapshotEngine.js)"]
        AvatarPool["W3C PNG Re-Encoder Worker Pool (src/avatar.js + avatarWorker.js)"]
        MinStore["Closed-Schema Minimal Store (src/minimalStore.js, <= 1 MiB, HMAC dev_*)"]
        FullPool["Isolated Vendored Hub LRU Pool (src/tenantManager.js + v0.109.0, <= 8 MiB)"]
        RegDB[("SQLite WAL Registry (portal-data/registry.db)")]
        IntSrv["Internal Loopback Listener (127.0.0.1:17322 - /portal/api/ready & /internal/backup/run)"]
        Backup["Single-Flight Backup Coordinator (src/backupCoordinator.js)"]
    end

    subgraph Upstream["Existing Owner Infrastructure"]
        OwnerHub["Upstream Single-Tenant token-monitor-hub (:17321)"]
    end

    OwnerCLI --> Proxy
    MinCLI --> Proxy
    FullCLI --> Proxy
    Viewer --> Proxy
    Proxy -->|"X-Real-IP over TRUSTED_INGRESS_CIDRS"| PubSrv

    PubSrv -->|"/api/*"| Gateway
    PubSrv -->|"/portal/*"| PortalAPI
    PortalAPI --> AvatarPool
    PortalAPI <--> RegDB

    Gateway -->|"Owner Passthrough"| OwnerHub
    Gateway -->|"sync_mode = minimal"| MinStore
    Gateway -->|"sync_mode = full"| FullPool

    MinStore --> PortalAPI
    FullPool --> PortalAPI
    OwnerHub -->|"Periodic Sanitized Polling"| PortalAPI

    IntSrv --> Backup
    Backup -->|"Verify policy_backup_rev & Zero Pending Transitions"| RegDB
    Backup -->|"Atomic Snapshot"| MinStore
    Backup -->|"Flush & Snapshot"| FullPool
```

---

## Directory Structure

```text
token-monitor-portal/
├── public/                          # Zero-CDN frontend SPA (strict CSP, zero innerHTML, BigInt UI)
│   ├── index.html                   # Leaderboard, invite registration, member drawer & admin console
│   ├── style.css                    # Light/dark theme stylesheet (>= 14px typography floor, 1.25x desktop scale)
│   ├── app.js                       # SSE live client, AI-brand stacked charts, 160x160 cropper & state logic
│   └── favicon.{svg,png,ico}        # Twin-cubes site icons
├── src/                             # Core Node.js >= 22.22 server modules (single runtime dep: dotenv)
│   ├── server.js                    # Dual HTTP listeners, static CSP, member/admin routes & graceful shutdown
│   ├── config.js                    # File/env secret loader & IPv4/IPv6 BigInt CIDR matcher
│   ├── instanceLock.js              # Exclusive data-directory instance lock
│   ├── db.js                        # node:sqlite WAL registry, atomic invites, tombstones & policy_backup_rev
│   ├── gateway.js                   # Raw header validation, query-cred blocker & 3-way tenant routing gateway
│   ├── minimalStore.js              # Closed-schema minimal store, HMAC device IDs, 1 MiB compaction & transitions
│   ├── tenantManager.js             # Isolated Full-mode Hub LRU pool, 8 MiB quota & idle eviction
│   ├── sanitizer.js                 # Nickname validation, model folding (<= 32) & timestamp fallback sanitizer
│   ├── wireNumbers.js               # Exact 20-digit wire-decimal BigInt & micro-USD parser via context.source
│   ├── snapshotEngine.js            # Sanitized multi-tenant leaderboard aggregator & bounded public SSE hub
│   ├── avatar.js                    # Worker permit gate, visibility map & generation-checked avatar commits
│   ├── avatarWorker.js              # worker_threads W3C PNG parser, unfilter & metadata-free RGBA encoder
│   ├── backupCoordinator.js         # Single-flight atomic backup engine with ABA detection & 7-day pruning
│   ├── rateLimit.js                 # Bounded sliding-window rate limiter
│   └── fsUtil.js                    # Atomic file replacement & directory fsync utilities
├── vendored/                        # Standalone Hub modules adapted from upstream token-monitor v0.109.0
├── scripts/
│   ├── deploy-portal.sh             # Host deployment gate checking min_compatible_schema_version before rollout
│   └── trigger-backup.js            # Loopback CLI client posting to 127.0.0.1:17322/internal/backup/run
├── tests/
│   └── portal.test.js               # 9 integration & security test suites (node --test)
├── .env.example                     # Environment variable template
├── Dockerfile                       # Digest-pinned node:22-alpine build running as UID 1000:1000 under flock
└── docker-compose.example.yml       # Hardened Compose template (read_only rootfs, cap_drop ALL, dual networks)
```

---

## API Surface Overview

| Listener | Endpoint Pattern | Authentication | Description |
| --- | --- | --- | --- |
| Public `:17321` | `/api/health`, `/api/ingest*`, `/api/stats*`, `/api/devices*`, `/api/history`, `/api/fixed-ranges`, `/api/sync/*`, `/api/subscriptions`, `/api/v2/subscriptions` | `Authorization: Bearer <KEY>` or `X-Token-Monitor-Secret` (query-string creds rejected with `400`) | Token Monitor client-compatible gateway routing transparently to Owner Hub, `MinimalTenantStore`, or `FullTenantManager` |
| Public `:17321` | `GET /portal/api/health` | Public | Liveness check (`/portal/api/ready` always returns `404` on the public listener) |
| Public `:17321` | `GET /portal/api/leaderboard` & `GET /portal/api/leaderboard/stream` | Public | Latest sanitized leaderboard snapshot and live SSE delta stream |
| Public `:17321` | `POST /portal/api/register` | Public + IP Rate Limit + Invite Code | Redeems an invite code for a nickname and returns a one-time `tm_u_...` Bearer key |
| Public `:17321` | `GET/PATCH /portal/api/me`, `POST /portal/api/me/rotate-key`, `GET/PUT/DELETE /portal/api/me/avatar` | `Authorization: Bearer tm_u_...` | Member profile updates, visibility toggle, `minimal`/`full` sync mode transitions, key rotation, and avatar management |
| Public `:17321` | `GET /portal/avatars/:id.png` | Public (Visibility-Gated) | Serves canonical metadata-stripped `160x160` PNG avatars under sandboxed CSP |
| Public `:17321` | `/portal/api/admin/{login,me,logout,invites*,users*,owner*,metrics}` | `__Host-tm_admin` Cookie + `X-CSRF-Token` + Exact `Origin` | Admin console for invites, user status/quotas/downgrades, owner profile, and runtime metrics (RSS, P99 event-loop lag) |
| Loopback `:17322` | `GET /portal/api/ready` | Loopback `127.0.0.1` Only | Container `HEALTHCHECK` readiness probe |
| Loopback `:17322` | `POST /internal/backup/run` | Loopback `127.0.0.1` Only | Triggers single-flight consistent backup via `BackupCoordinator` |

---

## Prerequisites & Quick Start

### Requirements

- **Local Development**: Node.js `>= 22.22.0` (relies on built-in `node:sqlite` and `JSON.parse` reviver `context.source`)
- **Production Container Deployment**: Docker & Docker Compose (`bash` and `python3` on the host if using `scripts/deploy-portal.sh`)

### Local Development & Testing

```bash
# Install dependencies (dotenv is the sole runtime dependency)
npm ci

# Execute all 9 security & integration test suites
npm test

# Run locally against a test Hub instance
cp .env.example .env
# Edit .env: set TOKEN_MONITOR_SECRET, PORTAL_ADMIN_PASSWORD, PUBLIC_ORIGIN=http://localhost:17321, and PORTAL_COOKIE_SECURE=0
npm start
```

### Production Docker Deployment

#### 1. Prepare Host Directories & Secret Files (Matching Container `UID 1000:1000`)

```bash
sudo install -d -m 0700 -o 1000 -g 1000 ./portal-data
sudo install -d -m 0700 -o 1000 -g 1000 ./secrets

# Populate secret files (never commit these files to Git)
printf '%s\n' '<OWNER_HUB_SECRET>' | sudo tee ./secrets/owner_hub_secret >/dev/null
printf '%s\n' '<PORTAL_ADMIN_PASSWORD>' | sudo tee ./secrets/portal_admin_password >/dev/null

sudo chown 1000:1000 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0400 ./secrets/owner_hub_secret ./secrets/portal_admin_password
sudo chmod 0500 ./secrets
```

#### 2. Configure Compose & Deploy via Schema Compatibility Gate

Copy [`docker-compose.example.yml`](./docker-compose.example.yml) to `docker-compose.yml`, updating `PUBLIC_ORIGIN=https://token.<YOUR_DOMAIN>`, `OWNER_HUB_URL`, and `TRUSTED_INGRESS_CIDRS`:

```bash
# Build production image
docker compose build

# Deploy with anti-rollback schema verification (verifies APP_SCHEMA_VERSION >= DB min_compatible_schema_version)
COMPOSE_FILE=./docker-compose.yml \
DB_PATH=./portal-data/registry.db \
bash scripts/deploy-portal.sh local/token-monitor-portal:v1
```

#### 3. Reverse Proxy (Nginx / Cloudflare) Hardening Checklist

When forwarding public HTTPS traffic to container port `17321`:

1. **Block external access to `/portal/api/ready`**: Configure `return 404;` at the proxy edge (also enforced by the public listener itself).
2. **Disable request and response buffering**: Set `proxy_buffering off; proxy_request_buffering off;` so live SSE streams flush immediately and bounded body streaming limits apply without proxy buffering.
3. **Pass `X-Real-IP` only over trusted networks**: List your reverse-proxy Docker bridge subnet in `TRUSTED_INGRESS_CIDRS` (untrusted forwarding headers are stripped automatically).
4. **Bypass CDN caching**: Disable edge caching on `/portal/*` and `/api/*`.

#### 4. Schedule Consistent Online Backups

Trigger single-flight atomic backups from host `cron` or `systemd.timer` over container loopback (retains 7 days of snapshots and always preserves the most recent backup):

```bash
docker compose exec -T token-monitor-portal node /app/scripts/trigger-backup.js </dev/null
```

---

## Configuration & Environment Variables

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `OWNER_SECRET_FILE` | — | One of pair | Recommended in production: path to mounted file containing the upstream Owner Hub secret |
| `TOKEN_MONITOR_SECRET` | — | One of pair | Local dev fallback: direct env var for the Owner Hub secret (`OWNER_SECRET_FILE` takes precedence) |
| `ADMIN_PASSWORD_FILE` | — | One of pair | Recommended in production: path to mounted file containing the independent portal admin password |
| `PORTAL_ADMIN_PASSWORD` | — | One of pair | Local dev fallback: direct env var for the portal admin password |
| `PORTAL_HOST` | `0.0.0.0` | No | Bind address for the public gateway and portal HTTP server |
| `PORTAL_PORT` | `17321` | No | Port for the public gateway and portal HTTP server |
| `PORTAL_INTERNAL_HOST` | `127.0.0.1` | No | Loopback bind address for readiness and backup triggers (never expose publicly) |
| `PORTAL_INTERNAL_PORT` | `17322` | No | Loopback port for `/portal/api/ready` and `/internal/backup/run` |
| `PORTAL_DATA_DIR` | `./portal-data` | No | Persistent directory for `registry.db`, tenant stores, `avatars/`, `backups/`, and lockfile |
| `OWNER_HUB_URL` | `http://token-monitor-hub:17321` | No | Internal URL of the existing single-tenant Owner Hub |
| `OWNER_DATA_FILE` | `""` | No | Optional read-only path to the owner's `devices.json` for inclusion in coordinated backups |
| `PUBLIC_ORIGIN` | `http://localhost:17321` | Prod Required | Exact browser `Origin` (e.g., `https://token.<YOUR_DOMAIN>`) enforced on admin login and state mutations |
| `TRUSTED_INGRESS_CIDRS` | `127.0.0.1/32,::1/128` | No | Comma-separated IPv4/IPv6 CIDRs trusted to supply `X-Real-IP` |
| `PORTAL_COOKIE_SECURE` | `1` (enabled unless `0`) | No | Enables `__Host-tm_admin; Secure` cookie attributes; set to `0` only for local plain-HTTP testing |
| `BOOTSTRAP_OWNER_VISIBLE` | `0` (`1` to enable) | No | Initial public leaderboard visibility for the owner profile on first database bootstrap |
| `OWNER_DEFAULT_NICKNAME` | `nosleep` | No | Default owner display nickname on first bootstrap (`.env.example` sets `owner`; editable in Admin UI) |
| `MAX_ACTIVE_FULL_HUBS` | `16` | No | Maximum concurrent in-memory `full`-mode Hub instances before idle LRU eviction |
| `MAX_TENANT_UPLOAD_CONCURRENCY` | `10` | No | Maximum concurrent tenant ingest upload requests |
| `MAX_PUBLIC_SSE` | `100` | No | Maximum concurrent public `/portal/api/leaderboard/stream` SSE clients |
| `MAX_PRIVATE_SSE` | `64` | No | Maximum concurrent authenticated `/api/stats/stream` SSE clients across tenants |
| `TENANT_IDLE_EVICT_MS` | `1800000` (30 min) | No | Idle timeout in milliseconds before evicting an inactive `full`-mode Hub instance |
| `TENANT_PERSIST_INTERVAL_MS` | `30000` (30 sec) | No | Periodic disk flush interval in milliseconds for active `full`-mode Hub instances |
| `OWNER_POLL_INTERVAL_MS` | `30000` (30 sec) | No | Interval in milliseconds for polling sanitized leaderboard metrics from `OWNER_HUB_URL` |
| `ADMIN_SESSION_TTL_MS` | `28800000` (8 hr) | No | Admin session lifetime in milliseconds |
| `BACKUP_TRIGGER_TIMEOUT_MS` | `120000` (2 min) | No | Request timeout in milliseconds used by `scripts/trigger-backup.js` |

---

## Testing & Troubleshooting

### Automated Integration & Security Suite

Running `npm test` executes 9 end-to-end suites in `tests/portal.test.js`:
1. Exact wire-decimal `BigInt` token and micro-USD precision;
2. Concurrent invite redemption race conditions;
3. Minimal privacy mode on-disk canary assertions (verifying zero leakage of emails, hostnames, projects, or session titles);
4. Capacity boundary fixtures and post-unlink crash recovery;
5. Coordinated backup ABA revision detection and fail-closed restore reconciliation;
6. W3C PNG filter reconstruction and ancillary chunk stripping;
7. Avatar stale-auth / policy-generation conditional commit guards;
8. Exact `8 MiB` full-mode UTF-8 quota enforcement;
9. Frontend strict CSP headers and `>= 14px` global typography floor verification.

### Common Troubleshooting

1. **Admin login or mutations fail with `403 invalid_origin` or session cookies do not persist**:
   - Verify `PUBLIC_ORIGIN` matches the browser's exact scheme, host, and port without a trailing slash (e.g., `https://token.<YOUR_DOMAIN>`).
   - When testing locally over plain HTTP (`http://localhost:17321`), set `PORTAL_COOKIE_SECURE=0` so the browser accepts non-HTTPS session cookies.
2. **Container exits immediately on startup (`Permission denied` or `flock` failure)**:
   - Because the container runs as `1000:1000` with `read_only: true`, ensure `./portal-data` is owned by `1000:1000` (`0700`) and `./secrets/*` files are readable by `1000:1000` (`0400`).
   - Check that no duplicate container is already holding `/app/portal-data/.portal-instance.lock`.
3. **`trigger-backup.js` exits with code `2` (`HTTP 409`)**:
   - Another backup is currently in flight, or a tenant remained in `downgrade_pending` / `upgrade_pending` past the 10-second transition wait window. Allow the next scheduled cron run to retry.
4. **`scripts/deploy-portal.sh` refuses to start an image**:
   - The target image's `APP_SCHEMA_VERSION` is older than `min_compatible_schema_version` recorded in `registry.db`. Deploy an updated portal image rather than downgrading against a newer database schema.

---

## License & Attribution

- Licensed under the **MIT License** — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- `vendored/src/` contains standalone Hub modules adapted from the MIT-licensed [pmzz1/token-monitor](https://github.com/pmzz1/token-monitor) (`v0.109.0`) project to power opt-in isolated full-sync tenants.
