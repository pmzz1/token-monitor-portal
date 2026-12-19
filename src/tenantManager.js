'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createHub } = require('../vendored/src/hub/server');
const {
  validateFullStoreDowngradeInvariants,
  extractSanitizedDevicesFromHub
} = require('./sanitizer');

const FULL_TENANT_MAX_BYTES = 67_108_864; // Exact 64 MiB UTF-8 serialized limit
const MAX_WRITE_WAITERS_PER_TENANT = 4; // 1 active writer + 4 waiters
const RETRY_DELAYS_MS = [15000, 30000, 60000];

class FullTenantManager {
  constructor({
    db,
    dataDir,
    maxActiveHubs = 16,
    idleEvictMs = 30 * 60 * 1000,
    persistIntervalMs = 30000,
    maxPrivateSse = 64,
    onTenantUpdated = null
  }) {
    this.db = db;
    this.dataDir = path.resolve(dataDir);
    this.maxActiveHubs = maxActiveHubs;
    this.idleEvictMs = idleEvictMs;
    this.persistIntervalMs = persistIntervalMs;
    this.maxPrivateSse = maxPrivateSse;
    this.onTenantUpdated = onTenantUpdated;

    // userId -> state object
    // States: 'stopped' | 'reserved' | 'starting' | 'running' | 'draining' | 'fenced_error'
    this.tenants = new Map();
    // Atomic slot table counting starting / running / draining / reserved / fenced_error
    this.reservedSlots = new Set();
    this.activePrivateSseCount = 0;
    this.shuttingDown = false;

    this.metrics = {
      flushSuccessCount: 0,
      flushFailureCount: 0,
      lastSuccessfulPersistAt: null
    };

    this.idleTimer = setInterval(() => this._sweepIdleTenants(), 60000);
    this.idleTimer.unref();
  }

  _getOrCreateSlot(userId) {
    let t = this.tenants.get(userId);
    if (!t) {
      t = {
        userId,
        state: 'stopped',
        hub: null,
        port: 0,
        internalSecret: null,
        startPromise: null,
        stopPromise: null,
        activeLeases: 0,
        lastUsedAt: Date.now(),
        writeTail: Promise.resolve(),
        writeWaiters: 0,
        sseSockets: new Set(), // { socket, keyHash, policyGeneration }
        flushRetryTimer: null,
        flushRetryAttempt: 0,
        lastMutationGen: 0,
        lastFlushedGen: 0,
        lastPersistError: null,
        cachedSanitizedDevices: null,
        cachePendingPersist: false,
        lastCachePersistAt: 0,
        lastCachePersistJson: null,
        cachePersistTimer: null
      };
      this.tenants.set(userId, t);
    }
    return t;
  }

  getActiveHubCount() {
    return this.reservedSlots.size;
  }

  _pickLruEvictableTenant(excludeUserId) {
    let candidate = null;
    for (const uid of this.reservedSlots) {
      if (uid === excludeUserId) continue;
      const t = this.tenants.get(uid);
      if (!t || t.state !== 'running' || t.activeLeases > 0 || t.sseSockets.size > 0 || t.writeWaiters > 0) {
        continue;
      }
      if (!candidate || t.lastUsedAt < candidate.lastUsedAt) {
        candidate = t;
      }
    }
    return candidate;
  }

  _scheduleFlushRetry(t) {
    if (this.shuttingDown || t.state !== 'running' || !t.hub) return;
    if (t.flushRetryTimer) return;
    const delay = RETRY_DELAYS_MS[Math.min(t.flushRetryAttempt, RETRY_DELAYS_MS.length - 1)];
    t.flushRetryAttempt += 1;
    t.flushRetryTimer = setTimeout(() => {
      t.flushRetryTimer = null;
      if (this.shuttingDown || t.state !== 'running' || !t.hub) return;
      const ps = t.hub.getPersistState();
      if (!ps.persistPending && ps.flushedGen >= ps.mutationGen) {
        t.flushRetryAttempt = 0;
        return;
      }
      try {
        t.hub.flushNow();
        t.flushRetryAttempt = 0;
      } catch (_) {
        this._scheduleFlushRetry(t);
      }
    }, delay);
    t.flushRetryTimer.unref();
  }

  _ensureSanitizedDevices(t) {
    if (!t || t.state !== 'running' || !t.hub) return null;
    if (!t.cachedSanitizedDevices) {
      t.cachedSanitizedDevices = extractSanitizedDevicesFromHub(t.hub.getDevices());
    }
    return t.cachedSanitizedDevices;
  }

  _flushTenantPublicCache(t) {
    if (!t) return;
    if (t.cachePersistTimer) {
      clearTimeout(t.cachePersistTimer);
      t.cachePersistTimer = null;
    }
    if (t.cachePendingPersist) {
      const devices = this._ensureSanitizedDevices(t);
      if (devices) {
        const serialized = JSON.stringify({ devices });
        if (serialized !== t.lastCachePersistJson) {
          this.db.setTenantPublicCacheJson(t.userId, serialized);
          t.lastCachePersistJson = serialized;
        }
        t.cachePendingPersist = false;
        t.lastCachePersistAt = Date.now();
      }
    }
  }

  async _stopTenantInternal(t) {
    if (t.stopPromise) return t.stopPromise;
    if (t.state === 'stopped') {
      this.reservedSlots.delete(t.userId);
      return;
    }

    t.state = 'draining';
    if (t.flushRetryTimer) {
      clearTimeout(t.flushRetryTimer);
      t.flushRetryTimer = null;
    }
    this._flushTenantPublicCache(t);
    this.destroyPrivateSseForUser(t.userId);

    const op = (async () => {
      try {
        if (t.startPromise) {
          try { await t.startPromise; } catch (_) {}
        }
        if (t.hub) {
          await t.hub.stop();
        }
        t.hub = null;
        t.port = 0;
        t.internalSecret = null;
        t.cachedSanitizedDevices = null;
        t.cachePendingPersist = false;
        t.lastCachePersistJson = null;
        t.state = 'stopped';
        this.reservedSlots.delete(t.userId);
      } catch (err) {
        // Failed dirty stop keeps tenant fenced and occupying slot until resolved!
        t.state = 'fenced_error';
        t.lastPersistError = err.message;
        throw err;
      } finally {
        t.stopPromise = null;
      }
    })();

    t.stopPromise = op;
    return op;
  }

  /**
   * Acquires a lease on a running `full` tenant Hub, enforcing atomic 16-slot capacity
   * and LRU eviction ONLY of idle (`activeLeases === 0`) `running` tenants.
   */
  async acquireLease(user) {
    if (this.shuttingDown) {
      throw Object.assign(new Error('portal_shutting_down'), { status: 503, code: 'portal_shutting_down' });
    }
    const userId = user.userId;
    const t = this._getOrCreateSlot(userId);

    if (t.state === 'fenced_error') {
      throw Object.assign(new Error('tenant_fenced_error'), { status: 503, code: 'tenant_fenced_error' });
    }
    if (t.state === 'draining') {
      throw Object.assign(new Error('tenant_draining'), { status: 503, code: 'tenant_draining', retryAfter: 5 });
    }

    // Fast path: already running
    if (t.state === 'running' && t.hub) {
      t.activeLeases += 1;
      t.lastUsedAt = Date.now();
      return this._makeLeaseHandle(t);
    }

    // Shared startPromise if already starting or reserved
    if (t.startPromise) {
      await t.startPromise;
      if (this.shuttingDown || t.state !== 'running' || !t.hub) {
        throw Object.assign(new Error('tenant_unavailable'), { status: 503, code: 'tenant_unavailable', retryAfter: 5 });
      }
      t.activeLeases += 1;
      t.lastUsedAt = Date.now();
      return this._makeLeaseHandle(t);
    }

    // Atomic synchronous slot reservation before any await!
    let evictVictim = null;
    if (!this.reservedSlots.has(userId)) {
      if (this.reservedSlots.size >= this.maxActiveHubs) {
        evictVictim = this._pickLruEvictableTenant(userId);
        if (!evictVictim) {
          throw Object.assign(new Error('tenant_capacity_busy'), { status: 503, code: 'tenant_capacity_busy', retryAfter: 15 });
        }
        // Transition victim immediately to draining (denies new leases atomically!)
        evictVictim.state = 'draining';
      }
      this.reservedSlots.add(userId);
      t.state = 'reserved';
    }

    t.startPromise = (async () => {
      try {
        if (evictVictim) {
          await this._stopTenantInternal(evictVictim);
        }

        // Re-check DB user mode/status after eviction wait!
        const live = this.db.getUserById(userId);
        if (!live || live.status !== 'active' || live.syncMode !== 'full' || this.shuttingDown) {
          t.state = 'stopped';
          this.reservedSlots.delete(userId);
          throw Object.assign(new Error('tenant_mode_changed'), { status: 409, code: 'tenant_mode_changed' });
        }

        t.state = 'starting';
        const tDir = path.join(this.dataDir, 'tenants', userId);
        fs.mkdirSync(tDir, { recursive: true, mode: 0o700 });
        const dataFile = path.join(tDir, 'devices.json');
        const internalSecret = crypto.randomBytes(24).toString('hex');

        const hub = createHub({
          port: 0,
          host: '127.0.0.1',
          deployment: 'portal-tenant',
          secret: internalSecret,
          syncSessionTitles: false,
          persistIntervalMs: this.persistIntervalMs,
          dataFile,
          maxSerializedBytes: FULL_TENANT_MAX_BYTES,
          validateCandidate: validateFullStoreDowngradeInvariants,
          onPersistResult: (info) => {
            t.lastMutationGen = info.mutationGen;
            if (info.ok) {
              t.lastFlushedGen = info.flushedGen;
              t.lastPersistError = null;
              t.flushRetryAttempt = 0;
              this.metrics.flushSuccessCount += 1;
              this.metrics.lastSuccessfulPersistAt = new Date().toISOString();
            } else {
              t.lastPersistError = info.error ? info.error.message : 'persist_failed';
              this.metrics.flushFailureCount += 1;
              this._scheduleFlushRetry(t);
            }
          },
          logger: {
            log: () => {},
            warn: () => {},
            error: () => {}
          }
        });

        await hub.start();
        t.hub = hub;
        t.port = hub.server.address().port;
        t.internalSecret = internalSecret;
        t.state = 'running';
        t.lastUsedAt = Date.now();
      } catch (err) {
        if (t.state !== 'fenced_error') {
          t.state = 'stopped';
          this.reservedSlots.delete(userId);
        }
        throw err;
      } finally {
        t.startPromise = null;
      }
    })();

    await t.startPromise;
    if (this.shuttingDown || t.state !== 'running' || !t.hub) {
      throw Object.assign(new Error('tenant_unavailable'), { status: 503, code: 'tenant_unavailable', retryAfter: 5 });
    }
    t.activeLeases += 1;
    t.lastUsedAt = Date.now();
    return this._makeLeaseHandle(t);
  }

  _makeLeaseHandle(t) {
    let released = false;
    return {
      userId: t.userId,
      hub: t.hub,
      port: t.port,
      internalSecret: t.internalSecret,
      release: () => {
        if (released) return;
        released = true;
        t.activeLeases = Math.max(0, t.activeLeases - 1);
        t.lastUsedAt = Date.now();
      }
    };
  }

  /**
   * Serializes mutating operations per tenant with queue depth cap = 1 active + 4 waiters.
   * Holds lock even if client disconnects after forwarding until upstream Hub settles!
   */
  async withTenantWriteLock(user, fn) {
    const t = this._getOrCreateSlot(user.userId);
    if (t.writeWaiters >= MAX_WRITE_WAITERS_PER_TENANT) {
      throw Object.assign(new Error('tenant_write_queue_full'), { status: 429, code: 'tenant_write_queue_full', retryAfter: 2 });
    }
    t.writeWaiters += 1;
    const expectedGen = user.policyGeneration;
    const expectedKeyHash = user.keyHash;

    const run = t.writeTail.then(async () => {
      t.writeWaiters = Math.max(0, t.writeWaiters - 1);
      // Post-wait authorization & policy_generation recheck right before dispatch!
      const live = this.db.getUserById(user.userId);
      if (!live || live.status !== 'active' || live.keyHash !== expectedKeyHash
        || live.syncMode !== 'full' || live.policyGeneration !== expectedGen || this.shuttingDown) {
        throw Object.assign(new Error('unauthorized_after_wait'), { status: 401, code: 'unauthorized' });
      }
      return fn(live);
    });
    t.writeTail = run.catch(() => {});
    return run;
  }

  updatePublicCacheFromHub(userId, hub) {
    if (!hub) return;
    const t = this._getOrCreateSlot(userId);
    t.cachedSanitizedDevices = null;
    t.cachePendingPersist = true;
    const minInterval = Math.min(60000, Math.max(0, this.persistIntervalMs));
    const now = Date.now();
    if (minInterval === 0 || (now - t.lastCachePersistAt >= minInterval)) {
      this._flushTenantPublicCache(t);
    } else if (!t.cachePersistTimer) {
      const waitMs = Math.max(20, minInterval - (now - t.lastCachePersistAt));
      t.cachePersistTimer = setTimeout(() => {
        this._flushTenantPublicCache(t);
      }, waitMs);
      t.cachePersistTimer.unref();
    }
    if (typeof this.onTenantUpdated === 'function') {
      this.onTenantUpdated(userId);
    }
  }

  registerPrivateSse(userId, socket, keyHash, policyGeneration) {
    if (this.shuttingDown || this.activePrivateSseCount >= this.maxPrivateSse) {
      return null;
    }
    const t = this._getOrCreateSlot(userId);
    const entry = { socket, keyHash, policyGeneration };
    t.sseSockets.add(entry);
    this.activePrivateSseCount += 1;
    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      if (t.sseSockets.delete(entry)) {
        this.activePrivateSseCount = Math.max(0, this.activePrivateSseCount - 1);
      }
    };
  }

  destroyPrivateSseForUser(userId, { onlyKeyHash = null } = {}) {
    const t = this.tenants.get(userId);
    if (!t) return 0;
    let count = 0;
    for (const entry of Array.from(t.sseSockets)) {
      if (onlyKeyHash && entry.keyHash !== onlyKeyHash) continue;
      t.sseSockets.delete(entry);
      this.activePrivateSseCount = Math.max(0, this.activePrivateSseCount - 1);
      try { entry.socket.destroy(); } catch (_) {}
      count += 1;
    }
    return count;
  }

  async stopTenant(userId) {
    const t = this.tenants.get(userId);
    if (!t) return;
    this.destroyPrivateSseForUser(userId);
    await this._stopTenantInternal(t);
  }

  getRunningSanitizedDevices(userId) {
    const t = this.tenants.get(userId);
    return this._ensureSanitizedDevices(t);
  }

  _sweepIdleTenants() {
    if (this.shuttingDown) return;
    const cutoff = Date.now() - this.idleEvictMs;
    for (const t of this.tenants.values()) {
      if (t.state === 'running' && t.activeLeases === 0 && t.sseSockets.size === 0 && t.writeWaiters === 0 && t.lastUsedAt < cutoff) {
        this._stopTenantInternal(t).catch(() => {});
      }
    }
  }

  getMetrics() {
    let running = 0;
    let draining = 0;
    let pendingFlushTenants = 0;
    for (const t of this.tenants.values()) {
      if (t.state === 'running') running += 1;
      if (t.state === 'draining') draining += 1;
      if (t.hub) {
        const ps = t.hub.getPersistState();
        if (ps.persistPending) pendingFlushTenants += 1;
      }
    }
    return {
      reservedSlots: this.reservedSlots.size,
      maxActiveHubs: this.maxActiveHubs,
      runningHubs: running,
      drainingHubs: draining,
      activePrivateSse: this.activePrivateSseCount,
      pendingFlushTenants,
      flushSuccessCount: this.metrics.flushSuccessCount,
      flushFailureCount: this.metrics.flushFailureCount,
      lastSuccessfulPersistAt: this.metrics.lastSuccessfulPersistAt
    };
  }

  /**
   * Deterministic SIGTERM shutdown:
   * 1. Reject new admissions
   * 2. Immediately destroy all private SSE sockets
   * 3. Wait briefly for active short-lived leases to finish
   * 4. Concurrently stop & flush all active tenant Hubs
   */
  async shutdown() {
    this.shuttingDown = true;
    clearInterval(this.idleTimer);

    for (const uid of this.tenants.keys()) {
      this.destroyPrivateSseForUser(uid);
    }

    // Wait up to 4s for short in-flight HTTP leases to drain
    const drainDeadline = Date.now() + 4000;
    while (Date.now() < drainDeadline) {
      let anyLease = false;
      for (const t of this.tenants.values()) {
        if (t.activeLeases > 0) { anyLease = true; break; }
      }
      if (!anyLease) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const stops = [];
    for (const t of this.tenants.values()) {
      if (t.state !== 'stopped') {
        stops.push(this._stopTenantInternal(t).catch(() => {}));
      }
    }
    await Promise.all(stops);
  }
}

module.exports = {
  FULL_TENANT_MAX_BYTES,
  MAX_WRITE_WAITERS_PER_TENANT,
  FullTenantManager
};
