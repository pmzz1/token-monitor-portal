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
  'claude-', 'gpt-', 'o1', 'o3', 'o4', 'gemini-', 'deepseek-', 'qwen', 'qwq', 'qvq',
  'kimi', 'glm-', 'llama', 'mistral', 'codex', 'grok', 'sonnet', 'opus',
  'haiku', 'command-', 'minimax', 'doubao', 'yi-', 'ernie', 'moonshot',
  'step-', 'sonar', 'chatgpt-', 'gemma-', 'phi-', 'nova-', 'jamba-',
  'muse', 'mimo-', 'mai-', 'hy', 'hunyuan', 'cursor-', 'oswe-', 'big-pickle',
  'seed-', 'spark', 'mercury', 'nemotron', 'devstral', 'pixtral',
  'codestral', 'ministral', 'starcoder', 'baichuan'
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
  const todayKey = `${y}-${m}-${d}`;
  const monthKey = `${y}-${m}`;
  const utcMidnight = Date.UTC(Number(y), Number(m) - 1, Number(d));
  const dayOfWeek = new Date(utcMidnight).getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const weekStartKey = new Date(utcMidnight - daysSinceMonday * 86400000).toISOString().slice(0, 10);
  return { todayKey, weekStartKey, monthKey };
}

function getCurrentWeekDateKeys(weekStartKey, todayKey) {
  if (!isValidDateKey(weekStartKey) || !isValidDateKey(todayKey) || weekStartKey > todayKey) {
    return isValidDateKey(todayKey) ? [todayKey] : [];
  }
  const startMs = Date.UTC(Number(weekStartKey.slice(0, 4)), Number(weekStartKey.slice(5, 7)) - 1, Number(weekStartKey.slice(8, 10)));
  const endMs = Date.UTC(Number(todayKey.slice(0, 4)), Number(todayKey.slice(5, 7)) - 1, Number(todayKey.slice(8, 10)));
  const out = [];
  for (let ms = startMs; ms <= endMs && out.length < 7; ms += 86400000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

function extractPerModelFromDailyRow(row, getWireSource = null) {
  const modelsBig = Object.create(null);
  const costsBig = Object.create(null);
  const pm = row && typeof row === 'object' ? row.perModel : null;
  if (pm && typeof pm === 'object' && !Array.isArray(pm)) {
    for (const [rawKey, rawVal] of Object.entries(pm)) {
      const canon = sanitizeModelName(rawKey);
      let t = 0n;
      let c = 0n;
      if (typeof rawVal === 'number') {
        try {
          t = parseWireTokenBigInt(getWireSource ? getWireSource(pm, rawKey) : undefined, Math.round(rawVal));
        } catch (_) { continue; }
      } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        const tKey = Object.hasOwn(rawVal, 'totalTokens') ? 'totalTokens' : 'tokens';
        const cKey = Object.hasOwn(rawVal, 'costUsd') ? 'costUsd' : 'cost';
        if (Object.hasOwn(rawVal, tKey)) {
          try {
            const v = getWireSource ? rawVal[tKey] : Math.round(Number(rawVal[tKey] || 0));
            t = parseWireTokenBigInt(getWireSource ? getWireSource(rawVal, tKey) : undefined, v);
          } catch (_) { t = 0n; }
        }
        if (Object.hasOwn(rawVal, cKey)) {
          try {
            const v = getWireSource ? rawVal[cKey] : Number(rawVal[cKey] || 0);
            c = parseWireUsdToMicroBigInt(getWireSource ? getWireSource(rawVal, cKey) : undefined, v);
          } catch (_) { c = 0n; }
        }
      } else {
        continue;
      }
      if (t > 0n) modelsBig[canon] = addDerived20(modelsBig[canon] || 0n, t, 'daily_model_tok');
      if (c > 0n) costsBig[canon] = addDerived20(costsBig[canon] || 0n, c, 'daily_model_cost');
    }
  }
  const folded = foldModelsToCap(modelsBig, costsBig, 32);
  return {
    m: mapBigIntToStringObj(folded.models),
    mc: mapBigIntToStringObj(folded.modelCosts)
  };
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

function resolveFallbackCalendarKeysFromTimestamp(isoStr) {
  if (typeof isoStr !== 'string' || !isoStr) return { todayKey: null, monthKey: null };
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms) || ms <= 0) return { todayKey: null, monthKey: null };
  const { todayKey, monthKey } = getShanghaiCalendarKeys(ms);
  return { todayKey, monthKey };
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
    const rawTodayKey = dev.periodWindows?.today?.key;
    const rawMonthKey = dev.periodWindows?.month?.key;
    const usageUpdatedAt = typeof dev.updatedAt === 'string' ? dev.updatedAt : null;
    const fallbackKeys = (!isValidDateKey(rawTodayKey) || !isValidMonthKey(rawMonthKey))
      ? resolveFallbackCalendarKeysFromTimestamp(usageUpdatedAt)
      : { todayKey: null, monthKey: null };
    const todayKey = isValidDateKey(rawTodayKey) ? rawTodayKey : fallbackKeys.todayKey;
    const monthKey = isValidMonthKey(rawMonthKey) ? rawMonthKey : fallbackKeys.monthKey;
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
    const weekDays = Object.create(null);
    const rawDailyByDate = Object.create(null);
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
        rawDailyByDate[dk] = row;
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
      const recentWeekKeys = Object.keys(rawDailyByDate).sort().slice(-15);
      for (const dk of recentWeekKeys) {
        if (dk === todayKey) continue;
        const pm = extractPerModelFromDailyRow(rawDailyByDate[dk], null);
        if (Object.keys(pm.m).length > 0 || Object.keys(pm.mc).length > 0) {
          weekDays[dk] = { t: daily[dk].t, c: daily[dk].c, m: pm.m, mc: pm.mc };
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
      lastReceivedAt: typeof dev.receivedAt === 'string' ? dev.receivedAt : usageUpdatedAt,
      usageUpdatedAt,
      periodWindows: {
        todayKey: isValidDateKey(todayKey) ? todayKey : null,
        monthKey: isValidMonthKey(monthKey) ? monthKey : null
      },
      periods,
      historyState,
      daily,
      weekDays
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
  const { todayKey: shanghaiToday, weekStartKey: shanghaiWeekStart, monthKey: shanghaiMonth } = getShanghaiCalendarKeys(nowMs);
  const weekDateKeys = getCurrentWeekDateKeys(shanghaiWeekStart, shanghaiToday);
  const agg = {
    today: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
    week: { totalTokens: 0n, costMicroUsd: 0n, models: Object.create(null), modelCosts: Object.create(null) },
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

    const rawTodayKey = dev.periodWindows?.todayKey || null;
    const rawMonthKey = dev.periodWindows?.monthKey || null;
    const fallbackKeys = (!isValidDateKey(rawTodayKey) || !isValidMonthKey(rawMonthKey))
      ? resolveFallbackCalendarKeysFromTimestamp(dev.usageUpdatedAt)
      : { todayKey: null, monthKey: null };
    const devTodayKey = isValidDateKey(rawTodayKey) ? rawTodayKey : fallbackKeys.todayKey;
    const devMonthKey = isValidMonthKey(rawMonthKey) ? rawMonthKey : fallbackKeys.monthKey;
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

    // Weekly aggregation across [shanghaiWeekStart .. shanghaiToday]:
    // Read dev.periods.today directly whenever dk === devTodayKey (covers today AND prior day
    // within the same ISO week before next ingest, with zero duplicate disk storage!)
    for (const dk of weekDateKeys) {
      if (isValidDateKey(devTodayKey) && dk === devTodayKey && dev.periods?.today && typeof dev.periods.today === 'object') {
        const srcToday = dev.periods.today;
        agg.week.totalTokens += BigInt(srcToday.totalTokens || '0');
        agg.week.costMicroUsd += BigInt(srcToday.costMicroUsd || '0');
        if (srcToday.models && typeof srcToday.models === 'object') {
          for (const [mKey, mVal] of Object.entries(srcToday.models)) {
            const canon = sanitizeModelName(mKey);
            agg.week.models[canon] = (agg.week.models[canon] || 0n) + BigInt(mVal || '0');
          }
        }
        if (srcToday.modelCosts && typeof srcToday.modelCosts === 'object') {
          for (const [mKey, cVal] of Object.entries(srcToday.modelCosts)) {
            const canon = sanitizeModelName(mKey);
            agg.week.modelCosts[canon] = (agg.week.modelCosts[canon] || 0n) + BigInt(cVal || '0');
          }
        }
      } else if (dev.weekDays && typeof dev.weekDays === 'object' && dev.weekDays[dk]) {
        const wd = dev.weekDays[dk];
        agg.week.totalTokens += BigInt(wd.t || '0');
        agg.week.costMicroUsd += BigInt(wd.c || '0');
        if (wd.m && typeof wd.m === 'object') {
          for (const [mKey, mVal] of Object.entries(wd.m)) {
            const canon = sanitizeModelName(mKey);
            agg.week.models[canon] = (agg.week.models[canon] || 0n) + BigInt(mVal || '0');
          }
        }
        if (wd.mc && typeof wd.mc === 'object') {
          for (const [mKey, cVal] of Object.entries(wd.mc)) {
            const canon = sanitizeModelName(mKey);
            agg.week.modelCosts[canon] = (agg.week.modelCosts[canon] || 0n) + BigInt(cVal || '0');
          }
        }
      } else if (dev.daily && typeof dev.daily === 'object' && dev.daily[dk]) {
        const dd = dev.daily[dk];
        agg.week.totalTokens += BigInt(dd.t || '0');
        agg.week.costMicroUsd += BigInt(dd.c || '0');
      }
    }

    if (dev.historyState === 'complete') anyComplete = true;
    else if (dev.historyState === 'partial') anyPartial = true;
    else if (dev.historyState === 'cleared') anyCleared = true;

    const devDailyObj = (dev.daily && typeof dev.daily === 'object') ? dev.daily : null;
    const devDates = new Set(devDailyObj ? Object.keys(devDailyObj) : []);
    const liveTodayObj = (isValidDateKey(devTodayKey) && dev.periods?.today && typeof dev.periods.today === 'object')
      ? dev.periods.today
      : null;
    if (liveTodayObj) {
      const liveTok = BigInt(liveTodayObj.totalTokens || '0');
      const liveCost = BigInt(liveTodayObj.costMicroUsd || '0');
      if (liveTok > 0n || liveCost > 0n) devDates.add(devTodayKey);
    }

    for (const dk of devDates) {
      if (!isValidDateKey(dk)) continue;
      const histRow = devDailyObj && devDailyObj[dk] && typeof devDailyObj[dk] === 'object' ? devDailyObj[dk] : null;
      const histT = histRow ? BigInt(histRow.t || '0') : 0n;
      const histC = histRow ? BigInt(histRow.c || '0') : 0n;

      let useT = histT;
      let useC = histC;
      let srcModels = null;
      let srcModelCosts = null;

      if (liveTodayObj && dk === devTodayKey) {
        const liveT = BigInt(liveTodayObj.totalTokens || '0');
        const liveC = BigInt(liveTodayObj.costMicroUsd || '0');
        if (!histRow || liveT >= histT) {
          useT = liveT;
          useC = liveC;
          srcModels = liveTodayObj.models;
          srcModelCosts = liveTodayObj.modelCosts;
        } else {
          const wd = dev.weekDays && typeof dev.weekDays === 'object' ? dev.weekDays[dk] : null;
          srcModels = wd?.m || liveTodayObj.models;
          srcModelCosts = wd?.mc || liveTodayObj.modelCosts;
        }
      } else {
        if (!histRow) continue;
        const wd = dev.weekDays && typeof dev.weekDays === 'object' ? dev.weekDays[dk] : null;
        srcModels = wd?.m || null;
        srcModelCosts = wd?.mc || null;
      }

      if (!dailyAgg[dk]) {
        dailyAgg[dk] = { t: 0n, c: 0n, models: Object.create(null), modelCosts: Object.create(null) };
      }
      dailyAgg[dk].t += useT;
      dailyAgg[dk].c += useC;
      if (srcModels && typeof srcModels === 'object') {
        for (const [mKey, mVal] of Object.entries(srcModels)) {
          const canon = sanitizeModelName(mKey);
          const mv = BigInt(mVal || '0');
          if (mv > 0n) dailyAgg[dk].models[canon] = (dailyAgg[dk].models[canon] || 0n) + mv;
        }
      }
      if (srcModelCosts && typeof srcModelCosts === 'object') {
        for (const [mKey, cVal] of Object.entries(srcModelCosts)) {
          const canon = sanitizeModelName(mKey);
          const cv = BigInt(cVal || '0');
          if (cv > 0n) dailyAgg[dk].modelCosts[canon] = (dailyAgg[dk].modelCosts[canon] || 0n) + cv;
        }
      }
    }
  }

  let historyState = 'omitted';
  if (anyPartial) historyState = 'partial';
  else if (anyComplete) historyState = 'complete';
  else if (anyCleared) historyState = 'cleared';

  // Keep last 30 calendar days sorted ascending for public API trend charts
  const sortedDays = Object.keys(dailyAgg).sort().slice(-30);
  const modelStartIdx = Math.max(0, sortedDays.length - 14);
  const daily30 = sortedDays.map((date, idx) => {
    const bucket = dailyAgg[date];
    const entry = {
      date,
      totalTokens: bucket.t.toString(),
      costMicroUsd: bucket.c.toString(),
      costUsdExact: formatMicroUsdExact(bucket.c)
    };
    if (idx >= modelStartIdx && Object.keys(bucket.models).length > 0) {
      const folded = foldModelsToCap(bucket.models, bucket.modelCosts, 32);
      entry.models = Object.entries(folded.models)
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
    return entry;
  });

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
    shanghaiWeekStart,
    shanghaiMonth,
    historyState,
    periods: {
      today: serializePeriod(agg.today),
      week: serializePeriod(agg.week),
      month: serializePeriod(agg.month),
      allTime: serializePeriod(agg.allTime)
    },
    daily30
  };
}

module.exports = {
  getShanghaiCalendarKeys,
  getCurrentWeekDateKeys,
  extractPerModelFromDailyRow,
  isValidDateKey,
  isValidMonthKey,
  resolveFallbackCalendarKeysFromTimestamp,
  normalizeAndValidateNickname,
  validateAvatarColor,
  sanitizeModelName,
  validateFullStoreDowngradeInvariants,
  extractSanitizedDevicesFromHub,
  foldModelsToCap,
  projectSanitizedDevicesToPublic,
  mapBigIntToStringObj
};
