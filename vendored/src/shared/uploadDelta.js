'use strict';

const { applyStatsPatch } = require('./hubDelta');

const UPLOAD_HEADER = 'x-token-monitor-upload';
const UPLOAD_VERSION = '1';
// Normalization can expand compact sessions several times over, so the Worker
// also bounds the stored record against its Durable Object limit. Baseline
// storage is capped at 32 MiB per hub so 8 MiB single-device uploads cannot
// expand the cache to 128 MiB.
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BASELINE_BYTES = 32 * 1024 * 1024;
const WIRE_PERIOD_NAMES = ['today', 'month', 'allTime'];
const IMMUTABLE_WIRE_SESSIONS = new WeakSet();

function isPlainJsonObject(val) {
  if (val === null || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  return typeof val.toJSON !== 'function';
}

function markImmutableWirePeriod(period) {
  if (!period || typeof period !== 'object') return;
  const sessions = period.sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
  for (const session of Object.values(sessions)) {
    if (isPlainJsonObject(session)) IMMUTABLE_WIRE_SESSIONS.add(session);
  }
}

function markImmutableWireRecord(record) {
  if (!record || typeof record !== 'object') return record;
  for (const name of WIRE_PERIOD_NAMES) {
    if (Object.prototype.hasOwnProperty.call(record, name)) markImmutableWirePeriod(record[name]);
  }
  if (record.periods && typeof record.periods === 'object') {
    for (const name of WIRE_PERIOD_NAMES) {
      if (Object.prototype.hasOwnProperty.call(record.periods, name)) markImmutableWirePeriod(record.periods[name]);
    }
  }
  return record;
}

function uploadError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

// Ephemeral, bounded wire baselines, separate from normalized device storage.
// Eviction/restart needs no journal: the sender recovers with a complete ingest.
function createUploadBaselines({
  maxEntries = 32,
  maxUploadBytes = MAX_UPLOAD_BYTES,
  maxBytes = Math.min(MAX_UPLOAD_BASELINE_BYTES, 16 * maxUploadBytes)
} = {}) {
  const entries = new Map();
  // Physically isolated WeakMap for wire-format payload byte accounting only
  // (never shared with normalized store.devices byte accounting).
  const wirePayloadBytesCache = new WeakMap();
  const wireKeyBytesCache = new Map();
  const utf8ByteLength = (str) => typeof Buffer !== 'undefined' ? Buffer.byteLength(str, 'utf8') : new TextEncoder().encode(str).byteLength;
  let bytes = 0;

  function keyJsonBytes(key) {
    let cached = wireKeyBytesCache.get(key);
    if (cached !== undefined) return cached;
    cached = utf8ByteLength(JSON.stringify(key));
    if (wireKeyBytesCache.size > 4096) wireKeyBytesCache.clear();
    wireKeyBytesCache.set(key, cached);
    return cached;
  }

  function leafBytes(val) {
    if (val !== null && typeof val === 'object') {
      let cached = wirePayloadBytesCache.get(val);
      if (cached !== undefined) return cached;
      cached = utf8ByteLength(JSON.stringify(val));
      wirePayloadBytesCache.set(val, cached);
      return cached;
    }
    return utf8ByteLength(JSON.stringify(val));
  }

  function plainMapBytes(mapObj) {
    let cached = wirePayloadBytesCache.get(mapObj);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(mapObj)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += utf8ByteLength(propJson) - 2;
        count += 1;
        continue;
      }
      total += keyJsonBytes(k) + 1 + leafBytes(v);
      count += 1;
    }
    if (count > 1) total += count - 1;
    wirePayloadBytesCache.set(mapObj, total);
    return total;
  }

  function wirePeriodBytes(period) {
    let cached = wirePayloadBytesCache.get(period);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(period)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += utf8ByteLength(propJson) - 2;
        count += 1;
        continue;
      }
      const vBytes = ((k === 'sessions' || k === 'projects') && isPlainJsonObject(v))
        ? plainMapBytes(v)
        : leafBytes(v);
      total += keyJsonBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    wirePayloadBytesCache.set(period, total);
    return total;
  }

  function wirePeriodsContainerBytes(periods) {
    let cached = wirePayloadBytesCache.get(periods);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(periods)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += utf8ByteLength(propJson) - 2;
        count += 1;
        continue;
      }
      const vBytes = ((k === 'today' || k === 'month' || k === 'allTime') && isPlainJsonObject(v))
        ? wirePeriodBytes(v)
        : leafBytes(v);
      total += keyJsonBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    wirePayloadBytesCache.set(periods, total);
    return total;
  }

  function measuredBytes(obj) {
    if (!isPlainJsonObject(obj)) return leafBytes(obj);
    let cached = wirePayloadBytesCache.get(obj);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += utf8ByteLength(propJson) - 2;
        count += 1;
        continue;
      }
      let vBytes;
      if (k === 'periods' && isPlainJsonObject(v)) vBytes = wirePeriodsContainerBytes(v);
      else if ((k === 'today' || k === 'month' || k === 'allTime') && isPlainJsonObject(v)) vBytes = wirePeriodBytes(v);
      else vBytes = leafBytes(v);
      total += keyJsonBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    wirePayloadBytesCache.set(obj, total);
    return total;
  }

  function forget(deviceId) {
    const previous = entries.get(deviceId);
    if (previous) bytes -= previous.bytes;
    entries.delete(deviceId);
  }

  function commit(deviceId, payload) {
    forget(deviceId);
    const size = measuredBytes(payload);
    if (size > maxUploadBytes || size > maxBytes || maxEntries < 1) return undefined;
    while (entries.size >= maxEntries || bytes + size > maxBytes) forget(entries.keys().next().value);
    const revision = globalThis.crypto.randomUUID();
    markImmutableWireRecord(payload);
    // applyStatsPatch is copy-on-write and never mutates the baseline object, so
    // keeping the parsed value avoids JSON.parse(2 MiB) on every incoming delta.
    entries.set(deviceId, { value: payload, bytes: size, revision });
    bytes += size;
    return { version: 1, revision };
  }

  function prepare(payload) {
    if (!payload || typeof payload.deviceId !== 'string' || !payload.deviceId
      || typeof payload.baseRevision !== 'string' || !Array.isArray(payload.patch)
      || payload.patch.length > 20000) throw uploadError('invalid_upload_delta', 400);
    if (measuredBytes(payload) > maxUploadBytes) throw uploadError('payload_too_large', 413);
    const previous = entries.get(payload.deviceId);
    if (!previous || payload.baseRevision !== previous.revision) throw uploadError('upload_baseline_mismatch', 409);
    let next;
    try { next = applyStatsPatch(previous.value, payload.patch); }
    catch (_) { throw uploadError('invalid_upload_delta', 400); }
    if (!next || Array.isArray(next) || typeof next !== 'object'
      || String(next.deviceId || next.id || '') !== payload.deviceId) throw uploadError('invalid_upload_delta', 400);
    if (measuredBytes(next) > maxUploadBytes) throw uploadError('payload_too_large', 413);
    markImmutableWireRecord(next);
    return next;
  }

  return {
    prepare,
    commit,
    forget,
    clear() { entries.clear(); bytes = 0; },
    getBytes: () => bytes,
    getEntryCount: () => entries.size,
    maxBytes,
    maxUploadBytes
  };
}

module.exports = {
  UPLOAD_HEADER,
  UPLOAD_VERSION,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_BASELINE_BYTES,
  IMMUTABLE_WIRE_SESSIONS,
  markImmutableWireRecord,
  createUploadBaselines
};
