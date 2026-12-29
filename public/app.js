'use strict';

(() => {
  const MAX_SOURCE_AVATAR_BYTES = 10 * 1024 * 1024; // 10 MiB browser source cap
  const MAX_SOURCE_AVATAR_DIM = 4096;
  const AVATAR_CROP_SIZE = 160;
  const APPROVED_COLORS = ['#FF4D9D', '#FFD000', '#1E5EFF', '#FF2E3B', '#00D2FF', '#111115'];
  const CONSENT_NOTICE_VERSION = 'v11-2026-12';
  const SITE_MODELS_COLLAPSED_COUNT = 8;
  const MEMBER_MODELS_COLLAPSED_COUNT = 6;
  const HIDDEN_SSE_CLOSE_MS = 60 * 1000;
  const SSE_CLOSED_RETRY_MIN_MS = 15 * 1000;
  const SSE_CLOSED_RETRY_JITTER_MS = 5 * 1000;
  const AVATAR_RETRY_COOLDOWN_MS = 30 * 1000;

  const AI_VENDORS = [
    { id: 'claude', label: 'Claude', color: '#D97757', prefixes: ['claude-', 'sonnet', 'opus', 'haiku'], shortRe: /^(?:fable)(?:$|[0-9._-])/ },
    { id: 'openai', label: 'OpenAI', color: '#10A37F', prefixes: ['gpt-', 'chatgpt-', 'codex', 'o1', 'o3', 'o4'], shortRe: /^(?:astra|sol|terra)(?:$|[0-9._-])/ },
    { id: 'gemini', label: 'Gemini', color: '#4285F4', prefixes: ['gemini-', 'gemma-'], shortRe: /^(?:carbon|neon|helium|hydrogen)(?:$|[0-9._-])/ },
    { id: 'muse', label: 'Meta / Muse', color: '#00C2FF', prefixes: ['muse', 'llama'] },
    { id: 'deepseek', label: 'DeepSeek', color: '#4D6BFE', prefixes: ['deepseek-'] },
    { id: 'qwen', label: 'Qwen', color: '#8B5CF6', prefixes: ['qwen', 'qwq', 'qvq'] },
    { id: 'mimo', label: 'Xiaomi MiMo', color: '#FF6900', prefixes: ['mimo-'] },
    { id: 'mistral', label: 'Mistral', color: '#FA520F', prefixes: ['mistral', 'codestral', 'pixtral', 'ministral', 'devstral'] },
    { id: 'minimax', label: 'MiniMax', color: '#F23F5D', prefixes: ['minimax'] },
    { id: 'glm', label: 'Zhipu GLM', color: '#14B8A6', prefixes: ['glm-'] },
    { id: 'kimi', label: 'Kimi', color: '#64748B', prefixes: ['kimi', 'moonshot'] },
    { id: 'grok', label: 'xAI Grok', color: '#52525B', prefixes: ['grok'] },
    { id: 'hunyuan', label: 'Hunyuan', color: '#0052D9', prefixes: ['hy', 'hunyuan'] },
    { id: 'doubao', label: 'Doubao', color: '#2A88FF', prefixes: ['doubao', 'seed-'] },
    { id: 'stepfun', label: 'StepFun', color: '#84CC16', prefixes: ['step-'] },
    { id: 'microsoft', label: 'Microsoft', color: '#F59E0B', prefixes: ['mai-', 'phi-'] },
    { id: 'nvidia', label: 'NVIDIA', color: '#76B900', prefixes: ['nemotron'] },
    { id: 'cohere', label: 'Cohere', color: '#528B76', prefixes: ['command-'] },
    { id: 'perplexity', label: 'Perplexity', color: '#20808D', prefixes: ['sonar'] },
    { id: 'nova', label: 'Amazon Nova', color: '#FF9900', prefixes: ['nova-'] },
    { id: 'ernie', label: 'ERNIE', color: '#167ADF', prefixes: ['ernie'] },
    { id: 'tools', label: 'Coding Tools', color: '#EC4899', prefixes: ['cursor-', 'oswe-', 'big-pickle'] }
  ];
  const OTHER_VENDOR = { id: 'other', label: 'Other', color: '#94A3B8' };

  const state = {
    period: 'today',
    snapshot: null,
    expandedMemberId: null,
    showAllSiteModels: false,
    expandedMemberModels: new Set(),
    selectedChartDayByMember: new Map(),
    trendRangeByMember: new Map(),
    showExactKpiTokens: false,
    quotaIntel: null,
    showQuotaIntel: false,
    quotaCarnival: null,
    showExactCarnivalTokens: false,
    showCarnivalRanking: false,
    carnivalMyLikes: 0,
    carnivalGlobalPrimed: false,
    carnivalGlobalLikes: 0,
    carnivalPendingLikes: 0,
    lastLiveHash: '',
    lastLeaderboardEtag: '',
    sse: null,
    sseReconnectTimer: null,
    sseRetryNotBeforeMs: 0,
    hiddenCloseTimer: null,
    deferredRawSnapshot: null,
    deferredRawLive: null,
    // Strictly in-memory credentials (NEVER written to localStorage / sessionStorage / URL)
    issuedKeyInMemory: null,
    meKeyInMemory: null,
    meUser: null,
    meSelectedColor: '#FF4D9D',
    meLoadSeq: 0,
    adminCsrf: null,
    ownerSelectedColor: '#FF4D9D',
    regPendingBlob: null,
    mePendingBlob: null,
    ownerPendingBlob: null,
    activePreviewUrls: new Map(),
    avatarBlobMap: new Map()
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // Pure BigInt formatting (NEVER passes large totals through JS Number!)
  function formatBigIntWithCommas(big) {
    const s = big.toString();
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatTokensDisplay(tokenStr) {
    let v;
    try { v = BigInt(tokenStr || '0'); } catch (_) { return '0'; }
    if (v >= 1_000_000_000n) {
      const whole = v / 1_000_000_000n;
      const frac = ((v % 1_000_000_000n) / 10_000_000n).toString().padStart(2, '0');
      return `${whole.toString()}.${frac}B`;
    }
    if (v >= 1_000_000n) {
      const whole = v / 1_000_000n;
      const frac = ((v % 1_000_000n) / 10_000n).toString().padStart(2, '0');
      return `${whole.toString()}.${frac}M`;
    }
    if (v >= 10_000n) {
      const whole = v / 1_000n;
      const frac = ((v % 1_000n) / 100n).toString().padStart(1, '0');
      return `${whole.toString()}.${frac}K`;
    }
    return formatBigIntWithCommas(v);
  }

  function formatMicroUsdDisplay(microStr, exact6 = false) {
    let v;
    try { v = BigInt(microStr || '0'); } catch (_) { return '$0.00'; }
    const whole = v / 1_000_000n;
    const rem = v % 1_000_000n;
    if (exact6) {
      return `$${whole.toString()}.${rem.toString().padStart(6, '0')}`;
    }
    // Round to 2 decimal places purely in BigInt
    const centsTotal = (v + 5_000n) / 10_000n;
    const dWhole = centsTotal / 100n;
    const dFrac = (centsTotal % 100n).toString().padStart(2, '0');
    return `$${formatBigIntWithCommas(dWhole)}.${dFrac}`;
  }

  function bigPercent(partStr, totalStr) {
    try {
      const p = BigInt(partStr || '0');
      const t = BigInt(totalStr || '0');
      if (t <= 0n || p <= 0n) return 0;
      const pct = Number((p * 1000n) / t) / 10;
      return Math.min(100, Math.max(0, pct));
    } catch (_) {
      return 0;
    }
  }

  function formatExactTokens(tokenStr) {
    try {
      return formatBigIntWithCommas(BigInt(tokenStr || '0'));
    } catch (_) {
      return '0';
    }
  }

  function formatExactPercent(partStr, totalStr) {
    try {
      const p = BigInt(partStr || '0');
      const t = BigInt(totalStr || '0');
      if (t <= 0n || p <= 0n) return '0.00%';
      const bps = (p * 10000n + t / 2n) / t;
      if (bps === 0n) return '<0.01%';
      const clamped = bps > 10000n ? 10000n : bps;
      const whole = clamped / 100n;
      const frac = (clamped % 100n).toString().padStart(2, '0');
      return `${whole.toString()}.${frac}%`;
    } catch (_) {
      return '0.00%';
    }
  }

  function resolveAiVendor(modelName) {
    const clean = String(modelName || '').trim().toLowerCase();
    if (!clean || clean === 'other') return OTHER_VENDOR;
    for (const v of AI_VENDORS) {
      if (v.prefixes.some((px) => clean.startsWith(px)) || (v.shortRe && v.shortRe.test(clean))) return v;
    }
    return OTHER_VENDOR;
  }

  function aggregateModelsByVendor(models, totalTokensStr, totalCostMicroStr) {
    const byVendor = new Map();
    let modelTokSum = 0n;
    let modelCostSum = 0n;
    for (const item of (Array.isArray(models) ? models : [])) {
      let t = 0n;
      let c = 0n;
      try { t = BigInt(item.totalTokens || '0'); } catch (_) {}
      try { c = BigInt(item.costMicroUsd || '0'); } catch (_) {}
      if (t <= 0n && c <= 0n) continue;
      const vendor = resolveAiVendor(item.name);
      let entry = byVendor.get(vendor.id);
      if (!entry) {
        entry = { vendor, tok: 0n, cost: 0n, modelCount: 0 };
        byVendor.set(vendor.id, entry);
      }
      entry.tok += t;
      entry.cost += c;
      entry.modelCount += 1;
      modelTokSum += t;
      modelCostSum += c;
    }

    let totalTok = 0n;
    let totalCost = 0n;
    try { totalTok = BigInt(totalTokensStr || '0'); } catch (_) {}
    try { totalCost = BigInt(totalCostMicroStr || '0'); } catch (_) {}

    if (totalTok > modelTokSum) {
      const remTok = totalTok - modelTokSum;
      const remCost = totalCost > modelCostSum ? (totalCost - modelCostSum) : 0n;
      let entry = byVendor.get(OTHER_VENDOR.id);
      if (!entry) {
        entry = { vendor: OTHER_VENDOR, tok: 0n, cost: 0n, modelCount: 0 };
        byVendor.set(OTHER_VENDOR.id, entry);
      }
      entry.tok += remTok;
      entry.cost += remCost;
    }

    const denom = totalTok > modelTokSum ? totalTok : modelTokSum;
    const list = Array.from(byVendor.values())
      .filter((e) => e.tok > 0n)
      .sort((a, b) => (b.tok > a.tok ? 1 : b.tok < a.tok ? -1 : a.vendor.id.localeCompare(b.vendor.id)));

    return list.map((e) => ({
      vendor: e.vendor,
      totalTokens: e.tok.toString(),
      costMicroUsd: e.cost.toString(),
      modelCount: e.modelCount,
      widthPct: denom > 0n ? Number((e.tok * 10000n) / denom) / 100 : 0
    }));
  }

  function makeVendorDot(color) {
    const dot = el('span', 'vendor-dot');
    dot.style.background = color;
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  function updateProportionalBarStackInPlace(stack, models, totalTokensStr, totalCostMicroStr, outerPct) {
    const nextWidth = `${outerPct}%`;
    if (stack.style.width !== nextWidth) stack.style.width = nextWidth;
    const groups = aggregateModelsByVendor(models, totalTokensStr, totalCostMicroStr);
    const desired = groups.length === 0
      ? [{ width: '100%', color: OTHER_VENDOR.color, title: '' }]
      : groups.map((g) => ({
        width: `${g.widthPct}%`,
        color: g.vendor.color,
        title: `${g.vendor.label}: ${formatExactTokens(g.totalTokens)} Tokens (${formatExactPercent(g.totalTokens, totalTokensStr)})`
      }));
    while (stack.children.length > desired.length) {
      stack.removeChild(stack.children[stack.children.length - 1]);
    }
    while (stack.children.length < desired.length) {
      stack.appendChild(el('span', 'bar-seg'));
    }
    for (let i = 0; i < desired.length; i += 1) {
      const seg = stack.children[i];
      const spec = desired[i];
      if (seg.style.width !== spec.width) seg.style.width = spec.width;
      if (seg.dataset.bgColor !== spec.color) {
        seg.dataset.bgColor = spec.color;
        seg.style.background = spec.color;
      }
      if ((seg.title || '') !== spec.title) seg.title = spec.title;
    }
  }

  function buildProportionalBarStack(models, totalTokensStr, totalCostMicroStr, outerPct) {
    const stack = el('div', 'bar-stack');
    updateProportionalBarStackInPlace(stack, models, totalTokensStr, totalCostMicroStr, outerPct);
    return stack;
  }

  function revokePreview(slotKey) {
    const oldUrl = state.activePreviewUrls.get(slotKey);
    if (oldUrl) {
      URL.revokeObjectURL(oldUrl);
      state.activePreviewUrls.delete(slotKey);
    }
  }

  function cropImageFileTo160Png(file, previewImg, slotKey) {
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error('未选择图片'));
      if (file.size > MAX_SOURCE_AVATAR_BYTES) return reject(new Error('原图不能超过 10 MB'));
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        if (img.naturalWidth < 1 || img.naturalHeight < 1 || img.naturalWidth > MAX_SOURCE_AVATAR_DIM || img.naturalHeight > MAX_SOURCE_AVATAR_DIM) {
          return reject(new Error('图片分辨率不能超过 4096x4096'));
        }
        const canvas = document.createElement('canvas');
        canvas.width = AVATAR_CROP_SIZE;
        canvas.height = AVATAR_CROP_SIZE;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = Math.floor((img.naturalWidth - side) / 2);
        const sy = Math.floor((img.naturalHeight - side) / 2);
        ctx.clearRect(0, 0, AVATAR_CROP_SIZE, AVATAR_CROP_SIZE);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_CROP_SIZE, AVATAR_CROP_SIZE);
        canvas.toBlob((blob) => {
          if (!blob) return reject(new Error('生成 PNG 失败'));
          if (blob.size > 262_144) return reject(new Error('裁切后 PNG 超过 256 KiB，请换一张更简洁的图片'));
          if (previewImg) {
            revokePreview(slotKey);
            const pUrl = URL.createObjectURL(blob);
            state.activePreviewUrls.set(slotKey, pUrl);
            previewImg.src = pUrl;
            previewImg.classList.remove('is-hidden');
          }
          resolve(blob);
        }, 'image/png');
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error('无法解码图片文件'));
      };
      img.src = objUrl;
    });
  }

  function pruneAvatarBlobCache(members) {
    const activeUrls = new Set();
    for (const m of (Array.isArray(members) ? members : [])) {
      if (m && m.avatarUrl) activeUrls.add(m.avatarUrl);
    }
    for (const [url, entry] of state.avatarBlobMap.entries()) {
      if (!activeUrls.has(url)) {
        if (entry.blobUrl) {
          try { URL.revokeObjectURL(entry.blobUrl); } catch (_) {}
        }
        state.avatarBlobMap.delete(url);
      }
    }
  }

  function applyResolvedAvatarToImgs(avatarUrl, blobUrl, nickname) {
    const imgs = document.querySelectorAll('img.avatar-img');
    for (const img of imgs) {
      if (img.dataset.avatarSrc !== avatarUrl) continue;
      if (blobUrl) {
        img.src = blobUrl;
      } else {
        const box = img.parentElement;
        if (box) {
          clearChildren(box);
          box.textContent = (box.dataset.avatarInitial || (nickname || '?').slice(0, 1).toUpperCase());
        }
      }
    }
  }

  function ensureAvatarBlob(avatarUrl, nickname) {
    let entry = state.avatarBlobMap.get(avatarUrl);
    if (!entry) {
      entry = { blobUrl: null, failed: false, retryAt: 0, inflight: null };
      state.avatarBlobMap.set(avatarUrl, entry);
    }
    const now = Date.now();
    if (entry.blobUrl || entry.inflight) return entry;
    if (entry.failed && now < entry.retryAt) return entry;
    entry.failed = false;
    entry.inflight = fetch(avatarUrl, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`avatar_${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (state.avatarBlobMap.get(avatarUrl) !== entry) return;
        const objUrl = URL.createObjectURL(blob);
        entry.blobUrl = objUrl;
        entry.failed = false;
        entry.retryAt = 0;
        entry.inflight = null;
        applyResolvedAvatarToImgs(avatarUrl, objUrl, nickname);
      })
      .catch(() => {
        if (state.avatarBlobMap.get(avatarUrl) !== entry) return;
        entry.failed = true;
        entry.retryAt = Date.now() + AVATAR_RETRY_COOLDOWN_MS;
        entry.inflight = null;
        applyResolvedAvatarToImgs(avatarUrl, null, nickname);
      });
    return entry;
  }

  function syncAvatarBoxInPlace(box, nickname, avatarColor, avatarUrl) {
    const safeColor = APPROVED_COLORS.includes(avatarColor) ? avatarColor : '#FF4D9D';
    if (box.dataset.bgColor !== safeColor) {
      box.dataset.bgColor = safeColor;
      box.style.background = safeColor;
    }
    const fgColor = (safeColor === '#111115' || safeColor === '#1E5EFF') ? '#FFFFFF' : '';
    if ((box.dataset.fgColor || '') !== fgColor) {
      box.dataset.fgColor = fgColor;
      box.style.color = fgColor;
    }
    const initial = (nickname || '?').slice(0, 1).toUpperCase();
    box.dataset.avatarInitial = initial;

    const first = box.firstChild;
    const existingImg = (first && first.tagName === 'IMG') ? first : null;

    if (!avatarUrl) {
      if (existingImg || box.textContent !== initial) {
        clearChildren(box);
        box.textContent = initial;
      }
      box.dataset.avatarUrl = '';
      return;
    }

    const entry = ensureAvatarBlob(avatarUrl, nickname);
    const altText = `${nickname} 头像`;
    if (existingImg && existingImg.dataset.avatarSrc === avatarUrl && !entry.failed) {
      if (existingImg.alt !== altText) existingImg.alt = altText;
      if (entry.blobUrl && existingImg.src !== entry.blobUrl) {
        existingImg.src = entry.blobUrl;
      }
      return;
    }

    box.dataset.avatarUrl = avatarUrl;
    if (entry.failed) {
      if (existingImg || box.textContent !== initial) {
        clearChildren(box);
        box.textContent = initial;
      }
      return;
    }

    clearChildren(box);
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.dataset.avatarSrc = avatarUrl;
    if (entry.blobUrl) {
      img.src = entry.blobUrl;
    }
    img.alt = altText;
    img.width = 48;
    img.height = 48;
    img.onerror = () => {
      clearChildren(box);
      box.textContent = initial;
    };
    box.appendChild(img);
  }

  function buildAvatarNode(nickname, avatarColor, avatarUrl) {
    const box = el('div', 'avatar-box');
    syncAvatarBoxInPlace(box, nickname, avatarColor, avatarUrl);
    return box;
  }

  function getDefaultTrendRange(pKey) {
    if (pKey === 'week') return '8w';
    if (pKey === 'month') return '12m';
    return '7d';
  }

  function getTrendRangeOptions(pKey) {
    if (pKey === 'week') {
      return [
        { id: '8w', label: '8周' },
        { id: '16w', label: '16周' },
        { id: '32w', label: '32周' }
      ];
    }
    if (pKey === 'month') {
      return [
        { id: '6m', label: '6月' },
        { id: '12m', label: '12月' },
        { id: '24m', label: '24月' }
      ];
    }
    return [
      { id: '7d', label: '7天' },
      { id: '14d', label: '14天' },
      { id: '30d', label: '30天' }
    ];
  }

  function getActiveTrendRange(memberId, pKey) {
    const key = `${memberId}:${pKey}`;
    const saved = state.trendRangeByMember.get(key);
    const options = getTrendRangeOptions(pKey);
    if (saved && options.some((o) => o.id === saved)) return saved;
    return getDefaultTrendRange(pKey);
  }

  function aggregateTrendSlice(items) {
    let totalTokens = 0n;
    let costMicroUsd = 0n;
    let modelTokensSum = 0n;
    let modelCostSum = 0n;
    const modelMap = new Map();
    for (const row of items) {
      totalTokens += BigInt(row.totalTokens || '0');
      costMicroUsd += BigInt(row.costMicroUsd || '0');
      if (Array.isArray(row.models)) {
        for (const mod of row.models) {
          const mt = BigInt(mod.totalTokens || '0');
          const mc = BigInt(mod.costMicroUsd || '0');
          modelTokensSum += mt;
          modelCostSum += mc;
          const prev = modelMap.get(mod.name) || { name: mod.name, totalTokens: 0n, costMicroUsd: 0n };
          prev.totalTokens += mt;
          prev.costMicroUsd += mc;
          modelMap.set(mod.name, prev);
        }
      }
    }
    if (totalTokens > modelTokensSum && modelTokensSum > 0n) {
      const remTok = totalTokens - modelTokensSum;
      const remCost = costMicroUsd > modelCostSum ? (costMicroUsd - modelCostSum) : 0n;
      const prevOther = modelMap.get('Other') || { name: 'Other', totalTokens: 0n, costMicroUsd: 0n };
      prevOther.totalTokens += remTok;
      prevOther.costMicroUsd += remCost;
      modelMap.set('Other', prevOther);
    }
    const models = Array.from(modelMap.values())
      .filter((m) => m.totalTokens > 0n)
      .sort((a, b) => (b.totalTokens > a.totalTokens ? 1 : b.totalTokens < a.totalTokens ? -1 : a.name.localeCompare(b.name)))
      .map((m) => ({
        name: m.name,
        totalTokens: m.totalTokens.toString(),
        costMicroUsd: m.costMicroUsd.toString()
      }));
    return {
      totalTokens: totalTokens.toString(),
      costMicroUsd: costMicroUsd.toString(),
      models
    };
  }

  function formatDateRangeSpan(startDate, endDate) {
    const s = String(startDate || '');
    const e = String(endDate || '');
    if (!s || !e) return '';
    if (s.length >= 10 && e.length >= 10 && s.slice(0, 4) !== e.slice(0, 4)) {
      return `${s.slice(2)} ~ ${e.slice(2)}`;
    }
    return `${s.slice(5)} ~ ${e.slice(5)}`;
  }

  function formatWeekDetailLabel(weekStart, weekEnd) {
    const s = String(weekStart || '');
    const e = String(weekEnd || '');
    if (!s) return '';
    if (e.length >= 10 && s.slice(0, 4) !== e.slice(0, 4)) {
      return `${s} ~ ${e}`;
    }
    return `${s} ~ ${e.slice(5)}`;
  }

  function getTrendChartSpec(member, pKey, snap) {
    const rangeId = getActiveTrendRange(member.id, pKey);
    if (rangeId === '8w' || rangeId === '16w' || rangeId === '32w') {
      const weeksCount = rangeId === '8w' ? 8 : (rangeId === '32w' ? 32 : 16);
      const fullWeekly = Array.isArray(member.weekly32) && member.weekly32.length > 0
        ? member.weekly32
        : (Array.isArray(member.weekly12) ? member.weekly12 : []);
      const raw = fullWeekly.slice(-weeksCount);
      return {
        rangeId,
        mode: `weekly_${weeksCount}`,
        title: `过去 ${weeksCount} 周趋势`,
        rangeTitle: `过去 ${weeksCount} 周`,
        ariaLabel: `过去 ${weeksCount} 周每周用量柱状图`,
        emptyText: '暂无每周趋势历史数据',
        spanText: raw.length > 0
          ? formatDateRangeSpan(raw[0].weekStart, raw[raw.length - 1].weekEnd)
          : '',
        items: raw.map((r) => ({
          key: r.weekStart,
          axisLabel: String(r.weekStart || '').slice(5),
          detailLabel: formatWeekDetailLabel(r.weekStart, r.weekEnd),
          isCurrent: r.weekStart === snap.shanghaiWeekStart,
          totalTokens: r.totalTokens,
          costMicroUsd: r.costMicroUsd,
          models: r.models
        }))
      };
    }
    if (rangeId === '6m' || rangeId === '12m' || rangeId === '24m') {
      const monthsCount = rangeId === '6m' ? 6 : (rangeId === '24m' ? 24 : 12);
      const fullMonthly = Array.isArray(member.monthly24) && member.monthly24.length > 0
        ? member.monthly24
        : (Array.isArray(member.monthly12) ? member.monthly12 : []);
      const raw = fullMonthly.slice(-monthsCount);
      return {
        rangeId,
        mode: `monthly_${monthsCount}`,
        title: `过去 ${monthsCount} 个月趋势`,
        rangeTitle: `过去 ${monthsCount} 个月`,
        ariaLabel: `过去 ${monthsCount} 个月每月用量柱状图`,
        emptyText: '暂无每月趋势历史数据',
        spanText: raw.length > 0
          ? `${raw[0].month || ''} ~ ${raw[raw.length - 1].month || ''}`
          : '',
        items: raw.map((r) => ({
          key: r.month,
          axisLabel: String(r.month || '').slice(2),
          detailLabel: r.month,
          isCurrent: r.month === snap.shanghaiMonth,
          totalTokens: r.totalTokens,
          costMicroUsd: r.costMicroUsd,
          models: r.models
        }))
      };
    }
    const daysCount = rangeId === '7d' ? 7 : (rangeId === '30d' ? 30 : 14);
    const fullDaily = Array.isArray(member.daily30) && member.daily30.length > 0
      ? member.daily30
      : (Array.isArray(member.daily14) ? member.daily14 : []);
    const raw = fullDaily.slice(-daysCount);
    return {
      rangeId,
      mode: `daily_${daysCount}`,
      title: `过去 ${daysCount} 天趋势`,
      rangeTitle: `过去 ${daysCount} 天`,
      ariaLabel: `过去 ${daysCount} 天每日用量柱状图`,
      emptyText: '暂无每日趋势历史数据',
      spanText: raw.length > 0
        ? formatDateRangeSpan(raw[0].date, raw[raw.length - 1].date)
        : '',
      items: raw.map((r) => ({
        key: r.date,
        axisLabel: String(r.date || '').slice(5),
        detailLabel: r.date,
        isCurrent: r.date === snap.shanghaiToday,
        totalTokens: r.totalTokens,
        costMicroUsd: r.costMicroUsd,
        models: r.models
      }))
    };
  }

  function buildExactDetailPanel(dateLabel, totalTokens, costMicroUsd, models) {
    const panel = el('div', 'exact-detail-panel');
    const head = el('div', 'exact-detail-head');
    head.appendChild(el('span', 'exact-detail-date', dateLabel));
    const totalEl = el('span', 'exact-detail-total', `${formatTokensDisplay(totalTokens)} · ${formatMicroUsdDisplay(costMicroUsd)}`);
    totalEl.title = `${formatExactTokens(totalTokens)} Tokens · ${formatMicroUsdDisplay(costMicroUsd, true)}`;
    head.appendChild(totalEl);
    panel.appendChild(head);

    if (Array.isArray(models) && models.length > 0) {
      const list = el('div', 'exact-detail-list');
      for (const mod of models) {
        const v = resolveAiVendor(mod.name);
        const itemRow = el('div', 'exact-detail-item');
        const nameWrap = el('span', 'exact-detail-name');
        nameWrap.append(makeVendorDot(v.color), el('span', 'truncate-text', mod.name));
        const valEl = el('span', 'exact-detail-val', `${formatTokensDisplay(mod.totalTokens)} (${formatExactPercent(mod.totalTokens, totalTokens)})`);
        valEl.title = `${formatExactTokens(mod.totalTokens)} Tokens · ${formatMicroUsdDisplay(mod.costMicroUsd, true)}`;
        itemRow.append(nameWrap, valEl);
        list.appendChild(itemRow);
      }
      panel.appendChild(list);
    }
    return panel;
  }

  function buildTrendSvgChart(member, pKey, snap) {
    const spec = getTrendChartSpec(member, pKey, snap);
    const wrap = el('div', 'trend-chart-wrap');
    const slice = spec.items;
    const hasAnyValue = slice.some((r) => BigInt(r.totalTokens || '0') > 0n);
    if (slice.length === 0 || (!hasAnyValue && member.historyState === 'omitted')) {
      const msg = member.historyState === 'partial'
        ? '暂无完整历史数据（设备仅上报了部分周期）'
        : spec.emptyText;
      wrap.appendChild(el('p', 'muted-text', msg));
      return wrap;
    }

    const summary = aggregateTrendSlice(slice);
    const selStateKey = `${member.id}:${pKey}:${spec.rangeId}`;
    const selectedKey = state.selectedChartDayByMember.get(selStateKey) || null;
    const selectedRow = selectedKey ? slice.find((r) => r.key === selectedKey) : null;

    const summaryBtn = el('button', selectedRow ? 'trend-range-summary is-resettable' : 'trend-range-summary');
    summaryBtn.type = 'button';
    summaryBtn.title = `${formatExactTokens(summary.totalTokens)} Tokens · ${formatMicroUsdDisplay(summary.costMicroUsd, true)}`;
    summaryBtn.appendChild(el('span', 'trend-summary-total', `${formatTokensDisplay(summary.totalTokens)} · ${formatMicroUsdDisplay(summary.costMicroUsd)}`));
    if (spec.spanText) {
      summaryBtn.appendChild(el('span', 'trend-summary-span', spec.spanText));
    }
    if (selectedRow) {
      summaryBtn.addEventListener('click', () => {
        state.selectedChartDayByMember.delete(selStateKey);
        renderLeaderboard();
      });
    }
    wrap.appendChild(summaryBtn);

    let maxTok = 1n;
    for (const row of slice) {
      const t = BigInt(row.totalTokens || '0');
      if (t > maxTok) maxTok = t;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 420 184');
    svg.setAttribute('class', 'chart-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', spec.ariaLabel);

    const topPad = 14;
    const chartH = 130;
    const isDense = slice.length >= 20;
    const barGap = isDense ? 3 : 6;
    const rawBarW = Math.floor((400 - barGap * (slice.length - 1)) / slice.length);
    const barW = isDense ? Math.max(8, rawBarW) : Math.min(38, Math.max(12, rawBarW));
    const totalBarsW = slice.length * barW + (slice.length - 1) * barGap;
    const padLeft = Math.max(8, Math.floor((420 - totalBarsW) / 2));
    const strokeNormal = isDense ? '1.5' : '2';
    const strokeSelected = isDense ? '2.5' : '3.5';
    const segInset = isDense ? 0.75 : 1;
    const barRadius = isDense ? '2' : '3';

    slice.forEach((row, idx) => {
      const t = BigInt(row.totalTokens || '0');
      const ratio = Number((t * 1000n) / maxTok) / 1000;
      const h = t > 0n ? Math.max(8, Math.round(ratio * chartH)) : 3;
      const x = padLeft + idx * (barW + barGap);
      const y = topPad + (chartH - h);
      const isSelected = selectedKey === row.key;

      const group = document.createElementNS(ns, 'g');
      group.setAttribute('class', isSelected ? 'chart-bar-group is-selected' : 'chart-bar-group');
      group.setAttribute('tabindex', '0');
      group.setAttribute('role', 'button');
      group.setAttribute('data-date', row.key);
      group.setAttribute('data-key', row.key);
      group.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      group.setAttribute('aria-label', `${row.detailLabel}: ${formatExactTokens(row.totalTokens)} Tokens`);

      // Full-column invisible hit target so short or narrow bars are easy to click
      const hitRect = document.createElementNS(ns, 'rect');
      hitRect.setAttribute('x', String(x - (isDense ? 1 : 0)));
      hitRect.setAttribute('y', String(topPad - 6));
      hitRect.setAttribute('width', String(barW + (isDense ? 2 : 0)));
      hitRect.setAttribute('height', String(chartH + 12));
      hitRect.setAttribute('fill', 'transparent');
      group.appendChild(hitRect);

      // Stacked proportional AI brand color segments (drawn bottom-to-top, zero clipPath/url(#) for strict CSP)
      const groups = aggregateModelsByVendor(row.models, row.totalTokens, row.costMicroUsd);
      if (t > 0n && groups.length > 0) {
        let remainingH = h;
        let curBottom = y + h;
        groups.forEach((g, gIdx) => {
          const isLast = gIdx === groups.length - 1;
          let segH = isLast ? remainingH : Math.round((h * g.widthPct) / 100);
          if (segH < 1 && remainingH > 0) segH = 1;
          if (segH > remainingH) segH = remainingH;
          if (segH <= 0) return;
          const segY = curBottom - segH;
          const segRect = document.createElementNS(ns, 'rect');
          segRect.setAttribute('x', String(x + segInset));
          segRect.setAttribute('y', String(segY));
          segRect.setAttribute('width', String(Math.max(1, barW - segInset * 2)));
          segRect.setAttribute('height', String(segH));
          segRect.setAttribute('fill', g.vendor.color);
          group.appendChild(segRect);
          curBottom = segY;
          remainingH -= segH;
        });
      } else {
        const baseRect = document.createElementNS(ns, 'rect');
        baseRect.setAttribute('x', String(x + segInset));
        baseRect.setAttribute('y', String(y));
        baseRect.setAttribute('width', String(Math.max(1, barW - segInset * 2)));
        baseRect.setAttribute('height', String(h));
        baseRect.setAttribute('fill', OTHER_VENDOR.color);
        group.appendChild(baseRect);
      }

      // Crisp outer frame
      const outline = document.createElementNS(ns, 'rect');
      outline.setAttribute('x', String(x));
      outline.setAttribute('y', String(y));
      outline.setAttribute('width', String(barW));
      outline.setAttribute('height', String(h));
      outline.setAttribute('rx', barRadius);
      outline.setAttribute('fill', 'none');
      outline.setAttribute('class', 'chart-bar-outline');
      outline.setAttribute('stroke-width', isSelected ? strokeSelected : strokeNormal);
      group.appendChild(outline);

      const title = document.createElementNS(ns, 'title');
      title.textContent = `${row.detailLabel}: ${formatExactTokens(row.totalTokens)} Tokens / ${formatMicroUsdDisplay(row.costMicroUsd)}`;
      group.appendChild(title);

      const toggleBucket = () => {
        if (state.selectedChartDayByMember.get(selStateKey) === row.key) {
          state.selectedChartDayByMember.delete(selStateKey);
        } else {
          state.selectedChartDayByMember.set(selStateKey, row.key);
        }
        renderLeaderboard();
      };
      group.addEventListener('click', toggleBucket);
      group.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggleBucket();
        }
      });

      svg.appendChild(group);

      // Show first, middle, last labels at >= 14px font-size with edge clamping
      if (idx === 0 || idx === slice.length - 1 || idx === Math.floor(slice.length / 2)) {
        const label = document.createElementNS(ns, 'text');
        const centerX = x + Math.floor(barW / 2);
        const clampedX = Math.max(24, Math.min(396, centerX));
        label.setAttribute('x', String(clampedX));
        label.setAttribute('y', '172');
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('font-size', '14');
        label.setAttribute('font-weight', row.isCurrent || isSelected ? '900' : '700');
        label.setAttribute('fill', 'currentColor');
        label.textContent = row.axisLabel;
        svg.appendChild(label);
      }
    });

    wrap.appendChild(svg);

    if (selectedRow) {
      wrap.appendChild(buildExactDetailPanel(
        selectedRow.detailLabel,
        selectedRow.totalTokens,
        selectedRow.costMicroUsd,
        selectedRow.models
      ));
    } else {
      const rangeHeader = spec.spanText ? `${spec.rangeTitle}（${spec.spanText}）` : spec.rangeTitle;
      wrap.appendChild(buildExactDetailPanel(
        rangeHeader,
        summary.totalTokens,
        summary.costMicroUsd,
        summary.models
      ));
    }

    return wrap;
  }

  const memberCardRefs = new WeakMap();

  function createMemberCardShell(memberId) {
    const card = el('article', 'zine-card member-card');
    card.dataset.memberId = memberId;

    const btn = el('button', 'member-row-btn');
    btn.type = 'button';

    const rank = el('span', 'rank-badge');
    const avatar = el('div', 'avatar-box');

    const ident = el('div', 'member-identity');
    const nameLine = el('div', 'member-name-line');
    const nameEl = el('span', 'member-name');
    const onlineBadge = el('span', 'online-badge');
    const onlineDot = el('span', 'status-dot is-offline');
    const onlineLabel = el('span', '', '离线');
    onlineBadge.append(onlineDot, onlineLabel);
    nameLine.append(nameEl, onlineBadge);
    const chips = el('div', 'model-chips');
    ident.append(nameLine, chips);

    const barWrap = el('div', 'bar-wrap');
    const track = el('div', 'bar-track');
    const barStack = el('div', 'bar-stack');
    track.appendChild(barStack);
    barWrap.appendChild(track);

    const nums = el('div', 'member-numbers');
    const numTokens = el('p', 'num-tokens');
    const numCost = el('p', 'num-cost');
    nums.append(numTokens, numCost);

    btn.append(rank, avatar, ident, barWrap, nums);
    btn.addEventListener('click', () => {
      const curId = card.dataset.memberId;
      if (!curId) return;
      if (state.expandedMemberId === curId) {
        state.expandedMemberId = null;
        for (const k of Array.from(state.selectedChartDayByMember.keys())) {
          if (k.startsWith(`${curId}:`)) state.selectedChartDayByMember.delete(k);
        }
        for (const k of Array.from(state.trendRangeByMember.keys())) {
          if (k.startsWith(`${curId}:`)) state.trendRangeByMember.delete(k);
        }
        for (const k of Array.from(state.expandedMemberModels)) {
          if (k === curId || k.startsWith(`${curId}:`)) state.expandedMemberModels.delete(k);
        }
      } else {
        state.expandedMemberId = curId;
      }
      renderLeaderboard();
    });
    card.appendChild(btn);

    const refs = {
      btn,
      rank,
      avatar,
      nameEl,
      onlineDot,
      onlineLabel,
      chips,
      chipsSig: '',
      barStack,
      numTokens,
      numCost,
      drawer: null,
      drawerSig: ''
    };
    memberCardRefs.set(card, refs);
    return { card, refs };
  }

  function buildMemberDrawerElement(m, pKey, snap) {
    const mp = m.periods[pKey];
    const expandKey = `${m.id}:${pKey}`;
    if (pKey === 'allTime') {
      const drawer = el('div', 'member-drawer member-drawer-alltime');
      if (!mp.models || mp.models.length === 0) {
        drawer.appendChild(el('p', 'muted-text', '暂无模型记录'));
      } else {
        const memberVendorGroups = aggregateModelsByVendor(mp.models, mp.totalTokens, mp.costMicroUsd);
        if (memberVendorGroups.length > 0) {
          const bigTrack = el('div', 'bar-track bar-track-lg');
          bigTrack.appendChild(buildProportionalBarStack(mp.models, mp.totalTokens, mp.costMicroUsd, 100));
          drawer.appendChild(bigTrack);
        }

        const showAllMemberModels = state.expandedMemberModels.has(expandKey);
        const visibleMemberModels = showAllMemberModels
          ? mp.models
          : mp.models.slice(0, SITE_MODELS_COLLAPSED_COUNT);
        for (const item of visibleMemberModels) {
          const vendor = resolveAiVendor(item.name);
          const row = el('div', 'model-bar-row');
          row.title = `${formatExactTokens(item.totalTokens)} Tokens · ${formatMicroUsdDisplay(item.costMicroUsd, true)}`;

          const nameEl = el('span', 'model-bar-name');
          nameEl.append(makeVendorDot(vendor.color), el('span', 'truncate-text', item.name));
          row.appendChild(nameEl);

          const mTrack = el('div', 'bar-track');
          const mFill = el('div', 'bar-fill');
          mFill.style.width = `${bigPercent(item.totalTokens, mp.totalTokens)}%`;
          mFill.style.background = vendor.color;
          mTrack.appendChild(mFill);
          row.appendChild(mTrack);

          row.appendChild(el('span', 'model-bar-val', `${formatTokensDisplay(item.totalTokens)} · ${formatMicroUsdDisplay(item.costMicroUsd)}`));
          drawer.appendChild(row);
        }
        if (mp.models.length > SITE_MODELS_COLLAPSED_COUNT) {
          const toggleRow = el('div', 'models-toggle-row');
          const toggleBtn = el(
            'button',
            'btn btn-outline btn-compact',
            showAllMemberModels
              ? `收起（仅看前 ${SITE_MODELS_COLLAPSED_COUNT}）`
              : `展开全部（共 ${mp.models.length} 个模型）`
          );
          toggleBtn.type = 'button';
          toggleBtn.dataset.drawerAction = 'toggle-models';
          toggleBtn.setAttribute('aria-expanded', showAllMemberModels ? 'true' : 'false');
          toggleBtn.addEventListener('click', () => {
            if (state.expandedMemberModels.has(expandKey)) {
              state.expandedMemberModels.delete(expandKey);
            } else {
              state.expandedMemberModels.add(expandKey);
            }
            renderLeaderboard();
          });
          toggleRow.appendChild(toggleBtn);
          drawer.appendChild(toggleRow);
        }
      }
      return drawer;
    }

    const drawer = el('div', 'member-drawer');
    const leftCol = el('div');
    leftCol.appendChild(el('h3', 'drawer-block-title', '主力模型用量分布'));
    if (!mp.models || mp.models.length === 0) {
      leftCol.appendChild(el('p', 'muted-text', '本周期暂无模型记录'));
    } else {
      const mList = el('div', 'stack-form');
      const showAllMemberModels = state.expandedMemberModels.has(expandKey);
      const visibleMemberModels = showAllMemberModels
        ? mp.models
        : mp.models.slice(0, MEMBER_MODELS_COLLAPSED_COUNT);
      for (const item of visibleMemberModels) {
        const vendor = resolveAiVendor(item.name);
        const row = el('div', 'model-bar-row');
        row.title = `${formatExactTokens(item.totalTokens)} Tokens · ${formatMicroUsdDisplay(item.costMicroUsd, true)}`;

        const nameEl = el('span', 'model-bar-name');
        nameEl.append(makeVendorDot(vendor.color), el('span', 'truncate-text', item.name));
        row.appendChild(nameEl);

        const mTrack = el('div', 'bar-track');
        const mFill = el('div', 'bar-fill');
        mFill.style.width = `${bigPercent(item.totalTokens, mp.totalTokens)}%`;
        mFill.style.background = vendor.color;
        mTrack.appendChild(mFill);
        row.appendChild(mTrack);

        row.appendChild(el('span', 'model-bar-val', `${formatTokensDisplay(item.totalTokens)}`));
        mList.appendChild(row);
      }
      leftCol.appendChild(mList);
      if (mp.models.length > MEMBER_MODELS_COLLAPSED_COUNT) {
        const toggleRow = el('div', 'models-toggle-row');
        const toggleBtn = el(
          'button',
          'btn btn-outline btn-compact',
          showAllMemberModels ? '收起' : `展开全部（共 ${mp.models.length} 个）`
        );
        toggleBtn.type = 'button';
        toggleBtn.dataset.drawerAction = 'toggle-models';
        toggleBtn.setAttribute('aria-expanded', showAllMemberModels ? 'true' : 'false');
        toggleBtn.addEventListener('click', () => {
          if (state.expandedMemberModels.has(expandKey)) {
            state.expandedMemberModels.delete(expandKey);
          } else {
            state.expandedMemberModels.add(expandKey);
          }
          renderLeaderboard();
        });
        toggleRow.appendChild(toggleBtn);
        leftCol.appendChild(toggleRow);
      }
    }

    const rightCol = el('div');
    const trendSpec = getTrendChartSpec(m, pKey, snap);
    const chartHead = el('div', 'drawer-chart-head');
    chartHead.appendChild(el('h3', 'drawer-block-title', trendSpec.title));
    const rangeTabs = el('div', 'trend-range-tabs');
    rangeTabs.setAttribute('role', 'group');
    rangeTabs.setAttribute('aria-label', '趋势时间范围');
    for (const opt of getTrendRangeOptions(pKey)) {
      const isActiveRange = opt.id === trendSpec.rangeId;
      const rBtn = el('button', isActiveRange ? 'trend-range-btn is-active' : 'trend-range-btn', opt.label);
      rBtn.type = 'button';
      rBtn.setAttribute('data-range', opt.id);
      rBtn.setAttribute('aria-pressed', isActiveRange ? 'true' : 'false');
      rBtn.addEventListener('click', () => {
        const rangeKey = `${m.id}:${pKey}`;
        state.trendRangeByMember.set(rangeKey, opt.id);
        for (const k of Array.from(state.selectedChartDayByMember.keys())) {
          if (k.startsWith(`${m.id}:`)) state.selectedChartDayByMember.delete(k);
        }
        renderLeaderboard();
      });
      rangeTabs.appendChild(rBtn);
    }
    chartHead.appendChild(rangeTabs);
    rightCol.appendChild(chartHead);
    rightCol.appendChild(buildTrendSvgChart(m, pKey, snap));

    drawer.append(leftCol, rightCol);
    return drawer;
  }

  function computeMemberDrawerSignature(m, pKey, snap) {
    const mp = m.periods[pKey];
    const expandKey = `${m.id}:${pKey}`;
    const showAll = state.expandedMemberModels.has(expandKey) ? '1' : '0';
    if (pKey === 'allTime') {
      return `allTime|${showAll}|${JSON.stringify(mp)}`;
    }
    const spec = getTrendChartSpec(m, pKey, snap);
    const selKey = state.selectedChartDayByMember.get(`${m.id}:${pKey}:${spec.rangeId}`) || '';
    return `${pKey}|${showAll}|${spec.rangeId}|${selKey}|${m.historyState || ''}|${JSON.stringify(mp)}|${JSON.stringify(spec.items)}`;
  }

  function captureDrawerFocusDescriptor(drawer) {
    if (!drawer || typeof document === 'undefined' || !document.activeElement) return null;
    const active = document.activeElement;
    if (typeof drawer.contains !== 'function' || !drawer.contains(active)) return null;
    const range = active.getAttribute ? active.getAttribute('data-range') : null;
    if (range) return { kind: 'range', value: range };
    const barKey = active.getAttribute ? active.getAttribute('data-key') : null;
    if (barKey) return { kind: 'bar', value: barKey };
    if (active.dataset && active.dataset.drawerAction === 'toggle-models') return { kind: 'toggle-models' };
    if (active.classList && active.classList.contains('trend-range-summary')) return { kind: 'summary' };
    return null;
  }

  function restoreDrawerFocusDescriptor(drawer, desc) {
    if (!drawer || !desc || typeof drawer.querySelector !== 'function') return;
    let target = null;
    if (desc.kind === 'range') target = drawer.querySelector(`[data-range="${desc.value}"]`);
    else if (desc.kind === 'bar') target = drawer.querySelector(`[data-key="${desc.value}"]`);
    else if (desc.kind === 'toggle-models') target = drawer.querySelector('[data-drawer-action="toggle-models"]');
    else if (desc.kind === 'summary') target = drawer.querySelector('.trend-range-summary');
    if (target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
    }
  }

  function patchMemberCardInPlace(card, refs, m, idx, pKey, topTokens, snap) {
    const isExpanded = state.expandedMemberId === m.id;
    refs.btn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

    const rankCls = idx < 3 ? `rank-badge rank-${idx + 1}` : 'rank-badge';
    if (refs.rank.className !== rankCls) refs.rank.className = rankCls;
    const rankTxt = String(idx + 1);
    if (refs.rank.textContent !== rankTxt) refs.rank.textContent = rankTxt;

    syncAvatarBoxInPlace(refs.avatar, m.nickname, m.avatarColor, m.avatarUrl);

    if (refs.nameEl.textContent !== m.nickname) refs.nameEl.textContent = m.nickname;
    const dotCls = `status-dot ${m.online ? 'is-online' : 'is-offline'}`;
    if (refs.onlineDot.className !== dotCls) refs.onlineDot.className = dotCls;
    const onTxt = m.online ? '在线' : '离线';
    if (refs.onlineLabel.textContent !== onTxt) refs.onlineLabel.textContent = onTxt;

    const mp = m.periods[pKey];
    const topModels = (mp.models || []).slice(0, 2);
    const chipsSig = topModels.length === 0 ? '__empty__' : topModels.map((mod) => mod.name).join('\0');
    if (refs.chipsSig !== chipsSig) {
      refs.chipsSig = chipsSig;
      clearChildren(refs.chips);
      if (topModels.length === 0) {
        refs.chips.appendChild(el('span', 'model-chip', '暂无用量'));
      } else {
        for (const mod of topModels) {
          const chip = el('span', 'model-chip');
          chip.append(makeVendorDot(resolveAiVendor(mod.name).color), el('span', 'truncate-text', mod.name));
          refs.chips.appendChild(chip);
        }
      }
    }

    const rawPct = bigPercent(mp.totalTokens, topTokens);
    const outerPct = BigInt(mp.totalTokens || '0') > 0n ? Math.max(1.5, rawPct) : 0;
    updateProportionalBarStackInPlace(refs.barStack, mp.models, mp.totalTokens, mp.costMicroUsd, outerPct);

    const tokTxt = `${formatTokensDisplay(mp.totalTokens)}`;
    if (refs.numTokens.textContent !== tokTxt) refs.numTokens.textContent = tokTxt;
    const costTxt = `估算 ${formatMicroUsdDisplay(mp.costMicroUsd)}`;
    if (refs.numCost.textContent !== costTxt) refs.numCost.textContent = costTxt;
    const costTitle = `精确微美元估算：${formatMicroUsdDisplay(mp.costMicroUsd, true)}`;
    if (refs.numCost.title !== costTitle) refs.numCost.title = costTitle;

    if (!isExpanded) {
      if (refs.drawer) {
        card.removeChild(refs.drawer);
        refs.drawer = null;
        refs.drawerSig = '';
      }
    } else {
      const nextSig = computeMemberDrawerSignature(m, pKey, snap);
      if (!refs.drawer || refs.drawerSig !== nextSig) {
        const focusDesc = captureDrawerFocusDescriptor(refs.drawer);
        const nextDrawer = buildMemberDrawerElement(m, pKey, snap);
        if (refs.drawer) {
          card.removeChild(refs.drawer);
        }
        card.appendChild(nextDrawer);
        refs.drawer = nextDrawer;
        refs.drawerSig = nextSig;
        if (focusDesc) {
          restoreDrawerFocusDescriptor(nextDrawer, focusDesc);
        }
      }
    }
  }

  function renderLeaderboard() {
    const snap = state.snapshot;
    if (!snap || !snap.summary) return;
    pruneAvatarBlobCache(snap.members);

    const pKey = ['today', 'week', 'month', 'allTime'].includes(state.period) ? state.period : 'today';
    const siteP = snap.summary.periods[pKey];
    const kpiTokEl = document.getElementById('kpiTotalTokens');
    kpiTokEl.textContent = state.showExactKpiTokens
      ? formatExactTokens(siteP.totalTokens)
      : formatTokensDisplay(siteP.totalTokens);
    kpiTokEl.title = `${formatExactTokens(siteP.totalTokens)} Tokens`;
    kpiTokEl.classList.add('is-clickable');
    document.getElementById('kpiTotalCost').textContent = formatMicroUsdDisplay(siteP.costMicroUsd);
    document.getElementById('kpiTotalCost').title = `精确微美元估算：${formatMicroUsdDisplay(siteP.costMicroUsd, true)}`;
    document.getElementById('kpiMembers').textContent = `${snap.summary.onlineMembers} / ${snap.summary.memberCount}`;
    document.getElementById('calendarNote').textContent = `${snap.calendarLabel}（${snap.shanghaiToday}）`;

    const updatedTime = snap.snapshotAt ? new Date(snap.snapshotAt).toLocaleTimeString('zh-CN', { hour12: false }) : '--';
    const ownerWarn = snap.ownerStatus === 'degraded' ? ' · 站长源短暂降级' : '';
    document.getElementById('snapshotMeta').textContent = `更新于 ${updatedTime}${ownerWarn}`;

    const listEl = document.getElementById('leaderboardList');
    const sorted = [...snap.members].sort((a, b) => {
      const diff = BigInt(b.periods[pKey].totalTokens || '0') - BigInt(a.periods[pKey].totalTokens || '0');
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return a.nickname.localeCompare(b.nickname);
    });

    if (sorted.length === 0) {
      state.expandedMemberId = null;
      state.selectedChartDayByMember.clear();
      state.trendRangeByMember.clear();
      state.expandedMemberModels.clear();
      const childNodes = listEl.childNodes || listEl.children;
      const firstEl = listEl.firstElementChild !== undefined
        ? listEl.firstElementChild
        : (listEl.children && listEl.children[0]);
      if (!(childNodes && childNodes.length === 1 && firstEl && firstEl.dataset && firstEl.dataset.emptyState === 'no-members')) {
        clearChildren(listEl);
        const empty = el('div', 'zine-card empty-box', '暂无公开上榜成员，点击右上角「申请密钥」加入');
        empty.dataset.emptyState = 'no-members';
        listEl.appendChild(empty);
      }
    } else {
      const targetIds = new Set(sorted.map((m) => m.id));
      if (state.expandedMemberId && !targetIds.has(state.expandedMemberId)) {
        state.expandedMemberId = null;
      }
      for (const k of Array.from(state.selectedChartDayByMember.keys())) {
        if (!targetIds.has(k.split(':')[0])) state.selectedChartDayByMember.delete(k);
      }
      for (const k of Array.from(state.trendRangeByMember.keys())) {
        if (!targetIds.has(k.split(':')[0])) state.trendRangeByMember.delete(k);
      }
      for (const k of Array.from(state.expandedMemberModels)) {
        if (!targetIds.has(k.split(':')[0])) state.expandedMemberModels.delete(k);
      }
      const existingById = new Map();
      for (const child of Array.from(listEl.children)) {
        const cid = child && child.dataset ? child.dataset.memberId : null;
        if (cid && targetIds.has(cid) && memberCardRefs.has(child) && !existingById.has(cid)) {
          existingById.set(cid, child);
        } else {
          listEl.removeChild(child);
        }
      }

      const topTokens = sorted[0].periods[pKey].totalTokens || '0';
      sorted.forEach((m, idx) => {
        let card = existingById.get(m.id);
        let refs = card ? memberCardRefs.get(card) : null;
        if (!card || !refs) {
          const created = createMemberCardShell(m.id);
          card = created.card;
          refs = created.refs;
        }
        patchMemberCardInPlace(card, refs, m, idx, pKey, topTokens, snap);

        if (listEl.children[idx] !== card) {
          const activeEl = (typeof document !== 'undefined') ? document.activeElement : null;
          const focusNodeInCard = (activeEl && typeof card.contains === 'function' && card.contains(activeEl))
            ? activeEl
            : null;
          const refNode = listEl.children[idx] || null;
          if (refNode && typeof listEl.insertBefore === 'function') {
            listEl.insertBefore(card, refNode);
          } else {
            listEl.appendChild(card);
          }
          if (focusNodeInCard && typeof focusNodeInCard.focus === 'function') {
            try { focusNodeInCard.focus({ preventScroll: true }); } catch (_) { focusNodeInCard.focus(); }
          }
        }
      });
    }

    // Section 3: Site-wide model breakdown
    const siteCard = document.getElementById('siteModelsCard');
    const siteSig = `${state.showAllSiteModels ? '1' : '0'}|${siteP.totalTokens || '0'}|${siteP.costMicroUsd || '0'}|${JSON.stringify(siteP.models || [])}`;
    if (siteCard.dataset && siteCard.dataset.siteSig === siteSig) {
      return;
    }
    const hadSiteToggleFocus = (typeof document !== 'undefined' && document.activeElement && document.activeElement.id === 'toggleSiteModelsBtn');
    if (siteCard.dataset) siteCard.dataset.siteSig = siteSig;
    clearChildren(siteCard);
    if (!siteP.models || siteP.models.length === 0) {
      siteCard.appendChild(el('p', 'muted-text', '本周期暂无全站模型统计'));
    } else {
      const siteVendorGroups = aggregateModelsByVendor(siteP.models, siteP.totalTokens, siteP.costMicroUsd);
      if (siteVendorGroups.length > 0) {
        const bigTrack = el('div', 'bar-track bar-track-lg');
        bigTrack.appendChild(buildProportionalBarStack(siteP.models, siteP.totalTokens, siteP.costMicroUsd, 100));
        siteCard.appendChild(bigTrack);
      }

      const visibleSiteModels = state.showAllSiteModels
        ? siteP.models
        : siteP.models.slice(0, SITE_MODELS_COLLAPSED_COUNT);
      visibleSiteModels.forEach((item) => {
        const vendor = resolveAiVendor(item.name);
        const row = el('div', 'model-bar-row');
        row.title = `${formatExactTokens(item.totalTokens)} Tokens · ${formatMicroUsdDisplay(item.costMicroUsd, true)}`;

        const nameEl = el('span', 'model-bar-name');
        nameEl.append(makeVendorDot(vendor.color), el('span', 'truncate-text', item.name));
        row.appendChild(nameEl);

        const track = el('div', 'bar-track');
        const fill = el('div', 'bar-fill');
        fill.style.width = `${bigPercent(item.totalTokens, siteP.totalTokens)}%`;
        fill.style.background = vendor.color;
        track.appendChild(fill);
        row.appendChild(track);

        row.appendChild(el('span', 'model-bar-val', `${formatTokensDisplay(item.totalTokens)} · ${formatMicroUsdDisplay(item.costMicroUsd)}`));
        siteCard.appendChild(row);
      });
      if (siteP.models.length > SITE_MODELS_COLLAPSED_COUNT) {
        const toggleRow = el('div', 'models-toggle-row');
        const toggleBtn = el(
          'button',
          'btn btn-outline btn-compact',
          state.showAllSiteModels
            ? `收起（仅看前 ${SITE_MODELS_COLLAPSED_COUNT}）`
            : `展开全部（共 ${siteP.models.length} 个模型）`
        );
        toggleBtn.type = 'button';
        toggleBtn.id = 'toggleSiteModelsBtn';
        toggleBtn.setAttribute('aria-expanded', state.showAllSiteModels ? 'true' : 'false');
        toggleBtn.addEventListener('click', () => {
          state.showAllSiteModels = !state.showAllSiteModels;
          renderLeaderboard();
        });
        toggleRow.appendChild(toggleBtn);
        siteCard.appendChild(toggleRow);
        if (hadSiteToggleFocus && typeof toggleBtn.focus === 'function') {
          try { toggleBtn.focus({ preventScroll: true }); } catch (_) { toggleBtn.focus(); }
        }
      }
    }
  }

  function setLiveIndicator(status, text) {
    const dot = document.getElementById('liveDot');
    dot.className = `status-dot is-${status}`;
    document.getElementById('liveLabel').textContent = text;
  }

  function syncLiveHashAndEtag(rawHash, explicitEtag = null) {
    if (typeof rawHash === 'string' && rawHash) {
      state.lastLiveHash = rawHash;
      state.lastLeaderboardEtag = explicitEtag || `"${rawHash}"`;
    } else {
      state.lastLiveHash = '';
      state.lastLeaderboardEtag = explicitEtag || '';
    }
  }

  async function fetchLeaderboardInitial() {
    try {
      const headers = {};
      if (state.lastLeaderboardEtag && state.snapshot) {
        headers['If-None-Match'] = state.lastLeaderboardEtag;
      }
      const res = await fetch('/portal/api/leaderboard', {
        cache: 'no-cache',
        headers
      });
      if (res.status === 304) {
        return true;
      }
      if (res.ok) {
        const data = await res.json();
        if (data && data.summary && Array.isArray(data.members)) {
          if (state.snapshot
            && typeof data.visibilityRevision === 'number'
            && typeof state.snapshot.visibilityRevision === 'number') {
            if (data.visibilityRevision < state.snapshot.visibilityRevision) {
              return false;
            }
            if (data.visibilityRevision === state.snapshot.visibilityRevision) {
              const incomingMs = Date.parse(data.snapshotAt || '');
              const currentMs = Date.parse(state.snapshot.snapshotAt || '');
              if (Number.isFinite(incomingMs) && Number.isFinite(currentMs) && incomingMs < currentMs) {
                return false;
              }
            }
          }
          state.snapshot = data;
          const etag = res.headers && typeof res.headers.get === 'function'
            ? (res.headers.get('etag') || '')
            : '';
          syncLiveHashAndEtag(data.liveHash, etag || null);
          if (!document.hidden) {
            renderLeaderboard();
          } else {
            pendingVisibilityRender = true;
          }
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  let isPointerDown = false;
  let pointerSafetyTimer = null;
  let pendingSseRender = false;
  let pendingVisibilityRender = false;

  function clearSseReconnectTimer() {
    if (state.sseReconnectTimer !== null) {
      clearTimeout(state.sseReconnectTimer);
      state.sseReconnectTimer = null;
    }
  }

  function clearHiddenCloseTimer() {
    if (state.hiddenCloseTimer !== null) {
      clearTimeout(state.hiddenCloseTimer);
      state.hiddenCloseTimer = null;
    }
  }

  function closeSseForHidden() {
    clearHiddenCloseTimer();
    clearSseReconnectTimer();
    state.deferredRawSnapshot = null;
    state.deferredRawLive = null;
    if (state.sse) {
      const old = state.sse;
      state.sse = null;
      try { old.close(); } catch (_) {}
    }
  }

  function scheduleHiddenSseClose() {
    if (state.hiddenCloseTimer !== null) return;
    state.hiddenCloseTimer = setTimeout(() => {
      state.hiddenCloseTimer = null;
      if (document.hidden) {
        closeSseForHidden();
      }
    }, HIDDEN_SSE_CLOSE_MS);
  }

  function scheduleSseReconnect(overrideDelayMs) {
    if (state.sseReconnectTimer !== null || document.hidden) return;
    let delay;
    if (overrideDelayMs === undefined) {
      delay = SSE_CLOSED_RETRY_MIN_MS + Math.floor(Math.random() * SSE_CLOSED_RETRY_JITTER_MS);
      state.sseRetryNotBeforeMs = Math.max(state.sseRetryNotBeforeMs || 0, Date.now() + delay);
    } else {
      delay = Math.max(0, overrideDelayMs);
    }
    state.sseReconnectTimer = setTimeout(() => {
      state.sseReconnectTimer = null;
      if (!document.hidden && !state.sse) {
        connectSse();
      }
    }, delay);
  }

  function flushDeferredSseRender() {
    isPointerDown = false;
    if (pointerSafetyTimer) {
      clearTimeout(pointerSafetyTimer);
      pointerSafetyTimer = null;
    }
    if (pendingSseRender && !document.hidden) {
      setTimeout(() => {
        if (!isPointerDown && pendingSseRender && !document.hidden) {
          pendingSseRender = false;
          pendingVisibilityRender = false;
          renderLeaderboard();
        }
      }, 0);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearSseReconnectTimer();
      if (state.sse) {
        scheduleHiddenSseClose();
      }
      return;
    }
    clearHiddenCloseTimer();
    fetchQuotaCarnival();
    let parsedDeferred = false;
    if (state.sse) {
      if (state.deferredRawSnapshot !== null) {
        const rawSnap = state.deferredRawSnapshot;
        state.deferredRawSnapshot = null;
        try {
          const snapData = JSON.parse(rawSnap);
          state.snapshot = snapData;
          syncLiveHashAndEtag(snapData.liveHash);
          parsedDeferred = true;
        } catch (_) {}
      }
      if (state.deferredRawLive !== null) {
        const rawLive = state.deferredRawLive;
        state.deferredRawLive = null;
        try {
          const liveData = JSON.parse(rawLive);
          if (applyLiveSsePatch(liveData)) {
            parsedDeferred = true;
          }
        } catch (_) {}
      }
    } else {
      state.deferredRawSnapshot = null;
      state.deferredRawLive = null;
      if ((state.sseRetryNotBeforeMs || 0) > Date.now()) {
        scheduleSseReconnect(state.sseRetryNotBeforeMs - Date.now());
      } else {
        connectSse();
      }
    }
    if (parsedDeferred) {
      handleIncomingSseSnapshotState();
    } else if ((pendingVisibilityRender || pendingSseRender) && !isPointerDown) {
      pendingVisibilityRender = false;
      pendingSseRender = false;
      renderLeaderboard();
    }
  });

  window.addEventListener('pointerdown', () => {
    isPointerDown = true;
    if (pointerSafetyTimer) clearTimeout(pointerSafetyTimer);
    pointerSafetyTimer = setTimeout(flushDeferredSseRender, 600);
  }, true);
  window.addEventListener('pointerup', flushDeferredSseRender, true);
  window.addEventListener('pointercancel', flushDeferredSseRender, true);

  function replaceLastBucket(series, latestItem, keyField) {
    const arr = Array.isArray(series) ? series.slice() : [];
    if (!latestItem) return arr;
    if (arr.length > 0 && arr[arr.length - 1][keyField] === latestItem[keyField]) {
      arr[arr.length - 1] = latestItem;
    } else {
      arr.push(latestItem);
    }
    return arr;
  }

  function applyLiveSsePatch(liveData) {
    const cur = state.snapshot;
    if (!cur || !Array.isArray(cur.members)
      || cur.visibilityRevision !== liveData.visibilityRevision
      || cur.shanghaiToday !== liveData.shanghaiToday
      || cur.shanghaiWeekStart !== liveData.shanghaiWeekStart
      || cur.shanghaiMonth !== liveData.shanghaiMonth) {
      fetchLeaderboardInitial();
      return false;
    }
    const prevById = new Map(cur.members.map((m) => [m.id, m]));
    const incoming = Array.isArray(liveData.members) ? liveData.members : [];
    const nextMembers = [];
    for (const lm of incoming) {
      const prev = prevById.get(lm.id);
      if (!prev) {
        fetchLeaderboardInitial();
        return false;
      }
      nextMembers.push({
        ...prev,
        ...lm,
        daily30: replaceLastBucket(prev.daily30, lm.latestDaily, 'date'),
        weekly32: replaceLastBucket(prev.weekly32, lm.latestWeekly, 'weekStart'),
        monthly24: replaceLastBucket(prev.monthly24, lm.latestMonthly, 'month')
      });
    }
    syncLiveHashAndEtag(liveData.liveHash);
    state.snapshot = {
      ...cur,
      ...(typeof liveData.liveHash === 'string' ? { liveHash: liveData.liveHash } : {}),
      snapshotAt: liveData.snapshotAt,
      ownerStatus: liveData.ownerStatus,
      summary: liveData.summary,
      members: nextMembers
    };
    return true;
  }

  function handleIncomingSseSnapshotState() {
    if (!state.snapshot) return;
    setLiveIndicator(state.snapshot.ownerStatus === 'degraded' ? 'degraded' : 'online',
      state.snapshot.ownerStatus === 'degraded' ? '实时连接（站长源降级）' : '实时推送已连接');
    if (document.hidden) {
      pendingVisibilityRender = true;
      return;
    }
    if (isPointerDown) {
      pendingSseRender = true;
    } else {
      pendingSseRender = false;
      pendingVisibilityRender = false;
      renderLeaderboard();
    }
  }

  function connectSse() {
    clearSseReconnectTimer();
    if (state.sse) {
      try { state.sse.close(); } catch (_) {}
      state.sse = null;
    }
    const streamUrl = state.lastLiveHash
      ? `/portal/api/leaderboard/stream?since=${encodeURIComponent(state.lastLiveHash)}`
      : '/portal/api/leaderboard/stream';
    const es = new EventSource(streamUrl);
    state.sse = es;
    if (document.hidden) {
      scheduleHiddenSseClose();
    }
    es.addEventListener('open', () => {
      if (state.sse !== es) return;
      clearSseReconnectTimer();
      state.sseRetryNotBeforeMs = 0;
      const degraded = state.snapshot && state.snapshot.ownerStatus === 'degraded';
      setLiveIndicator(degraded ? 'degraded' : 'online',
        degraded ? '实时连接（站长源降级）' : '实时推送已连接');
    });
    es.addEventListener('snapshot', (ev) => {
      if (state.sse !== es) return;
      if (document.hidden) {
        state.deferredRawSnapshot = ev.data;
        state.deferredRawLive = null;
        pendingVisibilityRender = true;
        scheduleHiddenSseClose();
        return;
      }
      try {
        const snapData = JSON.parse(ev.data);
        state.snapshot = snapData;
        syncLiveHashAndEtag(snapData.liveHash);
        handleIncomingSseSnapshotState();
      } catch (_) {}
    });
    es.addEventListener('live', (ev) => {
      if (state.sse !== es) return;
      if (document.hidden) {
        state.deferredRawLive = ev.data;
        pendingVisibilityRender = true;
        scheduleHiddenSseClose();
        return;
      }
      try {
        const liveData = JSON.parse(ev.data);
        if (applyLiveSsePatch(liveData)) {
          handleIncomingSseSnapshotState();
        }
      } catch (_) {}
    });
    es.addEventListener('error', () => {
      if (state.sse !== es) return;
      if (document.hidden) {
        closeSseForHidden();
        return;
      }
      const closedCode = typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2;
      if (es.readyState === closedCode) {
        try { es.close(); } catch (_) {}
        state.sse = null;
        setLiveIndicator('connecting', '连接重连中...');
        scheduleSseReconnect();
        return;
      }
      setLiveIndicator('connecting', '连接重连中...');
    });
  }

  // Modal helpers
  function openModal(id) {
    document.getElementById(id).classList.remove('is-hidden');
  }

  function syncSavedMeAvatarPreview() {
    const prev = document.getElementById('meAvatarPreview');
    if (!prev) return;
    const savedUrl = state.activePreviewUrls.get('meSaved');
    if (savedUrl) {
      prev.src = savedUrl;
      prev.classList.remove('is-hidden');
    } else {
      if (typeof prev.removeAttribute === 'function') prev.removeAttribute('src');
      else prev.src = '';
      prev.classList.add('is-hidden');
    }
  }

  function resetRegAvatarPreview() {
    state.regPendingBlob = null;
    revokePreview('reg');
    const regPrev = document.getElementById('regAvatarPreview');
    if (regPrev) {
      if (typeof regPrev.removeAttribute === 'function') regPrev.removeAttribute('src');
      else regPrev.src = '';
      regPrev.classList.add('is-hidden');
    }
    const regInp = document.getElementById('regAvatarInput');
    if (regInp) regInp.value = '';
    const regBtn = document.getElementById('regUploadAvatarBtn');
    if (regBtn) regBtn.disabled = true;
    const regSt = document.getElementById('regAvatarStatus');
    if (regSt) regSt.classList.add('is-hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('is-hidden');
    if (id === 'registerModal') {
      state.issuedKeyInMemory = null;
      resetRegAvatarPreview();
      document.getElementById('issuedKeyText').textContent = '';
    }
    if (id === 'meModal') {
      state.mePendingBlob = null;
      revokePreview('mePending');
      const inp = document.getElementById('meAvatarInput');
      if (inp) inp.value = '';
      const upBtn = document.getElementById('meUploadAvatarBtn');
      if (upBtn) upBtn.disabled = true;
      syncSavedMeAvatarPreview();
    }
    if (id === 'adminModal') {
      state.ownerPendingBlob = null;
      revokePreview('owner');
      const owInp = document.getElementById('ownerAvatarInput');
      if (owInp) owInp.value = '';
      const owBtn = document.getElementById('ownerUploadAvatarBtn');
      if (owBtn) owBtn.disabled = true;
    }
  }

  function renderPalette(containerId, currentColor, onSelect) {
    const box = document.getElementById(containerId);
    clearChildren(box);
    for (const color of APPROVED_COLORS) {
      const btn = el('button', `color-swatch ${color === currentColor ? 'is-selected' : ''}`);
      btn.type = 'button';
      btn.style.background = color;
      btn.setAttribute('aria-label', `选择颜色 ${color}`);
      btn.addEventListener('click', () => {
        onSelect(color);
        renderPalette(containerId, color, onSelect);
      });
      box.appendChild(btn);
    }
  }

  // Period switching
  for (const tab of document.querySelectorAll('.period-tab[data-period]')) {
    tab.addEventListener('click', () => {
      state.period = tab.dataset.period;
      for (const t of document.querySelectorAll('.period-tab[data-period]')) {
        const active = t.dataset.period === state.period;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      renderLeaderboard();
    });
  }

  // Theme toggle
  const themeBtn = document.getElementById('themeToggleBtn');
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    themeBtn.textContent = theme === 'dark' ? '亮色' : '暗色';
    try { localStorage.setItem('tm_theme', theme); } catch (_) {}
  }
  try {
    const savedTheme = localStorage.getItem('tm_theme');
    if (savedTheme === 'dark') applyTheme('dark');
  } catch (_) {}
  themeBtn.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Close buttons & backdrop click
  for (const btn of document.querySelectorAll('[data-close]')) {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  }

  // --- Modal 1: Register ---
  document.getElementById('openRegisterBtn').addEventListener('click', () => {
    document.getElementById('registerForm').classList.remove('is-hidden');
    document.getElementById('registerSuccess').classList.add('is-hidden');
    document.getElementById('regError').classList.add('is-hidden');
    document.getElementById('regNickname').value = '';
    document.getElementById('regInviteCode').value = '';
    document.getElementById('regFullSync').checked = false;
    updateRegisterNotice();
    openModal('registerModal');
  });

  function updateRegisterNotice() {
    const full = document.getElementById('regFullSync').checked;
    const box = document.getElementById('regNoticeBox');
    if (full) {
      box.textContent = '已开启多设备同步（额外同步额度和项目），可随时在「我的设置」关闭或隐藏。';
    } else {
      box.textContent = '默认仅同步模型与用量并公开上榜，可随时在「我的设置」隐藏。';
    }
  }
  document.getElementById('regFullSync').addEventListener('change', updateRegisterNotice);

  document.getElementById('registerForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById('regError');
    errEl.classList.add('is-hidden');
    const nickname = document.getElementById('regNickname').value.trim();
    const inviteCode = document.getElementById('regInviteCode').value.trim();
    const enableFullSync = document.getElementById('regFullSync').checked;

    try {
      const res = await fetch('/portal/api/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname, inviteCode, enableFullSync })
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = `领取失败：${data.error || res.status}`;
        errEl.classList.remove('is-hidden');
        return;
      }
      state.issuedKeyInMemory = data.key;
      resetRegAvatarPreview();
      document.getElementById('issuedKeyText').textContent = data.key;
      document.getElementById('registerForm').classList.add('is-hidden');
      document.getElementById('registerSuccess').classList.remove('is-hidden');
    } catch (_) {
      errEl.textContent = '网络请求失败，请重试';
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('copyIssuedKeyBtn').addEventListener('click', async () => {
    if (!state.issuedKeyInMemory) return;
    try {
      await navigator.clipboard.writeText(state.issuedKeyInMemory);
      document.getElementById('copyIssuedKeyBtn').textContent = '已复制';
      setTimeout(() => { document.getElementById('copyIssuedKeyBtn').textContent = '复制密钥'; }, 2000);
    } catch (_) {}
  });

  document.getElementById('regAvatarInput').addEventListener('change', async (ev) => {
    const statusEl = document.getElementById('regAvatarStatus');
    statusEl.classList.add('is-hidden');
    try {
      state.regPendingBlob = await cropImageFileTo160Png(ev.target.files[0], document.getElementById('regAvatarPreview'), 'reg');
      document.getElementById('regUploadAvatarBtn').disabled = false;
    } catch (err) {
      state.regPendingBlob = null;
      revokePreview('reg');
      const regPrev = document.getElementById('regAvatarPreview');
      if (regPrev) {
        if (typeof regPrev.removeAttribute === 'function') regPrev.removeAttribute('src');
        else regPrev.src = '';
        regPrev.classList.add('is-hidden');
      }
      document.getElementById('regUploadAvatarBtn').disabled = true;
      statusEl.textContent = err.message;
      statusEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('regUploadAvatarBtn').addEventListener('click', async () => {
    const statusEl = document.getElementById('regAvatarStatus');
    if (!state.issuedKeyInMemory || !state.regPendingBlob) return;
    try {
      const res = await fetch('/portal/api/me/avatar', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${state.issuedKeyInMemory}`,
          'content-type': 'image/png'
        },
        body: state.regPendingBlob
      });
      const data = await res.json();
      statusEl.textContent = res.ok ? '头像上传成功，已同步至排行榜' : `上传失败：${data.error || res.status}`;
      statusEl.classList.remove('is-hidden');
    } catch (_) {
      statusEl.textContent = '头像上传网络异常';
      statusEl.classList.remove('is-hidden');
    }
  });

  // --- Modal 2: My Settings ---
  document.getElementById('openMeBtn').addEventListener('click', () => {
    document.getElementById('meAuthError').classList.add('is-hidden');
    document.getElementById('meSaveError').classList.add('is-hidden');
    document.getElementById('meSaveOk').classList.add('is-hidden');
    document.getElementById('meAvatarMsg').classList.add('is-hidden');
    document.getElementById('meRotatedKeyBox').classList.add('is-hidden');
    if (!state.meKeyInMemory) {
      document.getElementById('meAuthForm').classList.remove('is-hidden');
      document.getElementById('mePanel').classList.add('is-hidden');
    }
    openModal('meModal');
  });

  async function loadMeSettings(key) {
    const seq = ++state.meLoadSeq;
    const res = await fetch('/portal/api/me', {
      headers: { authorization: `Bearer ${key}` },
      cache: 'no-store'
    });
    const data = await res.json();
    if (seq !== state.meLoadSeq) return;
    if (!res.ok) throw new Error(data.error || '密钥无效');
    state.meKeyInMemory = key;
    state.meUser = data.user;
    state.meSelectedColor = data.user.avatarColor;
    document.getElementById('meNicknameInput').value = data.user.nickname;
    document.getElementById('meShowCheck').checked = data.user.showOnLeaderboard;
    document.getElementById('meFullSyncCheck').checked = data.user.syncMode === 'full';
    document.getElementById('meUpgradeWarning').classList.add('is-hidden');
    renderPalette('meColorPalette', state.meSelectedColor, (c) => { state.meSelectedColor = c; });
    state.mePendingBlob = null;
    revokePreview('mePending');
    document.getElementById('meAvatarInput').value = '';
    document.getElementById('meUploadAvatarBtn').disabled = true;
    revokePreview('meSaved');
    if (data.user.avatarId) {
      const avRes = await fetch('/portal/api/me/avatar', { headers: { authorization: `Bearer ${key}` }, cache: 'no-store' });
      if (seq !== state.meLoadSeq) return;
      if (avRes.ok) {
        const blob = await avRes.blob();
        if (seq !== state.meLoadSeq) return;
        const url = URL.createObjectURL(blob);
        revokePreview('meSaved');
        state.activePreviewUrls.set('meSaved', url);
      }
    }
    syncSavedMeAvatarPreview();
    document.getElementById('meAuthForm').classList.add('is-hidden');
    document.getElementById('mePanel').classList.remove('is-hidden');
  }

  document.getElementById('meAuthForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById('meAuthError');
    errEl.classList.add('is-hidden');
    const key = document.getElementById('meKeyInput').value.trim();
    try {
      await loadMeSettings(key);
    } catch (err) {
      errEl.textContent = `验证失败：${err.message}`;
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('meFullSyncCheck').addEventListener('change', (ev) => {
    const upgrading = state.meUser && state.meUser.syncMode === 'minimal' && ev.target.checked;
    document.getElementById('meUpgradeWarning').classList.toggle('is-hidden', !upgrading);
  });

  document.getElementById('meProfileForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!state.meKeyInMemory) return;
    const errEl = document.getElementById('meSaveError');
    const okEl = document.getElementById('meSaveOk');
    errEl.classList.add('is-hidden');
    okEl.classList.add('is-hidden');

    const payload = {
      nickname: document.getElementById('meNicknameInput').value.trim(),
      avatarColor: state.meSelectedColor,
      showOnLeaderboard: document.getElementById('meShowCheck').checked,
      enableFullSync: document.getElementById('meFullSyncCheck').checked
    };
    if (payload.enableFullSync) {
      payload.consentNoticeVersion = CONSENT_NOTICE_VERSION;
    }

    try {
      const res = await fetch('/portal/api/me', {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${state.meKeyInMemory}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = `保存失败：${data.error || res.status}`;
        errEl.classList.remove('is-hidden');
        return;
      }
      state.meUser = data.user;
      document.getElementById('meUpgradeWarning').classList.add('is-hidden');
      okEl.textContent = '设置已保存并立即生效';
      okEl.classList.remove('is-hidden');
    } catch (_) {
      errEl.textContent = '网络请求失败';
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('meAvatarInput').addEventListener('change', async (ev) => {
    const msg = document.getElementById('meAvatarMsg');
    msg.classList.add('is-hidden');
    try {
      state.mePendingBlob = await cropImageFileTo160Png(ev.target.files[0], document.getElementById('meAvatarPreview'), 'mePending');
      document.getElementById('meUploadAvatarBtn').disabled = false;
    } catch (err) {
      state.mePendingBlob = null;
      revokePreview('mePending');
      document.getElementById('meUploadAvatarBtn').disabled = true;
      syncSavedMeAvatarPreview();
      msg.textContent = err.message;
      msg.classList.remove('is-hidden');
    }
  });

  document.getElementById('meUploadAvatarBtn').addEventListener('click', async () => {
    const msg = document.getElementById('meAvatarMsg');
    if (!state.meKeyInMemory || !state.mePendingBlob) return;
    try {
      const res = await fetch('/portal/api/me/avatar', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${state.meKeyInMemory}`,
          'content-type': 'image/png'
        },
        body: state.mePendingBlob
      });
      const data = await res.json();
      if (res.ok) {
        const pendingUrl = state.activePreviewUrls.get('mePending');
        if (pendingUrl) {
          revokePreview('meSaved');
          state.activePreviewUrls.set('meSaved', pendingUrl);
          state.activePreviewUrls.delete('mePending');
        }
        state.mePendingBlob = null;
        document.getElementById('meAvatarInput').value = '';
        document.getElementById('meUploadAvatarBtn').disabled = true;
        syncSavedMeAvatarPreview();
        msg.textContent = '头像已更新';
      } else {
        msg.textContent = `上传失败：${data.error || res.status}`;
      }
    } catch (_) {
      msg.textContent = '头像上传网络异常，请重试';
    }
    msg.classList.remove('is-hidden');
  });

  document.getElementById('meDeleteAvatarBtn').addEventListener('click', async () => {
    if (!state.meKeyInMemory) return;
    const msg = document.getElementById('meAvatarMsg');
    try {
      const res = await fetch('/portal/api/me/avatar', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${state.meKeyInMemory}` }
      });
      if (res.ok) {
        state.mePendingBlob = null;
        revokePreview('mePending');
        revokePreview('meSaved');
        document.getElementById('meAvatarInput').value = '';
        document.getElementById('meUploadAvatarBtn').disabled = true;
        syncSavedMeAvatarPreview();
        msg.textContent = '已恢复默认色块头像';
      } else {
        msg.textContent = `恢复默认失败（${res.status}）`;
      }
    } catch (_) {
      msg.textContent = '网络请求失败，请重试';
    }
    msg.classList.remove('is-hidden');
  });

  document.getElementById('meRotateKeyBtn').addEventListener('click', async () => {
    if (!state.meKeyInMemory) return;
    const errEl = document.getElementById('meSaveError');
    errEl.classList.add('is-hidden');
    try {
      const res = await fetch('/portal/api/me/rotate-key', {
        method: 'POST',
        headers: { authorization: `Bearer ${state.meKeyInMemory}` }
      });
      const data = await res.json();
      if (res.ok) {
        state.meKeyInMemory = data.key;
        document.getElementById('meRotatedKeyText').textContent = data.key;
        document.getElementById('meRotatedKeyBox').classList.remove('is-hidden');
      } else {
        errEl.textContent = `轮换失败：${data.error || res.status}`;
        errEl.classList.remove('is-hidden');
      }
    } catch (_) {
      errEl.textContent = '网络请求失败，请重试';
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('meCopyRotatedKeyBtn').addEventListener('click', async () => {
    if (!state.meKeyInMemory) return;
    try { await navigator.clipboard.writeText(state.meKeyInMemory); } catch (_) {}
  });

  // --- Modal 3: Admin Console ---
  async function checkAdminSession() {
    try {
      const res = await fetch('/portal/api/admin/me', { cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json();
      state.adminCsrf = data.csrfToken;
      document.getElementById('adminLoginForm').classList.add('is-hidden');
      document.getElementById('adminPanel').classList.remove('is-hidden');
      document.getElementById('adminLogoutBtn').classList.remove('is-hidden');
      populateOwnerForm(data.owner);
      await Promise.all([loadAdminInvites(), loadAdminUsers(), loadAdminMetrics()]);
      return true;
    } catch (_) {
      return false;
    }
  }

  function populateOwnerForm(owner) {
    if (!owner) return;
    state.ownerSelectedColor = owner.avatarColor;
    document.getElementById('ownerNicknameInput').value = owner.nickname;
    document.getElementById('ownerShowCheck').checked = owner.showOnLeaderboard;
    renderPalette('ownerColorPalette', state.ownerSelectedColor, (c) => { state.ownerSelectedColor = c; });
  }

  document.getElementById('openAdminBtn').addEventListener('click', async () => {
    document.getElementById('adminLoginError').classList.add('is-hidden');
    openModal('adminModal');
    const ok = await checkAdminSession();
    if (!ok) {
      document.getElementById('adminLoginForm').classList.remove('is-hidden');
      document.getElementById('adminPanel').classList.add('is-hidden');
      document.getElementById('adminLogoutBtn').classList.add('is-hidden');
    }
  });

  document.getElementById('adminLoginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById('adminLoginError');
    errEl.classList.add('is-hidden');
    const password = document.getElementById('adminPasswordInput').value;
    try {
      const res = await fetch('/portal/api/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = `登录失败：${data.error || res.status}`;
        errEl.classList.remove('is-hidden');
        return;
      }
      document.getElementById('adminPasswordInput').value = '';
      state.adminCsrf = data.csrfToken;
      await checkAdminSession();
    } catch (_) {
      errEl.textContent = '网络请求失败，请重试';
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
    if (!state.adminCsrf) return;
    try {
      await fetch('/portal/api/admin/logout', {
        method: 'POST',
        headers: { 'x-csrf-token': state.adminCsrf }
      });
    } catch (_) {}
    state.adminCsrf = null;
    document.getElementById('adminLoginForm').classList.remove('is-hidden');
    document.getElementById('adminPanel').classList.add('is-hidden');
    document.getElementById('adminLogoutBtn').classList.add('is-hidden');
  });

  for (const tab of document.querySelectorAll('[data-admin-tab]')) {
    tab.addEventListener('click', () => {
      const target = tab.dataset.adminTab;
      for (const t of document.querySelectorAll('[data-admin-tab]')) {
        t.classList.toggle('is-active', t.dataset.adminTab === target);
      }
      document.getElementById('adminTabInvites').classList.toggle('is-hidden', target !== 'invites');
      document.getElementById('adminTabUsers').classList.toggle('is-hidden', target !== 'users');
      document.getElementById('adminTabOwner').classList.toggle('is-hidden', target !== 'owner');
      document.getElementById('adminTabMetrics').classList.toggle('is-hidden', target !== 'metrics');
      if (target === 'metrics') loadAdminMetrics();
    });
  }

  async function adminJsonFetch(url, method, body) {
    const headers = { 'x-csrf-token': state.adminCsrf || '' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { res, data: await res.json() };
  }

  async function loadAdminInvites() {
    const res = await fetch('/portal/api/admin/invites', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const list = document.getElementById('invitesList');
    clearChildren(list);
    for (const inv of data.invites || []) {
      const item = el('div', 'admin-item');
      const info = el('div', 'admin-item-info');
      const typeTag = inv.maxUses === 0 ? ' [公共邀请码]' : '';
      const prefixLabel = inv.codePrefix.length >= 12 ? `${inv.codePrefix}...` : inv.codePrefix;
      info.appendChild(el('strong', '', `${prefixLabel}${typeTag} · ${inv.note || '无备注'}`));
      info.appendChild(el('span', '', `已用 ${inv.usedCount} / ${inv.maxUses === 0 ? '不限次数' : inv.maxUses} · ${inv.active ? '启用中' : '已停用'}`));
      const actions = el('div', 'admin-item-actions');
      const toggleBtn = el('button', 'btn btn-outline', inv.active ? '停用' : '启用');
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', async () => {
        await adminJsonFetch(`/portal/api/admin/invites/${inv.inviteId}`, 'PATCH', { active: !inv.active });
        loadAdminInvites();
      });
      const delBtn = el('button', 'btn btn-red', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await adminJsonFetch(`/portal/api/admin/invites/${inv.inviteId}`, 'DELETE');
        loadAdminInvites();
      });
      actions.append(toggleBtn, delBtn);
      item.append(info, actions);
      list.appendChild(item);
    }
  }

  const invUnlimitedEl = document.getElementById('invUnlimitedCheck');
  const invMaxUsesEl = document.getElementById('invMaxUsesInput');
  if (invUnlimitedEl && invMaxUsesEl) {
    invUnlimitedEl.addEventListener('change', () => {
      invMaxUsesEl.disabled = invUnlimitedEl.checked;
    });
  }

  document.getElementById('createInviteForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = document.getElementById('invCreateError');
    errEl.classList.add('is-hidden');
    const customCode = document.getElementById('invCustomCodeInput').value.trim();
    const note = document.getElementById('invNoteInput').value.trim();
    const unlimited = document.getElementById('invUnlimitedCheck').checked;
    const maxUses = unlimited ? 0 : Number(document.getElementById('invMaxUsesInput').value);
    const payload = { note, maxUses };
    if (customCode) payload.customCode = customCode;
    const { res, data } = await adminJsonFetch('/portal/api/admin/invites', 'POST', payload);
    if (res.ok) {
      document.getElementById('invCustomCodeInput').value = '';
      document.getElementById('invNoteInput').value = '';
      document.getElementById('newInviteText').textContent = data.invite.code;
      document.getElementById('newInviteBox').classList.remove('is-hidden');
      loadAdminInvites();
    } else {
      const errMap = {
        invite_code_exists: '该邀请码已存在，请换一个或删除旧的',
        invalid_invite_code: '邀请码需为 4-128 个有效字符'
      };
      errEl.textContent = errMap[data.error] || `创建失败：${data.error || res.status}`;
      errEl.classList.remove('is-hidden');
    }
  });

  document.getElementById('copyNewInviteBtn').addEventListener('click', async () => {
    const txt = document.getElementById('newInviteText').textContent;
    if (txt) try { await navigator.clipboard.writeText(txt); } catch (_) {}
  });

  async function loadAdminUsers() {
    const res = await fetch('/portal/api/admin/users', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const list = document.getElementById('adminUsersList');
    clearChildren(list);
    if (!data.users || data.users.length === 0) {
      list.appendChild(el('p', 'muted-text', '暂无已注册成员'));
      return;
    }
    for (const u of data.users) {
      const item = el('div', 'admin-item');
      const info = el('div', 'admin-item-info');
      info.appendChild(el('strong', '', `${u.nickname}（${u.keyPrefix}...）`));
      info.appendChild(el('span', '', `状态：${u.status} · 榜：${u.showOnLeaderboard ? '公开' : '隐藏'} · 模式：${u.syncMode}`));
      const actions = el('div', 'admin-item-actions');

      const visBtn = el('button', 'btn btn-outline', u.showOnLeaderboard ? '隐藏' : '公开');
      visBtn.type = 'button';
      visBtn.addEventListener('click', async () => {
        await adminJsonFetch(`/portal/api/admin/users/${u.userId}`, 'PATCH', { showOnLeaderboard: !u.showOnLeaderboard });
        loadAdminUsers();
      });
      actions.appendChild(visBtn);

      if (u.syncMode === 'full') {
        const dgBtn = el('button', 'btn btn-yellow', '降级极简');
        dgBtn.type = 'button';
        dgBtn.addEventListener('click', async () => {
          await adminJsonFetch(`/portal/api/admin/users/${u.userId}`, 'PATCH', { enableFullSync: false });
          loadAdminUsers();
        });
        actions.appendChild(dgBtn);
      }

      if (u.avatarId) {
        const avBtn = el('button', 'btn btn-outline', '清头像');
        avBtn.type = 'button';
        avBtn.addEventListener('click', async () => {
          await adminJsonFetch(`/portal/api/admin/users/${u.userId}/avatar`, 'DELETE');
          loadAdminUsers();
        });
        actions.appendChild(avBtn);
      }

      const disBtn = el('button', 'btn btn-outline', u.status === 'active' ? '禁用' : '恢复');
      disBtn.type = 'button';
      disBtn.addEventListener('click', async () => {
        await adminJsonFetch(`/portal/api/admin/users/${u.userId}`, 'PATCH', { status: u.status === 'active' ? 'disabled' : 'active' });
        loadAdminUsers();
      });
      actions.appendChild(disBtn);

      const delBtn = el('button', 'btn btn-red', '彻底删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await adminJsonFetch(`/portal/api/admin/users/${u.userId}`, 'DELETE');
        loadAdminUsers();
      });
      actions.appendChild(delBtn);

      item.append(info, actions);
      list.appendChild(item);
    }
  }

  document.getElementById('adminOwnerForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById('ownerSaveMsg');
    msg.classList.add('is-hidden');
    const { res, data } = await adminJsonFetch('/portal/api/admin/owner', 'PATCH', {
      nickname: document.getElementById('ownerNicknameInput').value.trim(),
      avatarColor: state.ownerSelectedColor,
      showOnLeaderboard: document.getElementById('ownerShowCheck').checked
    });
    msg.textContent = res.ok ? '站长档案已更新' : `失败：${data.error || res.status}`;
    msg.classList.remove('is-hidden');
  });

  document.getElementById('ownerAvatarInput').addEventListener('change', async (ev) => {
    const msg = document.getElementById('ownerAvatarMsg');
    msg.classList.add('is-hidden');
    try {
      state.ownerPendingBlob = await cropImageFileTo160Png(ev.target.files[0], null, 'owner');
      document.getElementById('ownerUploadAvatarBtn').disabled = false;
    } catch (err) {
      state.ownerPendingBlob = null;
      document.getElementById('ownerUploadAvatarBtn').disabled = true;
      msg.textContent = err.message;
      msg.classList.remove('is-hidden');
    }
  });

  document.getElementById('ownerUploadAvatarBtn').addEventListener('click', async () => {
    if (!state.ownerPendingBlob || !state.adminCsrf) return;
    const msg = document.getElementById('ownerAvatarMsg');
    try {
      const res = await fetch('/portal/api/admin/owner/avatar', {
        method: 'PUT',
        headers: {
          'x-csrf-token': state.adminCsrf,
          'content-type': 'image/png'
        },
        body: state.ownerPendingBlob
      });
      const data = await res.json();
      msg.textContent = res.ok ? '站长头像已更新' : `失败：${data.error || res.status}`;
    } catch (_) {
      msg.textContent = '头像上传网络异常，请重试';
    }
    msg.classList.remove('is-hidden');
  });

  document.getElementById('ownerDeleteAvatarBtn').addEventListener('click', async () => {
    if (!state.adminCsrf) return;
    const msg = document.getElementById('ownerAvatarMsg');
    const { res } = await adminJsonFetch('/portal/api/admin/owner/avatar', 'DELETE');
    if (res.ok) {
      msg.textContent = '站长头像已清除';
      msg.classList.remove('is-hidden');
    }
  });

  async function loadAdminMetrics() {
    const res = await fetch('/portal/api/admin/metrics', { cache: 'no-store' });
    if (!res.ok) return;
    const m = await res.json();
    const box = document.getElementById('adminMetricsBox');
    clearChildren(box);
    const items = [
      ['进程 RSS 内存', `${(m.rssBytes / 1024 / 1024).toFixed(1)} MiB`],
      ['事件循环 p99 延迟', `${m.eventLoopLagP99Ms} ms`],
      ['全量活跃租户 Hub', `${m.fullTenants.runningHubs} / ${m.fullTenants.maxActiveHubs}`],
      ['公开 SSE 连接', `${m.snapshot.publicSseCount} / ${m.snapshot.maxPublicSse}`],
      ['私密 SSE 连接', `${m.fullTenants.activePrivateSse}`],
      ['最近刷盘成功 / 失败', `${m.fullTenants.flushSuccessCount} / ${m.fullTenants.flushFailureCount}`],
      ['策略备份修订号', `r${m.policyBackupRev}`],
      ['运行时长', `${m.uptimeSec} 秒`]
    ];
    for (const [label, val] of items) {
      const tile = el('div', 'metric-tile');
      tile.appendChild(el('p', 'metric-tile-label', label));
      tile.appendChild(el('p', 'metric-tile-val', val));
      box.appendChild(tile);
    }
  }

  // Boot: derive server origin & optional apex main-site link dynamically
  const kpiTokNode = document.getElementById('kpiTotalTokens');
  if (kpiTokNode) {
    kpiTokNode.addEventListener('click', () => {
      state.showExactKpiTokens = !state.showExactKpiTokens;
      renderLeaderboard();
    });
  }
  const guideOriginEl = document.getElementById('guideServerOrigin');
  if (guideOriginEl) {
    guideOriginEl.textContent = window.location.origin;
  }
  const homeLinkEl = document.getElementById('homeSiteLink');
  if (homeLinkEl && window.location.hostname.startsWith('token.')) {
    const parts = window.location.hostname.split('.');
    if (parts.length >= 3) {
      homeLinkEl.href = `${window.location.protocol}//${window.location.hostname.slice(6)}`;
      homeLinkEl.classList.remove('is-hidden');
    }
  }
  function syncQuotaIntelVisibility() {
    const section = document.getElementById('quotaIntelSection');
    const toggleBtn = document.getElementById('quotaIntelToggleBtn');
    const hasData = Boolean(state.quotaIntel);
    const expanded = Boolean(hasData && state.showQuotaIntel);

    if (section) {
      section.classList.toggle('is-hidden', !expanded);
    }
    if (toggleBtn) {
      toggleBtn.classList.toggle('is-hidden', !hasData);
      toggleBtn.classList.toggle('is-active', expanded);
      toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggleBtn.textContent = expanded ? '额度资讯 ▴' : '额度资讯 ▾';
    }
  }

  function renderQuotaIntel(intel) {
    const section = document.getElementById('quotaIntelSection');
    const cardRoot = document.getElementById('quotaIntelCard');
    if (!section || !cardRoot) return;

    const alerts = intel && Array.isArray(intel.alerts) ? intel.alerts : [];
    const cards = intel && Array.isArray(intel.cards) ? intel.cards : [];
    if (alerts.length === 0 && cards.length === 0) {
      clearChildren(cardRoot);
      state.quotaIntel = null;
      syncQuotaIntelVisibility();
      return;
    }

    clearChildren(cardRoot);

    if (alerts.length > 0) {
      const block = el('div', 'qs-block');
      block.appendChild(el('h2', 'qs-heading', '近期额度调整'));

      const scrollWrap = el('div', 'qs-alert-scroll');
      scrollWrap.setAttribute('role', 'region');
      scrollWrap.setAttribute('aria-label', '近期额度调整一览');
      scrollWrap.tabIndex = 0;

      const list = el('ul', 'qs-alerts');
      for (const row of alerts) {
        const li = el('li', 'qs-alert');
        li.dataset.direction = row.direction === 'up' ? 'up' : 'down';
        li.dataset.platform = row.platform || 'other';

        const badge = el('span', 'qs-badge', row.badge || '');
        const modelEl = el('strong', 'qs-alert-model', row.model || '');
        const tierEl = el('span', row.tier ? 'qs-tier' : 'qs-tier is-empty', row.tier || '');
        const dateEl = el('time', 'qs-date', row.date || '');

        if (row.before && row.after) {
          const beforeEl = el('span', 'qs-before', row.before);
          const arrowEl = el('span', 'qs-arrow', '→');
          arrowEl.setAttribute('aria-label', '调整为');
          const afterEl = el('strong', 'qs-after', row.after);
          li.append(badge, modelEl, tierEl, beforeEl, arrowEl, afterEl, dateEl);
        } else {
          const afterSpan = el('strong', 'qs-after qs-after-span', row.after || row.detail || '');
          li.append(badge, modelEl, tierEl, afterSpan, dateEl);
        }
        list.appendChild(li);
      }

      scrollWrap.appendChild(list);
      block.appendChild(scrollWrap);
      cardRoot.appendChild(block);
    }

    if (cards.length > 0) {
      const block = el('div', 'qs-block');
      block.appendChild(el('h2', 'qs-heading', '同池耐烧对比'));

      const grid = el('div', 'qs-cards');
      for (const c of cards) {
        const card = el('article', 'qs-platform-card');
        card.dataset.vendor = c.vendor || 'other';

        const head = el('header', 'qs-platform-heading');
        head.appendChild(el('h3', 'qs-platform', c.platform || ''));
        if (c.refPlan) head.appendChild(el('span', 'qs-plan', c.refPlan));
        card.appendChild(head);

        const barsList = el('ul', 'qs-bars');
        for (const bar of (Array.isArray(c.bars) ? c.bars : [])) {
          const item = el('li', 'qs-bar');
          item.dataset.tone = bar.tone || 'mid';

          const mEl = el('span', 'qs-model', bar.model || '');
          const track = el('span', 'qs-track');
          track.setAttribute('role', 'img');
          track.setAttribute('aria-label', `相对条形长度 ${bar.widthPct}%`);
          const fill = el('span', 'qs-fill');
          fill.style.width = `${bar.widthPct}%`;
          track.appendChild(fill);

          const mult = el('strong', 'qs-multiplier', bar.multiplier || '');
          item.append(mEl, track, mult);
          barsList.appendChild(item);
        }
        card.appendChild(barsList);

        if (c.note) {
          const parts = String(c.note).split(/\s*(?:·|，|,|;|；)\s*/).filter(Boolean);
          if (parts.length === 2) {
            const noteEl = el('p', 'qs-note qs-note-pair');
            noteEl.appendChild(el('span', 'qs-note-cell', parts[0]));
            noteEl.appendChild(el('span', 'qs-note-cell', parts[1]));
            card.appendChild(noteEl);
          } else {
            card.appendChild(el('p', 'qs-note', c.note));
          }
        }

        grid.appendChild(card);
      }

      block.appendChild(grid);
      cardRoot.appendChild(block);
    }

    state.quotaIntel = intel;
    syncQuotaIntelVisibility();
  }

  const quotaToggleBtn = document.getElementById('quotaIntelToggleBtn');
  if (quotaToggleBtn) {
    quotaToggleBtn.addEventListener('click', () => {
      if (!state.quotaIntel) return;
      state.showQuotaIntel = !state.showQuotaIntel;
      syncQuotaIntelVisibility();
    });
  }

  async function fetchQuotaIntel() {
    try {
      const res = await fetch('/portal/api/quota-intel', { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.json();
      if (body && body.available && body.data) {
        renderQuotaIntel(body.data);
      }
    } catch (_) {
      // Keep previously rendered intel intact if network blips
    }
  }

  function formatCarnivalPercent(rawPct) {
    const pct = Math.min(100, Math.max(0, Number(rawPct) || 0));
    const rounded = Math.round(pct * 10) / 10;
    return {
      pct,
      rounded,
      text: Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
    };
  }

  function estimateSingleWeeklyQuotaBigInt(usedTokensStr, rawPct) {
    let used;
    try { used = BigInt(usedTokensStr || '0'); } catch (_) { return null; }
    const pct = Number(rawPct);
    if (used <= 0n || !Number.isFinite(pct) || pct <= 0) return null;
    const clampedPct = Math.min(100, pct);
    const pctTenths = BigInt(Math.max(1, Math.round(clampedPct * 10)));
    return (used * 1000n + pctTenths / 2n) / pctTenths;
  }

  function estimateCarnivalWeeklyTokensStr(data) {
    if (!data || typeof data !== 'object') return null;
    const items = Array.isArray(data.items) ? data.items : [];
    if (items.length > 1) {
      let sum = 0n;
      for (const item of items) {
        const est = estimateSingleWeeklyQuotaBigInt(item && item.usedTokens, item && item.weeklyUsedPercent);
        if (est === null) {
          const fallback = estimateSingleWeeklyQuotaBigInt(data.usedTokens, data.weeklyUsedPercent);
          return fallback ? fallback.toString() : null;
        }
        sum += est;
      }
      return sum > 0n ? sum.toString() : null;
    }
    const single = estimateSingleWeeklyQuotaBigInt(data.usedTokens, data.weeklyUsedPercent);
    return single ? single.toString() : null;
  }

  function formatCarnivalTokens(value) {
    const tokens = BigInt(value || '0');
    if (tokens >= 1_000_000n) return formatTokensDisplay(tokens);
    if (tokens > 0n && tokens < 10_000n) return '<0.01M';
    return `0.${String(tokens / 10_000n).padStart(2, '0')}M`;
  }

  function renderCarnivalTokensContent(tokensBtn, data) {
    if (!tokensBtn || !data) return;
    const fmt = state.showExactCarnivalTokens ? formatExactTokens : formatCarnivalTokens;
    const formattedUsed = fmt(data.usedTokens);
    const estStr = estimateCarnivalWeeklyTokensStr(data);
    clearChildren(tokensBtn);
    tokensBtn.appendChild(el('span', 'carnival-tokens-used', `已用 ${formattedUsed}`));
    if (estStr) {
      tokensBtn.appendChild(el('span', 'carnival-tokens-est', ` / 预估 ~${fmt(estStr)}`));
    }
    tokensBtn.appendChild(el('span', 'carnival-tokens-unit', ' Tokens'));
  }

  function buildCarnivalBarRow(labelText, rawPct, itemTokensStr, isMulti) {
    const { pct, rounded, text } = formatCarnivalPercent(rawPct);
    const row = el('div', isMulti ? 'carnival-bar-row is-multi' : 'carnival-bar-row');
    row.appendChild(el('span', 'carnival-bar-label', labelText));

    const track = el('div', 'bar-track bar-track-lg carnival-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', isMulti ? `${labelText}周额度进度` : '周额度进度');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(rounded));

    const fill = el('span', 'carnival-fill');
    const visualPct = pct <= 0 ? 0 : Math.max(1.8, pct);
    fill.style.width = `${visualPct}%`;
    fill.dataset.tone = pct >= 85 ? 'hot' : (pct >= 60 ? 'warn' : 'cool');
    if (pct <= 0) fill.dataset.zero = 'true';
    track.appendChild(fill);
    row.appendChild(track);

    if (isMulti && typeof itemTokensStr === 'string') {
      const itemTok = el('span', 'carnival-item-tokens', state.showExactCarnivalTokens ? formatExactTokens(itemTokensStr) : formatCarnivalTokens(itemTokensStr));
      itemTok.dataset.rawTokens = itemTokensStr;
      row.appendChild(itemTok);
    }

    row.appendChild(el('strong', 'carnival-pct', `${text}%`));
    return row;
  }

  const CARNIVAL_MY_LIKES_KEY = 'token-rank:carnival-like:my';

  function readStoredMyLikes() {
    try {
      const raw = localStorage.getItem(CARNIVAL_MY_LIKES_KEY);
      if (!raw) return 0;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return 0;
      return Math.trunc(n);
    } catch (_) {
      return 0;
    }
  }

  function writeStoredMyLikes(count) {
    try {
      localStorage.setItem(CARNIVAL_MY_LIKES_KEY, String(Math.max(0, Math.trunc(count))));
    } catch (_) {
      // Private browsing or quota errors fall back cleanly to in-memory state
    }
  }

  function makeLikeUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().toLowerCase();
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function buildCarnivalThumbSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'carnival-like-icon');
    svg.setAttribute('aria-hidden', 'true');

    const cuff = document.createElementNS(ns, 'path');
    cuff.setAttribute('d', 'M7 10v12');
    const hand = document.createElementNS(ns, 'path');
    hand.setAttribute('d', 'M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z');
    svg.append(cuff, hand);
    return svg;
  }

  function formatCarnivalGlobalCount() {
    if (state.carnivalGlobalPrimed) {
      return formatBigIntWithCommas(BigInt(Math.max(0, state.carnivalGlobalLikes + state.carnivalPendingLikes)));
    }
    if (state.carnivalPendingLikes > 0) {
      return formatBigIntWithCommas(BigInt(Math.max(0, state.carnivalMyLikes)));
    }
    return '—';
  }

  function syncCarnivalLikeUi() {
    const btn = document.querySelector('#quotaCarnivalCard .carnival-like-btn');
    if (!btn) return;
    const isLiked = state.carnivalMyLikes > 0;
    btn.classList.toggle('is-liked', isLiked);
    btn.setAttribute('aria-pressed', isLiked ? 'true' : 'false');
    const myEl = btn.querySelector('.carnival-like-my');
    if (myEl) {
      myEl.textContent = formatBigIntWithCommas(BigInt(Math.max(0, state.carnivalMyLikes)));
    }
    const globalEl = btn.querySelector('.carnival-like-global');
    if (globalEl) {
      globalEl.textContent = formatCarnivalGlobalCount();
    }
  }

  async function handleCarnivalLikeClick(btn) {
    state.carnivalMyLikes = Math.max(state.carnivalMyLikes, readStoredMyLikes()) + 1;
    writeStoredMyLikes(state.carnivalMyLikes);
    state.carnivalPendingLikes += 1;
    syncCarnivalLikeUi();

    btn.classList.remove('is-popped');
    void btn.offsetWidth;
    btn.classList.add('is-popped');

    try {
      const res = await fetch('/portal/api/quota-carnival/like', {
        method: 'POST',
        mode: 'same-origin',
        referrerPolicy: 'strict-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ id: makeLikeUuid() })
      });
      state.carnivalPendingLikes = Math.max(0, state.carnivalPendingLikes - 1);
      if (res.ok) {
        const respBody = await res.json();
        if (respBody && typeof respBody.likes === 'number' && Number.isFinite(respBody.likes) && respBody.likes >= 0) {
          state.carnivalGlobalPrimed = true;
          state.carnivalGlobalLikes = Math.max(state.carnivalGlobalLikes, Math.trunc(respBody.likes));
        }
      }
      syncCarnivalLikeUi();
    } catch (_) {
      state.carnivalPendingLikes = Math.max(0, state.carnivalPendingLikes - 1);
      syncCarnivalLikeUi();
    }
  }

  function updateCarnivalBarRowInPlace(row, labelText, rawPct, itemTokensStr, isMulti) {
    const { pct, rounded, text } = formatCarnivalPercent(rawPct);
    const labelEl = row.querySelector('.carnival-bar-label');
    if (labelEl) labelEl.textContent = labelText;

    const track = row.querySelector('.carnival-track');
    if (track) {
      track.setAttribute('aria-label', isMulti ? `${labelText}周额度进度` : '周额度进度');
      track.setAttribute('aria-valuenow', String(rounded));
    }

    const fill = row.querySelector('.carnival-fill');
    if (fill) {
      const visualPct = pct <= 0 ? 0 : Math.max(1.8, pct);
      fill.style.width = `${visualPct}%`;
      fill.dataset.tone = pct >= 85 ? 'hot' : (pct >= 60 ? 'warn' : 'cool');
      if (pct <= 0) fill.dataset.zero = 'true';
      else delete fill.dataset.zero;
    }

    if (isMulti && typeof itemTokensStr === 'string') {
      const itemTok = row.querySelector('.carnival-item-tokens');
      if (itemTok) {
        itemTok.dataset.rawTokens = itemTokensStr;
        itemTok.textContent = state.showExactCarnivalTokens
          ? formatExactTokens(itemTokensStr)
          : formatCarnivalTokens(itemTokensStr);
      }
    }

    const pctEl = row.querySelector('.carnival-pct');
    if (pctEl) pctEl.textContent = `${text}%`;
  }

  function renderCarnivalRanking(cardRoot, ranking) {
    const toggle = cardRoot.querySelector('#carnivalRankingToggle');
    const panel = cardRoot.querySelector('#carnivalRanking');
    const available = Array.isArray(ranking);
    const expanded = available && state.showCarnivalRanking;
    toggle.classList.toggle('is-hidden', !available);
    toggle.classList.toggle('is-active', expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '用量排行 ▴' : '用量排行 ▾';
    panel.hidden = !expanded;
    clearChildren(panel);
    if (!expanded) return;

    // The shared-key ranking can cover only part of the card's account usage.
    const total = ranking.reduce((sum, row) => sum + BigInt(row.usedTokens), 0n);
    if (total === 0n) {
      panel.appendChild(el('p', 'carnival-rank-summary', '本周期暂无共享用量'));
      return;
    }
    if (total !== BigInt(state.quotaCarnival.usedTokens)) {
      panel.appendChild(el('p', 'carnival-rank-summary carnival-rank-total', `共享周用量 ${formatCarnivalTokens(total)}`));
    }
    const list = el('ol', 'carnival-rank-list');
    ranking.forEach(({ usedTokens }, idx) => {
      const row = el('li', 'carnival-rank-row');
      const badge = el('span', 'rank-badge', idx + 1);
      if (idx < 3) badge.classList.add(`rank-${idx + 1}`);
      const track = el('span', 'carnival-rank-track');
      track.setAttribute('aria-hidden', 'true');
      if (usedTokens !== '0') {
        const fill = el('span', 'carnival-fill');
        fill.style.width = `${bigPercent(usedTokens, total)}%`;
        track.appendChild(fill);
      }
      row.append(
        badge, track,
        el('strong', 'carnival-rank-tokens', formatCarnivalTokens(usedTokens)),
        el('span', 'carnival-rank-share', formatExactPercent(usedTokens, total))
      );
      list.appendChild(row);
    });
    panel.appendChild(list);
  }

  function renderQuotaCarnival(data) {
    const section = document.getElementById('quotaCarnivalSection');
    const cardRoot = document.getElementById('quotaCarnivalCard');
    if (!section || !cardRoot) return;

    if (!data || typeof data.usedTokens !== 'string') {
      clearChildren(cardRoot);
      state.quotaCarnival = null;
      section.classList.add('is-hidden');
      return;
    }

    state.quotaCarnival = data;
    const items = Array.isArray(data.items) ? data.items : [];
    const isMulti = items.length > 1;
    const desiredRowCount = isMulti ? items.length : 1;
    const existingRows = cardRoot.querySelectorAll('.carnival-bar-row');
    const existingTokensBtn = cardRoot.querySelector('.carnival-tokens');
    const existingLikeBtn = cardRoot.querySelector('.carnival-like-btn');
    const existingIsMulti = existingRows.length > 0 && existingRows[0].classList.contains('is-multi');

    if (
      existingTokensBtn &&
      existingLikeBtn &&
      existingRows.length === desiredRowCount &&
      existingIsMulti === isMulti
    ) {
      renderCarnivalTokensContent(existingTokensBtn, data);
      existingTokensBtn.setAttribute('aria-pressed', state.showExactCarnivalTokens ? 'true' : 'false');
      if (isMulti) {
        items.forEach((item, idx) => {
          const label = (item && item.label) ? String(item.label) : '周额度';
          const itemPct = item ? item.weeklyUsedPercent : 0;
          const itemTok = item && typeof item.usedTokens === 'string' ? item.usedTokens : undefined;
          updateCarnivalBarRowInPlace(existingRows[idx], label, itemPct, itemTok, true);
        });
      } else {
        updateCarnivalBarRowInPlace(existingRows[0], '周额度', data.weeklyUsedPercent, undefined, false);
      }
      renderCarnivalRanking(cardRoot, data.ranking);
      syncCarnivalLikeUi();
      section.classList.remove('is-hidden');
      return;
    }

    clearChildren(cardRoot);

    const head = el('div', 'carnival-head');
    const titleGroup = el('div', 'section-title-group');
    const toggle = el('button', 'btn btn-ghost btn-compact quota-toggle-btn');
    toggle.type = 'button';
    toggle.id = 'carnivalRankingToggle';
    toggle.setAttribute('aria-label', '用量排行');
    toggle.setAttribute('aria-controls', 'carnivalRanking');
    toggle.addEventListener('click', () => {
      state.showCarnivalRanking = !state.showCarnivalRanking;
      renderCarnivalRanking(cardRoot, state.quotaCarnival.ranking);
    });
    titleGroup.append(el('h2', 'carnival-title', '额度狂欢'), toggle);
    head.appendChild(titleGroup);

    const tokensBtn = el('button', 'carnival-tokens');
    tokensBtn.type = 'button';
    tokensBtn.title = '点击切换精确 Token 数';
    tokensBtn.setAttribute('aria-pressed', state.showExactCarnivalTokens ? 'true' : 'false');
    renderCarnivalTokensContent(tokensBtn, data);
    tokensBtn.addEventListener('click', () => {
      if (!state.quotaCarnival) return;
      state.showExactCarnivalTokens = !state.showExactCarnivalTokens;
      renderCarnivalTokensContent(tokensBtn, state.quotaCarnival);
      tokensBtn.setAttribute('aria-pressed', state.showExactCarnivalTokens ? 'true' : 'false');
      for (const node of cardRoot.querySelectorAll('.carnival-item-tokens')) {
        const raw = node.dataset.rawTokens;
        if (typeof raw === 'string') {
          node.textContent = state.showExactCarnivalTokens
            ? formatExactTokens(raw)
            : formatCarnivalTokens(raw);
        }
      }
    });
    head.appendChild(tokensBtn);
    cardRoot.appendChild(head);

    const rowsWrap = el('div', 'carnival-rows');
    if (isMulti) {
      for (const item of items) {
        const label = (item && item.label) ? String(item.label) : '周额度';
        const itemPct = item ? item.weeklyUsedPercent : 0;
        const itemTok = item && typeof item.usedTokens === 'string' ? item.usedTokens : undefined;
        rowsWrap.appendChild(buildCarnivalBarRow(label, itemPct, itemTok, true));
      }
    } else {
      rowsWrap.appendChild(buildCarnivalBarRow('周额度', data.weeklyUsedPercent, undefined, false));
    }
    cardRoot.appendChild(rowsWrap);

    const rankingPanel = el('section', 'carnival-ranking');
    rankingPanel.id = 'carnivalRanking';
    rankingPanel.setAttribute('aria-label', '用量排行');
    cardRoot.appendChild(rankingPanel);
    renderCarnivalRanking(cardRoot, data.ranking);

    const foot = el('div', 'carnival-foot');
    foot.appendChild(el('p', 'carnival-credit', '感谢韩圣开源 🙏🙏🙏'));

    const isLiked = state.carnivalMyLikes > 0;
    const likeBtn = el('button', isLiked ? 'carnival-like-btn is-liked' : 'carnival-like-btn');
    likeBtn.type = 'button';
    likeBtn.setAttribute('aria-label', '点赞感谢');
    likeBtn.setAttribute('aria-pressed', isLiked ? 'true' : 'false');

    const myStat = el('span', 'carnival-like-stat');
    myStat.append('我的 ', el('b', 'carnival-like-my', formatBigIntWithCommas(BigInt(Math.max(0, state.carnivalMyLikes)))));

    const globalStat = el('span', 'carnival-like-stat');
    globalStat.append('全球 ', el('b', 'carnival-like-global', formatCarnivalGlobalCount()));

    likeBtn.append(
      buildCarnivalThumbSvg(),
      el('span', 'carnival-like-label', '赞'),
      myStat,
      globalStat
    );
    likeBtn.addEventListener('click', () => handleCarnivalLikeClick(likeBtn));
    foot.appendChild(likeBtn);

    cardRoot.appendChild(foot);
    section.classList.remove('is-hidden');
  }

  async function fetchQuotaCarnival() {
    try {
      const res = await fetch('/portal/api/quota-carnival', { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.json();
      if (body && typeof body.likes === 'number' && Number.isFinite(body.likes) && body.likes >= 0) {
        state.carnivalGlobalPrimed = true;
        state.carnivalGlobalLikes = Math.max(state.carnivalGlobalLikes, Math.trunc(body.likes));
      }
      if (body && body.available && body.data) {
        renderQuotaCarnival(body.data);
      } else if (body && body.ok) {
        renderQuotaCarnival(null);
      }
    } catch (_) {
      // Keep previously rendered quota carnival state if network blips
    }
  }

  state.carnivalMyLikes = readStoredMyLikes();
  window.addEventListener('storage', (ev) => {
    if (ev && ev.key === CARNIVAL_MY_LIKES_KEY) {
      const stored = readStoredMyLikes();
      if (stored !== state.carnivalMyLikes) {
        state.carnivalMyLikes = stored;
        syncCarnivalLikeUi();
      }
    }
  });

  fetchQuotaIntel();
  fetchQuotaCarnival();
  setInterval(() => {
    if (!document.hidden) fetchQuotaIntel();
  }, 60 * 60 * 1000);
  setInterval(() => {
    if (!document.hidden) fetchQuotaCarnival();
  }, 30 * 1000);
  fetchLeaderboardInitial().finally(() => {
    connectSse();
  });
})();
