'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_QUOTA_FILE_BYTES = 64 * 1024;
const TOKEN_DECIMAL_RE = /^\d{1,24}$/;
const MAX_RANK_GROUP = 100;

function cleanLabel(raw, maxLen = 32) {
  if (raw === undefined || raw === null) return '';
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen).trim() : s;
}

function sanitizeTokenBigIntStr(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return '0';
    const s = BigInt(Math.trunc(raw)).toString();
    return TOKEN_DECIMAL_RE.test(s) ? s : null;
  }
  const s = String(raw ?? '').trim();
  if (!TOKEN_DECIMAL_RE.test(s)) return null;
  return BigInt(s).toString();
}

function sanitizePercent(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const clamped = Math.min(100, Math.max(0, n));
  return Math.round(clamped * 10) / 10;
}

// A malformed ranking must not hide a valid quota or skew the share denominator.
// Check uniqueness internally. The public order conveys rank without group IDs.
function sanitizeRanking(raw, totalTokens) {
  if (!Array.isArray(raw) || raw.length > MAX_RANK_GROUP + 1) return undefined;
  const groups = new Set();
  const ranking = [];
  let sum = 0n;
  for (const row of raw) {
    const group = row?.group;
    if (!Number.isInteger(group) || group < 0 || group > MAX_RANK_GROUP || groups.has(group)) return undefined;
    if (typeof row.usedTokens !== 'string' || !TOKEN_DECIMAL_RE.test(row.usedTokens)) return undefined;
    const tokens = BigInt(row.usedTokens);
    if (tokens === 0n) return undefined;
    sum += tokens;
    if (sum > totalTokens) return undefined;
    groups.add(group);
    ranking.push(tokens);
  }
  return ranking
    .sort((a, b) => a === b ? 0 : a > b ? -1 : 1)
    .map(tokens => ({ usedTokens: tokens.toString() }));
}

function sanitizeSub2apiQuotaPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sub2api_quota_invalid_root');
  }
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  let totalTokens = 0n;
  let weightedPctSum = 0;

  for (const entry of rawItems) {
    if (items.length >= 8) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const usedTokens = sanitizeTokenBigIntStr(entry.usedTokens);
    const weeklyUsedPercent = sanitizePercent(entry.weeklyUsedPercent);
    if (usedTokens === null || weeklyUsedPercent === null) continue;
    const label = cleanLabel(entry.label, 32) || 'Pro 200';
    items.push({
      label,
      usedTokens,
      weeklyUsedPercent
    });
    totalTokens += BigInt(usedTokens);
    weightedPctSum += weeklyUsedPercent;
  }

  if (items.length === 0) {
    throw new Error('sub2api_quota_empty_items');
  }

  const avgPct = Math.round((weightedPctSum / items.length) * 10) / 10;
  const updatedAt = cleanLabel(raw.updatedAt, 40) || null;
  const ranking = sanitizeRanking(raw.ranking, totalTokens);

  return {
    updatedAt,
    data: {
      usedTokens: totalTokens.toString(),
      weeklyUsedPercent: items.length === 1 ? items[0].weeklyUsedPercent : avgPct,
      items,
      ...(ranking !== undefined ? { ranking } : {})
    }
  };
}

class Sub2apiQuotaService {
  constructor({
    filePath = '',
    minStatIntervalMs = 5000,
    nowFn = () => Date.now()
  } = {}) {
    this.filePath = filePath ? path.resolve(String(filePath).trim()) : '';
    this.minStatIntervalMs = Math.max(0, Number(minStatIntervalMs) || 0);
    this.nowFn = nowFn;

    this.lastStatCheckMs = 0;
    this.lastMtimeMs = -1;
    this.lastSize = -1;
    this.updatedAt = null;
    this.data = null;
    this.lastError = null;
  }

  refreshIfNeeded(force = false) {
    if (!this.filePath) {
      return { ok: false, skipped: true, available: false };
    }
    const now = this.nowFn();
    if (!force && this.lastStatCheckMs > 0 && (now - this.lastStatCheckMs) < this.minStatIntervalMs) {
      return { ok: true, cached: true, available: Boolean(this.data) };
    }
    this.lastStatCheckMs = now;

    let st;
    try {
      st = fs.statSync(this.filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.data = null;
        this.updatedAt = null;
        this.lastMtimeMs = -1;
        this.lastSize = -1;
        this.lastError = null;
        return { ok: true, available: false };
      }
      this.lastError = err && err.message ? err.message : 'sub2api_quota_stat_failed';
      return { ok: false, error: this.lastError, available: Boolean(this.data) };
    }

    if (!st.isFile() || st.size <= 0 || st.size > MAX_QUOTA_FILE_BYTES) {
      this.lastError = 'sub2api_quota_invalid_file_size';
      return { ok: false, error: this.lastError, available: Boolean(this.data) };
    }

    if (!force && st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize && this.data) {
      return { ok: true, cached: true, available: true };
    }

    try {
      const rawText = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(rawText);
      const clean = sanitizeSub2apiQuotaPayload(parsed);
      this.data = clean.data;
      this.updatedAt = clean.updatedAt || new Date(st.mtimeMs).toISOString();
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
      this.lastError = null;
      return { ok: true, updated: true, available: true };
    } catch (err) {
      this.lastError = err && err.message ? err.message : 'sub2api_quota_parse_failed';
      return { ok: false, error: this.lastError, available: Boolean(this.data) };
    }
  }

  getPublicPayload() {
    this.refreshIfNeeded(false);
    return {
      ok: true,
      available: Boolean(this.data),
      updatedAt: this.updatedAt,
      data: this.data
    };
  }
}

module.exports = {
  Sub2apiQuotaService,
  sanitizeSub2apiQuotaPayload
};
