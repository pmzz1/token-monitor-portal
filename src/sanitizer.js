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
const MODEL_SAFE_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const KNOWN_SHORT_ALIAS_RE = /^(?:fable|carbon|neon|helium|hydrogen|astra|sol|terra)(?:$|[0-9._-])/;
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

function getIsoWeekStartKey(dateKey) {
  if (!isValidDateKey(dateKey)) return null;
  const utcMidnight = Date.UTC(
    Number(dateKey.slice(0, 4)),
    Number(dateKey.slice(5, 7)) - 1,
    Number(dateKey.slice(8, 10))
  );
  const dayOfWeek = new Date(utcMidnight).getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  return new Date(utcMidnight - daysSinceMonday * 86400000).toISOString().slice(0, 10);
}

function addDaysToDateKey(dateKey, deltaDays) {
  const utcMidnight = Date.UTC(
    Number(dateKey.slice(0, 4)),
    Number(dateKey.slice(5, 7)) - 1,
    Number(dateKey.slice(8, 10))
  );
  return new Date(utcMidnight + deltaDays * 86400000).toISOString().slice(0, 10);
}

function addMonthsToMonthKey(monthKey, deltaMonths) {
  const y = Number(monthKey.slice(0, 4));
  const m = Number(monthKey.slice(5, 7)) - 1;
  const total = y * 12 + m + deltaMonths;
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}`;
}

function extractPerModelFromDailyRow(row, getWireSource = null, resolveModelFn = sanitizeModelName) {
  const modelsBig = Object.create(null);
  const costsBig = Object.create(null);
  const pm = row && typeof row === 'object' ? row.perModel : null;
  if (pm && typeof pm === 'object' && !Array.isArray(pm)) {
    for (const [rawKey, rawVal] of Object.entries(pm)) {
      const canon = resolveModelFn(rawKey);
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
  if (KNOWN_MODEL_PREFIXES.some((prefix) => cleaned.startsWith(prefix)) || KNOWN_SHORT_ALIAS_RE.test(cleaned)) {
    return cleaned;
  }
  return 'Other';
}

function aliasMatchKey(model) {
  return String(model || '')
    .trim()
    .toLowerCase()
    .replace(/[._\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function aliasModelLeaf(model) {
  const raw = typeof model === 'string' ? model.trim() : '';
  if (!raw) return '';
  const parts = raw.split('/').filter(Boolean);
  return parts.at(-1) || raw;
}

function compareAliasCanonicalCandidates(left, right, identity) {
  const rank = (model) => {
    const leaf = aliasModelLeaf(model);
    const leafKey = aliasMatchKey(leaf);
    return [
      leafKey === identity ? 0 : 1,
      model === leaf ? 0 : 1,
      leaf === leaf.toLowerCase() ? 0 : 1,
      /[._\s]/.test(leaf) ? 1 : 0,
      leaf.length,
      leaf.toLowerCase(),
      leaf
    ];
  };
  const a = rank(left);
  const b = rank(right);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function collectRawHubDeviceModelIds(hubDevices) {
  const out = [];
  const seen = new Set();
  const add = (k) => {
    if (typeof k !== 'string') return;
    const t = k.trim();
    if (!t || t.length > 256 || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  for (const dev of (Array.isArray(hubDevices) ? hubDevices : [])) {
    if (!dev || typeof dev !== 'object') continue;
    for (const pName of ['today', 'month', 'allTime']) {
      const srcP = dev.periods?.[pName] || dev[pName];
      if (!srcP || typeof srcP !== 'object') continue;
      if (srcP.models && typeof srcP.models === 'object') {
        for (const k of Object.keys(srcP.models)) add(k);
      }
      if (srcP.modelCosts && typeof srcP.modelCosts === 'object') {
        for (const k of Object.keys(srcP.modelCosts)) add(k);
      }
    }
    for (const field of ['daily', 'monthly']) {
      const arr = dev.history?.[field];
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        if (row?.perModel && typeof row.perModel === 'object' && !Array.isArray(row.perModel)) {
          for (const k of Object.keys(row.perModel)) add(k);
        }
      }
    }
  }
  return out;
}

function buildHubModelAliasResolver(hubDevices, rawSetting) {
  const cfg = (rawSetting && typeof rawSetting === 'object' && !Array.isArray(rawSetting))
    ? (rawSetting.value && typeof rawSetting.value === 'object' && !Array.isArray(rawSetting.value) ? rawSetting.value : rawSetting)
    : null;
  if (!cfg) return null;

  const explicit = new Map();
  if (cfg.modelAliases && typeof cfg.modelAliases === 'object' && !Array.isArray(cfg.modelAliases)) {
    for (const [src, dst] of Object.entries(cfg.modelAliases)) {
      if (typeof dst !== 'string') continue;
      const a = src.trim();
      const c = dst.trim();
      const k = aliasMatchKey(a);
      if (!a || !c || a.length > 256 || c.length > 256 || !k || k === aliasMatchKey(c) || explicit.has(k)) continue;
      explicit.set(k, c);
      if (explicit.size >= 4096) break;
    }
  }

  const groupingRaw = typeof cfg.modelAliasGrouping === 'string' ? cfg.modelAliasGrouping.trim().toLowerCase() : 'off';
  const grouping = (groupingRaw === 'duplicates' || groupingRaw === 'prefix') ? groupingRaw : 'off';
  const automatic = new Map();
  if (grouping !== 'off') {
    const models = collectRawHubDeviceModelIds(hubDevices);
    if (models.length >= (grouping === 'prefix' ? 1 : 2)) {
      const groups = new Map();
      for (const m of models) {
        const key = aliasMatchKey(aliasModelLeaf(m));
        if (!key) continue;
        let g = groups.get(key);
        if (!g) { g = []; groups.set(key, g); }
        g.push(m);
      }
      for (const [identity, group] of groups) {
        if (grouping !== 'prefix' && group.length < 2) continue;
        const canonical = aliasModelLeaf([...group].sort((a, b) => compareAliasCanonicalCandidates(a, b, identity))[0]);
        for (const m of group) {
          if (m === canonical) continue;
          const mk = aliasMatchKey(m);
          if (mk && !automatic.has(mk)) automatic.set(mk, canonical);
        }
      }
    }
  }

  if (explicit.size === 0 && automatic.size === 0) return null;
  return (model) => {
    if (typeof model !== 'string') return model;
    const mk = aliasMatchKey(model);
    const direct = explicit.get(mk);
    if (direct !== undefined) return direct;
    const inferred = automatic.get(mk);
    if (inferred === undefined) return model;
    return explicit.get(aliasMatchKey(inferred)) ?? inferred;
  };
}

/**
 * Enforces the single-value and 20-digit derived-sum downgrade-feasibility invariant
 * on `full`-mode candidate stores BEFORE committing mutations in `vendored/src/hub/server.js`.
 */
const VALIDATED_FULL_DEVICE_REFS = new WeakSet();

function validateFullStoreDowngradeInvariants(candidateStore) {
  if (!candidateStore || typeof candidateStore !== 'object') return;
  const devices = candidateStore.devices && typeof candidateStore.devices === 'object'
    ? Object.values(candidateStore.devices)
    : [];

  for (const dev of devices) {
    if (!dev || typeof dev !== 'object') continue;
    if (VALIDATED_FULL_DEVICE_REFS.has(dev)) continue;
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
    VALIDATED_FULL_DEVICE_REFS.add(dev);
  }
}

/**
 * Extracts normalized sanitized device snapshots from a raw Hub `devices` array
 * (used for both Owner Hub and `full` tenant Hubs) so Owner, `minimal`, `full`,
 * and cold `tenant_public_cache` all pass through the exact same public projector.
 */
function extractSanitizedDevicesFromHub(hubDevices, { modelAliasesSetting = null } = {}) {
  const out = [];
  if (!Array.isArray(hubDevices)) return out;
  const aliasResolver = buildHubModelAliasResolver(hubDevices, modelAliasesSetting);
  const resolveModel = aliasResolver
    ? (rawKey) => {
        const mapped = aliasResolver(rawKey);
        if (mapped !== rawKey) {
          const cleanMapped = sanitizeModelName(mapped);
          if (cleanMapped !== 'Other') return cleanMapped;
        }
        return sanitizeModelName(rawKey);
      }
    : sanitizeModelName;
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
            const canon = resolveModel(mKey);
            let t = 0n;
            try { t = parseWireTokenBigInt(undefined, Math.round(Number(mVal || 0))); } catch (_) { continue; }
            if (t === 0n) continue;
            models[canon] = addDerived20(models[canon] || 0n, t, 'proj_model_tok');
          }
        }
        if (srcP.modelCosts && typeof srcP.modelCosts === 'object') {
          for (const [mKey, cVal] of Object.entries(srcP.modelCosts)) {
            const canon = resolveModel(mKey);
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
    const weekModels = Object.create(null);
    const months = Object.create(null);
    const rawDailyByDate = Object.create(null);
    let historyState = 'omitted';
    if (dev.history && typeof dev.history === 'object') {
      const dailyArr = Array.isArray(dev.history.daily) ? dev.history.daily : [];
      const dailyTotals = dev.history.dailyTotals && typeof dev.history.dailyTotals === 'object' ? dev.history.dailyTotals : null;
      const monthlyArr = Array.isArray(dev.history.monthly) ? dev.history.monthly : [];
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
      const sortedRawDates = Object.keys(rawDailyByDate).sort();
      const perModelByDate = Object.create(null);
      const getDailyPerModel = (dk) => {
        if (!Object.hasOwn(perModelByDate, dk)) {
          perModelByDate[dk] = extractPerModelFromDailyRow(rawDailyByDate[dk], null, resolveModel);
        }
        return perModelByDate[dk];
      };
      const recentWeekKeys = sortedRawDates.slice(-31);
      for (const dk of recentWeekKeys) {
        if (dk === todayKey) continue;
        const pm = getDailyPerModel(dk);
        if (Object.keys(pm.m).length > 0 || Object.keys(pm.mc).length > 0) {
          weekDays[dk] = { t: daily[dk].t, c: daily[dk].c, m: pm.m, mc: pm.mc };
        }
      }

      // Pre-aggregate per-week models for last 33 ISO weeks (excluding todayKey so live periods.today never double-counts)
      const weekAcc = Object.create(null);
      for (const dk of sortedRawDates.slice(-238)) {
        if (dk === todayKey) continue;
        const wk = getIsoWeekStartKey(dk);
        if (!wk) continue;
        const pm = getDailyPerModel(dk);
        if (Object.keys(pm.m).length === 0 && Object.keys(pm.mc).length === 0) continue;
        if (!weekAcc[wk]) weekAcc[wk] = { m: Object.create(null), mc: Object.create(null) };
        for (const [mk, mv] of Object.entries(pm.m)) {
          weekAcc[wk].m[mk] = addDerived20(weekAcc[wk].m[mk] || 0n, BigInt(mv), 'wm_tok');
        }
        for (const [mk, cv] of Object.entries(pm.mc)) {
          weekAcc[wk].mc[mk] = addDerived20(weekAcc[wk].mc[mk] || 0n, BigInt(cv), 'wm_cost');
        }
      }
      for (const wk of Object.keys(weekAcc).sort().slice(-33)) {
        const folded = foldModelsToCap(weekAcc[wk].m, weekAcc[wk].mc, 32);
        if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
          weekModels[wk] = {
            m: mapBigIntToStringObj(folded.models),
            mc: mapBigIntToStringObj(folded.modelCosts)
          };
        }
      }

      // Extract monthly totals + per-model breakdown (prefer explicit history.monthly; fall back to daily rollup)
      const explicitMonths = new Set();
      for (const row of monthlyArr) {
        if (!row || typeof row !== 'object') continue;
        const mk = row.month || row.key;
        if (!isValidMonthKey(mk)) continue;
        let t = 0n;
        let c = 0n;
        try { t = parseWireTokenBigInt(undefined, Math.round(Number(row.totalTokens ?? row.tokens ?? 0))); } catch (_) {}
        try { c = parseWireUsdToMicroBigInt(undefined, Number(row.costUsd ?? row.cost ?? 0)); } catch (_) {}
        const pm = extractPerModelFromDailyRow(row, null, resolveModel);
        const entry = { t: t.toString(), c: c.toString() };
        if (Object.keys(pm.m).length > 0 || Object.keys(pm.mc).length > 0) {
          entry.m = pm.m;
          entry.mc = pm.mc;
        }
        months[mk] = entry;
        explicitMonths.add(mk);
      }
      const fallbackMonthAcc = Object.create(null);
      for (const [dk, dRow] of Object.entries(daily)) {
        const mk = dk.slice(0, 7);
        if (!isValidMonthKey(mk) || explicitMonths.has(mk)) continue;
        if (!fallbackMonthAcc[mk]) {
          fallbackMonthAcc[mk] = { t: 0n, c: 0n, m: Object.create(null), mc: Object.create(null) };
        }
        fallbackMonthAcc[mk].t = addDerived20(fallbackMonthAcc[mk].t, BigInt(dRow.t || '0'), 'fm_tok');
        fallbackMonthAcc[mk].c = addDerived20(fallbackMonthAcc[mk].c, BigInt(dRow.c || '0'), 'fm_cost');
        if (rawDailyByDate[dk]) {
          const pm = getDailyPerModel(dk);
          for (const [mKey, mv] of Object.entries(pm.m)) {
            fallbackMonthAcc[mk].m[mKey] = addDerived20(fallbackMonthAcc[mk].m[mKey] || 0n, BigInt(mv), 'fm_mtok');
          }
          for (const [mKey, cv] of Object.entries(pm.mc)) {
            fallbackMonthAcc[mk].mc[mKey] = addDerived20(fallbackMonthAcc[mk].mc[mKey] || 0n, BigInt(cv), 'fm_mcost');
          }
        }
      }
      for (const [mk, acc] of Object.entries(fallbackMonthAcc)) {
        const entry = { t: acc.t.toString(), c: acc.c.toString() };
        const folded = foldModelsToCap(acc.m, acc.mc, 32);
        if (Object.keys(folded.models).length > 0 || Object.keys(folded.modelCosts).length > 0) {
          entry.m = mapBigIntToStringObj(folded.models);
          entry.mc = mapBigIntToStringObj(folded.modelCosts);
        }
        months[mk] = entry;
      }
      const allMonthKeys = Object.keys(months).sort();
      if (allMonthKeys.length > 25) {
        for (const dropMk of allMonthKeys.slice(0, allMonthKeys.length - 25)) {
          delete months[dropMk];
        }
      }

      const dailyCount = Object.keys(daily).length;
      const omittedCount = Number(dev.history.dailyTotalsOmitted || 0);
      const summaryActiveDays = Number(dev.history.summary?.activeDays || 0);
      const dailyCoversReportedHistory = dailyCount > 0
        && (omittedCount === 0 || dailyCount >= omittedCount)
        && (summaryActiveDays === 0 || dailyCount >= summaryActiveDays);

      if (!dailyCoversReportedHistory && (omittedCount > 0 || dev.history.summary?.activeDaysComplete === false)) {
        historyState = 'partial';
      } else if (dailyCount > 0) {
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
      weekDays,
      weekModels,
      months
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

function countOnlineSanitizedDevices(devices, nowMs = Date.now(), staleAfterMs = 180000) {
  let onlineDevices = 0;
  const list = Array.isArray(devices) ? devices : [];
  for (const dev of list) {
    if (!dev || typeof dev !== 'object') continue;
    const recMs = dev.lastReceivedAt ? Date.parse(dev.lastReceivedAt) : NaN;
    if (Number.isFinite(recMs) && (nowMs - recMs <= staleAfterMs)) {
      onlineDevices += 1;
    }
  }
  return onlineDevices;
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
  const weekModelAgg = Object.create(null);
  const monthlyAgg = Object.create(null);
  const targetWeeks32 = [];
  for (let i = 0; i < 32; i += 1) {
    targetWeeks32.push(addDaysToDateKey(shanghaiWeekStart, (i - 31) * 7));
  }
  const targetMonths24 = [];
  for (let i = 0; i < 24; i += 1) {
    targetMonths24.push(addMonthsToMonthKey(shanghaiMonth, i - 23));
  }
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

    let devTodayModels = null;
    let devTodayModelCosts = null;
    if (liveTodayObj) {
      const histTodayRow = devDailyObj && devDailyObj[devTodayKey] && typeof devDailyObj[devTodayKey] === 'object' ? devDailyObj[devTodayKey] : null;
      const histTodayT = histTodayRow ? BigInt(histTodayRow.t || '0') : 0n;
      const liveTodayT = BigInt(liveTodayObj.totalTokens || '0');
      if (!histTodayRow || liveTodayT >= histTodayT) {
        devTodayModels = liveTodayObj.models;
        devTodayModelCosts = liveTodayObj.modelCosts;
      } else {
        const wd = dev.weekDays && typeof dev.weekDays === 'object' ? dev.weekDays[devTodayKey] : null;
        devTodayModels = wd?.m || liveTodayObj.models;
        devTodayModelCosts = wd?.mc || liveTodayObj.modelCosts;
      }
    }

    const devDailyEffective = Object.create(null);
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
        }
        srcModels = devTodayModels;
        srcModelCosts = devTodayModelCosts;
      } else {
        if (!histRow) continue;
        const wd = dev.weekDays && typeof dev.weekDays === 'object' ? dev.weekDays[dk] : null;
        srcModels = wd?.m || null;
        srcModelCosts = wd?.mc || null;
      }

      devDailyEffective[dk] = { t: useT, c: useC, m: srcModels, mc: srcModelCosts };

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

    // Weekly per-model aggregation across the 32 target ISO weeks
    const devTodayWeekKey = isValidDateKey(devTodayKey) ? getIsoWeekStartKey(devTodayKey) : null;
    const hasWeekModelsMap = dev.weekModels && typeof dev.weekModels === 'object' && Object.keys(dev.weekModels).length > 0;
    for (const wk of targetWeeks32) {
      if (!weekModelAgg[wk]) {
        weekModelAgg[wk] = { models: Object.create(null), modelCosts: Object.create(null) };
      }
      const addModelMaps = (mObj, mcObj) => {
        if (mObj && typeof mObj === 'object') {
          for (const [mKey, mVal] of Object.entries(mObj)) {
            const canon = sanitizeModelName(mKey);
            const mv = BigInt(mVal || '0');
            if (mv > 0n) weekModelAgg[wk].models[canon] = (weekModelAgg[wk].models[canon] || 0n) + mv;
          }
        }
        if (mcObj && typeof mcObj === 'object') {
          for (const [mKey, cVal] of Object.entries(mcObj)) {
            const canon = sanitizeModelName(mKey);
            const cv = BigInt(cVal || '0');
            if (cv > 0n) weekModelAgg[wk].modelCosts[canon] = (weekModelAgg[wk].modelCosts[canon] || 0n) + cv;
          }
        }
      };

      if (hasWeekModelsMap) {
        const wm = dev.weekModels[wk];
        if (wm && typeof wm === 'object') {
          addModelMaps(wm.m, wm.mc);
        }
        if (devTodayWeekKey === wk && liveTodayObj) {
          addModelMaps(devTodayModels, devTodayModelCosts);
        }
      } else {
        // Fallback for older minimal.json without weekModels: sum available weekDays + live today
        for (let offset = 0; offset < 7; offset += 1) {
          const dk = addDaysToDateKey(wk, offset);
          const eff = devDailyEffective[dk];
          if (eff) addModelMaps(eff.m, eff.mc);
        }
      }
    }

    // Monthly aggregation per device: explicit dev.months + daily fallback + live dev.periods.month override
    const devExplicitMonths = (dev.months && typeof dev.months === 'object') ? dev.months : null;
    const devMonthBuckets = Object.create(null);
    if (devExplicitMonths) {
      for (const [mk, row] of Object.entries(devExplicitMonths)) {
        if (!isValidMonthKey(mk) || !row || typeof row !== 'object') continue;
        devMonthBuckets[mk] = {
          t: BigInt(row.t || '0'),
          c: BigInt(row.c || '0'),
          m: row.m || null,
          mc: row.mc || null
        };
      }
    }
    for (const [dk, eff] of Object.entries(devDailyEffective)) {
      const mk = dk.slice(0, 7);
      if (!isValidMonthKey(mk)) continue;
      if (devExplicitMonths && Object.hasOwn(devExplicitMonths, mk)) continue;
      if (!devMonthBuckets[mk]) {
        devMonthBuckets[mk] = { t: 0n, c: 0n, m: Object.create(null), mc: Object.create(null) };
      }
      devMonthBuckets[mk].t += eff.t;
      devMonthBuckets[mk].c += eff.c;
      if (eff.m && typeof eff.m === 'object') {
        for (const [mKey, mVal] of Object.entries(eff.m)) {
          const canon = sanitizeModelName(mKey);
          const mv = BigInt(mVal || '0');
          if (mv > 0n) devMonthBuckets[mk].m[canon] = (devMonthBuckets[mk].m[canon] || 0n) + mv;
        }
      }
      if (eff.mc && typeof eff.mc === 'object') {
        for (const [mKey, cVal] of Object.entries(eff.mc)) {
          const canon = sanitizeModelName(mKey);
          const cv = BigInt(cVal || '0');
          if (cv > 0n) devMonthBuckets[mk].mc[canon] = (devMonthBuckets[mk].mc[canon] || 0n) + cv;
        }
      }
    }
    if (devMonthKey === shanghaiMonth) {
      if (dev.periods?.month && typeof dev.periods.month === 'object') {
        devMonthBuckets[shanghaiMonth] = {
          t: BigInt(dev.periods.month.totalTokens || '0'),
          c: BigInt(dev.periods.month.costMicroUsd || '0'),
          m: dev.periods.month.models || null,
          mc: dev.periods.month.modelCosts || null
        };
      } else {
        delete devMonthBuckets[shanghaiMonth];
      }
    } else {
      delete devMonthBuckets[shanghaiMonth];
      if (isValidMonthKey(devMonthKey) && dev.periods?.month && typeof dev.periods.month === 'object') {
        const liveMT = BigInt(dev.periods.month.totalTokens || '0');
        const liveMC = BigInt(dev.periods.month.costMicroUsd || '0');
        const histM = devMonthBuckets[devMonthKey] || null;
        if ((!histM && (liveMT > 0n || liveMC > 0n)) || (histM && liveMT >= histM.t)) {
          devMonthBuckets[devMonthKey] = {
            t: liveMT,
            c: liveMC,
            m: dev.periods.month.models || null,
            mc: dev.periods.month.modelCosts || null
          };
        }
      }
    }
    for (const [mk, b] of Object.entries(devMonthBuckets)) {
      if (!monthlyAgg[mk]) {
        monthlyAgg[mk] = { t: 0n, c: 0n, models: Object.create(null), modelCosts: Object.create(null) };
      }
      monthlyAgg[mk].t += b.t;
      monthlyAgg[mk].c += b.c;
      if (b.m && typeof b.m === 'object') {
        for (const [mKey, mVal] of Object.entries(b.m)) {
          const canon = sanitizeModelName(mKey);
          const mv = typeof mVal === 'bigint' ? mVal : BigInt(mVal || '0');
          if (mv > 0n) monthlyAgg[mk].models[canon] = (monthlyAgg[mk].models[canon] || 0n) + mv;
        }
      }
      if (b.mc && typeof b.mc === 'object') {
        for (const [mKey, cVal] of Object.entries(b.mc)) {
          const canon = sanitizeModelName(mKey);
          const cv = typeof cVal === 'bigint' ? cVal : BigInt(cVal || '0');
          if (cv > 0n) monthlyAgg[mk].modelCosts[canon] = (monthlyAgg[mk].modelCosts[canon] || 0n) + cv;
        }
      }
    }
  }

  let historyState = 'omitted';
  if (anyPartial) historyState = 'partial';
  else if (anyComplete) historyState = 'complete';
  else if (anyCleared) historyState = 'cleared';

  function serializeModelsFromBuckets(modelsObj, modelCostsObj) {
    if (!modelsObj || Object.keys(modelsObj).length === 0) return [];
    const folded = foldModelsToCap(modelsObj, modelCostsObj || Object.create(null), 32);
    return Object.entries(folded.models)
      .map(([name, tok]) => ({
        name,
        totalTokens: tok.toString(),
        costMicroUsd: (folded.modelCosts[name] || 0n).toString()
      }))
      .sort((a, b) => {
        const diff = BigInt(b.totalTokens) - BigInt(a.totalTokens);
        return diff > 0n ? 1 : diff < 0n ? -1 : a.name.localeCompare(b.name);
      });
  }

  // 30 consecutive calendar days ending at shanghaiToday (with per-model breakdown)
  const daily30 = [];
  for (let i = 0; i < 30; i += 1) {
    const date = addDaysToDateKey(shanghaiToday, i - 29);
    const bucket = dailyAgg[date];
    const t = bucket ? bucket.t : 0n;
    const c = bucket ? bucket.c : 0n;
    const entry = {
      date,
      totalTokens: t.toString(),
      costMicroUsd: c.toString()
    };
    if (bucket && Object.keys(bucket.models).length > 0) {
      entry.models = serializeModelsFromBuckets(bucket.models, bucket.modelCosts);
    }
    daily30.push(entry);
  }

  // 32 consecutive ISO weeks (Mon..Sun) ending at shanghaiWeekStart
  const weekly32 = targetWeeks32.map((weekStart) => {
    const weekEnd = addDaysToDateKey(weekStart, 6);
    let t = 0n;
    let c = 0n;
    for (let offset = 0; offset < 7; offset += 1) {
      const dk = addDaysToDateKey(weekStart, offset);
      const b = dailyAgg[dk];
      if (b) {
        t += b.t;
        c += b.c;
      }
    }
    const entry = {
      weekStart,
      weekEnd,
      totalTokens: t.toString(),
      costMicroUsd: c.toString()
    };
    const wmBucket = weekModelAgg[weekStart];
    if (wmBucket && Object.keys(wmBucket.models).length > 0) {
      entry.models = serializeModelsFromBuckets(wmBucket.models, wmBucket.modelCosts);
    }
    return entry;
  });

  // 24 consecutive calendar months ending at shanghaiMonth
  const monthly24 = targetMonths24.map((month) => {
    const bucket = monthlyAgg[month];
    const t = bucket ? bucket.t : 0n;
    const c = bucket ? bucket.c : 0n;
    const entry = {
      month,
      totalTokens: t.toString(),
      costMicroUsd: c.toString()
    };
    if (bucket && Object.keys(bucket.models).length > 0) {
      entry.models = serializeModelsFromBuckets(bucket.models, bucket.modelCosts);
    }
    return entry;
  });

  function serializePeriod(p) {
    const modelsList = serializeModelsFromBuckets(p.models, p.modelCosts);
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
    daily30,
    weekly32,
    monthly24
  };
}

module.exports = {
  getShanghaiCalendarKeys,
  getCurrentWeekDateKeys,
  getIsoWeekStartKey,
  addDaysToDateKey,
  addMonthsToMonthKey,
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
  countOnlineSanitizedDevices,
  projectSanitizedDevicesToPublic,
  mapBigIntToStringObj
};
