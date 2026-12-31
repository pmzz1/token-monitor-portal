'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  readJsonStrict,
  writeFileAtomicSync,
  unlinkManyAndSyncDirSync,
  fsyncDirSync,
  CorruptStoreError
} = require('./fsUtil');
const {
  parseJsonWithWireSources,
  parseWireTokenBigInt,
  parseWireUsdToMicroBigInt,
  assertDerived20Digits,
  addDerived20,
  parseBigIntString
} = require('./wireNumbers');
const {
  isValidDateKey,
  isValidMonthKey,
  getIsoWeekStartKey,
  resolveFallbackCalendarKeysFromTimestamp,
  sanitizeModelName,
  foldModelsToCap,
  mapBigIntToStringObj,
  extractSanitizedDevicesFromHub,
  extractPerModelFromDailyRow,
  extractCompFromDailyRow,
  extractCompFromPeriod
} = require('./sanitizer');

const MAX_MINIMAL_FILE_BYTES = 1_048_576; // 1 MiB hard cap
const MAX_MODELS_TOTAL = 32; // Top 31 + at most 1 "Other" = <= 32 keys total
const MAX_DAILY_BUCKETS = 370; // Matches upstream history.js:481
const MAX_DEVICES_HARD_CAP = 10;

function computeOpaqueDeviceId(deviceSalt, rawDeviceId) {
  const hex = crypto.createHmac('sha256', String(deviceSalt)).update(String(rawDeviceId), 'utf8').digest('hex').slice(0, 16);
  return `dev_${hex}`;
}

function emptyMinimalStore(downgradeGeneration = null) {
  const doc = {
    schemaVersion: 2,
    mode: 'minimal',
    savedAt: new Date().toISOString(),
    devices: Object.create(null)
  };
  if (downgradeGeneration !== null && Number.isInteger(downgradeGeneration)) {
    doc.downgradeGeneration = downgradeGeneration;
  }
  return doc;
}

function isValidIsoTimestamp(val) {
  return typeof val === 'string' && val.length <= 40 && Number.isFinite(Date.parse(val));
}

function buildClosedPeriod(srcPeriod, getWireSource) {
  const models = Object.create(null);
  const modelCosts = Object.create(null);
  let totalTokens = 0n;
  let costMicroUsd = 0n;

  if (srcPeriod && typeof srcPeriod === 'object' && !Array.isArray(srcPeriod)) {
    if (Object.hasOwn(srcPeriod, 'totalTokens') && srcPeriod.totalTokens !== undefined) {
      totalTokens = parseWireTokenBigInt(getWireSource(srcPeriod, 'totalTokens'), srcPeriod.totalTokens);
    }
    if (Object.hasOwn(srcPeriod, 'costUsd') && srcPeriod.costUsd !== undefined) {
      costMicroUsd = parseWireUsdToMicroBigInt(getWireSource(srcPeriod, 'costUsd'), srcPeriod.costUsd);
    }
    if (srcPeriod.models && typeof srcPeriod.models === 'object' && !Array.isArray(srcPeriod.models)) {
      const entries = Object.entries(srcPeriod.models);
      if (entries.length > 2048) {
        throw Object.assign(new Error('too_many_models'), { status: 400, code: 'too_many_models' });
      }
      for (const [rawKey, rawVal] of entries) {
        if (!Object.hasOwn(srcPeriod.models, rawKey)) continue;
        const t = parseWireTokenBigInt(getWireSource(srcPeriod.models, rawKey), rawVal);
        if (t === 0n) continue;
        const canon = sanitizeModelName(rawKey);
        models[canon] = addDerived20(models[canon] || 0n, t, 'period_model_tokens');
      }
    }
    if (srcPeriod.modelCosts && typeof srcPeriod.modelCosts === 'object' && !Array.isArray(srcPeriod.modelCosts)) {
      const entries = Object.entries(srcPeriod.modelCosts);
      if (entries.length > 2048) {
        throw Object.assign(new Error('too_many_models'), { status: 400, code: 'too_many_models' });
      }
      for (const [rawKey, rawVal] of entries) {
        if (!Object.hasOwn(srcPeriod.modelCosts, rawKey)) continue;
        const c = parseWireUsdToMicroBigInt(getWireSource(srcPeriod.modelCosts, rawKey), rawVal);
        if (c === 0n) continue;
        const canon = sanitizeModelName(rawKey);
        modelCosts[canon] = addDerived20(modelCosts[canon] || 0n, c, 'period_model_costs');
      }
    }
  }

  const folded = foldModelsToCap(models, modelCosts, MAX_MODELS_TOTAL);
  assertDerived20Digits(totalTokens, 'period_total_tokens');
  assertDerived20Digits(costMicroUsd, 'period_cost_micro_usd');

  return {
    totalTokens: totalTokens.toString(),
    costMicroUsd: costMicroUsd.toString(),
    models: mapBigIntToStringObj(folded.models),
    modelCosts: mapBigIntToStringObj(folded.modelCosts)
  };
}

function trimDailyBuckets(dailyObj, maxDays = MAX_DAILY_BUCKETS) {
  const keys = Object.keys(dailyObj).sort();
  let truncated = false;
  if (keys.length > maxDays) {
    truncated = true;
    const dropCount = keys.length - maxDays;
    for (let i = 0; i < dropCount; i += 1) {
      delete dailyObj[keys[i]];
    }
  }
  return truncated;
}

function serializeAndCompactMinimalStore(storeObj) {
  storeObj.schemaVersion = 2;
  storeObj.mode = 'minimal';
  storeObj.savedAt = new Date().toISOString();

  let json = `${JSON.stringify(storeObj)}\n`;
  let byteLen = Buffer.byteLength(json, 'utf8');
  if (byteLen <= MAX_MINIMAL_FILE_BYTES) {
    return { json, byteLen, compacted: false };
  }

  // Deterministic compaction fallback: trim oldest daily buckets beyond 30 days across devices,
  // preserving exact today/month/allTime totals and all devices.
  for (const dev of Object.values(storeObj.devices || {})) {
    if (!dev) continue;
    if (dev.daily) {
      const didTrunc = trimDailyBuckets(dev.daily, 30);
      if (didTrunc) dev.historyState = 'partial';
    }
    if (dev.weekModels) {
      trimDailyBuckets(dev.weekModels, 13);
    }
    if (dev.months) {
      trimDailyBuckets(dev.months, 13);
    }
    if (dev.compDays) {
      trimDailyBuckets(dev.compDays, 30);
      if (Object.keys(dev.compDays).length === 0) delete dev.compDays;
    }
  }
  json = `${JSON.stringify(storeObj)}\n`;
  byteLen = Buffer.byteLength(json, 'utf8');
  if (byteLen <= MAX_MINIMAL_FILE_BYTES) {
    return { json, byteLen, compacted: true };
  }

  // Extreme fallback: drop daily rows down to 7 days and strip weekly/monthly per-model breakdown if needed
  for (const dev of Object.values(storeObj.devices || {})) {
    if (!dev) continue;
    if (dev.weekDays) dev.weekDays = {};
    if (dev.weekModels) dev.weekModels = {};
    if (dev.months) dev.months = {};
    delete dev.compDays;
    delete dev.rawTodayComp;
    if (!dev.daily) continue;
    const didTrunc = trimDailyBuckets(dev.daily, 7);
    if (didTrunc) dev.historyState = 'partial';
  }
  json = `${JSON.stringify(storeObj)}\n`;
  byteLen = Buffer.byteLength(json, 'utf8');
  if (byteLen > MAX_MINIMAL_FILE_BYTES) {
    const err = new Error('minimal_quota_exceeded');
    err.status = 413;
    err.code = 'minimal_quota_exceeded';
    throw err;
  }
  return { json, byteLen, compacted: true };
}

function validateLoadedMinimalStore(doc) {
  if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 2 || doc.mode !== 'minimal' || !doc.devices || typeof doc.devices !== 'object' || Array.isArray(doc.devices)) {
    throw new CorruptStoreError('Invalid minimal.json structure');
  }
  const devices = Object.create(null);
  for (const [k, v] of Object.entries(doc.devices)) {
    if (!/^dev_[a-f0-9]{16}$/.test(k) || !v || typeof v !== 'object') {
      throw new CorruptStoreError('Invalid device entry in minimal.json');
    }
    devices[k] = v;
  }
  const clean = {
    schemaVersion: 2,
    mode: 'minimal',
    savedAt: typeof doc.savedAt === 'string' ? doc.savedAt : new Date().toISOString(),
    devices
  };
  if (Number.isInteger(doc.downgradeGeneration)) {
    clean.downgradeGeneration = doc.downgradeGeneration;
  }
  return clean;
}

class MinimalTenantStore {
  constructor({ db, dataDir, onTenantUpdated = null, nowFn = () => Date.now() }) {
    this.db = db;
    this.dataDir = path.resolve(dataDir);
    this.onTenantUpdated = onTenantUpdated;
    this.nowFn = nowFn;
    // Per-tenant serial write queue + drain barrier for mode transitions
    this.barriers = new Map();
    // In-memory hot cache for minimal tenants: userId -> { dataGen, devices }
    this.memCache = new Map();
    this.nextDataGen = 1;
  }

  _setMemCache(userId, devices) {
    const entry = {
      dataGen: this.nextDataGen++,
      devices: Array.isArray(devices) ? devices : []
    };
    this.memCache.set(userId, entry);
    return entry;
  }

  invalidateMemCache(userId) {
    this.memCache.delete(userId);
  }

  _getBarrier(userId) {
    let b = this.barriers.get(userId);
    if (!b) {
      b = {
        tail: Promise.resolve(),
        fenced: false,
        activeCount: 0,
        drainWaiters: []
      };
      this.barriers.set(userId, b);
    }
    return b;
  }

  _notifyDrained(b) {
    if (b.activeCount === 0 && b.drainWaiters.length > 0) {
      const waiters = b.drainWaiters.splice(0, b.drainWaiters.length);
      for (const resolve of waiters) resolve();
    }
  }

  tenantDir(userId) {
    return path.join(this.dataDir, 'tenants', userId);
  }

  minimalFilePath(userId) {
    return path.join(this.tenantDir(userId), 'minimal.json');
  }

  fullFilePath(userId) {
    return path.join(this.tenantDir(userId), 'devices.json');
  }

  /**
   * Acquires the per-tenant minimal write barrier and waits for all already-admitted
   * minimal writes, renames, and cache updates to finish or cancel.
   */
  async fenceAndDrain(userId) {
    const b = this._getBarrier(userId);
    b.fenced = true;
    this.memCache.delete(userId);
    if (b.activeCount > 0) {
      await new Promise((resolve) => b.drainWaiters.push(resolve));
    }
    // Also wait for any chained promise tail
    await b.tail.catch(() => {});
    this.memCache.delete(userId);
  }

  unfence(userId) {
    const b = this._getBarrier(userId);
    b.fenced = false;
  }

  readMinimalStoreStrict(userId) {
    const res = readJsonStrict(this.minimalFilePath(userId));
    if (!res.exists) return { exists: false, store: emptyMinimalStore() };
    return { exists: true, store: validateLoadedMinimalStore(res.value) };
  }

  getDeviceCount(userId) {
    return this.getPublicDevicesWithGen(userId).devices.length;
  }

  getPublicDevicesWithGen(userId) {
    const cached = this.memCache.get(userId);
    const b = this.barriers.get(userId);
    if (cached && (!b || !b.fenced)) {
      return cached;
    }
    try {
      const { exists, store } = this.readMinimalStoreStrict(userId);
      const devices = exists ? Object.values(store.devices) : [];
      if (!b || !b.fenced) {
        return this._setMemCache(userId, devices);
      }
      return { dataGen: this.nextDataGen++, devices };
    } catch (_) {
      return { dataGen: 0, devices: [] };
    }
  }

  getSanitizedDevicesForPublic(userId) {
    return this.getPublicDevicesWithGen(userId).devices;
  }

  rebuildCacheFromMinimalFile(user) {
    let devices = [];
    try {
      const { exists, store } = this.readMinimalStoreStrict(user.userId);
      devices = exists ? Object.values(store.devices) : [];
    } catch (_) {
      devices = [];
    }
    this._setMemCache(user.userId, devices);
    this.db.setTenantPublicCache(user.userId, { devices });
    return devices;
  }

  /**
   * Handles POST /api/ingest for a `minimal` tenant.
   * Uses `parseJsonWithWireSources` for exact wire-decimal token/cost validation.
   * `testHooks.onBeforeRename` (optional async hook) supports Test 2 upgrade barrier verification.
   */
  async ingest(user, rawBodyText, { testHooks = null, faultHooks = null } = {}) {
    const b = this._getBarrier(user.userId);
    if (b.fenced) {
      throw Object.assign(new Error('tenant_fenced'), { status: 409, code: 'tenant_fenced' });
    }

    const expectedGen = user.policyGeneration;
    const expectedKeyHash = user.keyHash;

    // Parse & validate payload BEFORE acquiring barrier? Do parse synchronously first to reject bad payloads fast.
    const { parsed: payload, getWireSource } = parseJsonWithWireSources(rawBodyText);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw Object.assign(new Error('invalid_payload'), { status: 400, code: 'invalid_payload' });
    }
    const rawDeviceId = payload.deviceId ?? payload.id;
    if (typeof rawDeviceId !== 'string' || !rawDeviceId.trim() || rawDeviceId.length > 256) {
      throw Object.assign(new Error('deviceId_required'), { status: 400, code: 'deviceId_required' });
    }
    const opaqueId = computeOpaqueDeviceId(user.deviceSalt, rawDeviceId);
    const isLimitsOnly = payload.limitsOnly === true;

    let builtRecord = null;
    if (!isLimitsOnly) {
      const srcPeriods = (payload.periods && typeof payload.periods === 'object' && !Array.isArray(payload.periods))
        ? payload.periods
        : payload;
      const todayP = buildClosedPeriod(srcPeriods.today, getWireSource);
      const monthP = buildClosedPeriod(srcPeriods.month, getWireSource);
      const allTimeP = buildClosedPeriod(srcPeriods.allTime, getWireSource);
      const todayComp = extractCompFromPeriod(srcPeriods.today, getWireSource);
      const incomingRawTodayComp = (todayComp.hasComponents && Object.keys(todayComp.m).length > 0)
        ? { t: todayP.totalTokens, m: todayComp.m }
        : null;

      const usageUpdatedAt = isValidIsoTimestamp(payload.updatedAt)
        ? new Date(Date.parse(payload.updatedAt)).toISOString()
        : new Date(this.nowFn()).toISOString();

      const rawTodayKey = payload.periodWindows?.today?.key;
      const rawMonthKey = payload.periodWindows?.month?.key;
      const fallbackKeys = (!isValidDateKey(rawTodayKey) || !isValidMonthKey(rawMonthKey))
        ? resolveFallbackCalendarKeysFromTimestamp(usageUpdatedAt)
        : { todayKey: null, monthKey: null };
      const periodWindows = {
        todayKey: isValidDateKey(rawTodayKey) ? rawTodayKey : fallbackKeys.todayKey,
        monthKey: isValidMonthKey(rawMonthKey) ? rawMonthKey : fallbackKeys.monthKey
      };

      // History parsing (decided strictly on accepted /api/ingest)
      const hasHistoryProp = Object.hasOwn(payload, 'history');
      let historyAction = 'preserve'; // preserve | clear | merge_partial | replace_complete
      const incomingDaily = Object.create(null);
      const incomingWeekDays = Object.create(null);
      const incomingWeekModels = Object.create(null);
      const incomingMonths = Object.create(null);
      const incomingCompDays = Object.create(null);

      if (hasHistoryProp) {
        const h = payload.history;
        if (h === null) {
          historyAction = 'clear';
        } else if (typeof h === 'object' && !Array.isArray(h)) {
          const omittedCount = Number(h.dailyTotalsOmitted || 0);
          const activeDaysComplete = h.summary?.activeDaysComplete;
          const dailyArr = Array.isArray(h.daily) ? h.daily : null;
          const dailyTotalsObj = (h.dailyTotals && typeof h.dailyTotals === 'object' && !Array.isArray(h.dailyTotals)) ? h.dailyTotals : null;
          const monthlyArr = Array.isArray(h.monthly) ? h.monthly : null;
          const rawDailyByDate = Object.create(null);
          const perModelByDate = Object.create(null);
          const getDailyPerModel = (dk) => {
            if (!Object.hasOwn(perModelByDate, dk)) {
              perModelByDate[dk] = extractPerModelFromDailyRow(rawDailyByDate[dk], getWireSource);
            }
            return perModelByDate[dk];
          };

          if (dailyArr) {
            if (dailyArr.length > 2000) {
              throw Object.assign(new Error('too_many_daily_rows'), { status: 400, code: 'too_many_daily_rows' });
            }
            for (const row of dailyArr) {
              if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
              const dk = row.date || row.day || row.key;
              if (!isValidDateKey(dk)) continue;
              const tKey = Object.hasOwn(row, 'totalTokens') ? 'totalTokens' : 'tokens';
              const cKey = Object.hasOwn(row, 'costUsd') ? 'costUsd' : 'cost';
              const t = Object.hasOwn(row, tKey) ? parseWireTokenBigInt(getWireSource(row, tKey), row[tKey]) : 0n;
              const c = Object.hasOwn(row, cKey) ? parseWireUsdToMicroBigInt(getWireSource(row, cKey), row[cKey]) : 0n;
              incomingDaily[dk] = { t: t.toString(), c: c.toString() };
              rawDailyByDate[dk] = row;
            }
            const sortedRawDates = Object.keys(rawDailyByDate).sort();
            const recentWeekKeys = sortedRawDates.slice(-31);
            for (const dk of recentWeekKeys) {
              const pm = getDailyPerModel(dk);
              if (Object.keys(pm.m).length > 0 || Object.keys(pm.mc).length > 0) {
                incomingWeekDays[dk] = { t: incomingDaily[dk].t, c: incomingDaily[dk].c, m: pm.m, mc: pm.mc };
              }
            }
            for (const dk of sortedRawDates.slice(-92)) {
              const dc = extractCompFromDailyRow(rawDailyByDate[dk], getWireSource);
              if (dc.hasComponents && Object.keys(dc.m).length > 0) {
                incomingCompDays[dk] = { t: incomingDaily[dk].t, m: dc.m };
              }
            }
            const weekAcc = Object.create(null);
            for (const dk of sortedRawDates.slice(-238)) {
              if (dk === periodWindows.todayKey) continue;
              const wk = getIsoWeekStartKey(dk);
              if (!wk) continue;
              const pm = getDailyPerModel(dk);
              if (Object.keys(pm.m).length === 0 && Object.keys(pm.mc).length === 0) continue;
              if (!weekAcc[wk]) weekAcc[wk] = { m: Object.create(null), mc: Object.create(null) };
              for (const [mKey, mv] of Object.entries(pm.m)) {
                weekAcc[wk].m[mKey] = addDerived20(weekAcc[wk].m[mKey] || 0n, BigInt(mv), 'min_wm_tok');
              }
              for (const [mKey, cv] of Object.entries(pm.mc)) {
                weekAcc[wk].mc[mKey] = addDerived20(weekAcc[wk].mc[mKey] || 0n, BigInt(cv), 'min_wm_cost');
              }
            }
            for (const wk of Object.keys(weekAcc).sort().slice(-33)) {
              const folded = foldModelsToCap(weekAcc[wk].m, weekAcc[wk].mc, MAX_MODELS_TOTAL);
              if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
                incomingWeekModels[wk] = {
                  m: mapBigIntToStringObj(folded.models),
                  mc: mapBigIntToStringObj(folded.modelCosts)
                };
              }
            }
          }
          if (dailyTotalsObj) {
            const entries = Object.entries(dailyTotalsObj);
            if (entries.length > 2000) {
              throw Object.assign(new Error('too_many_daily_rows'), { status: 400, code: 'too_many_daily_rows' });
            }
            for (const [dk, row] of entries) {
              if (!isValidDateKey(dk) || incomingDaily[dk] || !row || typeof row !== 'object') continue;
              const tKey = Object.hasOwn(row, 'totalTokens') ? 'totalTokens' : 'tokens';
              const cKey = Object.hasOwn(row, 'costUsd') ? 'costUsd' : 'cost';
              const t = Object.hasOwn(row, tKey) ? parseWireTokenBigInt(getWireSource(row, tKey), row[tKey]) : 0n;
              const c = Object.hasOwn(row, cKey) ? parseWireUsdToMicroBigInt(getWireSource(row, cKey), row[cKey]) : 0n;
              incomingDaily[dk] = { t: t.toString(), c: c.toString() };
            }
          }

          const explicitMonths = new Set();
          if (monthlyArr) {
            if (monthlyArr.length > 600) {
              throw Object.assign(new Error('too_many_monthly_rows'), { status: 400, code: 'too_many_monthly_rows' });
            }
            for (const row of monthlyArr) {
              if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
              const mk = row.month || row.key;
              if (!isValidMonthKey(mk)) continue;
              const tKey = Object.hasOwn(row, 'totalTokens') ? 'totalTokens' : 'tokens';
              const cKey = Object.hasOwn(row, 'costUsd') ? 'costUsd' : 'cost';
              const t = Object.hasOwn(row, tKey) ? parseWireTokenBigInt(getWireSource(row, tKey), row[tKey]) : 0n;
              const c = Object.hasOwn(row, cKey) ? parseWireUsdToMicroBigInt(getWireSource(row, cKey), row[cKey]) : 0n;
              const pm = extractPerModelFromDailyRow(row, getWireSource);
              const entry = { t: t.toString(), c: c.toString() };
              if (Object.keys(pm.m).length > 0 || Object.keys(pm.mc).length > 0) {
                entry.m = pm.m;
                entry.mc = pm.mc;
              }
              incomingMonths[mk] = entry;
              explicitMonths.add(mk);
            }
          }
          const fallbackMonthAcc = Object.create(null);
          for (const [dk, dRow] of Object.entries(incomingDaily)) {
            const mk = dk.slice(0, 7);
            if (!isValidMonthKey(mk) || explicitMonths.has(mk)) continue;
            if (!fallbackMonthAcc[mk]) {
              fallbackMonthAcc[mk] = { t: 0n, c: 0n, m: Object.create(null), mc: Object.create(null) };
            }
            fallbackMonthAcc[mk].t = addDerived20(fallbackMonthAcc[mk].t, BigInt(dRow.t || '0'), 'min_fm_tok');
            fallbackMonthAcc[mk].c = addDerived20(fallbackMonthAcc[mk].c, BigInt(dRow.c || '0'), 'min_fm_cost');
            if (rawDailyByDate[dk]) {
              const pm = getDailyPerModel(dk);
              for (const [mKey, mv] of Object.entries(pm.m)) {
                fallbackMonthAcc[mk].m[mKey] = addDerived20(fallbackMonthAcc[mk].m[mKey] || 0n, BigInt(mv), 'min_fm_mtok');
              }
              for (const [mKey, cv] of Object.entries(pm.mc)) {
                fallbackMonthAcc[mk].mc[mKey] = addDerived20(fallbackMonthAcc[mk].mc[mKey] || 0n, BigInt(cv), 'min_fm_mcost');
              }
            }
          }
          for (const [mk, acc] of Object.entries(fallbackMonthAcc)) {
            const entry = { t: acc.t.toString(), c: acc.c.toString() };
            const folded = foldModelsToCap(acc.m, acc.mc, MAX_MODELS_TOTAL);
            if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
              entry.m = mapBigIntToStringObj(folded.models);
              entry.mc = mapBigIntToStringObj(folded.modelCosts);
            }
            incomingMonths[mk] = entry;
          }
          trimDailyBuckets(incomingMonths, 25);

          const hasTruncMarker = (Number.isFinite(omittedCount) && omittedCount > 0) || activeDaysComplete === false;
          const incomingKeys = Object.keys(incomingDaily);
          if (hasTruncMarker) {
            historyAction = 'merge_partial';
          } else if (dailyArr && dailyArr.length === 0 && incomingKeys.length === 0 && Object.keys(incomingMonths).length === 0 && (!h.summary || Number(h.summary.activeDays || 0) === 0)) {
            historyAction = 'clear';
          } else if (incomingKeys.length > 0 || Object.keys(incomingMonths).length > 0) {
            historyAction = 'replace_complete';
          } else {
            historyAction = 'preserve';
          }
        } else {
          throw Object.assign(new Error('invalid_history'), { status: 400, code: 'invalid_history' });
        }
      }

      builtRecord = {
        usageUpdatedAt,
        periodWindows,
        periods: { today: todayP, month: monthP, allTime: allTimeP },
        historyAction,
        incomingDaily,
        incomingWeekDays,
        incomingWeekModels,
        incomingMonths,
        incomingCompDays,
        incomingRawTodayComp
      };
    }

    // Serialize through per-tenant barrier
    b.activeCount += 1;
    const op = b.tail.then(async () => {
      try {
        const checkFresh = () => {
          const live = this.db.getUserById(user.userId);
          if (!live || live.status !== 'active' || live.keyHash !== expectedKeyHash
            || live.syncMode !== 'minimal' || live.policyGeneration !== expectedGen || b.fenced) {
            return null;
          }
          return live;
        };

        const liveUser = checkFresh();
        if (!liveUser) {
          throw Object.assign(new Error('unauthorized_or_mode_changed'), { status: 401, code: 'unauthorized' });
        }

        const { store } = this.readMinimalStoreStrict(user.userId);
        const existingDev = Object.hasOwn(store.devices, opaqueId) ? store.devices[opaqueId] : null;
        const cap = Math.min(MAX_DEVICES_HARD_CAP, Math.max(1, liveUser.maxDevices));

        if (!existingDev && Object.keys(store.devices).length >= cap) {
          throw Object.assign(new Error('max_devices_exceeded'), { status: 403, code: 'max_devices_exceeded' });
        }

        const nowIso = new Date().toISOString();

        if (isLimitsOnly) {
          // Heartbeat: NEVER create a bogus zero-usage device for an unknown first-seen ID.
          if (!existingDev) {
            return { ok: true, deviceId: rawDeviceId };
          }
          // Update ONLY lastReceivedAt — never touch usageUpdatedAt, periodWindows, or counters!
          existingDev.lastReceivedAt = nowIso;
        } else {
          const daily = Object.create(null);
          const weekDays = Object.create(null);
          const weekModels = Object.create(null);
          const months = Object.create(null);
          const compDays = Object.create(null);
          let historyState = existingDev ? existingDev.historyState : 'omitted';

          if (builtRecord.historyAction === 'preserve') {
            if (existingDev && existingDev.daily) {
              Object.assign(daily, existingDev.daily);
            }
            if (existingDev && existingDev.weekDays) {
              Object.assign(weekDays, existingDev.weekDays);
            }
            if (existingDev && existingDev.weekModels) {
              Object.assign(weekModels, existingDev.weekModels);
            }
            if (existingDev && existingDev.months) {
              Object.assign(months, existingDev.months);
            }
            if (existingDev && existingDev.compDays) {
              Object.assign(compDays, existingDev.compDays);
            }
          } else if (builtRecord.historyAction === 'clear') {
            historyState = 'cleared';
          } else if (builtRecord.historyAction === 'merge_partial') {
            if (existingDev && existingDev.daily) {
              Object.assign(daily, existingDev.daily);
            }
            if (existingDev && existingDev.weekDays) {
              Object.assign(weekDays, existingDev.weekDays);
            }
            if (existingDev && existingDev.weekModels) {
              Object.assign(weekModels, existingDev.weekModels);
            }
            if (existingDev && existingDev.months) {
              Object.assign(months, existingDev.months);
            }
            if (existingDev && existingDev.compDays) {
              Object.assign(compDays, existingDev.compDays);
            }
            Object.assign(daily, builtRecord.incomingDaily);
            Object.assign(weekDays, builtRecord.incomingWeekDays);
            Object.assign(weekModels, builtRecord.incomingWeekModels);
            Object.assign(months, builtRecord.incomingMonths);
            Object.assign(compDays, builtRecord.incomingCompDays);
            trimDailyBuckets(daily, MAX_DAILY_BUCKETS);
            historyState = 'partial';
          } else if (builtRecord.historyAction === 'replace_complete') {
            Object.assign(daily, builtRecord.incomingDaily);
            Object.assign(weekDays, builtRecord.incomingWeekDays);
            Object.assign(weekModels, builtRecord.incomingWeekModels);
            Object.assign(months, builtRecord.incomingMonths);
            Object.assign(compDays, builtRecord.incomingCompDays);
            const didTrunc = trimDailyBuckets(daily, MAX_DAILY_BUCKETS);
            historyState = didTrunc ? 'partial' : 'complete';
          }

          // Archive previous day's live periods.today when rolling to a new todayKey so delta-only
          // devices retain weekly models, and never duplicate current todayKey inside weekDays.
          const tk = builtRecord.periodWindows.todayKey;
          const mk = builtRecord.periodWindows.monthKey;
          if (builtRecord.historyAction !== 'clear') {
            const prevTk = existingDev?.periodWindows?.todayKey;
            const prevTp = existingDev?.periods?.today;
            if (isValidDateKey(prevTk) && prevTk !== tk && prevTp && typeof prevTp === 'object') {
              const prevAlreadyInDaily = Boolean(existingDev?.daily?.[prevTk]);
              if (!daily[prevTk] || BigInt(prevTp.totalTokens || '0') >= BigInt(daily[prevTk].t || '0')) {
                daily[prevTk] = { t: prevTp.totalTokens, c: prevTp.costMicroUsd };
              }
              const prevHasModels = Object.keys(prevTp.models || {}).length > 0 || Object.keys(prevTp.modelCosts || {}).length > 0;
              if (prevHasModels && (!weekDays[prevTk] || BigInt(prevTp.totalTokens || '0') >= BigInt(weekDays[prevTk].t || '0'))) {
                weekDays[prevTk] = { t: prevTp.totalTokens, c: prevTp.costMicroUsd, m: prevTp.models, mc: prevTp.modelCosts };
              }
              if (existingDev?.rawTodayComp?.m && Object.keys(existingDev.rawTodayComp.m).length > 0) {
                if (!compDays[prevTk] || BigInt(existingDev.rawTodayComp.t || '0') >= BigInt(compDays[prevTk].t || '0')) {
                  compDays[prevTk] = existingDev.rawTodayComp;
                }
              }
              if (prevHasModels && builtRecord.historyAction === 'preserve' && !prevAlreadyInDaily) {
                const prevWk = getIsoWeekStartKey(prevTk);
                if (prevWk) {
                  const curWm = weekModels[prevWk] || { m: {}, mc: {} };
                  const mBig = Object.create(null);
                  const mcBig = Object.create(null);
                  for (const [k, v] of Object.entries(curWm.m || {})) mBig[k] = BigInt(v || '0');
                  for (const [k, v] of Object.entries(curWm.mc || {})) mcBig[k] = BigInt(v || '0');
                  for (const [k, v] of Object.entries(prevTp.models || {})) mBig[k] = addDerived20(mBig[k] || 0n, BigInt(v || '0'), 'roll_wm_tok');
                  for (const [k, v] of Object.entries(prevTp.modelCosts || {})) mcBig[k] = addDerived20(mcBig[k] || 0n, BigInt(v || '0'), 'roll_wm_cost');
                  const folded = foldModelsToCap(mBig, mcBig, MAX_MODELS_TOTAL);
                  weekModels[prevWk] = { m: mapBigIntToStringObj(folded.models), mc: mapBigIntToStringObj(folded.modelCosts) };
                }
              }
            }
            const prevMk = existingDev?.periodWindows?.monthKey;
            const prevMp = existingDev?.periods?.month;
            if (isValidMonthKey(prevMk) && prevMk !== mk && prevMp && typeof prevMp === 'object') {
              if (!months[prevMk] || BigInt(prevMp.totalTokens || '0') >= BigInt(months[prevMk].t || '0')) {
                const entry = { t: prevMp.totalTokens, c: prevMp.costMicroUsd };
                if (Object.keys(prevMp.models || {}).length > 0 || Object.keys(prevMp.modelCosts || {}).length > 0) {
                  entry.m = prevMp.models;
                  entry.mc = prevMp.modelCosts;
                }
                months[prevMk] = entry;
              }
            }
            if (isValidDateKey(tk)) {
              const tp = builtRecord.periods.today;
              if (daily[tk] && BigInt(tp.totalTokens || '0') >= BigInt(daily[tk].t || '0')) {
                daily[tk] = { t: tp.totalTokens, c: tp.costMicroUsd };
              }
              delete weekDays[tk];
              if (builtRecord.incomingRawTodayComp) {
                delete compDays[tk];
              }
            }
          }
          trimDailyBuckets(daily, MAX_DAILY_BUCKETS);
          trimDailyBuckets(weekDays, 31);
          trimDailyBuckets(weekModels, 33);
          trimDailyBuckets(months, 25);
          trimDailyBuckets(compDays, 92);

          const nextDev = {
            lastReceivedAt: nowIso,
            usageUpdatedAt: builtRecord.usageUpdatedAt,
            periodWindows: builtRecord.periodWindows,
            periods: builtRecord.periods,
            historyState,
            daily,
            weekDays,
            weekModels,
            months
          };
          if (builtRecord.incomingRawTodayComp) {
            nextDev.rawTodayComp = builtRecord.incomingRawTodayComp;
          }
          if (Object.keys(compDays).length > 0) {
            nextDev.compDays = compDays;
          }
          store.devices[opaqueId] = nextDev;
        }

        const { json } = serializeAndCompactMinimalStore(store);

        // Optional async pause hook BEFORE rename (for Test 2 upgrade drain barrier)
        if (testHooks && typeof testHooks.onBeforeRename === 'function') {
          await testHooks.onBeforeRename({ userId: user.userId, opaqueId, expectedGen });
        }

        // Re-check policy_generation & fence right before atomic write and cache update!
        if (!checkFresh()) {
          throw Object.assign(new Error('superseded_by_mode_change'), { status: 409, code: 'superseded_by_mode_change' });
        }

        writeFileAtomicSync(this.minimalFilePath(user.userId), json, { mode: 0o600, faultHooks });

        // Re-check before updating public cache
        if (!checkFresh()) {
          // If superseded right after rename during an unexpected race, leave cleanup to upgrade barrier.
          throw Object.assign(new Error('superseded_by_mode_change'), { status: 409, code: 'superseded_by_mode_change' });
        }
        const nextDevices = Object.values(store.devices);
        this._setMemCache(user.userId, nextDevices);
        this.db.setTenantPublicCache(user.userId, { devices: nextDevices });
        if (typeof this.onTenantUpdated === 'function') {
          this.onTenantUpdated(user.userId);
        }

        // Synchronous caller ACK transiently echoes rawDeviceId per syncPayload.js:469;
        // rawDeviceId is NEVER stored in store, disk, cache, logs, or backups.
        return { ok: true, deviceId: rawDeviceId };
      } finally {
        b.activeCount -= 1;
        this._notifyDrained(b);
      }
    });

    b.tail = op.catch(() => {});
    return op;
  }

  async deleteDevice(user, rawDeviceId, { faultHooks = null } = {}) {
    const b = this._getBarrier(user.userId);
    if (b.fenced) {
      throw Object.assign(new Error('tenant_fenced'), { status: 409, code: 'tenant_fenced' });
    }
    const opaqueId = computeOpaqueDeviceId(user.deviceSalt, rawDeviceId);
    const expectedGen = user.policyGeneration;
    const expectedKeyHash = user.keyHash;

    b.activeCount += 1;
    const op = b.tail.then(async () => {
      try {
        const live = this.db.getUserById(user.userId);
        if (!live || live.status !== 'active' || live.keyHash !== expectedKeyHash
          || live.syncMode !== 'minimal' || live.policyGeneration !== expectedGen || b.fenced) {
          throw Object.assign(new Error('unauthorized'), { status: 401, code: 'unauthorized' });
        }
        const { exists, store } = this.readMinimalStoreStrict(user.userId);
        if (!exists || !Object.hasOwn(store.devices, opaqueId)) {
          // Idempotent zero-write, zero-tombstone delete
          return { ok: true };
        }
        delete store.devices[opaqueId];
        const { json } = serializeAndCompactMinimalStore(store);
        writeFileAtomicSync(this.minimalFilePath(user.userId), json, { mode: 0o600, faultHooks });
        const nextDevices = Object.values(store.devices);
        this._setMemCache(user.userId, nextDevices);
        this.db.setTenantPublicCache(user.userId, { devices: nextDevices });
        if (typeof this.onTenantUpdated === 'function') {
          this.onTenantUpdated(user.userId);
        }
        return { ok: true };
      } finally {
        b.activeCount -= 1;
        this._notifyDrained(b);
      }
    });
    b.tail = op.catch(() => {});
    return op;
  }

  /**
   * Deterministically converts a full `devices.json` object into a bounded `<= 1 MiB`
   * closed-schema `minimal.json` tagged with `downgradeGeneration`.
   */
  convertFullObjectToMinimal(fullDoc, deviceSalt, downgradeGeneration, maxDevices = MAX_DEVICES_HARD_CAP) {
    const minStore = emptyMinimalStore(downgradeGeneration);
    const cap = Math.min(MAX_DEVICES_HARD_CAP, Math.max(1, maxDevices));
    const rawDevicesMap = (fullDoc && typeof fullDoc.devices === 'object' && fullDoc.devices && !Array.isArray(fullDoc.devices))
      ? fullDoc.devices
      : {};

    const entries = Object.entries(rawDevicesMap).slice(0, cap);
    for (const [rawId, rawDev] of entries) {
      if (!rawDev || typeof rawDev !== 'object') continue;
      const opaqueId = computeOpaqueDeviceId(deviceSalt, rawDev.deviceId || rawId);
      const extracted = extractSanitizedDevicesFromHub([rawDev])[0];
      if (!extracted) continue;

      // Enforce <= 32 models per period & <= 370 daily buckets
      const closedPeriods = Object.create(null);
      for (const pName of ['today', 'month', 'allTime']) {
        const srcP = extracted.periods[pName];
        const modelsBig = Object.create(null);
        const costsBig = Object.create(null);
        for (const [mk, mv] of Object.entries(srcP.models || {})) {
          modelsBig[mk] = parseBigIntString(String(mv), 'conv_model_tok');
        }
        for (const [mk, cv] of Object.entries(srcP.modelCosts || {})) {
          costsBig[mk] = parseBigIntString(String(cv), 'conv_model_cost');
        }
        const folded = foldModelsToCap(modelsBig, costsBig, MAX_MODELS_TOTAL);
        const totTok = parseBigIntString(String(srcP.totalTokens || '0'), 'conv_tot_tok');
        const totCost = parseBigIntString(String(srcP.costMicroUsd || '0'), 'conv_tot_cost');
        closedPeriods[pName] = {
          totalTokens: totTok.toString(),
          costMicroUsd: totCost.toString(),
          models: mapBigIntToStringObj(folded.models),
          modelCosts: mapBigIntToStringObj(folded.modelCosts)
        };
      }

      const daily = Object.create(null);
      for (const [dk, row] of Object.entries(extracted.daily || {})) {
        if (!isValidDateKey(dk)) continue;
        const t = parseBigIntString(String(row.t || '0'), 'conv_daily_tok');
        const c = parseBigIntString(String(row.c || '0'), 'conv_daily_cost');
        daily[dk] = { t: t.toString(), c: c.toString() };
      }
      const didTrunc = trimDailyBuckets(daily, MAX_DAILY_BUCKETS);
      const historyState = didTrunc ? 'partial' : extracted.historyState;

      const weekDays = Object.create(null);
      const convTodayKey = extracted.periodWindows?.todayKey;
      for (const [dk, row] of Object.entries(extracted.weekDays || {})) {
        if (!isValidDateKey(dk) || dk === convTodayKey || !row || typeof row !== 'object') continue;
        const t = parseBigIntString(String(row.t || '0'), 'conv_wd_tok');
        const c = parseBigIntString(String(row.c || '0'), 'conv_wd_cost');
        const mBig = Object.create(null);
        const mcBig = Object.create(null);
        for (const [mk, mv] of Object.entries(row.m || {})) {
          mBig[mk] = parseBigIntString(String(mv), 'conv_wd_m_tok');
        }
        for (const [mk, cv] of Object.entries(row.mc || {})) {
          mcBig[mk] = parseBigIntString(String(cv), 'conv_wd_m_cost');
        }
        const folded = foldModelsToCap(mBig, mcBig, MAX_MODELS_TOTAL);
        if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
          weekDays[dk] = {
            t: t.toString(),
            c: c.toString(),
            m: mapBigIntToStringObj(folded.models),
            mc: mapBigIntToStringObj(folded.modelCosts)
          };
        }
      }
      trimDailyBuckets(weekDays, 31);

      const weekModels = Object.create(null);
      for (const [wk, row] of Object.entries(extracted.weekModels || {})) {
        if (!isValidDateKey(wk) || !row || typeof row !== 'object') continue;
        const mBig = Object.create(null);
        const mcBig = Object.create(null);
        for (const [mKey, mv] of Object.entries(row.m || {})) mBig[mKey] = parseBigIntString(String(mv), 'conv_wm_tok');
        for (const [mKey, cv] of Object.entries(row.mc || {})) mcBig[mKey] = parseBigIntString(String(cv), 'conv_wm_cost');
        const folded = foldModelsToCap(mBig, mcBig, MAX_MODELS_TOTAL);
        if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
          weekModels[wk] = {
            m: mapBigIntToStringObj(folded.models),
            mc: mapBigIntToStringObj(folded.modelCosts)
          };
        }
      }
      trimDailyBuckets(weekModels, 13);

      const months = Object.create(null);
      for (const [mk, row] of Object.entries(extracted.months || {})) {
        if (!isValidMonthKey(mk) || !row || typeof row !== 'object') continue;
        const t = parseBigIntString(String(row.t || '0'), 'conv_mon_tok');
        const c = parseBigIntString(String(row.c || '0'), 'conv_mon_cost');
        const entry = { t: t.toString(), c: c.toString() };
        const mBig = Object.create(null);
        const mcBig = Object.create(null);
        for (const [mKey, mv] of Object.entries(row.m || {})) mBig[mKey] = parseBigIntString(String(mv), 'conv_mon_m_tok');
        for (const [mKey, cv] of Object.entries(row.mc || {})) mcBig[mKey] = parseBigIntString(String(cv), 'conv_mon_m_cost');
        const folded = foldModelsToCap(mBig, mcBig, MAX_MODELS_TOTAL);
        if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
          entry.m = mapBigIntToStringObj(folded.models);
          entry.mc = mapBigIntToStringObj(folded.modelCosts);
        }
        months[mk] = entry;
      }
      trimDailyBuckets(months, 25);

      // If duplicate HMAC collides, merge deterministically or keep latest
      const fallbackNowIso = new Date(this.nowFn()).toISOString();
      const convDev = {
        lastReceivedAt: extracted.lastReceivedAt || fallbackNowIso,
        usageUpdatedAt: extracted.usageUpdatedAt || fallbackNowIso,
        periodWindows: extracted.periodWindows,
        periods: closedPeriods,
        historyState,
        daily,
        weekDays,
        weekModels,
        months
      };
      const convTodayComp = extractCompFromPeriod(rawDev.periods?.today || rawDev.today || null, null);
      if (convTodayComp.hasComponents && Object.keys(convTodayComp.m).length > 0) {
        convDev.rawTodayComp = { t: closedPeriods.today.totalTokens, m: convTodayComp.m };
      }
      if (Array.isArray(rawDev.history?.daily)) {
        const rawByDate = Object.create(null);
        for (const row of rawDev.history.daily) {
          if (!row || typeof row !== 'object') continue;
          const dk = row.date || row.day || row.key;
          if (!isValidDateKey(dk)) continue;
          rawByDate[dk] = row;
        }
        const convCompDays = Object.create(null);
        for (const dk of Object.keys(rawByDate).sort().slice(-92)) {
          const dc = extractCompFromDailyRow(rawByDate[dk], null);
          if (dc.hasComponents && Object.keys(dc.m).length > 0 && daily[dk]) {
            convCompDays[dk] = { t: daily[dk].t, m: dc.m };
          }
        }
        if (Object.keys(convCompDays).length > 0) {
          convDev.compDays = convCompDays;
        }
      }
      minStore.devices[opaqueId] = convDev;
    }

    const { json, byteLen } = serializeAndCompactMinimalStore(minStore);
    return { store: minStore, json, byteLen };
  }

  /**
   * Executes the C2 crash-safe, directory-synced, idempotent `full -> minimal` downgrade.
   */
  async executeDowngradeScrub(user, { stopFullHubFn = null, faultHooks = null, skipFinishDb = false } = {}) {
    const userId = user.userId;
    const downgradeGen = user.policyGeneration;
    const tDir = this.tenantDir(userId);
    const minPath = this.minimalFilePath(userId);
    const fullPath = this.fullFilePath(userId);

    await this.fenceAndDrain(userId);
    try {
      if (typeof stopFullHubFn === 'function') {
        await stopFullHubFn(userId);
      }

      fs.mkdirSync(tDir, { recursive: true, mode: 0o700 });

      // Step 3: Check if a valid same-generation minimal.json ALREADY exists (crash after unlink(devices.json)!)
      let reusable = null;
      const minRead = readJsonStrict(minPath);
      if (minRead.exists) {
        const validated = validateLoadedMinimalStore(minRead.value);
        if (validated.downgradeGeneration === downgradeGen) {
          reusable = validated;
        }
      }

      let finalStore;
      if (reusable) {
        finalStore = reusable;
      } else {
        // Strictly read devices.json (distinguishing ENOENT vs corrupt/I/O error -> stays fenced!)
        const fullRead = readJsonStrict(fullPath);
        const fullDoc = fullRead.exists ? fullRead.value : { version: 1, devices: {} };
        const converted = this.convertFullObjectToMinimal(fullDoc, user.deviceSalt, downgradeGen, user.maxDevices);
        writeFileAtomicSync(minPath, converted.json, { mode: 0o600, faultHooks });
        finalStore = converted.store;
      }

      // Step 4: Unlink devices.json & all full-mode temp artifacts, then fsync(tenantDir) AFTER ALL UNLINKS!
      const toUnlink = [fullPath];
      for (const name of fs.readdirSync(tDir)) {
        if (name.startsWith('devices.json.tmp') || name.startsWith('minimal.json.tmp')) {
          toUnlink.push(path.join(tDir, name));
        }
      }
      unlinkManyAndSyncDirSync(toUnlink, tDir, { faultHooks });

      // Step 5: Rebuild tenant_public_cache solely from new minimal.json, then commit `minimal`
      const scrubbedDevices = Object.values(finalStore.devices);
      this._setMemCache(userId, scrubbedDevices);
      this.db.setTenantPublicCache(userId, { devices: scrubbedDevices });
      if (!skipFinishDb) {
        const updated = await this.db.finishDowngradeToMinimal(userId, downgradeGen);
        if (typeof this.onTenantUpdated === 'function') {
          this.onTenantUpdated(userId);
        }
        return updated;
      }
      return user;
    } finally {
      // Only unfence if DB actually transitioned out of downgrade_pending
      const cur = this.db.getUserById(userId);
      if (cur && cur.syncMode === 'minimal') {
        this.unfence(userId);
      }
    }
  }

  /**
   * Executes the crash-safe `minimal -> full` upgrade with per-tenant write drain barrier.
   */
  async executeUpgradeCleanup(user, { faultHooks = null } = {}) {
    const userId = user.userId;
    const upgradeGen = user.policyGeneration;
    const tDir = this.tenantDir(userId);
    const minPath = this.minimalFilePath(userId);

    // Wait for all previously admitted minimal writes, renames, and cache updates to finish/cancel.
    await this.fenceAndDrain(userId);
    try {
      if (fs.existsSync(tDir)) {
        const toUnlink = [minPath];
        for (const name of fs.readdirSync(tDir)) {
          if (name.startsWith('minimal.json.tmp')) {
            toUnlink.push(path.join(tDir, name));
          }
        }
        unlinkManyAndSyncDirSync(toUnlink, tDir, { faultHooks });
      }
      this.memCache.delete(userId);
      this.db.deleteTenantPublicCache(userId);
      const updated = await this.db.finishUpgradeToFull(userId, upgradeGen);
      if (typeof this.onTenantUpdated === 'function') {
        this.onTenantUpdated(userId);
      }
      return updated;
    } finally {
      const cur = this.db.getUserById(userId);
      if (cur && cur.syncMode === 'full') {
        this.unfence(userId);
      }
    }
  }

  async resumePendingTransitionsOnStartup({ stopFullHubFn = null, faultHooks = null } = {}) {
    const pending = this.db.listUsersBySyncModes(['downgrade_pending', 'upgrade_pending']);
    const results = { completed: [], failed: [] };
    for (const u of pending) {
      try {
        if (u.syncMode === 'downgrade_pending') {
          await this.executeDowngradeScrub(u, { stopFullHubFn, faultHooks });
          results.completed.push({ userId: u.userId, action: 'downgrade' });
        } else if (u.syncMode === 'upgrade_pending') {
          await this.executeUpgradeCleanup(u, { faultHooks });
          results.completed.push({ userId: u.userId, action: 'upgrade' });
        }
      } catch (err) {
        // Keep fenced on any I/O or corrupt-store ambiguity!
        this._getBarrier(u.userId).fenced = true;
        results.failed.push({ userId: u.userId, mode: u.syncMode, error: err.message });
      }
    }
    return results;
  }
}

module.exports = {
  MAX_MINIMAL_FILE_BYTES,
  MAX_MODELS_TOTAL,
  MAX_DAILY_BUCKETS,
  computeOpaqueDeviceId,
  emptyMinimalStore,
  serializeAndCompactMinimalStore,
  MinimalTenantStore
};
