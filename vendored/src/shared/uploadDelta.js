'use strict';

const { applyStatsPatch } = require('./hubDelta');

const UPLOAD_HEADER = 'x-token-monitor-upload';
const UPLOAD_VERSION = '1';
// Normalization can expand compact sessions several times over, so the Worker
// also bounds the stored record against its Durable Object limit. Baseline
// storage defaults to 16 times this value.
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

function uploadError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

// Ephemeral, bounded wire baselines, separate from normalized device storage.
// Eviction/restart needs no journal: the sender recovers with a complete ingest.
function createUploadBaselines({ maxEntries = 32, maxBytes = 16 * MAX_UPLOAD_BYTES } = {}) {
  const entries = new Map();
  const payloadBytesCache = new WeakMap();
  const utf8ByteLength = (str) => typeof Buffer !== 'undefined' ? Buffer.byteLength(str, 'utf8') : new TextEncoder().encode(str).byteLength;
  let bytes = 0;

  function measuredBytes(obj) {
    if (obj && typeof obj === 'object') {
      const cached = payloadBytesCache.get(obj);
      if (cached !== undefined) return cached;
      const size = utf8ByteLength(JSON.stringify(obj));
      payloadBytesCache.set(obj, size);
      return size;
    }
    return utf8ByteLength(JSON.stringify(obj));
  }

  function forget(deviceId) {
    const previous = entries.get(deviceId);
    if (previous) bytes -= previous.bytes;
    entries.delete(deviceId);
  }

  function commit(deviceId, payload) {
    forget(deviceId);
    const size = measuredBytes(payload);
    if (size > MAX_UPLOAD_BYTES || size > maxBytes || maxEntries < 1) return undefined;
    while (entries.size >= maxEntries || bytes + size > maxBytes) forget(entries.keys().next().value);
    const revision = globalThis.crypto.randomUUID();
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
    if (measuredBytes(payload) > MAX_UPLOAD_BYTES) throw uploadError('payload_too_large', 413);
    const previous = entries.get(payload.deviceId);
    if (!previous || payload.baseRevision !== previous.revision) throw uploadError('upload_baseline_mismatch', 409);
    let next;
    try { next = applyStatsPatch(previous.value, payload.patch); }
    catch (_) { throw uploadError('invalid_upload_delta', 400); }
    if (!next || Array.isArray(next) || typeof next !== 'object'
      || String(next.deviceId || next.id || '') !== payload.deviceId) throw uploadError('invalid_upload_delta', 400);
    if (measuredBytes(next) > MAX_UPLOAD_BYTES) throw uploadError('payload_too_large', 413);
    return next;
  }

  return { prepare, commit, forget, clear() { entries.clear(); bytes = 0; } };
}

module.exports = { UPLOAD_HEADER, UPLOAD_VERSION, MAX_UPLOAD_BYTES, createUploadBaselines };
