'use strict';

const { createHash, randomUUID } = require('node:crypto');

const http = require('node:http');
const {
  createFixedRangeUploads, fixedRangeRequestPages, retireFixedRangeSnapshot, rememberFixedRangeObservation,
  hasCurrentFixedRangeObservation, withoutFixedRangeObservation
} = require('../shared/fixedRangeUploads');
const { createProjectUploads, projectSnapshotMatches, projectPageResponse, expandProjectPage } = require('../shared/projectPages');
const { dailyRangeKeys, decodeFixedRangePeriod, legacyFixedRangeView, rangesMatchDeviceDay, redactDailyRangeSnapshot, removedPagedClients, restorePagedClientSessions, FIXED_RANGE_HEADER, FIXED_RANGE_VERSION } = require('../shared/fixedRangeSync');
const { UPLOAD_HEADER, UPLOAD_VERSION, MAX_UPLOAD_BYTES, markImmutableWireRecord, createUploadBaselines } = require('../shared/uploadDelta');
const path = require('node:path');
const { URL } = require('node:url');
const {
  mergePeriods, aggregateDevices,
  mergeSyncDeviceRecord, restoreDeviceHistory,
  aggregateHistory,
  getCanonicalSessionSerializedMeta,
  stripSessionTextFromDeviceRecord
} = require('../shared/usage');
const {
  SHARED_SYNC_KINDS, emptySharedSyncDocument, nextSharedSyncDocument,
  syncContentCapability, syncSessionTitlesEnabled, normalizeTitlePolicy, nextTitlePolicy, suspendTitlePolicy, acceptsSessionTitles, parseTitlePolicyRequest, updateTitlePolicy
} = require('../shared/syncContent');
const { projectLimitPlanLabels } = require('../shared/limits/core');
const { DEFAULT_STALE_AFTER_MS } = require('../shared/syncUploadInterval');
const { deviceHistoryRevision, historyPreview, historyRevision } = require('../shared/history');
const {
  emptySubscriptionDocument,
  findUnsupportedCurrency,
  isStaleSubscriptionWrite,
  subscriptionDocument
} = require('../shared/subscriptionDisplay');
const { CURRENCY_CODES, normalizeCurrency } = require('../shared/currency');
const { currentHubBuild } = require('../shared/hubBuildIdentity');
const {
  SSE_BACKLOG_LIMIT_BYTES,
  devicesForRequest,
  encodeSseEvent,
  prepareSseFanout,
  sseClientKinds,
  sseFrameForClient,
  hubStatsContentKey,
  wantsFreshnessEvents,
  wantsDeltaEvents,
  wantsMinimalResponse
} = require('../shared/hubProtocol');
const { corsHeaders, isAuthorized, readJsonBody, sendJson, sendText } = require('../shared/http');
const { loadDotEnv, parseArgs, projectRoot, readJson, writeJsonAtomic } = require('../shared/config');
const { openHubDatabase } = require('./sqliteStore');

const DEFAULT_DATABASE = path.join(projectRoot(), 'data', 'devices.sqlite');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5000;

// Without a secret the hub cannot tell its own widget from any other caller, so it
// must not expose account identity (email/plan/key) to the network. Binding to
// loopback keeps an unauthenticated hub usable locally while refusing LAN/remote
// reach; set a secret to bind a non-loopback address and accept other devices.
function resolveBindHost(host, secret) {
  const requested = String(host || '').trim() || '0.0.0.0';
  if (secret) return requested;
  return LOOPBACK_HOSTS.has(requested.toLowerCase()) ? requested : '127.0.0.1';
}

function ifNoneMatchMatches(headerVal, etag) {
  const raw = String(headerVal || '').trim();
  if (!raw) return false;
  if (raw === '*') return true;
  return raw.split(',').some((token) => token.trim() === etag);
}

function isPlainJsonObject(val) {
  if (val === null || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  return typeof val.toJSON !== 'function';
}

function createHub({
  port = 17321,
  deployment,
  host = '0.0.0.0',
  secret = '',
  syncSessionTitles = false,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  broadcastDelayMs = 100,
  persistIntervalMs = 0,
  dataFile = DEFAULT_DATABASE,
  legacyFile = dataFile === DEFAULT_DATABASE ? path.join(projectRoot(), 'data', 'devices.json') : undefined,
  logger = console,
  maxUploadBytes = MAX_UPLOAD_BYTES,
  maxSerializedBytes = 0,
  validateCandidate = null,
  onPersistResult = null
} = {}) {
  if (!Number.isFinite(persistIntervalMs) || persistIntervalMs < 0 || persistIntervalMs > 2147483647) {
    throw new RangeError('persistIntervalMs must be a finite number between 0 and 2147483647 milliseconds');
  }
  const uploadLimitBytes = Number.isFinite(maxUploadBytes) && maxUploadBytes > 0
    ? Math.floor(maxUploadBytes)
    : MAX_UPLOAD_BYTES;
  const bootId = randomUUID();
  const serverTitlesEnabled = syncSessionTitlesEnabled(syncSessionTitles);
  const sqlite = dataFile.endsWith('.sqlite');
  let database;
  function loadStore() {
    if (sqlite) {
      database = openHubDatabase(dataFile, legacyFile, prepareStore);
      return database.store;
    }
    const snapshot = readJson(dataFile, null) || { version: 1, devices: {} };
    if (prepareStore(snapshot)) {
      snapshot.version = 1;
      snapshot.savedAt = new Date().toISOString();
      writeJsonAtomic(dataFile, snapshot, 0);
    }
    return snapshot;
  }

  function prepareStore(store) {
    if (!store.devices || typeof store.devices !== 'object') store.devices = {};
    // Subscriptions are shared by every device on this hub rather than owned by one
    // of them, so they sit beside the device map rather than inside it.
    if (!store.subscriptions || typeof store.subscriptions !== 'object') {
      store.subscriptions = emptySubscriptionDocument();
    }
    store.devices = Object.assign(Object.create(null), store.devices);
    store.syncTitlePolicies = Object.assign(Object.create(null), store.syncTitlePolicies || {});
    store.syncSettings = Object.assign(Object.create(null), store.syncSettings || {});
    store.fixedRanges = Object.assign(Object.create(null), store.fixedRanges || {});
    store.projectPages = Object.assign(Object.create(null), store.projectPages || {});
    const beforeCleanup = JSON.stringify([store.devices, store.syncTitlePolicies, store.fixedRanges]);
    for (const [id, policy] of Object.entries(store.syncTitlePolicies)) {
      if (!serverTitlesEnabled && policy?.enabled === true) store.syncTitlePolicies[id] = suspendTitlePolicy(policy);
    }
    for (const [id, record] of Object.entries(store.devices)) {
      store.devices[id] = stripSessionTextFromDeviceRecord(record, {
        preserveSessionTitles: serverTitlesEnabled && normalizeTitlePolicy(store.syncTitlePolicies[id]).enabled
      });
    }
    for (const id of Object.keys(store.fixedRanges)) {
      const snapshot = store.fixedRanges[id];
      if (snapshot.titleGeneration && !acceptsSessionTitles(serverTitlesEnabled, store.syncTitlePolicies[id], snapshot.titleGeneration)) {
        store.fixedRanges[id] = redactDailyRangeSnapshot(snapshot, store.devices[id]?.periodWindows?.today?.key)
          || retireFixedRangeSnapshot(snapshot);
      }
    }
    return JSON.stringify([store.devices, store.syncTitlePolicies, store.fixedRanges]) !== beforeCleanup;
  }

  let store = loadStore();
  const fixedRangeUploads = createFixedRangeUploads();
  const projectUploads = createProjectUploads();
  let mutationGen = 0;
  let flushedGen = 0;

  const entryJsonBytesCache = new WeakMap();
  const stringJsonBytesCache = new Map();
  const MAP_CONTAINER_KEYS = new Set(['devices', 'syncTitlePolicies', 'syncSettings', 'fixedRanges', 'projectPages']);
  const PAGED_MAP_CONTAINER_KEYS = new Set(['fixedRanges', 'projectPages']);

  function jsonStringBytes(str) {
    let cached = stringJsonBytesCache.get(str);
    if (cached !== undefined) return cached;
    cached = Buffer.byteLength(JSON.stringify(str), 'utf8');
    if (stringJsonBytesCache.size > 4096) stringJsonBytesCache.clear();
    stringJsonBytesCache.set(str, cached);
    return cached;
  }

  function jsonValueBytes(val) {
    if (val !== null && typeof val === 'object') {
      let cached = entryJsonBytesCache.get(val);
      if (cached !== undefined) return cached;
      const meta = getCanonicalSessionSerializedMeta(val);
      if (meta !== undefined) {
        entryJsonBytesCache.set(val, meta.utf8Bytes);
        return meta.utf8Bytes;
      }
      cached = Buffer.byteLength(JSON.stringify(val), 'utf8');
      entryJsonBytesCache.set(val, cached);
      return cached;
    }
    return Buffer.byteLength(JSON.stringify(val), 'utf8');
  }

  function plainRecordMapBytes(mapObj) {
    let cached = entryJsonBytesCache.get(mapObj);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(mapObj)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      total += jsonStringBytes(k) + 1 + jsonValueBytes(v);
      count += 1;
    }
    if (count > 1) total += count - 1;
    entryJsonBytesCache.set(mapObj, total);
    return total;
  }

  function periodRecordBytes(period) {
    let cached = entryJsonBytesCache.get(period);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(period)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      const vBytes = ((k === 'sessions' || k === 'projects') && isPlainJsonObject(v))
        ? plainRecordMapBytes(v)
        : jsonValueBytes(v);
      total += jsonStringBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    entryJsonBytesCache.set(period, total);
    return total;
  }

  function devicePeriodsBytes(periods) {
    let cached = entryJsonBytesCache.get(periods);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(periods)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      const vBytes = ((k === 'today' || k === 'month' || k === 'allTime') && isPlainJsonObject(v))
        ? periodRecordBytes(v)
        : jsonValueBytes(v);
      total += jsonStringBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    entryJsonBytesCache.set(periods, total);
    return total;
  }

  function deviceRecordBytes(record) {
    if (!isPlainJsonObject(record)) return jsonValueBytes(record);
    let cached = entryJsonBytesCache.get(record);
    if (cached !== undefined) return cached;
    let total = 2;
    let count = 0;
    for (const [k, v] of Object.entries(record)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      let vBytes;
      if (k === 'periods' && isPlainJsonObject(v)) vBytes = devicePeriodsBytes(v);
      else if ((k === 'today' || k === 'month' || k === 'allTime') && isPlainJsonObject(v)) vBytes = periodRecordBytes(v);
      else vBytes = jsonValueBytes(v);
      total += jsonStringBytes(k) + 1 + vBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    entryJsonBytesCache.set(record, total);
    return total;
  }

  function arrayContainerBytes(arr) {
    let cached = entryJsonBytesCache.get(arr);
    if (cached !== undefined) return cached;
    let total = 2; // []
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i];
      total += (el === undefined || typeof el === 'function' || typeof el === 'symbol')
        ? 4 // null
        : jsonValueBytes(el);
    }
    if (arr.length > 1) total += arr.length - 1;
    entryJsonBytesCache.set(arr, total);
    return total;
  }

  function pagedSnapshotBytes(val) {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)
      && typeof val.toJSON !== 'function' && Array.isArray(val.pages)) {
      let cached = entryJsonBytesCache.get(val);
      if (cached !== undefined) return cached;
      let total = 2; // {}
      let count = 0;
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
          const propJson = JSON.stringify({ [k]: v });
          if (propJson === '{}') continue;
          total += Buffer.byteLength(propJson, 'utf8') - 2;
          count += 1;
          continue;
        }
        const vBytes = k === 'pages' ? arrayContainerBytes(v) : jsonValueBytes(v);
        total += jsonStringBytes(k) + 1 + vBytes;
        count += 1;
      }
      if (count > 1) total += count - 1;
      entryJsonBytesCache.set(val, total);
      return total;
    }
    return jsonValueBytes(val);
  }

  function mapContainerBytes(mapObj, mode = 'plain') {
    let total = 2; // {}
    let count = 0;
    for (const [k, v] of Object.entries(mapObj)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      let entryBytes;
      if (mode === 'paged') entryBytes = pagedSnapshotBytes(v);
      else if (mode === 'devices') entryBytes = deviceRecordBytes(v);
      else entryBytes = jsonValueBytes(v);
      total += jsonStringBytes(k) + 1 + entryBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    return total;
  }

  function serializedBytesOf(candidateStore) {
    const stamped = {
      ...candidateStore,
      version: 1,
      savedAt: '2099-12-31T23:59:59.999Z'
    };
    let total = 3; // {}\n
    let count = 0;
    for (const [k, v] of Object.entries(stamped)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (v !== null && typeof v === 'object' && typeof v.toJSON === 'function') {
        const propJson = JSON.stringify({ [k]: v });
        if (propJson === '{}') continue;
        total += Buffer.byteLength(propJson, 'utf8') - 2;
        count += 1;
        continue;
      }
      const valBytes = (MAP_CONTAINER_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v))
        ? mapContainerBytes(v, k === 'devices' ? 'devices' : (PAGED_MAP_CONTAINER_KEYS.has(k) ? 'paged' : 'plain'))
        : jsonValueBytes(v);
      total += jsonStringBytes(k) + 1 + valBytes;
      count += 1;
    }
    if (count > 1) total += count - 1;
    return total;
  }

  function assertMutationAllowed(candidateStore, { allowShrink = false, devicesChanged = true } = {}) {
    if (devicesChanged !== false && typeof validateCandidate === 'function') {
      validateCandidate(candidateStore);
    }
    if (maxSerializedBytes > 0) {
      const nextBytes = serializedBytesOf(candidateStore);
      if (nextBytes > maxSerializedBytes) {
        if (!allowShrink || nextBytes > serializedBytesOf(store)) {
          const err = new Error('tenant_quota_exceeded');
          err.code = 'tenant_quota_exceeded';
          err.status = 413;
          throw err;
        }
      }
    }
  }
  function getProjectPages(id) {
    const snapshot = store.projectPages[id];
    return projectSnapshotMatches(store.devices[id], snapshot) ? snapshot : undefined;
  }

  function acceptProjectPage(id, payload) {
    const published = store.projectPages[id];
    const expanded = expandProjectPage(payload, published?.revision, published?.pages[payload?.page]);
    if (!expanded) return { status: 409 };
    const result = projectUploads.accept(id, expanded, store.devices[id], published);
    if (!result.snapshot) return result;
    if (createHash('sha256').update(JSON.stringify(result.snapshot.pages.flat())).digest('hex') !== result.snapshot.revision) {
      return { status: 400 };
    }
    const candidateProjectPages = { ...store.projectPages, [id]: result.snapshot };
    assertMutationAllowed({ ...store, projectPages: candidateProjectPages }, { devicesChanged: false });
    const previous = store.projectPages[id];
    store.projectPages[id] = result.snapshot;
    mutationGen += 1;
    try { queuePersist(); } catch (error) {
      if (previous) store.projectPages[id] = previous;
      else delete store.projectPages[id];
      throw error;
    }
    queueStatsBroadcast('all-time-projects');
    return result;
  }

  const legacyRangeViews = new WeakMap();
  function getFixedRanges(id) {
    const snapshot = store.fixedRanges[id];
    const device = store.devices[id];
    return snapshot?.revision && hasCurrentFixedRangeObservation(device)
      && snapshot.observedAt === device.updatedAt
      && rangesMatchDeviceDay(snapshot.ranges, device.periodWindows?.today?.key) ? snapshot : undefined;
  }

  function readFixedRange(id, name, window, revision) {
    const snapshot = getFixedRanges(id);
    if (!snapshot || snapshot.revision !== revision) return null;
    const daily = !Object.hasOwn(snapshot.ranges, name);
    const names = daily ? dailyRangeKeys(window) : [name];
    if (!names.length) return null;
    const periods = [];
    for (const key of names) {
      const range = snapshot.ranges[key];
      if (range?.start !== (daily ? key : window.start) || range.end !== (daily ? key : window.end)) return null;
      const decoded = decodeFixedRangePeriod(snapshot.ranges, snapshot.pages.slice(range.firstPage, range.firstPage + range.pageCount), key);
      if (!decoded) return null;
      periods.push(decoded);
    }
    return daily ? mergePeriods(...periods) : periods[0];
  }

  function acceptFixedRange(deviceId, payload) {
    const pages = fixedRangeRequestPages(payload);
    if (!pages) return { status: 400 };
    const preserveTitles = acceptsSessionTitles(serverTitlesEnabled, store.syncTitlePolicies[deviceId], pages[0]?.sessionTitleSyncGeneration);
    const previous = store.fixedRanges[deviceId];
    let result;
    for (const page of pages) {
      const published = previous && previous.revision === page?.revision ? {
        ...previous,
        pageCount: previous.pages.length,
        rows: previous.pages.length === 0 && page.page === 0 ? [] : previous.pages[page.page]
      } : previous;
      result = fixedRangeUploads.accept(deviceId, page, store.devices[deviceId], preserveTitles, published);
      if (result.status !== 200) return result;
    }
    if (result.snapshot) publishFixedRanges(deviceId, result.snapshot);
    return result;
  }

  function publishFixedRanges(id, snapshot) {
    const candidateFixedRanges = { ...store.fixedRanges, [id]: snapshot };
    assertMutationAllowed({ ...store, fixedRanges: candidateFixedRanges }, { devicesChanged: false });
    const previous = store.fixedRanges[id];
    store.fixedRanges[id] = snapshot;
    mutationGen += 1;
    try { queuePersist(); } catch (error) {
      if (previous) store.fixedRanges[id] = previous;
      else delete store.fixedRanges[id];
      throw error;
    }
    queueStatsBroadcast('fixed-ranges');
  }
  const systemReadings = require('../shared/system/readings').createReadings();
  const bindHost = resolveBindHost(host, secret);
  const uploadBaselines = createUploadBaselines({ maxUploadBytes: uploadLimitBytes });
  let persistTimer = null;
  let persistPending = false;
  let stopping = false;
  let stopPromise = null;

  function persist() {
    const targetGen = mutationGen;
    store.version = 1;
    store.savedAt = new Date().toISOString();
    try {
      if (sqlite) database.write(store);
      else writeJsonAtomic(dataFile, store, 0);
      const bytes = (maxSerializedBytes > 0 || typeof onPersistResult === 'function')
        ? serializedBytesOf(store)
        : 0;
      flushedGen = targetGen;
      clearTimeout(persistTimer);
      persistTimer = null;
      if (mutationGen === targetGen) persistPending = false;
      if (typeof onPersistResult === 'function') {
        try { onPersistResult({ ok: true, mutationGen, flushedGen, bytes }); } catch (_) {}
      }
    } catch (error) {
      persistPending = true;
      if (typeof onPersistResult === 'function') {
        try { onPersistResult({ ok: false, mutationGen, flushedGen, error }); } catch (_) {}
      }
      throw error;
    }
  }

  function queuePersist() {
    if (persistIntervalMs === 0) return persist();
    persistPending = true;
    // Admitted HTTP uploads can finish during stop; its final flush owns them.
    if (stopping) return;
    // Keep the first deadline: continuous uploads must not postpone saving.
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try { persist(); } catch (error) {
        (logger.error || console.error)('Hub failed to save pending device records:', error);
      }
    }, persistIntervalMs);
    persistTimer.unref();
  }

  function getStats() {
    const stats = aggregateDevices(Object.values(store.devices), staleAfterMs);
    stats.staleAfterMs = staleAfterMs;
    const history = aggregateHistory(Object.values(store.devices));
    stats.historyPreview = historyPreview(history);
    stats.historyRevision = historyRevision(history);
    stats.deviceHistoryRevision = deviceHistoryRevision(Object.values(store.devices));
    stats.allTimeProjectRevisions = Object.fromEntries(Object.keys(store.projectPages).flatMap(id => {
      const snapshot = getProjectPages(id);
      return snapshot ? [[id, snapshot.revision]] : [];
    }));
    stats.fixedRangeRevisions = Object.fromEntries(Object.keys(store.fixedRanges)
      .flatMap(id => {
        const snapshot = getFixedRanges(id);
        return snapshot ? [[id, snapshot.revision]] : [];
      }));
    // The version of the shared subscription list, never the list itself. A
    // device compares it against the copy it holds and re-reads only when it has
    // been overtaken, so learning about another device's edit costs nothing in
    // the steady state and does not put what the user pays into every frame.
    stats.subscriptionsUpdatedAt = store.subscriptions?.updatedAt || '';
    stats.syncSettingsRevisions = Object.fromEntries(SHARED_SYNC_KINDS.map((kind) => [kind, getSyncSettings(kind).revision]));
    return projectLimitPlanLabels(stats, getSyncSettings('limitAccountPresentation').value);
  }

  function getHistory() {
    return aggregateHistory(Object.values(store.devices));
  }

  function getDevices() {
    return Object.values(store.devices).map(withoutFixedRangeObservation);
  }

  const sseClients = new Set();
  const statsListeners = new Set();
  let broadcastTimer = null;
  let queuedListenerReason = '';
  let lastSseContentKey = '';
  let lastSseStats = null;
  let lastSseStatsFrameLength = 0;
  let streamRevision = 0;

  // Once write() reports backpressure, later frames still queue in order behind
  // the frame in flight, up to SSE_BACKLOG_LIMIT_BYTES. Past that budget the
  // connection skips frames and resyncs once its transport drains.
  function writeSseFrame(client, frame) {
    if (!frame) return false;
    if (client.blocked && (client.needsSnapshot || client.res.writableLength + Buffer.byteLength(frame) > client.backlogLimit)) {
      client.needsSnapshot = true;
      return false;
    }
    try {
      if (client.res.write(frame) === false && !client.blocked) {
        client.blocked = true;
        client.backlogLimit = client.res.writableLength + SSE_BACKLOG_LIMIT_BYTES;
        client.res.once('drain', client.onDrain);
      }
      return true;
    } catch (_) {
      client.cleanup();
      return false;
    }
  }

  function fanoutSseFrames(frames) {
    for (const client of sseClients) {
      if (writeSseFrame(client, sseFrameForClient(frames, client)) && client.deltaEvents) client.streamRevision = frames.revision;
    }
  }

  function notifyStatsListeners(reason, stats, at) {
    for (const listener of statsListeners) {
      try { listener(stats, reason, at); } catch (_) { /* listener errors must not break ingest */ }
    }
  }

  function cancelQueuedBroadcast() {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
    queuedListenerReason = '';
  }

  function broadcastStats(reason = 'update', { listenerReason = reason, allowFreshness = false } = {}) {
    cancelQueuedBroadcast();
    if (sseClients.size === 0 && statsListeners.size === 0) return;
    const stats = getStats();
    const at = new Date().toISOString();
    if (sseClients.size > 0) {
      const baseRevision = streamRevision;
      const clientKinds = sseClientKinds(sseClients, baseRevision);
      if (allowFreshness && !clientKinds.allClientsSyncedDelta && !lastSseContentKey && lastSseStats) {
        lastSseContentKey = hubStatsContentKey(lastSseStats);
      }
      const frames = prepareSseFanout({
        reason,
        stats,
        at,
        lastContentKey: lastSseContentKey,
        previousStats: lastSseStats,
        lastStatsFrameLength: lastSseStatsFrameLength,
        revision: ++streamRevision,
        ...clientKinds,
        allowFreshness
      });
      lastSseContentKey = frames.contentKey;
      lastSseStats = stats;
      fanoutSseFrames(frames);
      const matLen = typeof frames._materializedStatsLength === 'number'
        ? frames._materializedStatsLength
        : (frames.stats ? frames.stats.length : 0);
      if (matLen > 0) lastSseStatsFrameLength = matLen;
    }
    if (statsListeners.size === 0) return;
    // Embedded widgets add local presentation metadata to their snapshot. Do
    // not expose the immutable SSE delta baseline to those observers.
    notifyStatsListeners(listenerReason, sseClients.size > 0 ? structuredClone(stats) : stats, at);
  }

  // One usage update can commit a device record, project pages and fixed ranges.
  // Share one aggregation between them. Streams always report queued updates as
  // 'ingest'; listeners get the narrower reason when no device record changed.
  function queueStatsBroadcast(reason) {
    if (stopping || (sseClients.size === 0 && statsListeners.size === 0)) return;
    if (!queuedListenerReason || reason === 'ingest') queuedListenerReason = reason;
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastStats('ingest', { listenerReason: queuedListenerReason, allowFreshness: true });
    }, Math.max(0, Number(broadcastDelayMs) || 0));
  }

  // Transport-agnostic core: both the HTTP POST handler and the same-process
  // widget call these, so a host-mode widget never has to loopback to itself.
  function ingest(payload) {
    if (stopping) throw Object.assign(new Error('Hub is stopping'), { code: 'hub_stopping' });
    return ingestRecord(payload);
  }

  function ingestRecord(payload, { historyOnly = false } = {}) {
    if (!payload || (!payload.deviceId && !payload.id)) {
      throw new Error('deviceId_required');
    }
    const deviceId = String(payload.deviceId || payload.id);
    if (!historyOnly) uploadBaselines.forget(deviceId);
    const previous = store.devices[deviceId];
    const removed = removedPagedClients(previous, payload);
    const published = removed.length ? getFixedRanges(deviceId) : null;
    const previousWithSessions = published
      ? restorePagedClientSessions(previous, published.ranges, published.pages, removed) : previous;
    const record = historyOnly ? restoreDeviceHistory(previous, payload) : mergeSyncDeviceRecord(previousWithSessions, { ...payload, receivedAt: new Date().toISOString() }, {
      preserveSessionTitles: acceptsSessionTitles(serverTitlesEnabled, store.syncTitlePolicies[deviceId], payload.sessionTitleSyncGeneration)
    });
    rememberFixedRangeObservation(record, previous);
    const projectsChanged = (previous?.projectsEnabled !== false) !== (record.projectsEnabled !== false);
    const dayChanged = previous?.periodWindows?.today?.key !== record.periodWindows?.today?.key;
    const snapshot = store.fixedRanges[deviceId];
    const previousProjects = store.projectPages[deviceId];
    const previousSavedAt = store.savedAt;
    const candidateDevices = { ...store.devices, [record.deviceId]: record };
    const candidateFixedRanges = { ...store.fixedRanges };
    if (projectsChanged && snapshot?.revision) candidateFixedRanges[deviceId] = retireFixedRangeSnapshot(snapshot);
    const candidateProjectPages = { ...store.projectPages };
    if (record.projectsEnabled === false) delete candidateProjectPages[deviceId];
    assertMutationAllowed({
      ...store,
      devices: candidateDevices,
      fixedRanges: candidateFixedRanges,
      projectPages: candidateProjectPages
    });
    if (projectsChanged && snapshot?.revision) store.fixedRanges[deviceId] = candidateFixedRanges[deviceId];
    if (record.projectsEnabled === false) delete store.projectPages[deviceId];
    store.devices[record.deviceId] = record;
    mutationGen += 1;
    try { queuePersist(); } catch (error) {
      if (previous) store.devices[deviceId] = previous;
      else delete store.devices[deviceId];
      if (snapshot) store.fixedRanges[deviceId] = snapshot;
      if (previousProjects) store.projectPages[deviceId] = previousProjects;
      store.savedAt = previousSavedAt;
      throw error;
    }
    if (previous?.updatedAt !== record.updatedAt || dayChanged || projectsChanged) fixedRangeUploads.discard(deviceId);
    if (previous?.allTimeProjectsRevision !== record.allTimeProjectsRevision) projectUploads.discard(deviceId);
    queueStatsBroadcast('ingest');
    return withoutFixedRangeObservation(record);
  }

  function deleteDevice(deviceId) {
    uploadBaselines.forget(deviceId);
    // Commit deletion and revocation together, keeping a generation tombstone.
    const previousPolicy = store.syncTitlePolicies[deviceId];
    const previousDevice = store.devices[deviceId];
    const previousRanges = store.fixedRanges[deviceId];
    const previousProjects = store.projectPages[deviceId];
    const previousSavedAt = store.savedAt;
    const nextPolicy = nextTitlePolicy(previousPolicy, false);
    const candidateDevices = { ...store.devices };
    delete candidateDevices[deviceId];
    const candidateRanges = { ...store.fixedRanges };
    delete candidateRanges[deviceId];
    const candidateProjects = { ...store.projectPages };
    delete candidateProjects[deviceId];
    assertMutationAllowed({
      ...store,
      syncTitlePolicies: { ...store.syncTitlePolicies, [deviceId]: nextPolicy },
      devices: candidateDevices,
      fixedRanges: candidateRanges,
      projectPages: candidateProjects
    }, { allowShrink: true });
    store.syncTitlePolicies[deviceId] = nextPolicy;
    delete store.devices[deviceId];
    delete store.fixedRanges[deviceId];
    delete store.projectPages[deviceId];
    mutationGen += 1;
    try { persist(); } catch (error) {
      if (previousPolicy) store.syncTitlePolicies[deviceId] = previousPolicy;
      else delete store.syncTitlePolicies[deviceId];
      if (previousDevice) store.devices[deviceId] = previousDevice;
      if (previousRanges) store.fixedRanges[deviceId] = previousRanges;
      if (previousProjects) store.projectPages[deviceId] = previousProjects;
      store.savedAt = previousSavedAt;
      throw error;
    }
    fixedRangeUploads.discard(deviceId);
    projectUploads.discard(deviceId);
    broadcastStats('delete');
  }

  function getSyncContent() {
    return syncContentCapability(serverTitlesEnabled);
  }

  function getSyncSettings(kind) {
    if (!SHARED_SYNC_KINDS.includes(kind)) {
      const error = new Error('unknown shared settings kind');
      error.code = 'bad_request';
      throw error;
    }
    return store.syncSettings[kind] || emptySharedSyncDocument();
  }

  function setSyncSettings(kind, payload) {
    const next = nextSharedSyncDocument(kind, getSyncSettings(kind), payload);
    assertMutationAllowed({ ...store, syncSettings: { ...store.syncSettings, [kind]: next } }, { devicesChanged: false });
    const previous = store.syncSettings[kind];
    const previousSavedAt = store.savedAt;
    store.syncSettings[kind] = next;
    mutationGen += 1;
    try { persist(); } catch (error) {
      if (previous) store.syncSettings[kind] = previous;
      else delete store.syncSettings[kind];
      store.savedAt = previousSavedAt;
      throw error;
    }
    broadcastStats('sync-settings');
    return next;
  }

  function setSyncTitlePolicy(deviceId, enabled, owner, claim) {
    if (enabled === true && !serverTitlesEnabled) {
      const error = new Error('session title sync is disabled on the server');
      error.code = 'forbidden';
      throw error;
    }
    const previous = store.syncTitlePolicies[deviceId];
    const { current: next, changed: policyChanged } = updateTitlePolicy(previous, enabled, owner, claim);
    if (!policyChanged) return next;
    const previousDevice = store.devices[deviceId];
    const previousRanges = store.fixedRanges[deviceId];
    const previousSavedAt = store.savedAt;
    const scrubTitles = !enabled || (claim && previous?.owner !== owner);
    const candidateDevices = { ...store.devices };
    if (scrubTitles && previousDevice) candidateDevices[deviceId] = stripSessionTextFromDeviceRecord(previousDevice);
    const candidateRanges = { ...store.fixedRanges };
    if (scrubTitles && previousRanges?.titleGeneration) {
      candidateRanges[deviceId] = redactDailyRangeSnapshot(previousRanges, previousDevice?.periodWindows?.today?.key)
        || retireFixedRangeSnapshot(previousRanges);
    }
    assertMutationAllowed({
      ...store,
      syncTitlePolicies: { ...store.syncTitlePolicies, [deviceId]: next },
      devices: candidateDevices,
      fixedRanges: candidateRanges
    }, { allowShrink: true });
    uploadBaselines.forget(deviceId);
    store.syncTitlePolicies[deviceId] = next;
    if (scrubTitles && previousDevice) store.devices[deviceId] = candidateDevices[deviceId];
    if (scrubTitles && previousRanges?.titleGeneration) store.fixedRanges[deviceId] = candidateRanges[deviceId];
    mutationGen += 1;
    try { persist(); } catch (error) {
      if (previous) store.syncTitlePolicies[deviceId] = previous;
      else delete store.syncTitlePolicies[deviceId];
      if (previousDevice) store.devices[deviceId] = previousDevice;
      if (previousRanges) store.fixedRanges[deviceId] = previousRanges;
      store.savedAt = previousSavedAt;
      throw error;
    }
    fixedRangeUploads.discard(deviceId);
    broadcastStats('sync-titles');
    return next;
  }

  function getSubscriptions() {
    return store.subscriptions;
  }

  // Transport-agnostic like ingest(), so a host-mode widget writes its own hub
  // in-process instead of looping back over HTTP to itself.
  function setSubscriptions(subscriptions, baseUpdatedAt) {
    // A non-array would normalize to an empty list and be stored as a perfectly
    // successful replacement, wiping records that exist nowhere else. An
    // intentional clear still sends [].
    if (!Array.isArray(subscriptions)) {
      const error = new Error('subscriptions must be an array');
      error.code = 'bad_subscriptions';
      throw error;
    }
    if (isStaleSubscriptionWrite(store.subscriptions, baseUpdatedAt)) {
      const error = new Error('stale_write');
      error.code = 'stale_write';
      error.current = store.subscriptions;
      throw error;
    }
    // A currency with no exchange rate would be coerced to USD and reported as
    // an amount the user never entered. The endpoint says it validates, so it
    // refuses rather than quietly rewriting what somebody pays.
    const unsupported = findUnsupportedCurrency(subscriptions, CURRENCY_CODES);
    if (unsupported) {
      const error = new Error(`unsupported currency: ${unsupported}`);
      error.code = 'bad_subscriptions';
      throw error;
    }
    const next = subscriptionDocument(subscriptions, {
      previousUpdatedAt: store.subscriptions?.updatedAt,
      currencyApi: { normalizeCurrency }
    });
    // Persist before the in-memory list moves. Otherwise a failed write leaves
    // this process serving records the file does not have, and a restart quietly
    // reverts to the old ones — the worst shape for data that exists nowhere else.
    const previous = store.subscriptions;
    const previousSavedAt = store.savedAt;
    assertMutationAllowed({ ...store, subscriptions: next }, { allowShrink: true, devicesChanged: false });
    store.subscriptions = next;
    mutationGen += 1;
    try {
      persist();
    } catch (error) {
      store.subscriptions = previous;
      store.savedAt = previousSavedAt;
      throw error;
    }
    // Same reason ingest() broadcasts: the other devices are holding a copy that
    // has just been overtaken, and without this they only find out on their next
    // poll — which is five minutes apart while the stream is up.
    broadcastStats('subscriptions');
    return store.subscriptions;
  }

  function onStats(listener) {
    statsListeners.add(listener);
    return () => statsListeners.delete(listener);
  }

  async function handleRequest(req, res) {
    // Existing sockets can finish their headers after server.close(). In
    // particular, do not admit a new SSE stream after ending the old streams.
    if (stopping) {
      res.shouldKeepAlive = false;
      return sendJson(res, 503, { error: 'hub_stopping' }, { connection: 'close' });
    }
    if (req.method === 'OPTIONS') return sendText(res, 204, '');
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        role: 'hub',
        runtime: 'node-hub',
        ...(deployment ? { deployment } : {}),
        version: store.version || 1,
        hubBuild: currentHubBuild('node-hub'),
        deviceCount: Object.keys(store.devices).length,
        secretRequired: Boolean(secret),
        now: new Date().toISOString()
      });
    }

    if (!isAuthorized(req, secret)) return sendJson(res, 401, { error: 'unauthorized' });

    if (url.pathname === '/api/all-time-projects') {
      const id = url.searchParams.get('deviceId') || '';
      if (!id) return sendJson(res, 400, { error: 'deviceId_required' });
      if (req.method === 'PUT') {
        let payload;
        try {
          payload = await readJsonBody(req, uploadLimitBytes);
        } catch (error) {
          if (error.code === 'payload_too_large') return sendJson(res, 413, { error: 'payload_too_large' });
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        try {
          const { status, complete } = acceptProjectPage(id, payload);
          return sendJson(res, status, status === 200 ? { complete } : { error: 'project_page_rejected' });
        } catch (error) {
          if (error.code === 'tenant_quota_exceeded') return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
          if (error.status) return sendJson(res, error.status, { error: error.code || 'bad_request' });
          throw error;
        }
      }
      if (req.method === 'GET') {
        const snapshot = getProjectPages(id);
        const { status, body, page } = projectPageResponse(snapshot, url.searchParams.get('revision'), url.searchParams.get('page'));
        return sendJson(res, status, body ?? (status === 200 ? { rows: snapshot.pages[page] } : { error: 'project_page_unavailable' }));
      }
    }

    if (url.pathname === '/api/fixed-ranges') {
      const deviceId = url.searchParams.get('deviceId') || '';
      if (!deviceId) return sendJson(res, 400, { error: 'deviceId_required' });
      if (req.method === 'PUT') {
        try {
          const payload = await readJsonBody(req, uploadLimitBytes);
          const { status, complete } = acceptFixedRange(deviceId, payload);
          return sendJson(res, status, status === 200 ? { complete } : {
            error: status === 409 ? 'fixed_range_revision_mismatch' : 'bad_fixed_range_page'
          });
        } catch (error) {
          if (error.code === 'tenant_quota_exceeded') return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
          const status = error.code === 'payload_too_large' ? 413 : (error.status || 400);
          return sendJson(res, status, { error: status === 413 ? 'payload_too_large' : (error.code || 'bad_fixed_range_page') });
        }
      }
      if (req.method === 'GET') {
        const snapshot = getFixedRanges(deviceId);
        if (!snapshot) {
          return sendJson(res, 404, { error: 'not_found' });
        }
        let view = snapshot;
        const day = store.devices[deviceId]?.periodWindows?.today?.key;
        if (url.searchParams.get('daily') !== '1' && Object.hasOwn(snapshot.ranges, day)) {
          let legacy = legacyRangeViews.get(snapshot);
          if (!legacy) {
            legacy = legacyFixedRangeView(snapshot.ranges, snapshot.pages, day);
            legacyRangeViews.set(snapshot, legacy);
          }
          view = { ...snapshot, ...legacy };
        }
        if (!url.searchParams.has('page')) {
          const { pages: _pages, retiredRevisions: _retired, ...index } = view;
          return sendJson(res, 200, index);
        }
        if (url.searchParams.get('revision') !== snapshot.revision) {
          return sendJson(res, 409, { error: 'fixed_range_revision_mismatch' });
        }
        const page = url.searchParams.get('page');
        const rows = /^(0|[1-9]\d*)$/.test(page) ? view.pages[Number(page)] : null;
        return rows ? sendJson(res, 200, { rows }) : sendJson(res, 404, { error: 'not_found' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/sync/content') return sendJson(res, 200, getSyncContent());

    const settingsMatch = url.pathname.match(/^\/api\/sync\/settings\/(modelAliases|customPricing|limitAccountPresentation)$/);
    if (settingsMatch && req.method === 'GET') return sendJson(res, 200, { ok: true, ...getSyncSettings(settingsMatch[1]) });
    const titlesMatch = url.pathname.match(/^\/api\/sync\/titles\/([^/]+)$/);
    if (req.method === 'PUT' && (settingsMatch || titlesMatch)) {
      try {
        const payload = await readJsonBody(req, uploadLimitBytes);
        if (settingsMatch) return sendJson(res, 200, { ok: true, ...setSyncSettings(settingsMatch[1], payload) });
        const { enabled, owner, claim } = parseTitlePolicyRequest(payload);
        const policy = setSyncTitlePolicy(decodeURIComponent(titlesMatch[1]), enabled, owner, claim);
        return sendJson(res, 200, { ok: true, ...policy });
      } catch (error) {
        if (error.code === 'stale_write') return sendJson(res, 409, { error: 'stale_write', ...error.current });
        if (error.code === 'forbidden' || error.code === 'title_owner_changed') {
          return sendJson(res, 403, { error: error.code, message: error.message });
        }
        if (error.code === 'tenant_quota_exceeded') {
          return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if (url.pathname === '/api/system') {
      if (!secret) return sendJson(res, 403, { error: 'secret_required' });
      if (req.method === 'GET') return sendJson(res, 200, { devices: systemReadings.list() });
      if (req.method === 'PUT') {
        try {
          if (systemReadings.put(await readJsonBody(req, 4096))) return sendJson(res, 200, { ok: true, watched: systemReadings.watched() });
        } catch (error) {
          if (error.code === 'payload_too_large') return sendJson(res, 413, { error: 'payload_too_large' });
        }
        return sendJson(res, 400, { error: 'invalid_reading' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/stats') return sendJson(res, 200, getStats());
    if (req.method === 'GET' && url.pathname === '/api/devices') {
      const omitSessions = url.searchParams.get('sessions') === '0';
      const etag = `"${bootId}-${mutationGen}${omitSessions ? '-s0' : ''}"`;
      if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, corsHeaders({
          etag,
          'cache-control': 'no-store'
        }));
        res.end();
        return;
      }
      return sendJson(
        res,
        200,
        projectLimitPlanLabels({ devices: devicesForRequest(getDevices(), url.searchParams) }, getSyncSettings('limitAccountPresentation').value),
        { etag }
      );
    }
    if (req.method === 'GET' && url.pathname === '/api/history') return sendJson(res, 200, getHistory());

    if (req.method === 'GET' && url.pathname === '/api/stats/stream') {
      const stats = getStats();
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });
      const client = { res, freshnessEvents: wantsFreshnessEvents(req), deltaEvents: wantsDeltaEvents(req), streamRevision: null, blocked: false, backlogLimit: 0, needsSnapshot: false };
      let heartbeat = null;
      client.cleanup = () => {
        clearInterval(heartbeat);
        res.off('drain', client.onDrain);
        sseClients.delete(client);
        if (sseClients.size === 0) {
          lastSseContentKey = '';
          lastSseStats = null;
          lastSseStatsFrameLength = 0;
          if (statsListeners.size === 0) cancelQueuedBroadcast();
        }
      };
      client.onDrain = () => {
        client.blocked = false;
        if (!client.needsSnapshot) return;
        client.needsSnapshot = false;
        // Resync to the baseline the last fan-out established, so the next
        // update resumes with freshness or delta frames, not another snapshot.
        client.streamRevision = null;
        try {
          const resyncFrame = encodeSseEvent('stats', {
            type: 'stats', reason: 'snapshot', stats: lastSseStats, at: new Date().toISOString(),
            ...(client.deltaEvents ? { revision: streamRevision } : {})
          });
          lastSseStatsFrameLength = resyncFrame.length;
          if (writeSseFrame(client, resyncFrame) && client.deltaEvents) client.streamRevision = streamRevision;
        } catch (_) { client.cleanup(); }
      };
      res.on('close', client.cleanup);
      res.on('error', client.cleanup);
      const isFirstClient = sseClients.size === 0;
      if (isFirstClient) {
        lastSseContentKey = client.deltaEvents ? '' : hubStatsContentKey(stats);
        lastSseStats = stats;
        if (client.deltaEvents) client.streamRevision = streamRevision;
      }
      sseClients.add(client);
      heartbeat = setInterval(() => {
        if (!client.blocked) writeSseFrame(client, ': hb\n\n');
      }, 30000);
      const snapshotFrame = encodeSseEvent('snapshot', { type: 'stats', reason: 'snapshot', stats, at: new Date().toISOString(),
        ...(Number.isSafeInteger(client.streamRevision) ? { revision: client.streamRevision } : {}) });
      if (isFirstClient) lastSseStatsFrameLength = snapshotFrame.length;
      writeSseFrame(client, snapshotFrame);
      return;
    }

    if (req.method === 'POST' && ['/api/ingest', '/api/ingest/delta', '/api/ingest/compact'].includes(url.pathname)) {
      try {
        const incoming = await readJsonBody(req, uploadLimitBytes);
        const compact = url.pathname === '/api/ingest/compact';
        const delta = compact || url.pathname === '/api/ingest/delta';
        const payload = delta ? uploadBaselines.prepare(incoming) : incoming;
        if (compact) {
          const published = getFixedRanges(payload.deviceId);
          const day = payload.periodWindows?.today?.key;
          if (!published || published.observedAt !== payload.updatedAt || !Object.hasOwn(published.ranges, day)) {
            return sendJson(res, 409, { error: 'fixed_range_revision_mismatch' });
          }
        }
        const targetDeviceId = String(payload.deviceId || payload.id || '');
        const preserveSessionTitles = acceptsSessionTitles(
          serverTitlesEnabled,
          store.syncTitlePolicies[targetDeviceId],
          payload.sessionTitleSyncGeneration
        );
        const sanitizedPayload = compact
          ? payload
          : markImmutableWireRecord(stripSessionTextFromDeviceRecord(payload, { preserveSessionTitles }));
        const record = ingestRecord(sanitizedPayload, { historyOnly: compact });
        const upload = !compact && (delta || req.headers[UPLOAD_HEADER] === UPLOAD_VERSION)
          ? uploadBaselines.commit(record.deviceId, sanitizedPayload)
          : undefined;
        const response = {
          ok: true, deviceId: record.deviceId,
          ...(req.headers[FIXED_RANGE_HEADER] === FIXED_RANGE_VERSION ? {
            fixedRanges: 1, fixedRangeDelta: 1, fixedRangeBatch: 1, fixedRangeIndexDelta: 1, dailySessionRanges: 1,
            fixedRangeRevision: getFixedRanges(record.deviceId)?.revision ?? null
          } : {}),
          ...(record.allTimeProjectsRevision ? {
            allTimeProjectPages: 1, allTimeProjectsRevision: getProjectPages(record.deviceId)?.revision ?? null
          } : {}),
          ...(upload ? { upload } : {}),
          ...(!compact && payload.history?.dailyTotalsOmitted > 0 && payload.history.dailyTotalsRevision
            && payload.history.dailyTotalsRevision === record.history?.dailyTotalsRevision
            && record.history.summary?.activeDaysComplete === true
            ? { historyCalendarRetained: true } : {})
        };
        return sendJson(res, 200, wantsMinimalResponse(req) ? response : { ...response, stats: getStats() });
      } catch (error) {
        if (error.status) return sendJson(res, error.status, { error: error.code });
        if (error.message === 'deviceId_required') return sendJson(res, 400, { error: 'deviceId_required' });
        if (error.code === 'tenant_quota_exceeded') {
          return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    // Shared, and deliberately behind the same secret gate as every other data
    // route: this is the one place the user records money.
    if (req.method === 'GET' && url.pathname === '/api/subscriptions') {
      return sendJson(res, 200, { ok: true, ...getSubscriptions() });
    }

    // Writes are taken on the version 2 route only. A hub without it answers a
    // newer device 404 and stores nothing; an older device's write to the old
    // route would put every record back without plan history, unbinding, custom
    // services and credits, so it is refused and that device stays read-only.
    if (req.method === 'PUT' && url.pathname === '/api/subscriptions') {
      return sendJson(res, 426, { error: 'client_outdated', message: 'update Token Monitor on this device to edit subscriptions' });
    }

    if (req.method === 'PUT' && url.pathname === '/api/v2/subscriptions') {
      try {
        const payload = await readJsonBody(req, uploadLimitBytes);
        const stored = setSubscriptions(payload?.subscriptions, payload?.baseUpdatedAt);
        return sendJson(res, 200, { ok: true, ...stored });
      } catch (error) {
        if (error.code === 'stale_write') {
          return sendJson(res, 409, { error: 'stale_write', ...error.current });
        }
        if (error.code === 'bad_subscriptions') {
          return sendJson(res, 400, { error: 'bad_request', message: error.message });
        }
        if (error.code === 'tenant_quota_exceeded') {
          return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
        }
        if (error.code === 'payload_too_large') {
          res.shouldKeepAlive = false;
          return sendJson(res, 413, { error: 'payload_too_large', message: error.message }, { connection: 'close' });
        }
        return sendJson(res, 400, { error: 'bad_request', message: error.message });
      }
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
      const deviceId = decodeURIComponent(url.pathname.slice('/api/devices/'.length));
      try {
        deleteDevice(deviceId);
        return sendJson(res, 200, { ok: true, deviceId });
      } catch (error) {
        if (error.code === 'tenant_quota_exceeded') return sendJson(res, 413, { error: 'tenant_quota_exceeded' });
        throw error;
      }
    }

    return sendJson(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    res.once('finish', () => {
      // A request can become idle after close() has already swept idle sockets.
      if (stopping) server.closeIdleConnections();
    });
    handleRequest(req, res).catch((error) => {
      (logger.error || console.error)(error);
      sendJson(res, 500, { error: 'internal_error', message: error.message });
    });
  });

  function start() {
    if (stopPromise) return Promise.reject(new Error('Hub is stopping'));
    if (sqlite && !database) store = loadStore();
    stopping = false;
    return new Promise((resolve, reject) => {
      const onError = (err) => { server.off('listening', onListening); reject(err); };
      const onListening = () => {
        server.off('error', onError);
        if (persistPending) queuePersist();
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bindHost);
    });
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    const operation = new Promise((resolve, reject) => {
      clearTimeout(persistTimer);
      persistTimer = null;
      cancelQueuedBroadcast();
      for (const client of sseClients) {
        client.cleanup();
        try { client.res.end(); } catch (_) {}
      }
      // Save acknowledged uploads even if another request never finishes.
      // A transient failure still gets a second attempt after draining.
      try { if (persistPending) persist(); } catch (error) {
        (logger.error || console.error)('Hub failed to save before draining requests:', error);
      }
      const deadline = setTimeout(() => server.closeAllConnections(), SHUTDOWN_DRAIN_TIMEOUT_MS);
      deadline.unref();
      server.close((error) => {
        clearTimeout(deadline);
        try {
          // Include uploads whose bodies completed while connections drained.
          if (persistPending) persist();
          database?.close();
          database = null;
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') throw error;
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      server.closeIdleConnections?.();
    });
    stopPromise = operation.finally(() => { stopPromise = null; });
    return stopPromise;
  }

  return {
    start, stop, server, getStats, getHistory, getDevices, ingest, deleteDevice, onStats, bindHost,
    getSubscriptions, setSubscriptions, getSyncContent, getSyncSettings, setSyncSettings, setSyncTitlePolicy,
    acceptProjectPage,
    getProjectPages,
    acceptFixedRange, readFixedRange, restoreHistory: payload => ingestRecord(payload, { historyOnly: true }),
    flushNow: () => persist(),
    getPersistState: () => ({ mutationGen, flushedGen, persistPending }),
    getSerializedBytes: () => serializedBytesOf(store),
    hasDevice: (id) => Object.hasOwn(store.devices, String(id))
  };
}

function standaloneOptions(args, defaultDatabase = DEFAULT_DATABASE) {
  loadDotEnv();
  if (args.persistIntervalMs === true || (typeof args.persistIntervalMs === 'string' && !args.persistIntervalMs.trim())) {
    console.error('Hub failed to start: --persistIntervalMs requires a numeric value');
    process.exit(1);
  }
  const port = Number(args.port || process.env.TOKEN_MONITOR_PORT || 17321);
  const host = String(args.host || process.env.TOKEN_MONITOR_HOST || '0.0.0.0');
  const secret = String(args.secret || process.env.TOKEN_MONITOR_SECRET || '').trim();
  const staleAfterMs = Number(args.staleAfterMs || process.env.TOKEN_MONITOR_STALE_AFTER_MS || DEFAULT_STALE_AFTER_MS);
  const persistIntervalMs = Number(args.persistIntervalMs ?? process.env.TOKEN_MONITOR_PERSIST_INTERVAL_MS ?? 0);
  const dataFile = String(args.dataFile || process.env.TOKEN_MONITOR_DATA_FILE || defaultDatabase);

  const syncSessionTitles = syncSessionTitlesEnabled(args.syncSessionTitles ?? args['sync-session-titles'] ?? process.env.TOKEN_MONITOR_SYNC_SESSION_TITLES);
  return { port, host, deployment: 'standalone', secret, staleAfterMs, dataFile, syncSessionTitles, persistIntervalMs };
}

function runStandalone(args, defaultDatabase) {
  const options = standaloneOptions(args, defaultDatabase);
  const { dataFile, persistIntervalMs, secret } = options;
  const hub = createHub(options);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      hub.stop().catch((error) => {
        console.error(`Hub failed to stop: ${error.message}`);
        process.exitCode = 1;
      });
    });
  }
  hub.start().then(() => {
    console.log(`Token Monitor hub listening on http://${hub.bindHost}:${hub.server.address().port}`);
    console.log(`Data file: ${dataFile}`);
    console.log(`Persistence interval: ${persistIntervalMs}ms`);
    if (!secret) {
      console.warn(`Warning: TOKEN_MONITOR_SECRET is not set, so the hub is bound to ${hub.bindHost} (localhost only) to keep account identity off the network. Set a secret to accept connections from other devices.`);
    }
  }).catch((err) => {
    console.error(`Hub failed to start: ${err.message}`);
    process.exit(1);
  });
}

if (require.main === module) runStandalone(parseArgs(process.argv.slice(2)));

module.exports = { createHub, resolveBindHost, runStandalone, standaloneOptions };
