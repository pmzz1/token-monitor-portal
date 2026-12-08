'use strict';

const { APPROVED_AVATAR_COLORS } = require('./db');
const {
  MAX_SINGLE_TOKEN,
  MAX_SINGLE_MICRO_USD,
  MAX_DERIVED_20_DIGITS,
  WireNumberError,
  assertDerived20Digits,
  addDerived20,
  formatMicroUsdExact,
  parseWireTokenBigInt,
  parseWireUsdToMicroBigInt
} = require('./wireNumbers');

const NICKNAME_RE = /^[\p{L}\p{N}_\- ]{2,20}$/u;
const MODEL_SAFE_RE = /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/;
const KNOWN_MODEL_PREFIXES = [
  'claude-', 'gpt-', 'o1', 'o3', 'o4', 'gemini-', 'deepseek-', 'qwen',
  'kimi', 'glm-', 'llama', 'mistral', 'codex', 'grok', 'sonnet', 'opus',
  'haiku', 'command-', 'minimax', 'doubao', 'yi-', 'ernie', 'moonshot',
  'step-', 'sonar', 'chatgpt-', 'gemma-', 'phi-', 'nova-', 'jamba-'
];

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function getShanghaiCalendarKeys(nowMs = Date.now()) {
  const parts = SHANGHAI_DATE_FMT.formatToParts(new Date(nowMs));
  let y = '1970';
  let m = '01';
  let d = '01';
  for (const p of parts) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') d = p.value;
  }
  return { todayKey: `${y}-${m}-${d}`, monthKey: `${y}-${m}` };
}

function isValidDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
}

function isValidMonthKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) return false;
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
}

function normalizeAndValidateNickname(raw) {
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('invalid_nickname'), { status: 400, code: 'invalid_nickname' });
  }
  const normalized = raw.normalize('NFC').trim().replace(/ +/g, ' ');
  if (!normalized || normalized.length < 2 || normalized.length > 20) {
    throw Object.assign(new Error('invalid_nickname'), { status: 400, code: 'invalid_nickname' });
  }
  if (/[@/\\.]/.test(normalized) || !NICKNAME_RE.test(normalized)) {
    throw Object.assign(new Error('invalid_nickname'), { status: 400, code: 'invalid_nickname' });
  }
  return { nickname: normalized, nicknameNorm: normalized.toLowerCase() };
}

function validateAvatarColor(raw) {
  if (typeof raw !== 'string' || !APPROVED_AVATAR_COLORS.includes(raw)) {
    throw Object.assign(new Error('invalid_avatar_color'), { status: 400, code: 'invalid_avatar_color' });
  }
  return raw;
}

/**
 * Canonicalizes model names; any unrecognized custom user alias, path, email,
 * or non-canonical label is bucketed under "Other".
 */
function sanitizeModelName(raw) {
  if (typeof raw !== 'string') return 'Other';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 64) return 'Other';
  if (/[@/\\:\s]/.test(cleaned)) return 'Other';
  if (!MODEL_SAFE_RE.test(cleaned)) return 'Other';
  if (KNOWN_MODEL_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) {
    return cleaned;
  }
  return 'Other';
}

/**
 * Enforces the single-value and 20-digit derived-sum downgrade-feasibility invariant
 * on `full`-mode candidate stores BEFORE committing mutations in `vendored/src/hub/server.js`.
 */
function validateFullStoreDowngradeInvariants(candidateStore) {
  if (!candidateStore || typeof candidateStore !== 'object') return;
  const devices = candidateStore.devices && typeof candidateStore.devices === 'object'
    ? Object.values(candidateStore.devices)
    : [];

  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    const periods = dev.periods && typeof dev.periods === 'object' ? dev.periods : {};
    for (const pName of ['today', 'month', 'allTime']) {
      const p = periods[pName];
      if (!p || typeof p !== 'object') continue;
      if (p.totalTokens !== undefined) {
        const tok = parseWireTokenBigInt(undefined, Number(p.totalTokens));
        assertDerived20Digits(tok, 'full_period_tokens');
      }
      if (p.costUsd !== undefined) {
        const cost = parseWireUsdToMicroBigInt(undefined, Number(p.costUsd));
        assertDerived20Digits(cost, 'full_period_cost');
      }
      let modelTokSum = 0n;
      if (p.models && typeof p.models === 'object') {
        for (const v of Object.values(p.models)) {
          const t = parseWireTokenBigInt(undefined, Number(v || 0));
          modelTokSum = addDerived20(modelTokSum, t, 'full_model_sum');
        }
      }
      let modelCostSum = 0n;
      if (p.modelCosts && typeof p.modelCosts === 'object') {
        for (const v of Object.values(p.modelCosts)) {
          const c = parseWireUsdToMicroBigInt(undefined, Number(v || 0));
          modelCostSum = addDerived20(modelCostSum, c, 'full_model_cost_sum');
        }
      }
    }
    const daily = Array.isArray(dev.history?.daily) ? dev.history.daily : [];
    for (const row of daily) {
      if (!row || typeof row !== 'object') continue;
      if (row.totalTokens !== undefined || row.tokens !== undefined) {
        const t = parseWireTokenBigInt(undefined, Number(row.totalTokens ?? row.tokens ?? 0));
        assertDerived20Digits(t, 'full_daily_tokens');
      }
      if (row.costUsd !== undefined || row.cost !== undefined) {
        const c = parseWireUsdToMicroBigInt(undefined, Number(row.costUsd ?? row.cost ?? 0));
        assertDerived20Digits(c, 'full_daily_cost');
      }
    }
  }
}

/**
 * Extracts normalized sanitized device snapshots from a raw Hub `devices` array
 * (used for both Owner Hub and `full` tenant Hubs) so Owner, `minimal`, `full`,
 * and cold `tenant_public_cache` all pass through the exact same public projector.
 */
function extractSanitizedDevicesFromHub(hubDevices) {
  const out = [];
  if (!Array.isArray(hubDevices)) return out;
  for (const dev of hubDevices) {
    if (!dev || typeof dev !== 'object') continue;
    const todayKey = dev.periodWindows?.today?.key;
    const monthKey = dev.periodWindows?.month?.key;
    const periods = Object.create(null);
    for (const pName of ['today', 'month', 'allTime']) {
      const srcP = dev.periods?.[pName] || dev[pName] || null;
      const models = Object.create(null);
      const modelCosts = Object.create(null);
      let totalTokens = 0n;
      let costMicroUsd = 0n;
      if (srcP && typeof srcP === 'object') {
        try {
          totalTokens = parseWireTokenBigInt(undefined, Math.round(Number(srcP.totalTokens || 0)));
        } catch (_) { totalTokens = 0n; }
        try {
          costMicroUsd = parseWireUsdToMicroBigInt(undefined, Number(srcP.costUsd || 0));
        } catch (_) { costMicroUsd = 0n; }
        if (srcP.models && typeof srcP.models === 'object') {
          for (const [mKey, mVal] of Object.entries(srcP.models)) {
            const canon = sanitizeModelName(mKey);
            let t = 0n;
            try { t = parseWireTokenBigInt(undefined, Math.round(Number(mVal || 0))); } catch (_) { continue; }
            if (t === 0n) continue;
            models[canon] = addDerived20(models[canon] || 0n, t, 'proj_model_tok');
          }
        }
        if (srcP.modelCosts && typeof srcP.modelCosts === 'object') {
          for (const [mKey, cVal] of Object.entries(srcP.modelCosts)) {
            const canon = sanitizeModelName(mKey);
            let c = 0n;
            try { c = parseWireUsdToMicroBigInt(undefined, Number(cVal || 0)); } catch (_) { continue; }
            if (c === 0n) continue;
            modelCosts[canon] = addDerived20(modelCosts[canon] || 0n, c, 'proj_model_cost');
          }
        }
      }
      periods[pName] = {
        totalTokens: totalTokens.toString(),
        costMicroUsd: costMicroUsd.toString(),
        models: mapBigIntToStringObj(models),
        modelCosts: mapBigIntToStringObj(modelCosts)
      };
    }

    const daily = Object.create(null);
    let historyState = 'omitted';
    if (dev.history && typeof dev.history === 'object') {
      const dailyArr = Array.isArray(dev.history.daily) ? dev.history.daily : [];
      const dailyTotals = dev.history.dailyTotals && typeof dev.history.dailyTotals === 'object' ? dev.history.dailyTotals : null;
      for (const row of dailyArr) {
        if (!row || typeof row !== 'object') continue;
        const dk = row.date || row.day || row.key;
        if (!isValidDateKey(dk)) continue;
        let t = 0n;
        let c = 0n;
        try { t = parseWireTokenBigInt(undefined, Math.round(Number(row.totalTokens ?? row.tokens ?? 0))); } catch (_) {}
        try { c = parseWireUsdToMicroBigInt(undefined, Number(row.costUsd ?? row.cost ?? 0)); } catch (_) {}
        daily[dk] = { t: t.toString(), c: c.toString() };
      }
      if (dailyTotals) {
        for (const [dk, row] of Object.entries(dailyTotals)) {
          if (!isValidDateKey(dk) || daily[dk] || !row || typeof row !== 'object') continue;
          let t = 0n;
          let c = 0n;
          try { t = parseWireTokenBigInt(undefined, Math.round(Number(row.totalTokens ?? row.tokens ?? 0))); } catch (_) {}
          try { c = parseWireUsdToMicroBigInt(undefined, Number(row.costUsd ?? row.cost ?? 0)); } catch (_) {}
          daily[dk] = { t: t.toString(), c: c.toString() };
        }
      }
      if (Number(dev.history.dailyTotalsOmitted || 0) > 0 || dev.history.summary?.activeDaysComplete === false) {
        historyState = 'partial';
      } else if (Object.keys(daily).length > 0) {
        historyState = 'complete';
      } else {
        historyState = 'cleared';
      }
    }

    out.push({
      lastReceivedAt: typeof dev.receivedAt === 'string' ? dev.receivedAt : (typeof dev.updatedAt === 'string' ? dev.updatedAt : null),
      usageUpdatedAt: typeof dev.updatedAt === 'string' ? dev.updatedAt : null,
      periodWindows: {
        todayKey: isValidDateKey(todayKey) ? todayKey : null,
        monthKey: isValidMonthKey(monthKey) ? monthKey : null
      },
      periods,
      historyState,
      daily
    });
  }
  return out;
}

function mapBigIntToStringObj(obj) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === 'bigint' ? v.toString() : String(v);
  }
  return out;
}

function foldModelsToCap(modelsBigInt, modelCostsBigInt, maxKeys = 32) {
  const entries = Object.entries(modelsBigInt).map(([k, v]) => [k, v, modelCostsBigInt[k] || 0n]);
  // Separate "Other" so we never exceed maxKeys total (top maxKeys-1 + Other = maxKeys)
  let otherTok = 0n;
  let otherCost = 0n;
  const nonOther = [];
  for (const [k, t, c] of entries) {
    if (k === 'Other') {
      otherTok = addDerived20(otherTok, t, 'other_tok');
      otherCost = addDerived20(otherCost, c, 'other_cost');
    } else {
      nonOther.push([k, t, c]);
    }
  }
  // Include any cost-only keys not in modelsBigInt
  for (const [k, c] of Object.entries(modelCostsBigInt)) {
    if (Object.hasOwn(modelsBigInt, k)) continue;
    if (k === 'Other') {
      otherCost = addDerived20(otherCost, c, 'other_cost');
    } else {
      nonOther.push([k, 0n, c]);
    }
  }
  nonOther.sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : (a[0] < b[0] ? -1 : 1)));

  const hasOtherAlready = otherTok > 0n || otherCost > 0n;
  const limitNonOther = (hasOtherAlready || nonOther.length > maxKeys) ? (maxKeys - 1) : maxKeys;
  const kept = nonOther.slice(0, limitNonOther);
  for (let i = limitNonOther; i < nonOther.length; i += 1) {
    otherTok = addDerived20(otherTok, nonOther[i][1], 'folded_other_tok');
    otherCost = addDerived20(otherCost, nonOther[i][2], 'folded_other_cost');
  }

  const outModels = Object.create(null);
  const outCosts = Object.create(null);
  for (const [k, t, c] of kept) {
    outModels[k] = t;
    outCosts[k] = c;
  }
  if (otherTok > 0n || otherCost > 0n) {
    outModels.Other = otherTok;
    outCosts.Other = otherCost;
  }
  return { models: outModels, modelCosts: outCosts };
}

/**
 * Projects a list of sanitized device records (from Owner, MinimalTenantStore, Full Hub,
 * or cold SQLite `tenant_public_cache`) into one unified public member view using
 * independent `periodWindows.today.key` and `periodWindows.month.key` comparison against Asia/Shanghai.
 */
function projectSanitizedDevicesToPublic(devices, { nowMs = Date.now(), staleAfterMs = 180000 } = {}) {
  const { todayKey: shanghaiToday, monthKey: shanghaiMonth } = getShanghaiCalendarKeys(nowMs);
  const agg = {
    today: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
    month: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
    allTime: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) }
  };
  const dailyAgg = Object.create(null);
  let onlineDevices = 0;
  let lastSeenAt = null;
  let lastSeenMs = 0;
  let anyComplete = false;
  let anyPartial = false;
  let anyCleared = false;

  const list = Array.isArray(devices) ? devices : [];
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    const recMs = dev.lastReceivedAt ? Date.parse(dev.lastReceivedAt) : NaN;
    if (Number.isFinite(recMs)) {
      if (recMs > lastSeenMs) {
        lastSeenMs = recMs;
        lastSeenAt = new Date(recMs).toISOString();
      }
      if (nowMs - recMs <= staleAfterMs) {
        onlineDevices += 1;
      }
    }

    const devTodayKey = dev.periodWindows?.todayKey || null;
    const devMonthKey = dev.periodWindows?.monthKey || null;
    const periodChecks = {
      today: isValidDateKey(devTodayKey) && devTodayKey === shanghaiToday,
      month: isValidMonthKey(devMonthKey) && devMonthKey === shanghaiMonth,
      allTime: true
    };

    for (const pName of ['today', 'month', 'allTime']) {
      if (!periodChecks[pName]) continue;
      const srcP = dev.periods?.[pName];
      if (!srcP || typeof srcP !== 'object') continue;
      const t = BigInt(srcP.totalTokens || '0');
      const c = BigInt(srcP.costMicroUsd || '0');
      agg[pName].totalTokens += t;
      agg[pName].costMicroUsd += c;
      if (srcP.models && typeof srcP.models === 'object') {
        for (const [mKey, mVal] of Object.entries(srcP.models)) {
          const canon = sanitizeModelName(mKey);
          agg[pName].models[canon] = (agg[pName].models[canon] || 0n) + BigInt(mVal || '0');
        }
      }
      if (srcP.modelCosts && typeof srcP.modelCosts === 'object') {
        for (const [mKey, cVal] of Object.entries(srcP.modelCosts)) {
          const canon = sanitizeModelName(mKey);
          agg[pName].modelCosts[canon] = (agg[pName].modelCosts[canon] || 0n) + BigInt(cVal || '0');
        }
      }
    }

    if (dev.historyState === 'complete') anyComplete = true;
    else if (dev.historyState === 'partial') anyPartial = true;
    else if (dev.historyState === 'cleared') anyCleared = true;

    if (dev.daily && typeof dev.daily === 'object') {
      for (const [dk, row] of Object.entries(dev.daily)) {
        if (!isValidDateKey(dk) || !row || typeof row !== 'object') continue;
        if (!dailyAgg[dk]) dailyAgg[dk] = { t: 0n, c: 0n };
        dailyAgg[dk].t += BigInt(row.t || '0');
        dailyAgg[dk].c += BigInt(row.c || '0');
      }
    }
  }

  let historyState = 'omitted';
  if (anyPartial) historyState = 'partial';
  else if (anyComplete) historyState = 'complete';
  else if (anyCleared) historyState = 'cleared';

  // Keep last 30 calendar days sorted ascending for public API trend charts
  const sortedDays = Object.keys(dailyAgg).sort().slice(-30);
  const daily30 = sortedDays.map((date) => ({
    date,
    totalTokens: dailyAgg[date].t.toString(),
    costMicroUsd: dailyAgg[date].c.toString(),
    costUsdExact: formatMicroUsdExact(dailyAgg[date].c)
  }));

  function serializePeriod(p) {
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

  return {
    online: onlineDevices > 0,
    onlineDevices,
    deviceCount: list.length,
    lastSeenAt,
    shanghaiToday,
    shanghaiMonth,
    historyState,
    periods: {
      today: serializePeriod(agg.today),
      month: serializePeriod(agg.month),
      allTime: serializePeriod(agg.allTime)
    },
    daily30
  };
}

module.exports = {
  getShanghaiCalendarKeys,
  isValidDateKey,
  isValidMonthKey,
  normalizeAndValidateNickname,
  validateAvatarColor,
  sanitizeModelName,
  validateFullStoreDowngradeInvariants,
  extractSanitizedDevicesFromHub,
  foldModelsToCap,
  projectSanitizedDevicesToPublic,
  mapBigIntToStringObj
};
