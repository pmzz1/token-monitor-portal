'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { URL } = require('node:url');
const zlib = require('node:zlib');

const CACHE_FILENAME = 'quota-intel-cache.json';
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REDIRECTS = 2;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 TokenRankPortal/2.14';
const VALID_TONES = new Set(['danger', 'hot', 'mid', 'cool']);

function cleanString(raw, maxLen) {
  if (raw === undefined || raw === null) return '';
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

function inferPlatformKey(raw) {
  const s = String(raw || '').toLowerCase();
  if (/(codex|gpt|openai|astra|sol|terra)/.test(s)) return 'openai';
  if (/(antigravity|gemini|carbon|neon|hydrogen|google)/.test(s)) return 'google';
  if (/(claude|opus|sonnet|fable|haiku|anthropic)/.test(s)) return 'claude';
  return 'other';
}

function sanitizeAlert(rawItem) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return null;
  const date = cleanString(rawItem.date, 16);
  const badge = cleanString(rawItem.badge, 16);
  const model = cleanString(rawItem.model || rawItem.title, 64);
  const tier = cleanString(rawItem.tier || rawItem.plan, 32);
  const before = cleanString(rawItem.before, 32);
  const after = cleanString(rawItem.after, 32);
  const detail = cleanString(rawItem.detail || rawItem.summary, 96);

  if (!model || (!after && !detail)) return null;

  const rawDir = cleanString(rawItem.direction, 8).toLowerCase();
  const direction = rawDir === 'up' || (!rawDir && badge.startsWith('+')) ? 'up' : 'down';
  const platform = inferPlatformKey(`${rawItem.platform || ''} ${model} ${tier}`);

  return {
    date,
    direction,
    badge,
    platform,
    model,
    tier,
    before,
    after,
    detail
  };
}

function sanitizeBar(rawBar) {
  if (!rawBar || typeof rawBar !== 'object' || Array.isArray(rawBar)) return null;
  const model = cleanString(rawBar.model || rawBar.name, 40);
  const multiplier = cleanString(rawBar.multiplier, 20);
  if (!model || !multiplier) return null;

  const rawTone = cleanString(rawBar.tone, 12).toLowerCase();
  const tone = VALID_TONES.has(rawTone) ? rawTone : 'mid';
  const numPct = Number(rawBar.widthPct);
  const clamped = Number.isFinite(numPct) ? Math.min(100, Math.max(2, numPct)) : 50;
  const widthPct = Math.round(clamped * 10) / 10;
  const weekly = cleanString(rawBar.weekly, 24);

  return {
    model,
    multiplier,
    tone,
    widthPct,
    weekly
  };
}

function sanitizeCard(rawCard) {
  if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) return null;
  const platform = cleanString(rawCard.platform, 40);
  if (!platform) return null;

  const vendor = inferPlatformKey(platform);
  const refPlan = cleanString(rawCard.refPlan || rawCard.tier, 40);
  const note = cleanString(rawCard.note, 96);
  const rawBars = Array.isArray(rawCard.bars) ? rawCard.bars : [];
  const bars = [];
  for (const rb of rawBars) {
    if (bars.length >= 6) break;
    const b = sanitizeBar(rb);
    if (b) bars.push(b);
  }
  if (bars.length === 0) return null;

  return {
    platform,
    vendor,
    refPlan,
    note,
    bars
  };
}

function sanitizeQuotaIntelPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('quota_intel_invalid_root');
  }
  const alerts = [];
  for (const item of (Array.isArray(raw.alerts) ? raw.alerts : [])) {
    if (alerts.length >= 6) break;
    const clean = sanitizeAlert(item);
    if (clean) alerts.push(clean);
  }

  const cards = [];
  for (const item of (Array.isArray(raw.cards) ? raw.cards : [])) {
    if (cards.length >= 6) break;
    const clean = sanitizeCard(item);
    if (clean) cards.push(clean);
  }

  if (alerts.length === 0 && cards.length === 0) {
    throw new Error('quota_intel_empty_payload');
  }

  const schemaNum = Number(raw.schemaVersion);
  return {
    schemaVersion: Number.isFinite(schemaNum) && schemaNum > 0 ? Math.trunc(schemaNum) : 1,
    updatedAt: cleanString(raw.updatedAt, 40),
    sourceDate: cleanString(raw.sourceDate, 16),
    hasAlert: Boolean(raw.hasAlert),
    alerts,
    cards
  };
}

function decodeCompressedBody(buf, contentEncoding) {
  const enc = String(contentEncoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  throw new Error(`quota_intel_unsupported_encoding_${enc}`);
}

function fetchUrlOnce(targetUrl, { headers = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      return reject(err);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reject(new Error(`quota_intel_unsupported_protocol_${parsed.protocol}`));
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
      timeout: timeoutMs
    }, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      let total = 0;
      let aborted = false;

      res.on('data', (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          aborted = true;
          res.destroy();
          reject(new Error('quota_intel_response_too_large'));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        if (aborted) return;
        resolve({
          status,
          headers: res.headers || {},
          body: Buffer.concat(chunks, total)
        });
      });

      res.on('error', (err) => {
        if (!aborted) reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('quota_intel_timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

class QuotaIntelService {
  constructor({
    url = '',
    dataDir = '',
    pollIntervalMs = 15 * 60 * 1000,
    timeoutMs = 8000,
    nowFn = () => Date.now()
  } = {}) {
    this.url = String(url || '').trim();
    this.dataDir = dataDir ? path.resolve(dataDir) : '';
    this.cacheFile = this.dataDir ? path.join(this.dataDir, CACHE_FILENAME) : '';
    this.pollIntervalMs = Number(pollIntervalMs) > 0 ? Math.max(5000, Number(pollIntervalMs)) : 0;
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
    this.nowFn = nowFn;

    this.data = null;
    this.etag = '';
    this.lastModified = '';
    this.fetchedAt = null;
    this.lastCheckedAt = null;
    this.lastError = null;
    this.closed = false;
    this.timer = null;
    this._inflightPromise = null;

    this._loadDiskCache();
  }

  _loadDiskCache() {
    if (!this.cacheFile) return;
    try {
      if (!fs.existsSync(this.cacheFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      const clean = sanitizeQuotaIntelPayload(parsed.data);
      this.data = clean;
      this.etag = cleanString(parsed.etag, 256);
      this.lastModified = cleanString(parsed.lastModified, 128);
      this.fetchedAt = cleanString(parsed.fetchedAt, 40) || null;
    } catch (_) {
      // Ignore corrupt or incompatible disk cache
    }
  }

  _saveDiskCache() {
    if (!this.cacheFile || !this.data) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      const payload = JSON.stringify({
        data: this.data,
        etag: this.etag,
        lastModified: this.lastModified,
        fetchedAt: this.fetchedAt
      });
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch (_) {
      // Read-only or transient write failure keeps in-memory cache intact
    }
  }

  start() {
    if (this.closed || !this.url) return;
    this.refresh('startup').catch(() => {});
    if (this.pollIntervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        if (this.closed) return;
        this.refresh('poll').catch(() => {});
      }, this.pollIntervalMs);
      this.timer.unref();
    }
  }

  close() {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async refresh(reason = 'manual') {
    if (this.closed || !this.url) {
      return { ok: false, skipped: true, available: Boolean(this.data) };
    }
    if (this._inflightPromise) return this._inflightPromise;

    this._inflightPromise = this._fetchAndUpdate(reason).finally(() => {
      this._inflightPromise = null;
    });
    return this._inflightPromise;
  }

  async _fetchAndUpdate() {
    let currentUrl = this.url;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const reqHeaders = {
          'user-agent': DEFAULT_USER_AGENT,
          'accept': 'application/json',
          'accept-encoding': 'gzip, deflate, identity'
        };
        if (this.etag) reqHeaders['if-none-match'] = this.etag;
        if (this.lastModified) reqHeaders['if-modified-since'] = this.lastModified;

        const resp = await fetchUrlOnce(currentUrl, {
          headers: reqHeaders,
          timeoutMs: this.timeoutMs
        });
        if (this.closed) return { ok: false, aborted: true, available: Boolean(this.data) };

        if ([301, 302, 307, 308].includes(resp.status) && resp.headers.location && hop < MAX_REDIRECTS) {
          currentUrl = new URL(resp.headers.location, currentUrl).toString();
          continue;
        }

        const nowIso = new Date(this.nowFn()).toISOString();
        this.lastCheckedAt = nowIso;

        if (resp.status === 304) {
          if (resp.headers.etag) this.etag = cleanString(resp.headers.etag, 256);
          if (resp.headers['last-modified']) this.lastModified = cleanString(resp.headers['last-modified'], 128);
          this.lastError = null;
          return { ok: true, status: 304, notModified: true, available: Boolean(this.data) };
        }

        if (resp.status !== 200) {
          throw new Error(`quota_intel_http_${resp.status}`);
        }

        const rawBuf = decodeCompressedBody(resp.body, resp.headers['content-encoding']);
        const parsed = JSON.parse(rawBuf.toString('utf8'));
        const clean = sanitizeQuotaIntelPayload(parsed);

        this.data = clean;
        this.etag = cleanString(resp.headers.etag, 256);
        this.lastModified = cleanString(resp.headers['last-modified'], 128);
        this.fetchedAt = nowIso;
        this.lastError = null;
        this._saveDiskCache();

        return { ok: true, status: 200, updated: true, available: true };
      }
      throw new Error('quota_intel_too_many_redirects');
    } catch (err) {
      this.lastError = err && err.message ? err.message : 'quota_intel_fetch_failed';
      return { ok: false, error: this.lastError, available: Boolean(this.data) };
    }
  }

  getPublicPayload() {
    return {
      ok: true,
      available: Boolean(this.data),
      fetchedAt: this.fetchedAt,
      data: this.data
    };
  }
}

module.exports = {
  QuotaIntelService,
  sanitizeQuotaIntelPayload,
  inferPlatformKey
};
