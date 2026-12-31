'use strict';

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { URL } = require('node:url');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const { loadConfig, ipMatchesCidr, normalizeRemoteIp } = require('./config');
const { acquireInstanceLock } = require('./instanceLock');
const { PortalDatabase, CURRENT_CONSENT_NOTICE_VERSION, APPROVED_AVATAR_COLORS, sha256Hex } = require('./db');
const { BoundedRateLimiter } = require('./rateLimit');
const {
  normalizeAndValidateNickname,
  validateAvatarColor,
  extractSanitizedDevicesFromHub,
  getShanghaiCalendarKeys,
  addDaysToDateKey,
  isValidDateKey
} = require('./sanitizer');
const { MinimalTenantStore } = require('./minimalStore');
const { AvatarService, MAX_AVATAR_BYTES, BODY_READ_TIMEOUT_MS, AVATAR_ID_RE } = require('./avatar');
const { FullTenantManager } = require('./tenantManager');
const { BackupCoordinator } = require('./backupCoordinator');
const { SnapshotEngine } = require('./snapshotEngine');
const { QuotaIntelService } = require('./quotaIntel');
const { Sub2apiQuotaService } = require('./sub2apiQuota');
const { HubGateway, sendJson, timingSafeEqualText, readBoundedBody } = require('./gateway');
const { sanitizeRafflePassphrase, computeDeterministicRaffleDraw } = require('./raffle');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const CAST_ASSET_RE = /^\/cast-assets\/((?:claude|chatgpt|gemini)-(?:idle|watch|hit-left|hit-right|dizzy|counter|doze|panic)\.webp|hammer-cursor(?:-down)?\.svg)$/;

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');

const ALLOWED_METHODS_LABEL = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function classifyRouteLabel(pathname) {
  if (pathname === '/' || pathname === '/index.html') return 'spa_root';
  if (pathname === '/style.css') return 'static_css';
  if (pathname === '/app.js' || pathname === '/cast.js' || pathname === '/hits.js') return 'static_js';
  if (CAST_ASSET_RE.test(pathname)) return 'static_cast_asset';
  if (pathname === '/favicon.svg' || pathname === '/favicon.png' || pathname === '/favicon.ico') return 'static_icon';
  if (pathname === '/api/v1/usage/summary') return 'api_v1_usage_summary';
  if (pathname === '/api/health') return 'api_health';
  if (pathname === '/api/ingest') return 'api_ingest';
  if (pathname === '/api/ingest/delta') return 'api_ingest_delta';
  if (pathname === '/api/ingest/compact') return 'api_ingest_compact';
  if (pathname === '/api/stats') return 'api_stats';
  if (pathname === '/api/stats/stream') return 'api_stats_stream';
  if (pathname === '/api/devices') return 'api_devices';
  if (pathname.startsWith('/api/devices/')) return 'api_device_item';
  if (pathname === '/api/history') return 'api_history';
  if (pathname === '/api/system') return 'api_system';
  if (pathname === '/api/all-time-projects') return 'api_all_time_projects';
  if (pathname === '/api/fixed-ranges') return 'api_fixed_ranges';
  if (pathname === '/api/sync/content') return 'api_sync_content';
  if (pathname.startsWith('/api/sync/settings/')) return 'api_sync_settings';
  if (pathname.startsWith('/api/sync/titles/')) return 'api_sync_titles';
  if (pathname === '/api/subscriptions' || pathname === '/api/v2/subscriptions') return 'api_subscriptions';
  if (pathname === '/portal/api/health') return 'portal_health';
  if (pathname === '/portal/api/ready') return 'portal_ready';
  if (pathname === '/portal/api/leaderboard') return 'portal_leaderboard';
  if (pathname === '/portal/api/leaderboard/stream') return 'portal_leaderboard_stream';
  if (pathname === '/portal/api/quota-intel') return 'portal_quota_intel';
  if (pathname === '/portal/api/quota-carnival') return 'portal_quota_carnival';
  if (pathname === '/portal/api/quota-carnival/like') return 'portal_quota_carnival_like';
  if (pathname === '/portal/api/token-hits') return 'portal_token_hits';
  if (pathname === '/portal/api/register') return 'portal_register';
  if (pathname === '/portal/api/me') return 'portal_me';
  if (pathname === '/portal/api/me/rotate-key') return 'portal_me_rotate';
  if (pathname === '/portal/api/me/avatar') return 'portal_me_avatar';
  if (pathname === '/portal/api/raffle') return 'portal_raffle';
  if (pathname.startsWith('/portal/api/admin/')) return 'portal_admin';
  if (pathname.startsWith('/portal/avatars/')) return 'portal_avatar_public';
  return 'unmatched';
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = String(req.headers.cookie || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function resolveClientIp(req, trustedIngressCidrs) {
  const peer = normalizeRemoteIp(req.socket?.remoteAddress || '127.0.0.1');
  if (ipMatchesCidr(peer, trustedIngressCidrs)) {
    const xReal = String(req.headers['x-real-ip'] || '').trim();
    if (xReal && (net.isIP(xReal) === 4 || net.isIP(xReal) === 6)) {
      return xReal;
    }
  }
  return peer || 'unknown';
}

function extractBearerToken(req) {
  const raw = req.rawHeaders || [];
  const auths = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i] || '').toLowerCase() === 'authorization') {
      auths.push(String(raw[i + 1] || ''));
    }
  }
  if (auths.length !== 1) return null;
  const v = auths[0].trim();
  if (!/^bearer\s+\S+$/i.test(v)) return null;
  return v.slice(7).trim();
}

function ifNoneMatchMatches(rawHeader, currentEtag) {
  if (!rawHeader || !currentEtag) return false;
  const trimmed = String(rawHeader).trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const stripWeak = (t) => t.trim().replace(/^W\//i, '');
  const target = stripWeak(currentEtag);
  for (const part of trimmed.split(',')) {
    if (stripWeak(part) === target) return true;
  }
  return false;
}

async function readJsonPayload(req, maxBytes = 64 * 1024) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    throw Object.assign(new Error('invalid_content_type'), { status: 415, code: 'invalid_content_type' });
  }
  const buf = await readBoundedBody(req, maxBytes, 5000);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('invalid_json'), { status: 400, code: 'invalid_json' });
    }
    return parsed;
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(new Error('invalid_json'), { status: 400, code: 'invalid_json' });
  }
}

async function createPortalServer(configOverrides = {}, { testHooks = null, logger = null } = {}) {
  const config = loadConfig(configOverrides);
  const instanceLock = config.skipInstanceLock ? null : acquireInstanceLock(config.dataDir);

  let db;
  try {
    db = new PortalDatabase(config.dataDir, {
      ownerDefaultNickname: config.ownerDefaultNickname,
      bootstrapOwnerVisible: config.bootstrapOwnerVisible
    });
  } catch (err) {
    if (instanceLock) instanceLock.release();
    throw err;
  }

  const rateLimiter = new BoundedRateLimiter();
  const loopHistogram = monitorEventLoopDelay({ resolution: 20 });
  loopHistogram.enable();

  let snapshotEngine = null;
  const minimalStore = new MinimalTenantStore({
    db,
    dataDir: config.dataDir,
    onTenantUpdated: () => snapshotEngine && snapshotEngine.markTenantDirty(),
    nowFn: testHooks?.nowFn || (() => Date.now())
  });

  const fullTenantManager = new FullTenantManager({
    db,
    dataDir: config.dataDir,
    maxActiveHubs: config.maxActiveFullHubs,
    maxUploadBytes: config.maxFullUploadBytes,
    idleEvictMs: config.tenantIdleEvictMs,
    persistIntervalMs: config.persistIntervalMs,
    maxPrivateSse: config.maxPrivateSse,
    onTenantUpdated: () => snapshotEngine && snapshotEngine.markTenantDirty()
  });

  const avatarService = new AvatarService({
    db,
    dataDir: config.dataDir,
    onVisibilityChanged: (reason) => snapshotEngine && snapshotEngine.bumpVisibilityRevision(reason)
  });

  snapshotEngine = new SnapshotEngine({
    db,
    minimalStore,
    fullTenantManager,
    ownerHubUrl: config.ownerHubUrl,
    ownerSecret: config.ownerSecret,
    maxPublicSse: config.maxPublicSse,
    ownerPollIntervalMs: config.ownerPollIntervalMs,
    nowFn: testHooks?.nowFn || (() => Date.now())
  });

  const quotaIntelService = new QuotaIntelService({
    url: config.quotaIntelUrl,
    dataDir: config.dataDir,
    pollIntervalMs: config.quotaIntelPollMs,
    nowFn: testHooks?.nowFn || (() => Date.now())
  });

  const sub2apiQuotaService = new Sub2apiQuotaService({
    filePath: config.sub2apiQuotaFile,
    nowFn: testHooks?.nowFn || (() => Date.now())
  });

  const gateway = new HubGateway({
    config,
    db,
    rateLimiter,
    minimalStore,
    fullTenantManager,
    snapshotEngine
  });

  const backupCoordinator = new BackupCoordinator({
    db,
    dataDir: config.dataDir,
    ownerDataFile: config.ownerDataFile,
    fetchOwnerSnapshot: async () => {
      try {
        return await snapshotEngine._fetchOwnerDevicesInternal();
      } catch (_) {
        return null;
      }
    }
  });

  // Resume any pending downgrade/upgrade transitions & clean orphan dirs/avatars BEFORE accepting traffic!
  await minimalStore.resumePendingTransitionsOnStartup({
    stopFullHubFn: (uid) => fullTenantManager.stopTenant(uid)
  });
  // Clean deleted user tombstones' directories if any survived a crash, and refresh cold full-tenant public caches
  for (const u of db.listUsers({ includeDeleted: true })) {
    if (u.status === 'deleted') {
      const tDir = minimalStore.tenantDir(u.userId);
      if (fs.existsSync(tDir)) {
        try { fs.rmSync(tDir, { recursive: true, force: true }); } catch (_) {}
      }
    } else if (u.status === 'active' && u.syncMode === 'full') {
      const fullPath = minimalStore.fullFilePath(u.userId);
      if (fs.existsSync(fullPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          const rawDevices = parsed && typeof parsed.devices === 'object' && parsed.devices && !Array.isArray(parsed.devices)
            ? Object.values(parsed.devices)
            : [];
          const modelAliasesSetting = parsed?.syncSettings?.modelAliases?.value || null;
          db.setTenantPublicCache(u.userId, { devices: extractSanitizedDevicesFromHub(rawDevices, { modelAliasesSetting }) });
        } catch (_) {}
      }
    }
  }
  avatarService.cleanupOrphanAvatars();
  backupCoordinator.cleanupAbandonedStagingDirs();
  avatarService.syncGateMapFromDb();

  let ready = false;
  let shuttingDown = false;

  const adminCookieName = config.cookieSecure ? '__Host-tm_admin' : 'tm_admin';

  function logClosedEvent(method, pathname, status, durationMs) {
    const mLabel = ALLOWED_METHODS_LABEL.has(method) ? method : 'OTHER';
    const rLabel = classifyRouteLabel(pathname);
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      method: mLabel,
      route: rLabel,
      status,
      ms: durationMs
    });
    if (typeof logger === 'function') logger(line);
    else process.stdout.write(`${line}\n`);
  }

  function assertExactOrigin(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin || origin !== config.publicOrigin) {
      throw Object.assign(new Error('invalid_origin'), { status: 403, code: 'invalid_origin' });
    }
  }

  function requireAdminAuth(req, { requireCsrf = false } = {}) {
    const cookies = parseCookies(req);
    const sid = cookies[adminCookieName];
    const session = db.getAdminSession(sid);
    if (!session) {
      throw Object.assign(new Error('admin_unauthorized'), { status: 401, code: 'admin_unauthorized' });
    }
    if (requireCsrf) {
      assertExactOrigin(req);
      const csrf = String(req.headers['x-csrf-token'] || '');
      if (!csrf || !timingSafeEqualText(csrf, session.csrfToken)) {
        throw Object.assign(new Error('invalid_csrf_token'), { status: 403, code: 'invalid_csrf_token' });
      }
    }
    return { sid, session };
  }

  function requireMemberAuth(req) {
    const token = extractBearerToken(req);
    if (!token) {
      throw Object.assign(new Error('unauthorized'), { status: 401, code: 'unauthorized' });
    }
    const user = db.getUserByKeyHash(sha256Hex(token));
    if (!user || user.status !== 'active') {
      throw Object.assign(new Error('unauthorized'), { status: 401, code: 'unauthorized' });
    }
    return user;
  }

  function serveStaticAsset(req, res, filename, contentType, cacheControlOverride = null) {
    const filePath = path.join(PUBLIC_DIR, filename);
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch (_) {
      return sendJson(res, 404, { error: 'asset_not_found' });
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(buf.byteLength),
      'cache-control': cacheControlOverride || (filename === 'index.html' ? 'no-cache' : 'public, max-age=300'),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': CSP_HEADER
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buf);
  }

  async function handleUsageSummaryApi(req, res, urlObj, clientIp) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
    }
    const lim = rateLimiter.check(`usage_summary:${clientIp}`, 60, 60_000);
    if (!lim.allowed) {
      return sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(lim.retryAfterSec) });
    }

    const startVals = urlObj.searchParams.getAll('start_date');
    const endVals = urlObj.searchParams.getAll('end_date');
    const daysVals = urlObj.searchParams.getAll('days');
    if (startVals.length > 1 || endVals.length > 1 || daysVals.length > 1) {
      return sendJson(res, 400, { error: 'invalid_range' });
    }

    const hasStart = startVals.length === 1;
    const hasEnd = endVals.length === 1;
    const hasDays = daysVals.length === 1;
    if (hasStart !== hasEnd) {
      return sendJson(res, 400, { error: 'invalid_range' });
    }

    const shanghaiToday = getShanghaiCalendarKeys(snapshotEngine.nowFn()).todayKey;
    let startDate;
    let endDate;
    let days;
    if (hasStart && hasEnd) {
      startDate = String(startVals[0] || '').trim();
      endDate = String(endVals[0] || '').trim();
      if (!isValidDateKey(startDate) || !isValidDateKey(endDate) || startDate > endDate || endDate > shanghaiToday) {
        return sendJson(res, 400, { error: 'invalid_range' });
      }
      days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000) + 1;
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        return sendJson(res, 400, { error: 'invalid_range' });
      }
      if (hasDays) {
        const rawD = String(daysVals[0] || '').trim();
        if (!/^\d+$/.test(rawD) || Number(rawD) !== days) {
          return sendJson(res, 400, { error: 'invalid_range' });
        }
      }
    } else {
      const rawD = hasDays ? String(daysVals[0] || '').trim() : '30';
      if (!/^\d+$/.test(rawD)) {
        return sendJson(res, 400, { error: 'invalid_range' });
      }
      days = Number(rawD);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        return sendJson(res, 400, { error: 'invalid_range' });
      }
      endDate = shanghaiToday;
      startDate = addDaysToDateKey(shanghaiToday, -(days - 1));
    }

    let requestedUsers = null;
    if (urlObj.searchParams.has('users')) {
      const rawUsersJoined = urlObj.searchParams.getAll('users').join(',');
      if (rawUsersJoined.length > 2048) {
        return sendJson(res, 400, { error: 'invalid_users_filter' });
      }
      const items = rawUsersJoined.split(',').map((s) => s.trim()).filter(Boolean);
      if (items.length > 100 || items.some((item) => item.length > 64)) {
        return sendJson(res, 400, { error: 'invalid_users_filter' });
      }
      requestedUsers = items.length > 0 ? items : null;
    }

    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    const wantGzip = ae.includes('gzip');
    const result = await snapshotEngine.getUsageSummaryResponse({
      startDate,
      endDate,
      days,
      requestedUsers,
      needGzip: wantGzip
    });
    if (!result) {
      return sendJson(res, 503, { error: 'snapshot_unavailable' });
    }
    if (ifNoneMatchMatches(req.headers['if-none-match'], result.etag)) {
      res.writeHead(304, {
        etag: result.etag,
        vary: 'Accept-Encoding',
        'cache-control': 'private, no-cache, must-revalidate',
        'x-content-type-options': 'nosniff'
      });
      res.end();
      return;
    }
    if (wantGzip && result.gzip) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        etag: result.etag,
        vary: 'Accept-Encoding',
        'cache-control': 'private, no-cache, must-revalidate',
        'x-content-type-options': 'nosniff',
        'content-length': String(result.gzip.byteLength)
      });
      if (method === 'HEAD') res.end();
      else res.end(result.gzip);
      return;
    }
    const bodyBuf = Buffer.from(result.json, 'utf8');
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      etag: result.etag,
      vary: 'Accept-Encoding',
      'cache-control': 'private, no-cache, must-revalidate',
      'x-content-type-options': 'nosniff',
      'content-length': String(bodyBuf.byteLength)
    });
    if (method === 'HEAD') res.end();
    else res.end(bodyBuf);
  }

  async function handlePortalAvatarRoute(req, res, pathname) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }
    const match = pathname.match(/^\/portal\/avatars\/([a-f0-9]{32})\.png$/);
    if (!match) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    const avatarId = match[1];
    const buf = await avatarService.readPublicAvatarBuffer(avatarId, {
      testHooks: testHooks?.avatarReadHooks || null
    });
    if (!buf) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      if (method === 'HEAD') res.end();
      else res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(buf.byteLength),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin'
    });
    if (method === 'HEAD') res.end();
    else res.end(buf);
  }

  async function handlePortalApi(req, res, urlObj, clientIp) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;

    // Never expose /portal/api/ready on public listener (loopback internal listener ONLY)
    if (pathname === '/portal/api/ready') {
      return sendJson(res, 404, { error: 'not_found' });
    }

    if (method === 'GET' && pathname === '/portal/api/health') {
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/portal/api/leaderboard') {
      const snap0 = await snapshotEngine.getLatestSnapshot();
      if (!snap0 || !snapshotEngine.publishedJson) {
        return sendJson(res, 200, { error: 'snapshot_unavailable' });
      }
      const etag0 = `"${snap0.liveHash}"`;
      if (ifNoneMatchMatches(req.headers['if-none-match'], etag0)) {
        res.writeHead(304, {
          etag: etag0,
          vary: 'Accept-Encoding',
          'cache-control': 'private, no-cache, must-revalidate',
          'x-content-type-options': 'nosniff'
        });
        res.end();
        return;
      }
      const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
      const wantGzip = ae.includes('gzip');
      const { snapshot, json, gzip } = await snapshotEngine.getLatestSnapshotResponse({ needGzip: wantGzip });
      if (!snapshot || !json) {
        return sendJson(res, 200, { error: 'snapshot_unavailable' });
      }
      const etag = `"${snapshot.liveHash}"`;
      if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, {
          etag,
          vary: 'Accept-Encoding',
          'cache-control': 'private, no-cache, must-revalidate',
          'x-content-type-options': 'nosniff'
        });
        res.end();
        return;
      }
      if (wantGzip && gzip) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-encoding': 'gzip',
          etag,
          vary: 'Accept-Encoding',
          'cache-control': 'private, no-cache, must-revalidate',
          'x-content-type-options': 'nosniff',
          'content-length': String(gzip.byteLength)
        });
        res.end(gzip);
        return;
      }
      const bodyBuf = Buffer.from(json, 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        etag,
        vary: 'Accept-Encoding',
        'cache-control': 'private, no-cache, must-revalidate',
        'x-content-type-options': 'nosniff',
        'content-length': String(bodyBuf.byteLength)
      });
      res.end(bodyBuf);
      return;
    }

    if (method === 'GET' && pathname === '/portal/api/leaderboard/stream') {
      await snapshotEngine.attachPublicSse(req, res, urlObj);
      return;
    }

    if (method === 'GET' && pathname === '/portal/api/quota-intel') {
      return sendJson(res, 200, quotaIntelService.getPublicPayload());
    }

    if (pathname === '/portal/api/raffle') {
      if (method !== 'GET') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }
      return sendJson(res, 200, { ok: true, ...db.getRaffleState() });
    }

    if (method === 'GET' && pathname === '/portal/api/quota-carnival') {
      return sendJson(res, 200, {
        ...sub2apiQuotaService.getPublicPayload(),
        likes: db.getCarnivalLikes()
      });
    }

    if (pathname === '/portal/api/quota-carnival/like') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }
      const origin = String(req.headers.origin || '').trim();
      const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (origin !== config.publicOrigin || (sfs && sfs !== 'same-origin')) {
        return sendJson(res, 403, { error: 'origin' });
      }
      const ct = String(req.headers['content-type'] || '').trim();
      const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(ct) || (ce && ce !== 'identity')) {
        return sendJson(res, 415, { error: 'unsupported_media_type' });
      }
      let buf;
      try {
        buf = await readBoundedBody(req, 128, 5000);
      } catch (err) {
        if (err.code === 'payload_too_large') return sendJson(res, 413, { error: 'payload_too_large' });
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
      if (!buf.length) {
        return sendJson(res, 400, { error: 'content_length' });
      }
      let obj;
      try {
        const rawText = buf.toString('utf8');
        if ((rawText.match(/"id"\s*:/g) || []).length !== 1) {
          return sendJson(res, 400, { error: 'invalid_like' });
        }
        obj = JSON.parse(rawText);
      } catch (_) {
        return sendJson(res, 400, { error: 'invalid_like' });
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)
        || Object.keys(obj).length !== 1 || !Object.hasOwn(obj, 'id')) {
        return sendJson(res, 400, { error: 'invalid_like' });
      }
      try {
        const likes = db.recordCarnivalLike(obj.id, testHooks?.carnivalLikeOptions || {});
        return sendJson(res, 200, { ok: true, likes }, { 'cross-origin-resource-policy': 'same-origin' });
      } catch (err) {
        const extra = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        return sendJson(res, err.status || 400, { error: err.code || 'invalid_like' }, extra);
      }
    }

    if (pathname === '/portal/api/token-hits') {
      if (method !== 'GET' && method !== 'POST') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }
      const origin = String(req.headers.origin || '').trim();
      const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (origin && origin !== config.publicOrigin) {
        return sendJson(res, 403, { error: 'origin' });
      }
      if (method === 'GET') {
        if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
          return sendJson(res, 403, { error: 'origin' });
        }
        return sendJson(res, 200, { counts: db.getTapCounts() }, { 'cross-origin-resource-policy': 'same-origin' });
      }
      // POST: require exact same-origin Origin header
      if (origin !== config.publicOrigin || (sfs && sfs !== 'same-origin')) {
        return sendJson(res, 403, { error: 'origin' });
      }
      const ct = String(req.headers['content-type'] || '').trim();
      const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(ct) || (ce && ce !== 'identity')) {
        return sendJson(res, 415, { error: 'unsupported_media_type' });
      }
      let buf;
      try {
        buf = await readBoundedBody(req, 192, 5000);
      } catch (err) {
        if (err.code === 'payload_too_large') return sendJson(res, 413, { error: 'payload_too_large' });
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
      if (!buf.length) {
        return sendJson(res, 400, { error: 'content_length' });
      }
      let obj;
      try {
        const rawText = buf.toString('utf8');
        if ((rawText.match(/"character"\s*:/g) || []).length !== 1 || (rawText.match(/"id"\s*:/g) || []).length !== 1) {
          return sendJson(res, 400, { error: 'invalid_hit' });
        }
        obj = JSON.parse(rawText);
      } catch (_) {
        return sendJson(res, 400, { error: 'invalid_hit' });
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)
        || Object.keys(obj).length !== 2 || !Object.hasOwn(obj, 'character') || !Object.hasOwn(obj, 'id')) {
        return sendJson(res, 400, { error: 'invalid_hit' });
      }
      try {
        const counts = db.recordTapHit(obj.character, obj.id, testHooks?.tapHitOptions || {});
        return sendJson(res, 200, { counts }, { 'cross-origin-resource-policy': 'same-origin' });
      } catch (err) {
        const extra = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        return sendJson(res, err.status || 400, { error: err.code || 'invalid_hit' }, extra);
      }
    }

    if (method === 'POST' && pathname === '/portal/api/register') {
      const lim = rateLimiter.check(`reg:${clientIp}`, 10, 10 * 60_000);
      if (!lim.allowed) {
        return sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(lim.retryAfterSec) });
      }
      try {
        const body = await readJsonPayload(req);
        const { nickname, nicknameNorm } = normalizeAndValidateNickname(body.nickname);
        const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';
        if (!inviteCode) {
          return sendJson(res, 400, { error: 'invite_code_required' });
        }
        let showOnLeaderboard = true;
        if (Object.hasOwn(body, 'showOnLeaderboard') && body.showOnLeaderboard !== undefined) {
          if (typeof body.showOnLeaderboard !== 'boolean') {
            return sendJson(res, 400, { error: 'invalid_show_on_leaderboard' });
          }
          showOnLeaderboard = body.showOnLeaderboard;
        }
        let enableFullSync = false;
        if (Object.hasOwn(body, 'enableFullSync') && body.enableFullSync !== undefined) {
          if (typeof body.enableFullSync !== 'boolean') {
            return sendJson(res, 400, { error: 'invalid_enable_full_sync' });
          }
          enableFullSync = body.enableFullSync;
        }
        let avatarColor;
        if (body.avatarColor !== undefined) {
          avatarColor = validateAvatarColor(body.avatarColor);
        }
        const created = await db.registerUser({
          nickname,
          nicknameNorm,
          inviteCode,
          avatarColor,
          showOnLeaderboard,
          enableFullSync,
          consentNoticeVersion: CURRENT_CONSENT_NOTICE_VERSION
        });
        snapshotEngine.bumpVisibilityRevision('user_register');
        return sendJson(res, 201, {
          ok: true,
          ...created,
          consentNoticeVersion: CURRENT_CONSENT_NOTICE_VERSION
        });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    // --- Member self-service (Bearer user key) ---
    if (pathname === '/portal/api/me') {
      let user;
      try { user = requireMemberAuth(req); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }

      if (method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          user: {
            userId: user.userId,
            nickname: user.nickname,
            avatarColor: user.avatarColor,
            avatarId: user.avatarId,
            avatarUrl: user.avatarId ? `/portal/api/me/avatar` : null,
            showOnLeaderboard: user.showOnLeaderboard,
            syncMode: user.syncMode,
            maxDevices: user.maxDevices,
            keyPrefix: user.keyPrefix,
            consentNoticeVersion: CURRENT_CONSENT_NOTICE_VERSION
          },
          approvedAvatarColors: APPROVED_AVATAR_COLORS
        });
      }

      if (method === 'PATCH') {
        try {
          const body = await readJsonPayload(req);
          const patch = { actor: 'member' };
          if (Object.hasOwn(body, 'nickname')) {
            const norm = normalizeAndValidateNickname(body.nickname);
            patch.nickname = norm.nickname;
            patch.nicknameNorm = norm.nicknameNorm;
          }
          if (Object.hasOwn(body, 'avatarColor')) {
            patch.avatarColor = validateAvatarColor(body.avatarColor);
          }
          if (Object.hasOwn(body, 'showOnLeaderboard')) {
            if (typeof body.showOnLeaderboard !== 'boolean') {
              return sendJson(res, 400, { error: 'invalid_show_on_leaderboard' });
            }
            patch.showOnLeaderboard = body.showOnLeaderboard;
          }

          let updated = user;
          if (Object.keys(patch).length > 1) {
            updated = await db.updateUserProfile(user.userId, patch);
            avatarService.syncGateMapFromDb();
            snapshotEngine.bumpVisibilityRevision('member_profile_update');
          }

          if (Object.hasOwn(body, 'enableFullSync')) {
            if (typeof body.enableFullSync !== 'boolean') {
              return sendJson(res, 400, { error: 'invalid_enable_full_sync' });
            }
            if (body.enableFullSync === false && updated.syncMode === 'full') {
              const began = await db.beginDowngradeToMinimal(user.userId, { actor: 'member' });
              gateway.destroyMinimalSseForUser(user.userId);
              fullTenantManager.destroyPrivateSseForUser(user.userId);
              if (!began.alreadyMinimal) {
                updated = await minimalStore.executeDowngradeScrub(began.user, {
                  stopFullHubFn: (uid) => fullTenantManager.stopTenant(uid)
                });
                snapshotEngine.bumpVisibilityRevision('member_downgrade_minimal');
              }
            } else if (body.enableFullSync === true && updated.syncMode === 'minimal') {
              const noticeVer = typeof body.consentNoticeVersion === 'string' ? body.consentNoticeVersion.trim() : '';
              if (!noticeVer) {
                return sendJson(res, 400, { error: 'consent_notice_version_required' });
              }
              const began = await db.beginUpgradeToFull(user.userId, { consentNoticeVersion: noticeVer });
              gateway.destroyMinimalSseForUser(user.userId);
              if (!began.alreadyFull) {
                updated = await minimalStore.executeUpgradeCleanup(began.user);
                snapshotEngine.bumpVisibilityRevision('member_upgrade_full');
              }
            }
          }

          return sendJson(res, 200, {
            ok: true,
            user: {
              userId: updated.userId,
              nickname: updated.nickname,
              avatarColor: updated.avatarColor,
              avatarId: updated.avatarId,
              avatarUrl: updated.avatarId ? '/portal/api/me/avatar' : null,
              showOnLeaderboard: updated.showOnLeaderboard,
              syncMode: updated.syncMode,
              maxDevices: updated.maxDevices,
              keyPrefix: updated.keyPrefix
            }
          });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (method === 'POST' && pathname === '/portal/api/me/rotate-key') {
      let user;
      try { user = requireMemberAuth(req); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      const rotated = await db.rotateUserKey(user.userId);
      // Immediately terminate active private SSE streams using the old key!
      gateway.destroyMinimalSseForUser(user.userId, { onlyKeyHash: rotated.oldKeyHash });
      fullTenantManager.destroyPrivateSseForUser(user.userId, { onlyKeyHash: rotated.oldKeyHash });
      return sendJson(res, 200, {
        ok: true,
        key: rotated.key,
        keyPrefix: rotated.user.keyPrefix
      });
    }

    if (pathname === '/portal/api/me/avatar') {
      let user;
      try { user = requireMemberAuth(req); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }

      if (method === 'GET') {
        const buf = await avatarService.readOwnAvatarBuffer(user.avatarId);
        if (!buf) return sendJson(res, 404, { error: 'not_found' });
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(buf.byteLength),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': 'inline',
          'content-security-policy': "default-src 'none'; sandbox",
          'cross-origin-resource-policy': 'same-origin'
        });
        res.end(buf);
        return;
      }

      if (method === 'DELETE') {
        await avatarService.deleteUserAvatar(user.userId);
        return sendJson(res, 200, { ok: true, avatarId: null });
      }

      if (method === 'PUT') {
        const limU = rateLimiter.check(`av:u:${user.userId}`, 5, 10 * 60_000);
        const limI = rateLimiter.check(`av:ip:${clientIp}`, 10, 10 * 60_000);
        if (!limU.allowed || !limI.allowed) {
          return sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(Math.max(limU.retryAfterSec, limI.retryAfterSec)) });
        }
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'image/png') {
          return sendJson(res, 415, { error: 'unsupported_media_type' });
        }
        const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
        if (ce && ce !== 'identity') {
          return sendJson(res, 415, { error: 'unsupported_content_encoding' });
        }
        const permit = avatarService.acquireReadWorkerPermit();
        if (!permit) {
          return sendJson(res, 503, { error: 'avatar_processing_busy' }, { 'retry-after': '5' });
        }
        let rawPng;
        try {
          rawPng = await readBoundedBody(req, MAX_AVATAR_BYTES, BODY_READ_TIMEOUT_MS);
        } catch (err) {
          permit.release();
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
        try {
          const saved = await avatarService.commitCanonicalUserAvatar({
            userId: user.userId,
            expectedKeyHash: user.keyHash,
            expectedGeneration: user.policyGeneration,
            rawPngBuffer: rawPng,
            permit,
            testHooks: testHooks?.avatarCommitHooks || null
          });
          return sendJson(res, 200, {
            ok: true,
            avatarId: saved.avatarId,
            avatarUrl: saved.user.showOnLeaderboard ? `/portal/avatars/${saved.avatarId}.png` : '/portal/api/me/avatar'
          });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'avatar_invalid' });
        }
      }
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    // --- Admin authentication & management ---
    if (method === 'POST' && pathname === '/portal/api/admin/login') {
      const lim = rateLimiter.check(`admlogin:${clientIp}`, 10, 10 * 60_000);
      if (!lim.allowed) {
        return sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(lim.retryAfterSec) });
      }
      try {
        assertExactOrigin(req);
        const body = await readJsonPayload(req);
        const pwd = typeof body.password === 'string' ? body.password : '';
        if (!pwd || !timingSafeEqualText(pwd, config.adminPassword)) {
          return sendJson(res, 401, { error: 'invalid_credentials' });
        }
        const sess = db.createAdminSession(config.adminSessionTtlMs);
        const cookieParts = [
          `${adminCookieName}=${sess.sid}`,
          'HttpOnly',
          'Path=/',
          'SameSite=Strict',
          `Max-Age=${Math.floor(config.adminSessionTtlMs / 1000)}`
        ];
        if (config.cookieSecure) cookieParts.push('Secure');
        return sendJson(res, 200, {
          ok: true,
          csrfToken: sess.csrfToken,
          expiresAt: sess.expiresAt
        }, { 'set-cookie': cookieParts.join('; ') });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    if (method === 'GET' && pathname === '/portal/api/admin/me') {
      try {
        const { session } = requireAdminAuth(req, { requireCsrf: false });
        return sendJson(res, 200, {
          ok: true,
          authenticated: true,
          csrfToken: session.csrfToken,
          owner: db.getOwnerSettings(),
          approvedAvatarColors: APPROVED_AVATAR_COLORS
        });
      } catch (err) {
        return sendJson(res, err.status || 401, { error: err.code });
      }
    }

    if (method === 'POST' && pathname === '/portal/api/admin/logout') {
      try {
        const { sid } = requireAdminAuth(req, { requireCsrf: true });
        db.deleteAdminSession(sid);
        const cookieParts = [`${adminCookieName}=`, 'HttpOnly', 'Path=/', 'SameSite=Strict', 'Max-Age=0'];
        if (config.cookieSecure) cookieParts.push('Secure');
        return sendJson(res, 200, { ok: true }, { 'set-cookie': cookieParts.join('; ') });
      } catch (err) {
        return sendJson(res, err.status || 401, { error: err.code });
      }
    }

    if (pathname === '/portal/api/admin/invites') {
      try {
        requireAdminAuth(req, { requireCsrf: method !== 'GET' });
      } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }

      if (method === 'GET') {
        return sendJson(res, 200, { ok: true, invites: db.listInvites() });
      }
      if (method === 'POST') {
        try {
          const body = await readJsonPayload(req);
          const customCode = (typeof body.customCode === 'string' && body.customCode.trim())
            ? body.customCode.trim()
            : null;
          const created = await db.createInvite({
            note: body.note,
            maxUses: body.maxUses !== undefined ? Number(body.maxUses) : 1,
            expiresAt: body.expiresAt || null,
            customCode
          });
          return sendJson(res, 201, { ok: true, invite: created });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    const inviteMatch = pathname.match(/^\/portal\/api\/admin\/invites\/([^/]+)$/);
    if (inviteMatch && (method === 'PATCH' || method === 'DELETE')) {
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      try {
        if (method === 'DELETE') {
          await db.deleteInvite(inviteMatch[1]);
          return sendJson(res, 200, { ok: true });
        }
        const body = await readJsonPayload(req);
        const updated = await db.updateInvite(inviteMatch[1], {
          active: body.active,
          note: body.note,
          maxUses: body.maxUses
        });
        return sendJson(res, 200, { ok: true, invite: updated });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    if (pathname === '/portal/api/admin/users' && method === 'GET') {
      try { requireAdminAuth(req, { requireCsrf: false }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      const users = db.listUsers({ includeDeleted: false }).map((u) => ({
        userId: u.userId,
        nickname: u.nickname,
        avatarColor: u.avatarColor,
        avatarId: u.avatarId,
        keyPrefix: u.keyPrefix,
        status: u.status,
        showOnLeaderboard: u.showOnLeaderboard,
        syncMode: u.syncMode,
        maxDevices: u.maxDevices,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt
      }));
      return sendJson(res, 200, { ok: true, users });
    }

    const userAvatarAdminMatch = pathname.match(/^\/portal\/api\/admin\/users\/([^/]+)\/avatar$/);
    if (userAvatarAdminMatch && method === 'DELETE') {
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      try {
        await avatarService.deleteUserAvatar(userAvatarAdminMatch[1]);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    const userRotateAdminMatch = pathname.match(/^\/portal\/api\/admin\/users\/([^/]+)\/rotate-key$/);
    if (userRotateAdminMatch && method === 'POST') {
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      try {
        const rotated = await db.rotateUserKey(userRotateAdminMatch[1]);
        gateway.destroyMinimalSseForUser(userRotateAdminMatch[1], { onlyKeyHash: rotated.oldKeyHash });
        fullTenantManager.destroyPrivateSseForUser(userRotateAdminMatch[1], { onlyKeyHash: rotated.oldKeyHash });
        return sendJson(res, 200, { ok: true, key: rotated.key, keyPrefix: rotated.user.keyPrefix });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    const userMatch = pathname.match(/^\/portal\/api\/admin\/users\/([^/]+)$/);
    if (userMatch) {
      const targetUid = userMatch[1];
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }

      if (method === 'PATCH') {
        try {
          const body = await readJsonPayload(req);
          const patch = { actor: 'admin' };
          if (Object.hasOwn(body, 'nickname')) {
            const norm = normalizeAndValidateNickname(body.nickname);
            patch.nickname = norm.nickname;
            patch.nicknameNorm = norm.nicknameNorm;
          }
          if (Object.hasOwn(body, 'avatarColor')) {
            patch.avatarColor = validateAvatarColor(body.avatarColor);
          }
          if (Object.hasOwn(body, 'showOnLeaderboard')) {
            if (typeof body.showOnLeaderboard !== 'boolean') return sendJson(res, 400, { error: 'invalid_show_on_leaderboard' });
            patch.showOnLeaderboard = body.showOnLeaderboard;
          }
          if (Object.hasOwn(body, 'status')) {
            if (!['active', 'disabled'].includes(body.status)) return sendJson(res, 400, { error: 'invalid_status' });
            patch.status = body.status;
          }
          if (Object.hasOwn(body, 'maxDevices')) {
            patch.maxDevices = Number(body.maxDevices);
          }
          if (Object.hasOwn(body, 'enableFullSync')) {
            if (body.enableFullSync === true) {
              // Consent symmetry rule: admin CANNOT unilaterally enable full collection!
              return sendJson(res, 403, { error: 'member_consent_required' });
            }
            if (body.enableFullSync !== false) {
              return sendJson(res, 400, { error: 'invalid_enable_full_sync' });
            }
          }

          let updated = db.getUserById(targetUid);
          if (!updated || updated.status === 'deleted') {
            return sendJson(res, 404, { error: 'user_not_found' });
          }

          if (Object.keys(patch).length > 1) {
            updated = await db.updateUserProfile(targetUid, patch);
            if (updated.status === 'disabled') {
              gateway.destroyMinimalSseForUser(targetUid);
              fullTenantManager.destroyPrivateSseForUser(targetUid);
            }
            avatarService.syncGateMapFromDb();
            snapshotEngine.bumpVisibilityRevision('admin_user_update');
          }

          if (body.enableFullSync === false && updated.syncMode === 'full') {
            const began = await db.beginDowngradeToMinimal(targetUid, { actor: 'admin' });
            gateway.destroyMinimalSseForUser(targetUid);
            fullTenantManager.destroyPrivateSseForUser(targetUid);
            if (!began.alreadyMinimal) {
              updated = await minimalStore.executeDowngradeScrub(began.user, {
                stopFullHubFn: (uid) => fullTenantManager.stopTenant(uid)
              });
              snapshotEngine.bumpVisibilityRevision('admin_downgrade_minimal');
            }
          }

          return sendJson(res, 200, { ok: true, user: updated });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }

      if (method === 'DELETE') {
        try {
          // Tombstone-first delete: block new starts -> destroy SSE -> drain Hub -> remove dir & avatar!
          const tomb = await db.markUserDeletedTombstone(targetUid);
          avatarService.syncGateMapFromDb();
          snapshotEngine.bumpVisibilityRevision('admin_user_delete');
          gateway.destroyMinimalSseForUser(targetUid);
          await minimalStore.fenceAndDrain(targetUid);
          await fullTenantManager.stopTenant(targetUid);

          const tDir = minimalStore.tenantDir(targetUid);
          if (fs.existsSync(tDir)) {
            fs.rmSync(tDir, { recursive: true, force: true });
          }
          if (tomb.oldAvatarId) {
            const avPath = path.join(config.dataDir, 'avatars', `${tomb.oldAvatarId}.png`);
            try { fs.unlinkSync(avPath); } catch (_) {}
          }
          return sendJson(res, 200, { ok: true, deleted: targetUid });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }

      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (pathname === '/portal/api/admin/owner' && method === 'PATCH') {
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      try {
        const body = await readJsonPayload(req);
        const patch = {};
        if (Object.hasOwn(body, 'nickname')) {
          patch.nickname = normalizeAndValidateNickname(body.nickname).nickname;
        }
        if (Object.hasOwn(body, 'avatarColor')) {
          patch.avatarColor = validateAvatarColor(body.avatarColor);
        }
        if (Object.hasOwn(body, 'showOnLeaderboard')) {
          if (typeof body.showOnLeaderboard !== 'boolean') return sendJson(res, 400, { error: 'invalid_show_on_leaderboard' });
          patch.showOnLeaderboard = body.showOnLeaderboard;
        }
        const owner = await db.updateOwnerSettings(patch);
        avatarService.syncGateMapFromDb();
        snapshotEngine.bumpVisibilityRevision('admin_owner_update');
        return sendJson(res, 200, { ok: true, owner });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    if (pathname === '/portal/api/admin/owner/avatar') {
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      if (method === 'DELETE') {
        const resDel = await avatarService.deleteOwnerAvatar();
        return sendJson(res, 200, { ok: true, owner: resDel.owner });
      }
      if (method === 'PUT') {
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'image/png') return sendJson(res, 415, { error: 'unsupported_media_type' });
        const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
        if (ce && ce !== 'identity') return sendJson(res, 415, { error: 'unsupported_content_encoding' });
        const ownerCur = db.getOwnerSettings();
        const permit = avatarService.acquireReadWorkerPermit();
        if (!permit) return sendJson(res, 503, { error: 'avatar_processing_busy' }, { 'retry-after': '5' });
        let rawPng;
        try {
          rawPng = await readBoundedBody(req, MAX_AVATAR_BYTES, BODY_READ_TIMEOUT_MS);
        } catch (err) {
          permit.release();
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
        try {
          const saved = await avatarService.commitCanonicalOwnerAvatar({
            expectedGeneration: ownerCur.policyGeneration,
            rawPngBuffer: rawPng,
            permit,
            testHooks: testHooks?.avatarCommitHooks || null
          });
          return sendJson(res, 200, { ok: true, avatarId: saved.avatarId, owner: saved.owner });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'avatar_invalid' });
        }
      }
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (pathname === '/portal/api/admin/raffle') {
      if (method === 'GET') {
        try { requireAdminAuth(req, { requireCsrf: false }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
        return sendJson(res, 200, { ok: true, ...db.getRaffleState() });
      }
      if (method === 'PATCH') {
        try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
        try {
          const body = await readJsonPayload(req, 4096);
          if (!Object.hasOwn(body, 'prizeChoice')) {
            return sendJson(res, 400, { error: 'invalid_prize_choice' });
          }
          const next = await db.updateRafflePrizeChoice(body.prizeChoice);
          snapshotEngine.broadcastRaffleEvent(next);
          return sendJson(res, 200, { ok: true, ...next });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }
      if (method === 'DELETE') {
        try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
        try {
          const next = await db.resetRaffleState();
          snapshotEngine.broadcastRaffleEvent(next);
          return sendJson(res, 200, { ok: true, ...next });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
        }
      }
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (pathname === '/portal/api/admin/raffle/draw') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }
      try { requireAdminAuth(req, { requireCsrf: true }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      try {
        const body = await readJsonPayload(req, 1024 * 1024);
        sanitizeRafflePassphrase(body.passphrase);
        const snap = await snapshotEngine.getLatestSnapshot();
        const members = Array.isArray(snap?.members) ? snap.members : [];
        const nowMs = typeof testHooks?.nowFn === 'function' ? testHooks.nowFn() : Date.now();
        const next = await db.saveRaffleDraw((nextRound) => computeDeterministicRaffleDraw({
          members,
          passphrase: body.passphrase,
          round: nextRound,
          nowIso: new Date(nowMs).toISOString()
        }));
        snapshotEngine.broadcastRaffleEvent(next);
        return sendJson(res, 200, { ok: true, ...next });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    if (pathname === '/portal/api/admin/metrics' && method === 'GET') {
      try { requireAdminAuth(req, { requireCsrf: false }); } catch (err) { return sendJson(res, err.status || 401, { error: err.code }); }
      const mem = process.memoryUsage();
      return sendJson(res, 200, {
        ok: true,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        eventLoopLagP99Ms: Number((loopHistogram.percentile(99) / 1e6).toFixed(2)),
        policyBackupRev: db.getPolicyBackupRev(),
        snapshot: snapshotEngine.getMetrics(),
        fullTenants: fullTenantManager.getMetrics(),
        avatars: avatarService.getMetrics(),
        uptimeSec: Math.floor(process.uptime())
      });
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  const publicServer = http.createServer((req, res) => {
    const startNs = process.hrtime.bigint();
    let pathname = '/';
    res.once('finish', () => {
      const ms = Number((process.hrtime.bigint() - startNs) / 1_000_000n);
      logClosedEvent(req.method || 'OTHER', pathname, res.statusCode, ms);
    });

    if (shuttingDown) {
      return sendJson(res, 503, { error: 'portal_shutting_down' }, { connection: 'close' });
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://portal.local');
      pathname = urlObj.pathname;
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid_url' });
    }

    const clientIp = resolveClientIp(req, config.trustedIngressCidrs);

    (async () => {
      if (pathname === '/api/v1/usage/summary') {
        await handleUsageSummaryApi(req, res, urlObj, clientIp);
        return;
      }
      if (pathname.startsWith('/api/')) {
        await gateway.handleApiRequest(req, res, urlObj, clientIp);
        return;
      }
      if (pathname.startsWith('/portal/api/')) {
        await handlePortalApi(req, res, urlObj, clientIp);
        return;
      }
      if (pathname.startsWith('/portal/avatars/')) {
        await handlePortalAvatarRoute(req, res, pathname);
        return;
      }
      if (pathname.startsWith('/internal/')) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html') {
          serveStaticAsset(req, res, 'index.html', 'text/html; charset=utf-8');
          return;
        }
        const versionedAssetCache = urlObj.searchParams.get('v')
          ? 'public, max-age=604800, immutable'
          : null;
        if (pathname === '/style.css') {
          serveStaticAsset(req, res, 'style.css', 'text/css; charset=utf-8', versionedAssetCache);
          return;
        }
        if (pathname === '/app.js') {
          serveStaticAsset(req, res, 'app.js', 'application/javascript; charset=utf-8', versionedAssetCache);
          return;
        }
        if (pathname === '/cast.js') {
          serveStaticAsset(req, res, 'cast.js', 'application/javascript; charset=utf-8', versionedAssetCache);
          return;
        }
        if (pathname === '/hits.js') {
          serveStaticAsset(req, res, 'hits.js', 'application/javascript; charset=utf-8', versionedAssetCache);
          return;
        }
        const castMatch = pathname.match(CAST_ASSET_RE);
        if (castMatch) {
          const fname = castMatch[1];
          const ct = fname.endsWith('.svg') ? 'image/svg+xml; charset=utf-8' : 'image/webp';
          serveStaticAsset(req, res, path.join('cast-assets', fname), ct, 'public, max-age=86400');
          return;
        }
        if (pathname === '/favicon.svg') {
          serveStaticAsset(req, res, 'favicon.svg', 'image/svg+xml; charset=utf-8');
          return;
        }
        if (pathname === '/favicon.png') {
          serveStaticAsset(req, res, 'favicon.png', 'image/png');
          return;
        }
        if (pathname === '/favicon.ico') {
          serveStaticAsset(req, res, 'favicon.ico', 'image/x-icon');
          return;
        }
      }
      sendJson(res, 404, { error: 'not_found' });
    })().catch(() => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(res, 500, { error: 'internal_error' });
      }
    });
  });

  // Loopback-only internal server for readiness probe & host-triggered backup coordinator
  const internalServer = http.createServer((req, res) => {
    let urlObj;
    try { urlObj = new URL(req.url || '/', 'http://127.0.0.1'); } catch (_) {
      return sendJson(res, 400, { error: 'invalid_url' });
    }
    if (req.method === 'GET' && urlObj.pathname === '/portal/api/ready') {
      if (ready && !shuttingDown) {
        return sendJson(res, 200, { ok: true, ready: true });
      }
      return sendJson(res, 503, { ok: false, ready: false });
    }
    if (req.method === 'POST' && urlObj.pathname === '/internal/backup/run') {
      backupCoordinator.runBackup(testHooks?.backupHooks || null).then((result) => {
        sendJson(res, 200, result);
      }).catch((err) => {
        sendJson(res, err.status || 500, { error: err.code || 'backup_failed' });
      });
      return;
    }
    return sendJson(res, 404, { error: 'not_found' });
  });

  async function start() {
    await new Promise((resolve, reject) => {
      publicServer.once('error', reject);
      publicServer.listen(config.port, config.host, () => {
        publicServer.off('error', reject);
        resolve();
      });
    });
    await new Promise((resolve, reject) => {
      internalServer.once('error', reject);
      internalServer.listen(config.internalPort, config.internalHost, () => {
        internalServer.off('error', reject);
        resolve();
      });
    });
    ready = true;
    // Warm initial snapshot without blocking server bind
    snapshotEngine.scheduleRebuild('startup').catch(() => {});
    quotaIntelService.start();
    sub2apiQuotaService.refreshIfNeeded(true);
    return {
      port: publicServer.address().port,
      internalPort: internalServer.address().port
    };
  }

  /**
   * Deterministic SIGTERM shutdown:
   * 1. shuttingDown = true (reject new admissions)
   * 2. Immediately close all public & private SSE streams
   * 3. Stop HTTP servers, drain avatar workers, flush & stop all active full tenant Hubs
   * 4. Close SQLite WAL & release instance lock
   */
  async function stop() {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;

    snapshotEngine.close();
    quotaIntelService.close();
    gateway.close();

    const closeHttp = (srv) => new Promise((resolve) => {
      const deadline = setTimeout(() => {
        try { srv.closeAllConnections(); } catch (_) {}
        resolve();
      }, 4000);
      deadline.unref();
      srv.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      try { srv.closeIdleConnections?.(); } catch (_) {}
    });

    await Promise.all([
      closeHttp(publicServer),
      closeHttp(internalServer),
      avatarService.close(),
      fullTenantManager.shutdown()
    ]);

    rateLimiter.close();
    loopHistogram.disable();
    db.close();
    if (instanceLock) instanceLock.release();
  }

  return {
    config,
    db,
    minimalStore,
    fullTenantManager,
    avatarService,
    snapshotEngine,
    quotaIntelService,
    sub2apiQuotaService,
    backupCoordinator,
    gateway,
    publicServer,
    internalServer,
    start,
    stop
  };
}

if (require.main === module) {
  createPortalServer().then(async (app) => {
    const bound = await app.start();
    process.stdout.write(JSON.stringify({
      ts: new Date().toISOString(),
      event: 'portal_started',
      port: bound.port,
      internalPort: bound.internalPort
    }) + '\n');

    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.once(sig, () => {
        app.stop().then(() => process.exit(0)).catch(() => process.exit(1));
      });
    }
  }).catch((err) => {
    process.stderr.write(`Portal startup failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { createPortalServer, CSP_HEADER, classifyRouteLabel };
