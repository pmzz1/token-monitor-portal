'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const {
  getShanghaiCalendarKeys,
  addDaysToDateKey,
  addMonthsToMonthKey,
  extractSanitizedDevicesFromHub,
  projectSanitizedDevicesToPublic,
  foldModelsToCap
} = require('./sanitizer');
const { formatMicroUsdExact } = require('./wireNumbers');

const PUBLIC_SSE_HEARTBEAT_MS = 25000;
const PUBLIC_SSE_MAX_BUFFER_BYTES = 256 * 1024;
const ONLINE_DECAY_INTERVAL_MS = 60000;

class SnapshotEngine {
  constructor({
    db,
    minimalStore,
    fullTenantManager,
    ownerHubUrl,
    ownerSecret,
    maxPublicSse = 100,
    ownerPollIntervalMs = 30000,
    nowFn = () => Date.now()
  }) {
    this.db = db;
    this.minimalStore = minimalStore;
    this.fullTenantManager = fullTenantManager;
    this.ownerHubUrl = ownerHubUrl;
    this.ownerSecret = ownerSecret;
    this.maxPublicSse = maxPublicSse;
    this.ownerPollIntervalMs = ownerPollIntervalMs;
    this.nowFn = nowFn;

    this.visibilityRevision = 1;
    this.ownerDirtyGen = 1;
    this.ownerFetchedGen = 0;
    this.cachedOwnerDevices = null;
    this.ownerStatus = 'ok'; // 'ok' | 'degraded'

    this.publishedSnapshot = null;
    this.publishedJson = null;
    this.publishedAt = null;
    this.rebuilding = false;
    this.rebuildPending = false;
    this.closed = false;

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
    const owner = this.db.getOwnerSettings();
    if (!owner.showOnLeaderboard) {
      // Immediately purge cached/degraded Owner data on hide!
      this.cachedOwnerDevices = null;
    }
    this.publishedSnapshot = null;
    this.publishedJson = null;
    this.scheduleRebuild(reason);
    return this.visibilityRevision;
  }

  markOwnerDirty() {
    this.ownerDirtyGen += 1;
    this.scheduleRebuild('owner_mutation');
  }

  markTenantDirty() {
    this.scheduleRebuild('tenant_mutation');
  }

  _fetchOwnerDevicesInternal() {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL('/api/devices', this.ownerHubUrl);
      } catch (err) {
        return reject(err);
      }
      const req = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.ownerSecret}`,
          'accept-encoding': 'identity'
        },
        timeout: 4000
      }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 16 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`owner_hub_status_${res.statusCode}`));
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
            resolve(extractSanitizedDevicesFromHub(devices));
          } catch (err) {
            reject(err);
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('owner_hub_timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  scheduleRebuild(reason = 'manual', { testHooks = null } = {}) {
    if (this.closed) return Promise.resolve(this.publishedSnapshot);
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

    if (ownerSettings.showOnLeaderboard) {
      try {
        const fresh = await this._fetchOwnerDevicesInternal();
        if (this.closed) return null;
        if (testHooks && typeof testHooks.onAfterOwnerFetch === 'function') {
          await testHooks.onAfterOwnerFetch({ startRev, ownerGenAtStart });
        }
        if (this.closed) return null;
        // Only update cachedOwnerDevices if Owner wasn't hidden while poll was in flight!
        if (this.visibilityRevision === startRev && this.db.getOwnerSettings().showOnLeaderboard) {
          this.cachedOwnerDevices = fresh;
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
      this.cachedOwnerDevices = null;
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

    // 1. Owner entry (strictly only when visible)
    const liveOwner = this.db.getOwnerSettings();
    if (liveOwner.showOnLeaderboard) {
      const proj = projectSanitizedDevicesToPublic(ownerDevices, { nowMs });
      members.push({
        id: 'owner',
        isOwner: true,
        nickname: liveOwner.nickname,
        avatarColor: liveOwner.avatarColor,
        avatarUrl: liveOwner.avatarId ? `/portal/avatars/${liveOwner.avatarId}.png` : null,
        ...proj
      });
    }

    // 2. Visible active friends (warm minimal, warm full, or cold SQLite tenant_public_cache)
    const allUsers = this.db.listUsers({ includeDeleted: false });
    const coldCaches = this.db.listAllTenantPublicCaches();

    for (const u of allUsers) {
      if (u.status !== 'active' || !u.showOnLeaderboard) continue;
      if (u.syncMode === 'downgrade_pending' || u.syncMode === 'upgrade_pending') continue;

      let devList = null;
      if (u.syncMode === 'minimal') {
        devList = this.minimalStore.getSanitizedDevicesForPublic(u.userId);
      } else if (u.syncMode === 'full') {
        devList = this.fullTenantManager.getRunningSanitizedDevices(u.userId);
      }
      if (!devList) {
        const cached = coldCaches.get(u.userId);
        devList = cached && Array.isArray(cached.devices) ? cached.devices : [];
      }

      const proj = projectSanitizedDevicesToPublic(devList, { nowMs });
      members.push({
        id: u.userId,
        isOwner: false,
        nickname: u.nickname,
        avatarColor: u.avatarColor,
        avatarUrl: u.avatarId ? `/portal/avatars/${u.avatarId}.png` : null,
        ...proj
      });
    }

    // Site-wide pure BigInt aggregation (strictly from visible active members only!)
    const sitePeriods = {
      today: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      week: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      month: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
      allTime: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) }
    };
    const siteDaily = Object.create(null);
    const siteWeekly = Object.create(null);
    const siteMonthly = Object.create(null);
    let onlineMembers = 0;

    function addRowToSeriesBucket(mapObj, key, row) {
      if (!mapObj[key]) {
        mapObj[key] = { t: 0n, c: 0n, models: Object.create(null), modelCosts: Object.create(null) };
      }
      mapObj[key].t += BigInt(row.totalTokens || '0');
      mapObj[key].c += BigInt(row.costMicroUsd || '0');
      if (Array.isArray(row.models)) {
        for (const item of row.models) {
          mapObj[key].models[item.name] = (mapObj[key].models[item.name] || 0n) + BigInt(item.totalTokens || '0');
          mapObj[key].modelCosts[item.name] = (mapObj[key].modelCosts[item.name] || 0n) + BigInt(item.costMicroUsd || '0');
        }
      }
    }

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
      for (const row of (m.daily30 || [])) {
        addRowToSeriesBucket(siteDaily, row.date, row);
      }
      for (const row of (m.weekly12 || [])) {
        addRowToSeriesBucket(siteWeekly, row.weekStart, row);
      }
      for (const row of (m.monthly12 || [])) {
        addRowToSeriesBucket(siteMonthly, row.month, row);
      }
    }

    function formatSitePeriod(p) {
      const folded = foldModelsToCap(p.models, p.modelCosts, 32);
      const modelsList = Object.entries(folded.models)
        .map(([name, tok]) => ({
          name,
          totalTokens: tok.toString(),
          costMicroUsd: (folded.modelCosts[name] || 0n).toString(),
          costUsdExact: formatMicroUsdExact(folded.modelCosts[name] || 0n)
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

    function formatSiteModels(modelsObj, modelCostsObj) {
      if (!modelsObj || Object.keys(modelsObj).length === 0) return [];
      const folded = foldModelsToCap(modelsObj, modelCostsObj || Object.create(null), 32);
      return Object.entries(folded.models)
        .map(([name, tok]) => ({
          name,
          totalTokens: tok.toString(),
          costMicroUsd: (folded.modelCosts[name] || 0n).toString(),
          costUsdExact: formatMicroUsdExact(folded.modelCosts[name] || 0n)
        }))
        .sort((a, b) => {
          const diff = BigInt(b.totalTokens) - BigInt(a.totalTokens);
          return diff > 0n ? 1 : diff < 0n ? -1 : a.name.localeCompare(b.name);
        });
    }

    const sortedSiteDays = Object.keys(siteDaily).sort().slice(-30);
    const siteModelStartIdx = Math.max(0, sortedSiteDays.length - 14);
    const siteDaily30 = sortedSiteDays.map((date, idx) => {
      const bucket = siteDaily[date];
      const entry = {
        date,
        totalTokens: bucket.t.toString(),
        costMicroUsd: bucket.c.toString(),
        costUsdExact: formatMicroUsdExact(bucket.c)
      };
      if (idx >= siteModelStartIdx && Object.keys(bucket.models).length > 0) {
        entry.models = formatSiteModels(bucket.models, bucket.modelCosts);
      }
      return entry;
    });

    const siteDaily14 = [];
    for (let i = 0; i < 14; i += 1) {
      const date = addDaysToDateKey(shanghaiToday, i - 13);
      const bucket = siteDaily[date];
      const t = bucket ? bucket.t : 0n;
      const c = bucket ? bucket.c : 0n;
      const entry = {
        date,
        totalTokens: t.toString(),
        costMicroUsd: c.toString(),
        costUsdExact: formatMicroUsdExact(c)
      };
      if (bucket && Object.keys(bucket.models).length > 0) {
        entry.models = formatSiteModels(bucket.models, bucket.modelCosts);
      }
      siteDaily14.push(entry);
    }

    const siteWeekly12 = [];
    for (let i = 0; i < 12; i += 1) {
      const weekStart = addDaysToDateKey(shanghaiWeekStart, (i - 11) * 7);
      const weekEnd = addDaysToDateKey(weekStart, 6);
      const bucket = siteWeekly[weekStart];
      const t = bucket ? bucket.t : 0n;
      const c = bucket ? bucket.c : 0n;
      const entry = {
        weekStart,
        weekEnd,
        totalTokens: t.toString(),
        costMicroUsd: c.toString(),
        costUsdExact: formatMicroUsdExact(c)
      };
      if (bucket && Object.keys(bucket.models).length > 0) {
        entry.models = formatSiteModels(bucket.models, bucket.modelCosts);
      }
      siteWeekly12.push(entry);
    }

    const siteMonthly12 = [];
    for (let i = 0; i < 12; i += 1) {
      const month = addMonthsToMonthKey(shanghaiMonth, i - 11);
      const bucket = siteMonthly[month];
      const t = bucket ? bucket.t : 0n;
      const c = bucket ? bucket.c : 0n;
      const entry = {
        month,
        totalTokens: t.toString(),
        costMicroUsd: c.toString(),
        costUsdExact: formatMicroUsdExact(c)
      };
      if (bucket && Object.keys(bucket.models).length > 0) {
        entry.models = formatSiteModels(bucket.models, bucket.modelCosts);
      }
      siteMonthly12.push(entry);
    }

    // Final visibilityRevision re-check right before publishing!
    if (this.visibilityRevision !== startRev || this.closed) {
      this.rebuildPending = true;
      return null;
    }

    const snapshotAt = new Date(nowMs).toISOString();
    const snapshot = {
      snapshotAt,
      visibilityRevision: startRev,
      calendarTimezone: 'Asia/Shanghai',
      calendarLabel: '参考北京时间日历，按日 / 周 / 月汇总',
      shanghaiToday,
      shanghaiWeekStart,
      shanghaiMonth,
      ownerStatus: liveOwner.showOnLeaderboard ? this.ownerStatus : 'hidden',
      summary: {
        memberCount: members.length,
        onlineMembers,
        periods: {
          today: formatSitePeriod(sitePeriods.today),
          week: formatSitePeriod(sitePeriods.week),
          month: formatSitePeriod(sitePeriods.month),
          allTime: formatSitePeriod(sitePeriods.allTime)
        },
        daily30: siteDaily30,
        daily14: siteDaily14,
        weekly12: siteWeekly12,
        monthly12: siteMonthly12
      },
      members
    };

    this.publishedSnapshot = snapshot;
    this.publishedJson = JSON.stringify(snapshot);
    this.publishedAt = snapshotAt;

    this._broadcastSseSnapshot(this.publishedJson);
    return snapshot;
  }

  async getLatestSnapshot() {
    if (this.publishedSnapshot) return this.publishedSnapshot;
    await this.scheduleRebuild('on_demand');
    return this.publishedSnapshot;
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

  _broadcastSseSnapshot(jsonStr) {
    const frame = `event: snapshot\ndata: ${jsonStr}\n\n`;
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

  _removeSseClient(client) {
    if (!this.sseClients.delete(client)) return;
    clearInterval(client.heartbeatTimer);
    client.res.off('drain', client.onDrain);
    client.res.off('close', client.onClose);
    client.res.off('error', client.onClose);
  }

  async attachPublicSse(req, res) {
    if (this.closed || this.sseClients.size >= this.maxPublicSse) {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '15'
      });
      res.end(JSON.stringify({ error: 'sse_capacity_reached' }));
      return;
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
      if (client.needsResend && this.publishedJson) {
        client.needsResend = false;
        this._writeSseSafe(client, `event: snapshot\ndata: ${this.publishedJson}\n\n`);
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
    if (snapshot && this.publishedJson) {
      this._writeSseSafe(client, `event: snapshot\ndata: ${this.publishedJson}\n\n`);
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
    for (const client of Array.from(this.sseClients)) {
      this._removeSseClient(client);
      try { client.res.end(); } catch (_) {}
      try { client.res.destroy(); } catch (_) {}
    }
  }
}

module.exports = { SnapshotEngine };
