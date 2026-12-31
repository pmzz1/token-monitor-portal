'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const {
  getShanghaiCalendarKeys,
  formatShanghaiIsoTimestamp,
  extractSanitizedDevicesFromHub,
  countOnlineSanitizedDevices,
  projectSanitizedDevicesToPublic,
  projectDevicesToUsageSummary,
  foldModelsToCap
} = require('./sanitizer');
const { formatMicroUsdExact } = require('./wireNumbers');

const PUBLIC_SSE_HEARTBEAT_MS = 25000;
const PUBLIC_SSE_MAX_BUFFER_BYTES = 256 * 1024;
const ONLINE_DECAY_INTERVAL_MS = 60000;
const bundleGzipPromises = new WeakMap();

class SnapshotEngine {
  constructor({
    db,
    minimalStore,
    fullTenantManager,
    ownerHubUrl,
    ownerSecret,
    maxPublicSse = 100,
    ownerPollIntervalMs = 30000,
    minBroadcastIntervalMs = 2500,
    nowFn = () => Date.now()
  }) {
    this.db = db;
    this.minimalStore = minimalStore;
    this.fullTenantManager = fullTenantManager;
    this.ownerHubUrl = ownerHubUrl;
    this.ownerSecret = ownerSecret;
    this.maxPublicSse = maxPublicSse;
    this.ownerPollIntervalMs = ownerPollIntervalMs;
    this.minBroadcastIntervalMs = minBroadcastIntervalMs;
    this.nowFn = nowFn;

    this.visibilityRevision = 1;
    this.ownerDirtyGen = 1;
    this.ownerFetchedGen = 0;
    this.cachedOwnerDevices = null;
    this.cachedOwnerModelAliases = null;
    this.ownerEtag = '';
    this.ownerPublicDataGen = 1;
    this.lastOwnerFetchAt = 0;
    this.lastRebuildAt = 0;
    this.coalesceTimer = null;
    this.ownerStatus = 'ok'; // 'ok' | 'degraded'

    // Per-member public projection cache: memberId -> { key, proj, closedHistorySliceJson }
    this.memberProjectionCache = new Map();
    this.usageSummaryCache = new Map();

    this.publishedBundle = null;
    this.publishedSnapshot = null;
    this.publishedJson = null;
    this.publishedGzip = null;
    this.publishedSseSnapshotJson = null;
    this.publishedLiveHash = null;
    this.lastClosedHistoryHash = null;
    this.lastBroadcastLiveHash = null;
    this.publishedAt = null;
    this.rebuilding = false;
    this.rebuildPending = false;
    this.closed = false;

    this.ownerAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 8,
      maxFreeSockets: 2,
      timeout: 60000
    });

    this.sseClients = new Set(); // { res, heartbeatTimer, blocked, needsResend }
    this.lastCalendarKey = getShanghaiCalendarKeys(this.nowFn()).todayKey;

    this.pollTimer = setInterval(() => {
      if (this.closed) return;
      this.scheduleRebuild('owner_poll');
    }, this.ownerPollIntervalMs);
    this.pollTimer.unref();

    this.decayTimer = setInterval(() => {
      if (this.closed) return;
      const curDay = getShanghaiCalendarKeys(this.nowFn()).todayKey;
      const reason = curDay !== this.lastCalendarKey ? 'calendar_rollover' : 'online_decay';
      this.lastCalendarKey = curDay;
      this.scheduleRebuild(reason);
    }, ONLINE_DECAY_INTERVAL_MS);
    this.decayTimer.unref();
  }

  /**
   * Synchronously invalidates served snapshot & degraded Owner cache when visibility/status changes.
   * Any in-flight rebuild started at an older visibilityRevision will be discarded before publication!
   */
  bumpVisibilityRevision(reason = 'visibility_change') {
    this.visibilityRevision += 1;
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.memberProjectionCache.clear();
    this.usageSummaryCache.clear();
    const owner = this.db.getOwnerSettings();
    if (!owner.showOnLeaderboard) {
      // Immediately purge cached/degraded Owner data on hide!
      this.cachedOwnerDevices = null;
      this.cachedOwnerModelAliases = null;
      this.ownerEtag = '';
      this.ownerPublicDataGen += 1;
    }
    this.lastOwnerFetchAt = 0;
    this.publishedBundle = null;
    this.publishedSnapshot = null;
    this.publishedJson = null;
    this.publishedGzip = null;
    this.publishedSseSnapshotJson = null;
    this.publishedLiveHash = null;
    this.lastClosedHistoryHash = null;
    this.lastBroadcastLiveHash = null;
    this.scheduleRebuild(reason);
    return this.visibilityRevision;
  }

  _scheduleCoalescedRebuild(reason) {
    if (this.closed) return;
    if (!this.publishedSnapshot) {
      this.scheduleRebuild(reason);
      return;
    }
    const elapsed = Date.now() - this.lastRebuildAt;
    if (elapsed >= this.minBroadcastIntervalMs && !this.rebuilding) {
      this.scheduleRebuild(reason);
      return;
    }
    if (!this.coalesceTimer) {
      const delay = Math.max(50, this.minBroadcastIntervalMs - elapsed);
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null;
        if (!this.closed) this.scheduleRebuild(reason);
      }, delay);
      this.coalesceTimer.unref();
    }
  }

  markOwnerDirty() {
    this.ownerDirtyGen += 1;
    this._scheduleCoalescedRebuild('owner_mutation');
  }

  markTenantDirty() {
    this._scheduleCoalescedRebuild('tenant_mutation');
  }

  _fetchOwnerModelAliasesInternal(_retried = false) {
    return new Promise((resolve) => {
      let target;
      try {
        target = new URL('/api/sync/settings/modelAliases', this.ownerHubUrl);
      } catch (_) {
        return resolve({ ok: false, value: null });
      }
      let gotResponse = false;
      let settled = false;
      const req = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.ownerSecret}`,
          'accept-encoding': 'identity'
        },
        agent: _retried ? false : this.ownerAgent,
        timeout: 4000
      }, (res) => {
        gotResponse = true;
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > 1024 * 1024) {
            settled = true;
            try { res.destroy(); } catch (_) {}
            try { req.destroy(); } catch (_) {}
            resolve({ ok: false, value: null });
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => {
          if (settled) return;
          settled = true;
          resolve({ ok: false, value: null });
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          if (res.statusCode === 404) return resolve({ ok: true, value: null });
          if (res.statusCode !== 200) return resolve({ ok: false, value: null });
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve({ ok: true, value: parsed?.value || null });
          } catch (_) {
            resolve({ ok: false, value: null });
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('owner_aliases_timeout')));
      req.on('error', (err) => {
        if (settled) return;
        if (!_retried && !gotResponse && req.reusedSocket
          && (!err || err.message !== 'owner_aliases_timeout')
          && !this.closed) {
          settled = true;
          this._fetchOwnerModelAliasesInternal(true).then(resolve);
          return;
        }
        settled = true;
        resolve({ ok: false, value: null });
      });
      req.end();
    });
  }

  _fetchOwnerDevicesInternal(metaOut = null, _retried = false) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL('/api/devices?sessions=0', this.ownerHubUrl);
      } catch (err) {
        return reject(err);
      }
      const sentEtag = (metaOut && this.ownerEtag && this.cachedOwnerDevices !== null)
        ? this.ownerEtag
        : '';
      const headers = {
        authorization: `Bearer ${this.ownerSecret}`,
        'accept-encoding': 'identity'
      };
      if (sentEtag) {
        headers['if-none-match'] = sentEtag;
      }
      let gotResponse = false;
      let settled = false;
      const req = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: 'GET',
        headers,
        agent: _retried ? false : this.ownerAgent,
        timeout: 4000
      }, (res) => {
        gotResponse = true;
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > 16 * 1024 * 1024) {
            settled = true;
            try { res.destroy(); } catch (_) {}
            try { req.destroy(); } catch (_) {}
            reject(new Error('owner_hub_payload_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const nextEtag = typeof res.headers.etag === 'string' ? res.headers.etag.trim() : '';
          if (res.statusCode === 304 && sentEtag && this.cachedOwnerDevices !== null) {
            if (metaOut && typeof metaOut === 'object') {
              metaOut.notModified = true;
              metaOut.etag = nextEtag || sentEtag;
            }
            return resolve(this.cachedOwnerDevices);
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`owner_hub_status_${res.statusCode}`));
          }
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch (err) {
            return reject(err);
          }
          const devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
          this._fetchOwnerModelAliasesInternal().then((aliasRes) => {
            if (aliasRes.ok) {
              this.cachedOwnerModelAliases = aliasRes.value;
            }
            const modelAliasesSetting = aliasRes.ok ? aliasRes.value : this.cachedOwnerModelAliases;
            if (metaOut && typeof metaOut === 'object') {
              metaOut.notModified = false;
              metaOut.etag = aliasRes.ok ? nextEtag : '';
            }
            try {
              resolve(extractSanitizedDevicesFromHub(devices, { modelAliasesSetting }));
            } catch (err) {
              reject(err);
            }
          });
        });
      });
      req.on('timeout', () => req.destroy(new Error('owner_hub_timeout')));
      req.on('error', (err) => {
        if (settled) return;
        if (!_retried && !gotResponse && req.reusedSocket
          && (!err || err.message !== 'owner_hub_timeout')
          && !this.closed) {
          settled = true;
          this._fetchOwnerDevicesInternal(metaOut, true).then(resolve, reject);
          return;
        }
        settled = true;
        reject(err);
      });
      req.end();
    });
  }

  _projectMemberCached(sourceMode, memberId, dataGen, devList, { nowMs, shanghaiToday, shanghaiWeekStart, shanghaiMonth }) {
    const safeList = Array.isArray(devList) ? devList : [];
    const onlineDevices = countOnlineSanitizedDevices(safeList, nowMs);
    const cacheKey = `${sourceMode}:${memberId}|${dataGen}|${safeList.length}|${shanghaiToday}|${shanghaiWeekStart}|${shanghaiMonth}|${onlineDevices}`;
    const hit = this.memberProjectionCache.get(memberId);
    if (hit && hit.key === cacheKey && dataGen > 0) {
      return hit;
    }
    const proj = projectSanitizedDevicesToPublic(safeList, { nowMs });
    const closedHistorySliceJson = JSON.stringify({
      d: (proj.daily30 || []).slice(0, -1),
      w: (proj.weekly32 || []).slice(0, -1),
      mo: (proj.monthly24 || []).slice(0, -1)
    });
    const entry = { key: cacheKey, proj, closedHistorySliceJson };
    if (dataGen > 0) {
      this.memberProjectionCache.set(memberId, entry);
    }
    return entry;
  }

  scheduleRebuild(reason = 'manual', { testHooks = null } = {}) {
    if (this.closed) return Promise.resolve(this.publishedSnapshot);
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (this.rebuilding) {
      this.rebuildPending = true;
      return this._currentRebuildPromise || Promise.resolve(this.publishedSnapshot);
    }
    this.rebuilding = true;
    this.rebuildPending = false;
    this._currentRebuildPromise = this._executeRebuild(reason, testHooks).finally(() => {
      this.rebuilding = false;
      this._currentRebuildPromise = null;
      if (!this.closed && (this.rebuildPending || this.ownerDirtyGen > this.ownerFetchedGen)) {
        this.rebuildPending = false;
        this.scheduleRebuild('coalesced_followup');
      }
    });
    return this._currentRebuildPromise;
  }

  async _executeRebuild(reason, testHooks = null) {
    const startRev = this.visibilityRevision;
    const ownerGenAtStart = this.ownerDirtyGen;
    const nowMs = this.nowFn();
    const { todayKey: shanghaiToday, weekStartKey: shanghaiWeekStart, monthKey: shanghaiMonth } = getShanghaiCalendarKeys(nowMs);
    this.lastCalendarKey = shanghaiToday;

    const ownerSettings = this.db.getOwnerSettings();
    let ownerDevices = [];

    const shouldFetchOwner = ownerSettings.showOnLeaderboard && (
      !this.cachedOwnerDevices
      || this.ownerDirtyGen > this.ownerFetchedGen
      || reason === 'owner_poll'
      || reason === 'visibility_change'
      || Boolean(testHooks?.onAfterOwnerFetch)
      || (nowMs - this.lastOwnerFetchAt >= this.ownerPollIntervalMs)
    );

    if (ownerSettings.showOnLeaderboard) {
      if (shouldFetchOwner) {
        try {
          const fetchMeta = { notModified: false, etag: '' };
          const fresh = await this._fetchOwnerDevicesInternal(fetchMeta);
          if (this.closed) return null;
          if (testHooks && typeof testHooks.onAfterOwnerFetch === 'function') {
            await testHooks.onAfterOwnerFetch({ startRev, ownerGenAtStart });
          }
          if (this.closed) return null;
          // Only update cachedOwnerDevices if Owner wasn't hidden while poll was in flight!
          if (this.visibilityRevision === startRev && this.db.getOwnerSettings().showOnLeaderboard) {
            if (!fetchMeta.notModified || this.cachedOwnerDevices === null) {
              this.cachedOwnerDevices = fresh;
              this.ownerPublicDataGen += 1;
            }
            this.ownerEtag = fetchMeta.etag || '';
            this.lastOwnerFetchAt = nowMs;
            this.ownerStatus = 'ok';
            this.ownerFetchedGen = Math.max(this.ownerFetchedGen, ownerGenAtStart);
          }
          ownerDevices = fresh;
        } catch (_) {
          if (this.closed) return null;
          this.ownerStatus = 'degraded';
          // Preserve degraded fallback ONLY if Owner is still visible and visibilityRevision matches
          if (this.visibilityRevision === startRev && this.db.getOwnerSettings().showOnLeaderboard && this.cachedOwnerDevices) {
            ownerDevices = this.cachedOwnerDevices;
          }
        }
      } else {
        ownerDevices = this.cachedOwnerDevices;
      }
    } else {
      if (this.cachedOwnerDevices !== null) {
        this.ownerPublicDataGen += 1;
      }
      this.cachedOwnerDevices = null;
      this.cachedOwnerModelAliases = null;
      this.ownerEtag = '';
      this.ownerStatus = 'ok';
      this.ownerFetchedGen = Math.max(this.ownerFetchedGen, ownerGenAtStart);
    }

    if (testHooks && typeof testHooks.onBeforePublish === 'function') {
      await testHooks.onBeforePublish({ startRev, currentRev: this.visibilityRevision });
    }

    // Strict visibilityRevision publication gate: discard stale rebuild!
    if (this.visibilityRevision !== startRev || this.closed) {
      this.rebuildPending = true;
      return null;
    }

    const members = [];
    const closedHistorySlices = new Map();
    const seenMemberIds = new Set();
    const calCtx = { nowMs, shanghaiToday, shanghaiWeekStart, shanghaiMonth };

    // 1. Owner entry (strictly only when visible)
    const liveOwner = this.db.getOwnerSettings();
    if (liveOwner.showOnLeaderboard) {
      seenMemberIds.add('owner');
      const ownerCached = this._projectMemberCached('owner', 'owner', this.ownerPublicDataGen, ownerDevices, calCtx);
      closedHistorySlices.set('owner', ownerCached.closedHistorySliceJson);
      members.push({
        id: 'owner',
        isOwner: true,
        nickname: liveOwner.nickname,
        avatarColor: liveOwner.avatarColor,
        avatarUrl: liveOwner.avatarId ? `/portal/avatars/${liveOwner.avatarId}.png` : null,
        ...ownerCached.proj
      });
    }

    // 2. Visible active friends (warm minimal, warm full, or cold SQLite tenant_public_cache)
    const allUsers = this.db.listUsers({ includeDeleted: false });

    for (const u of allUsers) {
      if (u.status !== 'active' || !u.showOnLeaderboard) continue;
      if (u.syncMode === 'downgrade_pending' || u.syncMode === 'upgrade_pending') continue;

      let devList = [];
      let dataGen = 0;
      const sourceMode = u.syncMode;
      if (u.syncMode === 'minimal') {
        const res = typeof this.minimalStore.getPublicDevicesWithGen === 'function'
          ? this.minimalStore.getPublicDevicesWithGen(u.userId)
          : { dataGen: 0, devices: this.minimalStore.getSanitizedDevicesForPublic(u.userId) };
        devList = res.devices;
        dataGen = res.dataGen;
      } else if (u.syncMode === 'full') {
        if (typeof this.fullTenantManager.getPublicDevicesWithGen === 'function') {
          const res = this.fullTenantManager.getPublicDevicesWithGen(u.userId);
          devList = res.devices;
          dataGen = res.dataGen;
        } else {
          const running = this.fullTenantManager.getRunningSanitizedDevices(u.userId);
          if (running) {
            devList = running;
          } else {
            const cached = this.db.getTenantPublicCache(u.userId);
            devList = cached && Array.isArray(cached.devices) ? cached.devices : [];
          }
        }
      } else {
        continue;
      }

      seenMemberIds.add(u.userId);
      const memberCached = this._projectMemberCached(sourceMode, u.userId, dataGen, devList, calCtx);
      closedHistorySlices.set(u.userId, memberCached.closedHistorySliceJson);
      members.push({
        id: u.userId,
        isOwner: false,
        nickname: u.nickname,
        avatarColor: u.avatarColor,
        avatarUrl: u.avatarId ? `/portal/avatars/${u.avatarId}.png` : null,
        ...memberCached.proj
      });
    }

    for (const cachedId of Array.from(this.memberProjectionCache.keys())) {
      if (!seenMemberIds.has(cachedId)) {
        this.memberProjectionCache.delete(cachedId);
      }
    }

    // Site-wide pure BigInt aggregation (strictly from visible active members only!)
    const sitePeriods = {
      today: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      week: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      month: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      allTime: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) }
    };
    let onlineMembers = 0;

    for (const m of members) {
      if (m.online) onlineMembers += 1;
      for (const pName of ['today', 'week', 'month', 'allTime']) {
        const mp = m.periods[pName];
        sitePeriods[pName].totalTokens += BigInt(mp.totalTokens);
        sitePeriods[pName].costMicroUsd += BigInt(mp.costMicroUsd);
        for (const item of mp.models) {
          sitePeriods[pName].models[item.name] = (sitePeriods[pName].models[item.name] || 0n) + BigInt(item.totalTokens);
          sitePeriods[pName].modelCosts[item.name] = (sitePeriods[pName].modelCosts[item.name] || 0n) + BigInt(item.costMicroUsd);
        }
      }
    }

    function formatSitePeriod(p) {
      const folded = foldModelsToCap(p.models, p.modelCosts, 32);
      const modelsList = Object.entries(folded.models)
        .map(([name, tok]) => ({
          name,
          totalTokens: tok.toString(),
          costMicroUsd: (folded.modelCosts[name] || 0n).toString()
        }))
        .sort((a, b) => {
          const diff = BigInt(b.totalTokens) - BigInt(a.totalTokens);
          return diff > 0n ? 1 : diff < 0n ? -1 : a.name.localeCompare(b.name);
        });
      return {
        totalTokens: p.totalTokens.toString(),
        costMicroUsd: p.costMicroUsd.toString(),
        costUsdExact: formatMicroUsdExact(p.costMicroUsd),
        models: modelsList
      };
    }

    // Final visibilityRevision re-check right before publishing!
    if (this.visibilityRevision !== startRev || this.closed) {
      this.rebuildPending = true;
      return null;
    }

    const ownerStatusEffective = liveOwner.showOnLeaderboard ? this.ownerStatus : 'hidden';
    const summary = {
      memberCount: members.length,
      onlineMembers,
      periods: {
        today: formatSitePeriod(sitePeriods.today),
        week: formatSitePeriod(sitePeriods.week),
        month: formatSitePeriod(sitePeriods.month),
        allTime: formatSitePeriod(sitePeriods.allTime)
      }
    };

    const histHasher = crypto.createHash('sha256');
    histHasher.update(`${startRev}|${shanghaiToday}|${shanghaiWeekStart}|${shanghaiMonth}|`);
    for (const m of members) {
      histHasher.update(m.id);
      histHasher.update('\0');
      histHasher.update(closedHistorySlices.get(m.id) || '');
      histHasher.update('\n');
    }
    const closedHistoryHash = histHasher.digest('hex');

    const liveHashMembers = members.map((m) => ({
      id: m.id,
      isOwner: m.isOwner,
      nickname: m.nickname,
      avatarColor: m.avatarColor,
      avatarUrl: m.avatarUrl,
      online: m.online,
      historyState: m.historyState,
      periods: m.periods,
      latestDaily: m.daily30 && m.daily30.length > 0 ? m.daily30[m.daily30.length - 1] : null,
      latestWeekly: m.weekly32 && m.weekly32.length > 0 ? m.weekly32[m.weekly32.length - 1] : null,
      latestMonthly: m.monthly24 && m.monthly24.length > 0 ? m.monthly24[m.monthly24.length - 1] : null
    }));

    const liveHash = crypto.createHash('sha256')
      .update(JSON.stringify({
        visibilityRevision: startRev,
        shanghaiToday,
        shanghaiWeekStart,
        shanghaiMonth,
        ownerStatus: ownerStatusEffective,
        closedHistoryHash,
        summary,
        members: liveHashMembers
      }))
      .digest('hex')
      .slice(0, 16);

    const snapshotAt = new Date(nowMs).toISOString();
    const snapshot = {
      snapshotAt,
      liveHash,
      visibilityRevision: startRev,
      calendarTimezone: 'Asia/Shanghai',
      calendarLabel: '参考北京时间日历，按日 / 周 / 月汇总',
      shanghaiToday,
      shanghaiWeekStart,
      shanghaiMonth,
      ownerStatus: ownerStatusEffective,
      summary,
      members
    };

    const publishedJson = JSON.stringify(snapshot);
    const bundle = {
      snapshot,
      json: publishedJson,
      gzip: null,
      liveHash
    };
    const prevLiveHash = this.publishedLiveHash;
    this.publishedBundle = bundle;
    this.publishedSnapshot = snapshot;
    this.publishedJson = publishedJson;
    this.publishedGzip = null;
    this.publishedSseSnapshotJson = publishedJson;
    this.publishedLiveHash = liveHash;
    this.publishedAt = snapshotAt;
    this.lastRebuildAt = Date.now();
    if (prevLiveHash !== liveHash) {
      this.usageSummaryCache.clear();
    }

    if (this.lastClosedHistoryHash === closedHistoryHash) {
      const liveChanged = this.lastBroadcastLiveHash !== liveHash;
      this.lastBroadcastLiveHash = liveHash;
      if (liveChanged && this.sseClients.size > 0) {
        const livePayload = {
          snapshotAt,
          liveHash,
          visibilityRevision: startRev,
          calendarLabel: snapshot.calendarLabel,
          shanghaiToday,
          shanghaiWeekStart,
          shanghaiMonth,
          ownerStatus: snapshot.ownerStatus,
          summary: snapshot.summary,
          members: members.map((m, idx) => ({
            ...liveHashMembers[idx],
            onlineDevices: m.onlineDevices,
            deviceCount: m.deviceCount,
            lastSeenAt: m.lastSeenAt
          }))
        };
        this._broadcastSseEvent('live', JSON.stringify(livePayload));
      }
    } else {
      this.lastClosedHistoryHash = closedHistoryHash;
      this.lastBroadcastLiveHash = liveHash;
      if (this.sseClients.size > 0) {
        this._broadcastSseEvent('snapshot', this.publishedSseSnapshotJson);
      }
    }
    return snapshot;
  }

  async getLatestSnapshot() {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.closed) return null;
      const bundle = this.publishedBundle;
      if (bundle && bundle.snapshot && bundle.snapshot.visibilityRevision === this.visibilityRevision) {
        return bundle.snapshot;
      }
      await this.scheduleRebuild('on_demand');
      if (this.closed) return null;
      const after = this.publishedBundle;
      if (after && after.snapshot && after.snapshot.visibilityRevision === this.visibilityRevision) {
        return after.snapshot;
      }
      if (!this.rebuilding && !this.rebuildPending) break;
    }
    const cur = this.publishedBundle;
    return (cur && cur.snapshot && cur.snapshot.visibilityRevision === this.visibilityRevision)
      ? cur.snapshot
      : null;
  }

  async getLatestSnapshotResponse({ needGzip = false } = {}) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.closed) {
        return { snapshot: null, json: null, gzip: null };
      }
      let bundle = this.publishedBundle;
      if (!bundle || !bundle.snapshot || bundle.snapshot.visibilityRevision !== this.visibilityRevision) {
        await this.scheduleRebuild('on_demand');
        if (this.closed) {
          return { snapshot: null, json: null, gzip: null };
        }
        bundle = this.publishedBundle;
      }
      if (!bundle || !bundle.snapshot || !bundle.json) {
        if (this.rebuilding || this.rebuildPending) continue;
        return { snapshot: null, json: null, gzip: null };
      }
      if (bundle.snapshot.visibilityRevision !== this.visibilityRevision) {
        continue;
      }
      if (!needGzip) {
        return { snapshot: bundle.snapshot, json: bundle.json, gzip: bundle.gzip };
      }
      if (bundle.gzip) {
        return { snapshot: bundle.snapshot, json: bundle.json, gzip: bundle.gzip };
      }

      let p = bundleGzipPromises.get(bundle);
      if (!p) {
        p = new Promise((resolve, reject) => {
          zlib.gzip(Buffer.from(bundle.json, 'utf8'), (err, buf) => {
            if (err) return reject(err);
            bundle.gzip = buf;
            if (this.publishedBundle === bundle) {
              this.publishedGzip = buf;
            }
            resolve(buf);
          });
        }).finally(() => {
          bundleGzipPromises.delete(bundle);
        });
        bundleGzipPromises.set(bundle, p);
      }

      const gzipBuf = await p;
      if (this.closed) {
        return { snapshot: null, json: null, gzip: null };
      }
      if (bundle.snapshot.visibilityRevision !== this.visibilityRevision) {
        continue;
      }
      return { snapshot: bundle.snapshot, json: bundle.json, gzip: gzipBuf };
    }
    return { snapshot: null, json: null, gzip: null };
  }

  async getUsageSummaryResponse({ startDate, endDate, days, requestedUsers = null, needGzip = false }) {
    let snap = await this.getLatestSnapshot();
    if (!snap) return null;

    let filterKey = '*';
    let dedupedNorms = null;
    if (Array.isArray(requestedUsers) && requestedUsers.length > 0) {
      dedupedNorms = [];
      const seen = new Set();
      for (const rawU of requestedUsers) {
        const norm = String(rawU || '').normalize('NFC').trim().toLowerCase();
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        dedupedNorms.push(norm);
      }
      if (dedupedNorms.length > 0) {
        filterKey = `u:${dedupedNorms.join(',')}`;
      } else {
        dedupedNorms = null;
      }
    }

    const liveOwner0 = this.db.getOwnerSettings();
    const ownerNorm0 = liveOwner0.nickname.normalize('NFC').trim().toLowerCase();
    const wantsOwner = liveOwner0.showOnLeaderboard && (!dedupedNorms || dedupedNorms.includes(ownerNorm0));
    if (wantsOwner && this.ownerDirtyGen > this.ownerFetchedGen) {
      await this.scheduleRebuild('usage_summary_owner_sync');
      snap = await this.getLatestSnapshot();
      if (!snap) return null;
    }

    const visibleByNorm = new Map();
    const visibleMembers = [];
    const liveOwner = this.db.getOwnerSettings();
    if (liveOwner.showOnLeaderboard) {
      const ownerDevs = Array.isArray(this.cachedOwnerDevices) ? this.cachedOwnerDevices : [];
      const member = {
        id: 'owner',
        nickname: liveOwner.nickname,
        dataGen: this.ownerPublicDataGen,
        devices: ownerDevs
      };
      visibleMembers.push(member);
      visibleByNorm.set(liveOwner.nickname.normalize('NFC').trim().toLowerCase(), member);
    }

    const allUsers = this.db.listUsers({ includeDeleted: false });
    for (const u of allUsers) {
      if (u.status !== 'active' || !u.showOnLeaderboard) continue;
      if (u.syncMode !== 'minimal' && u.syncMode !== 'full') continue;
      let devices = [];
      let dataGen = 0;
      if (u.syncMode === 'minimal') {
        if (typeof this.minimalStore.getPublicDevicesWithGen === 'function') {
          const res = this.minimalStore.getPublicDevicesWithGen(u.userId);
          devices = res.devices;
          dataGen = res.dataGen;
        } else {
          devices = this.minimalStore.getSanitizedDevicesForPublic(u.userId);
        }
      } else if (typeof this.fullTenantManager.getPublicDevicesWithGen === 'function') {
        const res = this.fullTenantManager.getPublicDevicesWithGen(u.userId);
        devices = res.devices;
        dataGen = res.dataGen;
      } else {
        const running = this.fullTenantManager.getRunningSanitizedDevices(u.userId);
        if (running) {
          devices = running;
        } else {
          const cached = this.db.getTenantPublicCache(u.userId);
          devices = cached && Array.isArray(cached.devices) ? cached.devices : [];
        }
      }
      const safeDevs = Array.isArray(devices) ? devices : [];
      const member = {
        id: u.userId,
        nickname: u.nickname,
        dataGen,
        devices: safeDevs
      };
      visibleMembers.push(member);
      visibleByNorm.set(u.nickname.normalize('NFC').trim().toLowerCase(), member);
    }

    const targetMembers = dedupedNorms
      ? dedupedNorms.map((norm) => visibleByNorm.get(norm)).filter(Boolean)
      : visibleMembers;
    let canCache = true;
    const genParts = [];
    for (const m of targetMembers) {
      if (!m.dataGen || m.dataGen <= 0) canCache = false;
      genParts.push(`${m.id}:${m.nickname}:${m.dataGen}:${m.devices.length}`);
    }
    const genSig = genParts.join(';');
    const cacheKey = `${snap.visibilityRevision}|${snap.shanghaiToday}|${startDate}|${endDate}|${filterKey}|${genSig}`;
    let entry = canCache ? this.usageSummaryCache.get(cacheKey) : null;
    if (!entry) {
      const usersOut = [];
      if (dedupedNorms) {
        for (const member of targetMembers) {
          const proj = projectDevicesToUsageSummary(member.devices, { startDate, endDate });
          usersOut.push({
            username: member.nickname,
            total_tokens: proj.total_tokens,
            models: proj.models
          });
        }
      } else {
        const computed = targetMembers.map((member) => {
          const proj = projectDevicesToUsageSummary(member.devices, { startDate, endDate });
          return {
            username: member.nickname,
            total_tokens: proj.total_tokens,
            totalTokensBigInt: proj.totalTokensBigInt,
            models: proj.models
          };
        });
        computed.sort((a, b) => (
          b.totalTokensBigInt > a.totalTokensBigInt ? 1
            : b.totalTokensBigInt < a.totalTokensBigInt ? -1
              : a.username.localeCompare(b.username)
        ));
        for (const item of computed) {
          usersOut.push({
            username: item.username,
            total_tokens: item.total_tokens,
            models: item.models
          });
        }
      }

      const payload = {
        timezone: 'Asia/Shanghai',
        generated_at: formatShanghaiIsoTimestamp(this.nowFn()),
        range: {
          days,
          start_date: startDate,
          end_date: endDate
        },
        users: usersOut
      };
      const json = JSON.stringify(payload);
      const etag = `"us1-${crypto.createHash('sha256').update(cacheKey).digest('hex').slice(0, 16)}"`;
      entry = { etag, json, gzip: null, gzipPromise: null };
      if (canCache) {
        if (this.usageSummaryCache.size >= 32) {
          const oldestKey = this.usageSummaryCache.keys().next().value;
          if (oldestKey !== undefined) this.usageSummaryCache.delete(oldestKey);
        }
        this.usageSummaryCache.set(cacheKey, entry);
      }
    }

    if (needGzip && !entry.gzip) {
      if (!entry.gzipPromise) {
        entry.gzipPromise = new Promise((resolve, reject) => {
          zlib.gzip(Buffer.from(entry.json, 'utf8'), (err, buf) => {
            if (err) return reject(err);
            entry.gzip = buf;
            resolve(buf);
          });
        }).finally(() => {
          entry.gzipPromise = null;
        });
      }
      await entry.gzipPromise;
    }

    return { etag: entry.etag, json: entry.json, gzip: entry.gzip };
  }

  _writeSseSafe(client, payloadStr) {
    if (client.res.writableEnded || client.res.destroyed) {
      this._removeSseClient(client);
      return false;
    }
    const buffered = client.res.writableLength || 0;
    if (buffered > PUBLIC_SSE_MAX_BUFFER_BYTES) {
      // Backpressure slow-consumer disconnect!
      this._removeSseClient(client);
      try { client.res.destroy(); } catch (_) {}
      return false;
    }
    try {
      const ok = client.res.write(payloadStr);
      if (!ok) {
        client.blocked = true;
      }
      return true;
    } catch (_) {
      this._removeSseClient(client);
      try { client.res.destroy(); } catch (_) {}
      return false;
    }
  }

  _broadcastSseEvent(eventName, jsonStr) {
    const frame = `event: ${eventName}\ndata: ${jsonStr}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (client.blocked) {
        // Coalesce to latest snapshot — drop obsolete intermediate frames!
        client.needsResend = true;
        if ((client.res.writableLength || 0) > PUBLIC_SSE_MAX_BUFFER_BYTES) {
          this._removeSseClient(client);
          try { client.res.destroy(); } catch (_) {}
        }
        continue;
      }
      this._writeSseSafe(client, frame);
    }
  }

  broadcastRaffleEvent(raffleState) {
    if (this.closed || !raffleState) return;
    const frame = `event: raffle\ndata: ${JSON.stringify({ ok: true, ...raffleState })}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (!client.blocked) {
        this._writeSseSafe(client, frame);
      }
    }
  }

  _removeSseClient(client) {
    if (!this.sseClients.delete(client)) return;
    clearInterval(client.heartbeatTimer);
    client.res.off('drain', client.onDrain);
    client.res.off('close', client.onClose);
    client.res.off('error', client.onClose);
  }

  async attachPublicSse(req, res, urlObj = null) {
    if (this.closed || this.sseClients.size >= this.maxPublicSse) {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '15'
      });
      res.end(JSON.stringify({ error: 'sse_capacity_reached' }));
      return;
    }

    let since = '';
    if (urlObj && urlObj.searchParams) {
      since = String(urlObj.searchParams.get('since') || '').trim();
    } else if (req && req.url) {
      try {
        since = String(new URL(req.url, 'http://portal.local').searchParams.get('since') || '').trim();
      } catch (_) {}
    }

    const snapshot = await this.getLatestSnapshot();
    if (this.closed || res.writableEnded || res.destroyed) return;

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no'
    });

    const client = {
      res,
      blocked: false,
      needsResend: false,
      heartbeatTimer: null,
      onDrain: null,
      onClose: null
    };

    client.onDrain = () => {
      client.blocked = false;
      const curBundle = this.publishedBundle;
      if (client.needsResend && curBundle && curBundle.json) {
        client.needsResend = false;
        this._writeSseSafe(client, `event: snapshot\ndata: ${curBundle.json}\n\n`);
      }
    };
    client.onClose = () => this._removeSseClient(client);

    res.on('drain', client.onDrain);
    res.on('close', client.onClose);
    res.on('error', client.onClose);

    client.heartbeatTimer = setInterval(() => {
      if (!client.blocked) {
        this._writeSseSafe(client, ': hb\n\n');
      }
    }, PUBLIC_SSE_HEARTBEAT_MS);
    client.heartbeatTimer.unref();

    this.sseClients.add(client);
    // Flush headers immediately so EventSource.onopen triggers even when initial snapshot is skipped via ?since=
    this._writeSseSafe(client, 'retry: 15000\n: connected\n\n');
    const curBundle = this.publishedBundle;
    if (snapshot && curBundle && curBundle.json) {
      if (!since || !curBundle.liveHash || since !== curBundle.liveHash) {
        this._writeSseSafe(client, `event: snapshot\ndata: ${curBundle.json}\n\n`);
      }
    }
  }

  getMetrics() {
    const ageMs = this.publishedAt ? Math.max(0, this.nowFn() - Date.parse(this.publishedAt)) : null;
    return {
      publicSseCount: this.sseClients.size,
      maxPublicSse: this.maxPublicSse,
      visibilityRevision: this.visibilityRevision,
      ownerStatus: this.ownerStatus,
      snapshotAt: this.publishedAt,
      snapshotAgeMs: ageMs
    };
  }

  close() {
    this.closed = true;
    clearInterval(this.pollTimer);
    clearInterval(this.decayTimer);
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.ownerAgent.destroy();
    for (const client of Array.from(this.sseClients)) {
      this._removeSseClient(client);
      try { client.res.end(); } catch (_) {}
      try { client.res.destroy(); } catch (_) {}
    }
  }
}

module.exports = { SnapshotEngine };
