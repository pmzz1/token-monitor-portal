'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const { sha256Hex } = require('./db');
const { WireNumberError } = require('./wireNumbers');
const { currentHubBuild } = require('../vendored/src/shared/hubBuildIdentity');

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // Exact 2 MiB (minimal tenants)
const MAX_FULL_UPLOAD_BYTES = 8 * 1024 * 1024; // Exact 8 MiB (authenticated Owner & full tenants)
const KNOWN_SHARED_SYNC_KINDS = new Set(['modelAliases', 'customPricing', 'limitAccountPresentation']);
const FORBIDDEN_QUERY_CRED_KEYS = new Set(['secret', 'token', 'key', 'auth', 'authorization', 'x-token-monitor-secret', 'api_key', 'apikey']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'
]);
const STRIP_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'authorization', 'x-token-monitor-secret', 'cookie', 'host',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'true-client-ip'
]);

function timingSafeEqualText(actual, expected) {
  const a = crypto.createHash('sha256').update(String(actual ?? ''), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(expected ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  if (statusCode === 413) {
    res.shouldKeepAlive = false;
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(body.byteLength),
    ...(statusCode === 413 ? { connection: 'close' } : {}),
    ...extraHeaders
  });
  res.end(body);
}

/**
 * Inspects `req.rawHeaders` directly to reject duplicate auth headers, malformed Bearer syntax,
 * conflicting dual-channel credentials, or forbidden query-string credentials.
 */
function extractAndValidateHubAuth(req, urlObj) {
  for (const k of urlObj.searchParams.keys()) {
    if (FORBIDDEN_QUERY_CRED_KEYS.has(k.toLowerCase())) {
      throw Object.assign(new Error('query_credentials_forbidden'), { status: 400, code: 'query_credentials_forbidden' });
    }
  }

  const raw = req.rawHeaders || [];
  const authValues = [];
  const secretHeaderValues = [];

  for (let i = 0; i < raw.length; i += 2) {
    const name = String(raw[i] || '').toLowerCase();
    const val = String(raw[i + 1] || '');
    if (name === 'authorization') authValues.push(val);
    else if (name === 'x-token-monitor-secret') secretHeaderValues.push(val);
  }

  if (authValues.length > 1 || secretHeaderValues.length > 1) {
    throw Object.assign(new Error('duplicate_auth_header'), { status: 400, code: 'duplicate_auth_header' });
  }

  let bearerSecret = null;
  if (authValues.length === 1) {
    const v = authValues[0].trim();
    if (!/^bearer\s+\S+$/i.test(v)) {
      throw Object.assign(new Error('malformed_auth_header'), { status: 400, code: 'malformed_auth_header' });
    }
    bearerSecret = v.slice(7).trim();
  }

  let headerSecret = null;
  if (secretHeaderValues.length === 1) {
    const v = secretHeaderValues[0].trim();
    if (!v) {
      throw Object.assign(new Error('malformed_auth_header'), { status: 400, code: 'malformed_auth_header' });
    }
    headerSecret = v;
  }

  if (bearerSecret !== null && headerSecret !== null && !timingSafeEqualText(bearerSecret, headerSecret)) {
    throw Object.assign(new Error('conflicting_auth_headers'), { status: 400, code: 'conflicting_auth_headers' });
  }

  const secret = bearerSecret ?? headerSecret;
  return { present: secret !== null, secret: secret || '' };
}

function checkIdentityContentEncoding(req) {
  const ce = String(req.headers['content-encoding'] || '').trim().toLowerCase();
  if (ce && ce !== 'identity') {
    throw Object.assign(new Error('unsupported_content_encoding'), { status: 415, code: 'unsupported_content_encoding' });
  }
}

function readBoundedBody(req, maxBytes = MAX_UPLOAD_BYTES, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error('body_read_timeout'), { status: 408, code: 'body_read_timeout' }));
      try { req.destroy(); } catch (_) {}
    }, timeoutMs);
    timer.unref();

    function done(err, buf) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buf);
    }

    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        done(Object.assign(new Error('payload_too_large'), { status: 413, code: 'payload_too_large' }));
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(null, Buffer.concat(chunks, bytes)));
    req.on('error', (err) => done(err));
    req.on('aborted', () => done(Object.assign(new Error('request_aborted'), { status: 499, code: 'request_aborted' })));
  });
}

function buildSanitizedForwardHeaders(req, upstreamSecret, bodyBuf = null) {
  const connTokens = new Set();
  const connVal = String(req.headers.connection || '');
  if (connVal) {
    for (const tok of connVal.split(',')) {
      const t = tok.trim().toLowerCase();
      if (t) connTokens.add(t);
    }
  }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (STRIP_REQUEST_HEADERS.has(lk) || connTokens.has(lk)) continue;
    if (lk === 'content-length' && bodyBuf !== null) continue;
    headers[lk] = v;
  }
  headers.authorization = `Bearer ${upstreamSecret}`;
  if (bodyBuf !== null) {
    headers['content-length'] = String(bodyBuf.byteLength);
  }
  return headers;
}

function sanitizeUpstreamResponseHeaders(rawHeaders) {
  const connTokens = new Set();
  const connVal = String(rawHeaders.connection || '');
  if (connVal) {
    for (const tok of connVal.split(',')) {
      const t = tok.trim().toLowerCase();
      if (t) connTokens.add(t);
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk) || connTokens.has(lk)) continue;
    // Strip upstream Access-Control-* headers by default!
    if (lk.startsWith('access-control-')) continue;
    out[lk] = v;
  }
  out['cache-control'] = 'no-store';
  out['x-content-type-options'] = 'nosniff';
  return out;
}

function isAllowedHubRoute(method, pathname) {
  if (method === 'OPTIONS') return true;
  if (method === 'GET' && ['/api/health', '/api/stats', '/api/devices', '/api/history', '/api/stats/stream', '/api/sync/content', '/api/subscriptions', '/api/all-time-projects', '/api/fixed-ranges', '/api/system'].includes(pathname)) {
    return true;
  }
  if (method === 'POST' && ['/api/ingest', '/api/ingest/delta', '/api/ingest/compact'].includes(pathname)) {
    return true;
  }
  if (method === 'PUT' && ['/api/all-time-projects', '/api/fixed-ranges', '/api/subscriptions', '/api/v2/subscriptions', '/api/system'].includes(pathname)) {
    return true;
  }
  if ((method === 'GET' || method === 'PUT') && /^\/api\/sync\/settings\/(modelAliases|customPricing|limitAccountPresentation)$/.test(pathname)) {
    return true;
  }
  if (method === 'PUT' && /^\/api\/sync\/titles\/[^/]+$/.test(pathname)) {
    return true;
  }
  if (method === 'DELETE' && /^\/api\/devices\/[^/]+$/.test(pathname)) {
    return true;
  }
  return false;
}

function isHubMutation(method, pathname) {
  return method === 'POST' || method === 'PUT' || method === 'DELETE';
}

function isLeaderboardAffectingMutation(method, pathname) {
  if (method === 'POST' && (pathname === '/api/ingest' || pathname === '/api/ingest/delta' || pathname === '/api/ingest/compact')) {
    return true;
  }
  if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
    return true;
  }
  if (method === 'PUT' && pathname === '/api/sync/settings/modelAliases') {
    return true;
  }
  return false;
}

function emptyMinimalStatsDocument() {
  const emptyPeriod = {
    totalTokens: 0,
    costUsd: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    clients: {},
    clientCosts: {},
    models: {},
    modelCosts: {},
    projects: {},
    sessions: {}
  };
  return {
    deviceCount: 0,
    onlineCount: 0,
    devices: [],
    today: { ...emptyPeriod },
    month: { ...emptyPeriod },
    allTime: { ...emptyPeriod },
    subscriptionsUpdatedAt: '',
    syncSettingsRevisions: {},
    allTimeProjectRevisions: {},
    fixedRangeRevisions: {},
    generatedAt: new Date().toISOString()
  };
}

class HubGateway {
  constructor({
    config,
    db,
    rateLimiter,
    minimalStore,
    fullTenantManager,
    snapshotEngine
  }) {
    this.config = config;
    this.db = db;
    this.rateLimiter = rateLimiter;
    this.minimalStore = minimalStore;
    this.fullTenantManager = fullTenantManager;
    this.snapshotEngine = snapshotEngine;

    this.activeTenantUploads = 0;
    this.minimalSseSockets = new Map(); // userId -> Set<{ socket, res, timer, keyHash }>
    this.ownerTarget = new URL(config.ownerHubUrl);
    this.maxFullUploadBytes = Number(config.maxFullUploadBytes ?? MAX_FULL_UPLOAD_BYTES);
    this.loopbackAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 128,
      maxFreeSockets: 32,
      timeout: 60000
    });
  }

  destroyMinimalSseForUser(userId, { onlyKeyHash = null } = {}) {
    const set = this.minimalSseSockets.get(userId);
    if (!set) return 0;
    let count = 0;
    for (const entry of Array.from(set)) {
      if (onlyKeyHash && entry.keyHash !== onlyKeyHash) continue;
      set.delete(entry);
      clearInterval(entry.timer);
      try { entry.res.end(); } catch (_) {}
      try { entry.socket.destroy(); } catch (_) {}
      count += 1;
    }
    if (set.size === 0) this.minimalSseSockets.delete(userId);
    return count;
  }

  destroyAllMinimalSse() {
    for (const uid of Array.from(this.minimalSseSockets.keys())) {
      this.destroyMinimalSseForUser(uid);
    }
  }

  close() {
    this.destroyAllMinimalSse();
    this.loopbackAgent.destroy();
  }

  _proxyHttpRequest({ hostname, port, upstreamSecret, method, pathWithQuery, req, res, bodyBuf = null, isSse = false, onSseSocket = null, _retried = false }) {
    return new Promise((resolve) => {
      if (isSse && (req.destroyed || res.destroyed || res.closed)) {
        resolve({ status: 499, ok: false });
        return;
      }

      let gotResponse = false;
      let settled = false;
      let responseStatus = isSse ? 499 : 502;
      let onDownstreamClose = null;
      let onDownstreamDrain = null;

      const finish = (ok, statusOverride) => {
        if (settled) return;
        settled = true;
        if (onDownstreamClose) {
          res.off('close', onDownstreamClose);
          onDownstreamClose = null;
        }
        if (onDownstreamDrain) {
          res.off('drain', onDownstreamDrain);
          onDownstreamDrain = null;
        }
        resolve({ status: statusOverride !== undefined ? statusOverride : responseStatus, ok });
      };

      const headers = buildSanitizedForwardHeaders(req, upstreamSecret, bodyBuf);
      const upstreamReq = http.request({
        hostname,
        port,
        path: pathWithQuery,
        method,
        headers,
        agent: (isSse || _retried) ? false : this.loopbackAgent,
        timeout: isSse ? 0 : 25000
      }, (upstreamRes) => {
        gotResponse = true;
        if (isSse && (req.destroyed || res.destroyed || res.closed || !res.socket || res.socket.destroyed)) {
          try { upstreamRes.destroy(); } catch (_) {}
          try { upstreamReq.destroy(); } catch (_) {}
          return finish(false, 499);
        }

        const status = upstreamRes.statusCode || 502;
        responseStatus = status;
        const isSseStream = isSse && status === 200;
        const respHeaders = sanitizeUpstreamResponseHeaders(upstreamRes.headers);
        if (isSseStream) {
          respHeaders['x-accel-buffering'] = 'no';
          respHeaders['connection'] = 'keep-alive';
        }
        if (!res.writableEnded && !res.destroyed && !res.closed) {
          res.writeHead(status, respHeaders);
        }
        if (isSseStream && typeof onSseSocket === 'function') {
          if (req.destroyed || res.destroyed || res.closed || !res.socket || res.socket.destroyed) {
            try { upstreamRes.destroy(); } catch (_) {}
            try { upstreamReq.destroy(); } catch (_) {}
            return finish(false, 499);
          }
          onSseSocket(res.socket, upstreamReq);
        }

        let drainPaused = false;
        onDownstreamDrain = () => {
          drainPaused = false;
          if (!settled && !upstreamRes.destroyed) {
            upstreamRes.resume();
          }
        };

        upstreamRes.on('data', (chunk) => {
          if (isSseStream && (res.writableEnded || res.destroyed || res.closed)) {
            try { upstreamRes.destroy(); } catch (_) {}
            try { upstreamReq.destroy(); } catch (_) {}
            finish(true);
            return;
          }
          if (!res.writableEnded && !res.destroyed) {
            const canContinue = res.write(chunk);
            if (!canContinue && isSseStream && !drainPaused) {
              drainPaused = true;
              upstreamRes.pause();
              res.once('drain', onDownstreamDrain);
            }
          }
        });
        upstreamRes.on('end', () => {
          if (!res.writableEnded && !res.destroyed) res.end();
          finish(true, status);
        });
        upstreamRes.on('error', () => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          finish(false, status);
        });
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('upstream_timeout'));
      });
      upstreamReq.on('error', (err) => {
        if (settled) return;
        if (!isSse && !_retried && !gotResponse && upstreamReq.reusedSocket
          && (!err || err.message !== 'upstream_timeout')
          && !res.headersSent && !res.writableEnded && !res.destroyed) {
          settled = true;
          this._proxyHttpRequest({
            hostname,
            port,
            upstreamSecret,
            method,
            pathWithQuery,
            req,
            res,
            bodyBuf,
            isSse,
            onSseSocket,
            _retried: true
          }).then(resolve);
          return;
        }
        if (!res.headersSent && !res.writableEnded && !res.destroyed && !res.closed) {
          sendJson(res, 502, { error: 'upstream_unavailable' });
        } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
          try { res.destroy(); } catch (_) {}
        }
        finish(false, 502);
      });

      if (isSse) {
        onDownstreamClose = () => {
          try { upstreamReq.destroy(); } catch (_) {}
          finish(true);
        };
        res.once('close', onDownstreamClose);
      }

      // NOTE: For mutating requests, do NOT abort upstreamReq when client disconnects after forwarding,
      // so the per-tenant write lock remains held until the upstream Hub settles!
      if (bodyBuf !== null) {
        upstreamReq.end(bodyBuf);
      } else {
        upstreamReq.end();
      }
    });
  }

  async handleApiRequest(req, res, urlObj, clientIp) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (!isAllowedHubRoute(method, pathname)) {
      return sendJson(res, 404, { error: 'not_found' });
    }

    let auth;
    try {
      auth = extractAndValidateHubAuth(req, urlObj);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.code || 'bad_auth_header' });
    }

    // Credential-absent GET /api/health -> synthetic response (ZERO Owner calls, ZERO tenant starts!)
    if (method === 'GET' && pathname === '/api/health' && !auth.present) {
      return sendJson(res, 200, {
        ok: true,
        role: 'hub',
        runtime: 'node-hub',
        version: 1,
        hubBuild: currentHubBuild('node-hub'),
        secretRequired: true,
        now: new Date().toISOString()
      });
    }

    if (!auth.present) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }

    // Check Owner secret FIRST (dedicated Owner channel — never competes with tenant permits!)
    if (timingSafeEqualText(auth.secret, this.config.ownerSecret)) {
      return this._handleOwnerRequest(req, res, urlObj);
    }

    // Lookup friend tenant by key hash
    const keyHash = sha256Hex(auth.secret);
    const user = this.db.getUserByKeyHash(keyHash);
    if (!user || user.status !== 'active') {
      const lim = this.rateLimiter.check(`invkey:${clientIp}`, 60, 60_000);
      if (!lim.allowed) {
        return sendJson(res, 429, { error: 'rate_limited' }, { 'retry-after': String(lim.retryAfterSec) });
      }
      return sendJson(res, 401, { error: 'unauthorized' });
    }

    // Fence any tenant currently in downgrade_pending or upgrade_pending
    if (user.syncMode === 'downgrade_pending' || user.syncMode === 'upgrade_pending') {
      return sendJson(res, 409, { error: 'sync_mode_transition_in_progress' }, { 'retry-after': '2' });
    }

    if (user.syncMode === 'minimal') {
      return this._handleMinimalTenantRequest(user, req, res, urlObj);
    }

    if (user.syncMode === 'full') {
      return this._handleFullTenantRequest(user, req, res, urlObj);
    }

    return sendJson(res, 403, { error: 'forbidden' });
  }

  _proxyOwnerDevicesNormalized(req, res, pathWithQuery, _retried = false) {
    return new Promise((resolve) => {
      let gotResponse = false;
      let settled = false;
      const headers = buildSanitizedForwardHeaders(req, this.config.ownerSecret, null);
      const upstreamReq = http.request({
        hostname: this.ownerTarget.hostname,
        port: Number(this.ownerTarget.port) || 80,
        path: pathWithQuery,
        method: 'GET',
        headers,
        agent: _retried ? false : this.loopbackAgent,
        timeout: 25000
      }, (upstreamRes) => {
        gotResponse = true;
        const status = upstreamRes.statusCode || 502;
        const respHeaders = sanitizeUpstreamResponseHeaders(upstreamRes.headers);
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          let outBuf = Buffer.concat(chunks);
          if (status === 200 && outBuf.length > 0) {
            try {
              const isGzip = String(upstreamRes.headers['content-encoding'] || '').trim().toLowerCase() === 'gzip';
              const decoded = isGzip ? zlib.gunzipSync(outBuf) : outBuf;
              const parsed = JSON.parse(decoded.toString('utf8'));
              if (parsed && Array.isArray(parsed.devices)) {
                let mutated = false;
                for (const dev of parsed.devices) {
                  if (dev && typeof dev === 'object' && dev.historyAvailable === true
                    && !Object.hasOwn(dev, 'history') && dev.allTimeTokensUnavailable !== true
                    && ['today', 'month', 'allTime'].every((p) => (
                      Number(dev.periods?.[p]?.totalTokens ?? dev[p]?.totalTokens ?? 0) === 0
                      && Number(dev.periods?.[p]?.costUsd ?? dev[p]?.costUsd ?? 0) === 0
                    ))) {
                    dev.history = {
                      daily: [],
                      monthly: [],
                      summary: { activeDays: 0, activeDaysComplete: true },
                      dailyTotals: []
                    };
                    mutated = true;
                  }
                }
                if (mutated) {
                  const jsonBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
                  outBuf = isGzip ? zlib.gzipSync(jsonBuf, { level: zlib.constants.Z_BEST_SPEED }) : jsonBuf;
                  respHeaders['content-length'] = String(outBuf.byteLength);
                }
              }
            } catch (_) {
              // Forward unmodified upstream bytes if payload shape is non-JSON
            }
          }
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(status, respHeaders);
            res.end(outBuf);
          }
          settled = true;
          resolve({ status, ok: true });
        });
        upstreamRes.on('error', () => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          settled = true;
          resolve({ status, ok: false });
        });
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('upstream_timeout'));
      });
      upstreamReq.on('error', (err) => {
        if (settled) return;
        if (!_retried && !gotResponse && upstreamReq.reusedSocket
          && (!err || err.message !== 'upstream_timeout')
          && !res.headersSent && !res.writableEnded && !res.destroyed) {
          settled = true;
          this._proxyOwnerDevicesNormalized(req, res, pathWithQuery, true).then(resolve);
          return;
        }
        settled = true;
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(res, 502, { error: 'upstream_unavailable' });
        }
        resolve({ status: 502, ok: false });
      });
      upstreamReq.end();
    });
  }

  async _handleOwnerRequest(req, res, urlObj) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;
    const isMut = isHubMutation(method, pathname);
    const isSse = method === 'GET' && pathname === '/api/stats/stream';

    if (method === 'GET' && pathname === '/api/devices') {
      return this._proxyOwnerDevicesNormalized(req, res, urlObj.pathname + urlObj.search);
    }

    if (isSse && (req.destroyed || res.destroyed || res.closed)) {
      return;
    }

    let bodyBuf = null;
    if (isMut && method !== 'DELETE') {
      try {
        checkIdentityContentEncoding(req);
        const maxBodyBytes = pathname === '/api/system' ? 4096 : this.maxFullUploadBytes;
        bodyBuf = await readBoundedBody(req, maxBodyBytes);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    const result = await this._proxyHttpRequest({
      hostname: this.ownerTarget.hostname,
      port: Number(this.ownerTarget.port) || 80,
      upstreamSecret: this.config.ownerSecret,
      method,
      pathWithQuery: urlObj.pathname + urlObj.search,
      req,
      res,
      bodyBuf,
      isSse
    });

    // Only leaderboard-affecting Owner mutations mark Owner dirty for snapshot rebuild!
    if (isLeaderboardAffectingMutation(method, pathname) && result.status >= 200 && result.status < 300) {
      this.snapshotEngine.markOwnerDirty();
    }
  }

  async _handleMinimalTenantRequest(user, req, res, urlObj) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        role: 'hub',
        runtime: 'node-hub',
        version: 1,
        hubBuild: currentHubBuild('node-hub'),
        mode: 'minimal',
        deviceCount: this.minimalStore.getDeviceCount(user.userId),
        secretRequired: true,
        now: new Date().toISOString()
      });
    }

    if (method === 'GET' && pathname === '/api/sync/content') {
      return sendJson(res, 200, {
        ok: true,
        version: 1,
        sessionTitles: { enabled: false, scopedCleanup: true },
        sharedSettings: false
      });
    }

    if (pathname === '/api/subscriptions' || pathname === '/api/v2/subscriptions' || pathname === '/api/system' || /^\/api\/sync\/settings\//.test(pathname)) {
      return sendJson(res, 403, { error: 'full_sync_required' });
    }

    if (pathname === '/api/all-time-projects' || pathname === '/api/fixed-ranges') {
      if (method === 'GET') return sendJson(res, 404, { error: 'not_found' });
      return sendJson(res, 403, { error: 'full_sync_required' });
    }

    if (method === 'PUT' && /^\/api\/sync\/titles\//.test(pathname)) {
      return sendJson(res, 403, { error: 'full_sync_required' });
    }

    if (method === 'GET' && pathname === '/api/stats') {
      return sendJson(res, 200, emptyMinimalStatsDocument());
    }

    if (method === 'GET' && pathname === '/api/devices') {
      return sendJson(res, 200, { devices: [] });
    }

    if (method === 'GET' && pathname === '/api/history') {
      return sendJson(res, 200, { daily: [], monthly: [], summary: { activeDays: 0, activeDaysComplete: true } });
    }

    if (method === 'GET' && pathname === '/api/stats/stream') {
      if (req.destroyed || res.destroyed || res.closed) return;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });
      const stats = emptyMinimalStatsDocument();
      res.write(`event: snapshot\ndata: ${JSON.stringify({ type: 'stats', reason: 'snapshot', stats, at: new Date().toISOString() })}\n\n`);
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        try { res.write(': hb\n\n'); } catch (_) {}
      }, 30000);
      timer.unref();

      let set = this.minimalSseSockets.get(user.userId);
      if (!set) {
        set = new Set();
        this.minimalSseSockets.set(user.userId, set);
      }
      const entry = { socket: res.socket, res, timer, keyHash: user.keyHash };
      set.add(entry);
      const cleanup = () => {
        clearInterval(timer);
        set.delete(entry);
        if (set.size === 0) this.minimalSseSockets.delete(user.userId);
      };
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    // Delta & compact in minimal mode: return 409 upload_baseline_mismatch with ZERO write side effects!
    if (method === 'POST' && (pathname === '/api/ingest/delta' || pathname === '/api/ingest/compact')) {
      return sendJson(res, 409, { error: 'upload_baseline_mismatch' });
    }

    if (method === 'POST' && pathname === '/api/ingest') {
      if (this.activeTenantUploads >= this.config.maxTenantUploadConcurrency) {
        return sendJson(res, 503, { error: 'upload_concurrency_limit' }, { 'retry-after': '5' });
      }
      this.activeTenantUploads += 1;
      try {
        checkIdentityContentEncoding(req);
        const bodyBuf = await readBoundedBody(req, MAX_UPLOAD_BYTES);
        const ack = await this.minimalStore.ingest(user, bodyBuf.toString('utf8'));
        const wantsMinimal = String(req.headers['x-token-monitor-response'] || '').trim().toLowerCase() === 'minimal';
        return sendJson(res, 200, wantsMinimal ? ack : { ...ack, stats: emptyMinimalStatsDocument() });
      } catch (err) {
        const status = err.status || (err instanceof WireNumberError ? 400 : 400);
        return sendJson(res, status, { error: err.code || 'bad_request' });
      } finally {
        this.activeTenantUploads = Math.max(0, this.activeTenantUploads - 1);
      }
    }

    if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
      let rawId;
      try {
        rawId = decodeURIComponent(pathname.slice('/api/devices/'.length));
      } catch (_) {
        return sendJson(res, 400, { error: 'invalid_device_id' });
      }
      try {
        await this.minimalStore.deleteDevice(user, rawId);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  async _handleFullTenantRequest(user, req, res, urlObj) {
    const method = req.method || 'GET';
    const pathname = urlObj.pathname;
    const isMut = isHubMutation(method, pathname);
    const isSse = method === 'GET' && pathname === '/api/stats/stream';

    // Acquire global tenant upload permit BEFORE buffering request body!
    let uploadPermitAcquired = false;
    let bodyBuf = null;
    if (isMut && method !== 'DELETE') {
      if (this.activeTenantUploads >= this.config.maxTenantUploadConcurrency) {
        return sendJson(res, 503, { error: 'upload_concurrency_limit' }, { 'retry-after': '5' });
      }
      this.activeTenantUploads += 1;
      uploadPermitAcquired = true;
      try {
        checkIdentityContentEncoding(req);
        const maxBodyBytes = pathname === '/api/system' ? 4096 : this.maxFullUploadBytes;
        bodyBuf = await readBoundedBody(req, maxBodyBytes);
      } catch (err) {
        this.activeTenantUploads = Math.max(0, this.activeTenantUploads - 1);
        return sendJson(res, err.status || 400, { error: err.code || 'bad_request' });
      }
    }

    try {
      if (!isMut) {
        // Read or SSE path
        if (isSse && (req.destroyed || res.destroyed || res.closed)) {
          return;
        }

        let ssePermit = null;
        if (isSse) {
          ssePermit = this.fullTenantManager.reservePrivateSsePermit();
          if (!ssePermit) {
            return sendJson(res, 503, { error: 'sse_capacity_reached' }, { 'retry-after': '15' });
          }
        }

        let lease = null;
        let unregisterSse = null;
        try {
          try {
            lease = await this.fullTenantManager.acquireLease(user, { isSse, isWrite: false });
          } catch (err) {
            const extra = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
            return sendJson(res, err.status || 503, { error: err.code || 'tenant_unavailable' }, extra);
          }

          if (req.destroyed || res.destroyed || res.closed) {
            return;
          }

          // Post-start recheck of user status / key_hash / policy_generation!
          const live = this.db.getUserById(user.userId);
          if (!live || live.status !== 'active' || live.keyHash !== user.keyHash
            || live.syncMode !== 'full' || live.policyGeneration !== user.policyGeneration) {
            return sendJson(res, 401, { error: 'unauthorized' });
          }

          await this._proxyHttpRequest({
            hostname: '127.0.0.1',
            port: lease.port,
            upstreamSecret: lease.internalSecret,
            method,
            pathWithQuery: urlObj.pathname + urlObj.search,
            req,
            res,
            isSse,
            onSseSocket: isSse ? (socket, upstreamReq) => {
              unregisterSse = ssePermit.activate(user.userId, socket, user.keyHash, user.policyGeneration, upstreamReq);
              if (!unregisterSse) {
                try { upstreamReq.destroy(); } catch (_) {}
                try { socket.destroy(); } catch (_) {}
              }
            } : null
          });
        } finally {
          if (ssePermit) ssePermit.cancel();
          if (unregisterSse) unregisterSse();
          if (lease) lease.release();
        }
        return;
      }

      // Mutating path: serialized per-tenant write lock held through upstream Hub commit!
      await this.fullTenantManager.withTenantWriteLock(user, async (liveUser) => {
        let lease;
        try {
          lease = await this.fullTenantManager.acquireLease(liveUser, { isSse: false, isWrite: true });
        } catch (err) {
          const extra = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
          sendJson(res, err.status || 503, { error: err.code || 'tenant_unavailable' }, extra);
          return;
        }

        try {
          const hub = lease.hub;

          // Route-specific authoritative deviceId admission checks inside the write lock!
          if (method === 'POST' && ['/api/ingest', '/api/ingest/delta', '/api/ingest/compact'].includes(pathname)) {
            let parsed;
            try {
              parsed = JSON.parse(bodyBuf.toString('utf8') || '{}');
            } catch (_) {
              sendJson(res, 400, { error: 'invalid_json' });
              return;
            }
            const devId = parsed && (parsed.deviceId || parsed.id) ? String(parsed.deviceId || parsed.id) : '';
            if (!devId) {
              sendJson(res, 400, { error: 'deviceId_required' });
              return;
            }
            if (!hub.hasDevice(devId) && hub.getDevices().length >= liveUser.maxDevices) {
              sendJson(res, 403, { error: 'max_devices_exceeded' });
              return;
            }
          } else if (method === 'PUT' && pathname === '/api/system') {
            let parsed;
            try {
              parsed = JSON.parse(bodyBuf.toString('utf8') || '{}');
            } catch (_) {
              sendJson(res, 400, { error: 'invalid_reading' });
              return;
            }
            const devId = parsed && typeof parsed === 'object' && typeof parsed.deviceId === 'string'
              ? parsed.deviceId
              : '';
            if (!devId.trim() || devId.length > 200 || /[\r\n]/.test(devId)) {
              sendJson(res, 400, { error: 'invalid_reading' });
              return;
            }
            if (!hub.hasDevice(devId) && hub.getDevices().length >= liveUser.maxDevices) {
              sendJson(res, 403, { error: 'max_devices_exceeded' });
              return;
            }
          } else if (method === 'PUT' && (pathname === '/api/all-time-projects' || pathname === '/api/fixed-ranges')) {
            const devId = urlObj.searchParams.get('deviceId') || '';
            if (!devId) {
              sendJson(res, 400, { error: 'deviceId_required' });
              return;
            }
            if (!hub.hasDevice(devId)) {
              sendJson(res, 403, { error: 'device_not_registered' });
              return;
            }
          } else if (method === 'PUT' && pathname.startsWith('/api/sync/titles/')) {
            let devId;
            try { devId = decodeURIComponent(pathname.slice('/api/sync/titles/'.length)); } catch (_) {
              sendJson(res, 400, { error: 'invalid_device_id' });
              return;
            }
            if (!hub.hasDevice(devId)) {
              sendJson(res, 403, { error: 'device_not_registered' });
              return;
            }
          } else if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
            let devId;
            try { devId = decodeURIComponent(pathname.slice('/api/devices/'.length)); } catch (_) {
              sendJson(res, 400, { error: 'invalid_device_id' });
              return;
            }
            // Absent-ID DELETE short-circuit: NEVER call upstream deleteDevice() -> ZERO syncTitlePolicies tombstone bloat!
            if (!hub.hasDevice(devId)) {
              sendJson(res, 200, { ok: true, deviceId: devId });
              return;
            }
          }

          const proxyRes = await this._proxyHttpRequest({
            hostname: '127.0.0.1',
            port: lease.port,
            upstreamSecret: lease.internalSecret,
            method,
            pathWithQuery: urlObj.pathname + urlObj.search,
            req,
            res,
            bodyBuf
          });

          if (isLeaderboardAffectingMutation(method, pathname) && proxyRes.status >= 200 && proxyRes.status < 300) {
            this.fullTenantManager.updatePublicCacheFromHub(liveUser.userId, hub);
          }
        } finally {
          lease.release();
        }
      });
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const extra = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        sendJson(res, err.status || 500, { error: err.code || 'internal_error' }, extra);
      }
    } finally {
      if (uploadPermitAcquired) {
        this.activeTenantUploads = Math.max(0, this.activeTenantUploads - 1);
      }
    }
  }
}

module.exports = {
  MAX_UPLOAD_BYTES,
  MAX_FULL_UPLOAD_BYTES,
  timingSafeEqualText,
  sendJson,
  extractAndValidateHubAuth,
  readBoundedBody,
  HubGateway
};
