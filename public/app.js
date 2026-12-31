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
    galaTab: 'headline',
    galaCollapsed: false,
    galaHighlightId: null,
    galaActionTimer: null,
    lastGalaSnapRef: null,
    lastGalaAwards: null,
    raffle: { ok: false, status: 'idle', round: 0, draw: null },
    raffleLoaded: false,
    raffleCollapsed: false,
    raffleViewMode: 'official',
    raffleSimDraw: null,
    raffleSelectedPrize: null,
    raffleProofOpen: false,
    raffleAnimPhase: 'idle',
    raffleActiveId: null,
    raffleAnimating: false,
    raffleAnimTimers: [],
    raffleActionTimer: null,
    raffleSseHasConnected: false,
    adminRaffleState: null,
    adminRaffleBusy: false,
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
    const awardTag = el('span', 'member-award-tag is-hidden');
    awardTag.title = '查看 2026 专属奖项';
    awardTag.addEventListener('click', (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      const curId = card.dataset.memberId;
      if (curId) openAwardsModal('roster', curId);
    });
    nameLine.append(nameEl, onlineBadge, awardTag);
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
      awardTag,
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
    const galaAwards = compute2026Awards(snap);
    const memberAward = galaAwards ? galaAwards.rosterById.get(m.id) : null;

    function makeDrawerTrophyChip() {
      if (!memberAward) return null;
      const chip = el('button', 'drawer-trophy-btn');
      chip.type = 'button';
      chip.dataset.drawerAction = 'open-award';
      chip.append(
        el('span', 'drawer-trophy-main', `🏆 2026 授勋：${memberAward.title}`),
        el('span', 'drawer-trophy-link', '查看颁奖台 ↗')
      );
      chip.addEventListener('click', () => {
        openAwardsModal('roster', m.id);
      });
      return chip;
    }

    if (pKey === 'allTime') {
      const drawer = el('div', 'member-drawer member-drawer-alltime');
      const trophyChip = makeDrawerTrophyChip();
      if (trophyChip) drawer.appendChild(trophyChip);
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
    const trophyChip = makeDrawerTrophyChip();
    if (trophyChip) drawer.appendChild(trophyChip);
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
    const galaAwards = compute2026Awards(snap);
    const awardTitle = galaAwards && galaAwards.rosterById.has(m.id) ? galaAwards.rosterById.get(m.id).title : '';
    if (pKey === 'allTime') {
      return `allTime|${showAll}|${awardTitle}|${JSON.stringify(mp)}`;
    }
    const spec = getTrendChartSpec(m, pKey, snap);
    const selKey = state.selectedChartDayByMember.get(`${m.id}:${pKey}:${spec.rangeId}`) || '';
    return `${pKey}|${showAll}|${awardTitle}|${spec.rangeId}|${selKey}|${m.historyState || ''}|${JSON.stringify(mp)}|${JSON.stringify(spec.items)}`;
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

    if (refs.awardTag) {
      const galaAwards = compute2026Awards(snap);
      const memberAward = galaAwards && galaAwards.rosterById ? galaAwards.rosterById.get(m.id) : null;
      const awardTxt = memberAward && memberAward.title ? `🏆 ${memberAward.title}` : '';
      if (refs.awardTag.textContent !== awardTxt) refs.awardTag.textContent = awardTxt;
      refs.awardTag.classList.toggle('is-hidden', !awardTxt);
    }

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

    // Section 1.9: 2026 Year-End & December Awards Gala
    renderYearEndGala(snap);

    // Section 1.95: 2026 New Year Raffle Arena
    renderRaffleBanner();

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
      if (state.raffleSseHasConnected) {
        fetchRaffleState({ fromReconnect: true });
      }
      state.raffleSseHasConnected = true;
    });
    es.addEventListener('raffle', (ev) => {
      if (state.sse !== es) return;
      try {
        const payload = JSON.parse(ev.data);
        applyIncomingRafflePayload(payload, { fromSse: true });
      } catch (_) {}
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
    if (id === 'raffleModal') {
      cancelRaffleAnimation();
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
      await Promise.all([loadAdminInvites(), loadAdminUsers(), loadAdminMetrics(), loadAdminRaffle()]);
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
      const tabRaffleEl = document.getElementById('adminTabRaffle');
      if (tabRaffleEl) tabRaffleEl.classList.toggle('is-hidden', target !== 'raffle');
      if (target === 'metrics') loadAdminMetrics();
      if (target === 'raffle') loadAdminRaffle();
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

  // --- 2026 Year-End & December Awards Gala ---
  const GALA_COLLAPSED_KEY = 'token-rank:gala2026:collapsed';
  const DEC_2026_DAILY_BASELINE = {"owner":{"10":["417752715","185332281"],"11":["29483497","13108362"],"12":["12258110","21557329"],"13":["41205603","19607198"],"14":["136857480","70307723"],"15":["88461889","63091052"],"16":["917619867","505259093"],"17":["447836936","184484315"],"18":["197672277","74469350"],"19":["166893690","72603835"],"20":["201645743","137721653"],"21":["25486872","23803999"],"22":["19902509","21587275"],"23":["238924667","102906810"],"24":["96849658","40067080"],"25":["16330023","8699646"],"26":["502345072","300238894"],"28":["122166624","87799063"],"29":["156106116","223733410"],"30":["1973991405","8771428024"],"31":["1013202347","4449421083"],"02":["257076663","98687214"],"03":["397621159","144144987"],"04":["196983720","103305311"],"05":["243316813","118113892"],"06":["272158922","159382737"],"07":["327615282","175300568"],"08":["439798291","283344771"],"09":["556103479","189642263"]},"u_58ba9a979e7d08567e67":{"10":["242858354","154256576"],"11":["802573325","780665172"],"12":["481247811","385329460"],"13":["1324473604","1178043603"],"14":["356654708","210469312"],"15":["485947065","303076394"],"16":["959591752","548040163"],"17":["1141343912","776331555"],"18":["1691087122","836038667"],"19":["1813218103","885467126"],"20":["1437844596","767862963"],"21":["1446375111","757824221"],"22":["490853619","163444609"],"23":["233039857","105807312"],"24":["127548249","54140238"],"25":["41349622","24512071"],"26":["262011384","133543339"],"27":["244652491","96145186"],"28":["15573638","9521955"],"29":["8594511","3949148"],"30":["113848816","57849001"],"02":["487706063","294647204"],"03":["1710934764","967160936"],"04":["523372778","268338954"],"05":["602770338","331609667"],"06":["133503708","48037778"],"07":["146925311","56070629"],"08":["222328400","84426301"],"09":["133909383","52395848"]},"u_e3e3f64e4d337604cfe2":{"10":["23978772","15668795"],"11":["41371080","35119061"],"12":["31715644","12345808"],"13":["20248701","18660641"],"14":["12967386","10058048"],"15":["10602436","3445031"],"16":["67326217","26533576"],"17":["57714605","29188296"],"18":["49283741","12254232"],"19":["3861206","2926873"],"21":["3962846","3101116"],"22":["108199","441420"],"23":["19593601","14053505"],"24":["16697946","6712391"],"25":["49104608","27159107"],"27":["44689298","28114588"],"28":["14841719","10016824"],"03":["2471302","0"],"04":["5659541","42686"],"07":["939248","0"],"08":["4543414","3220646"],"09":["39189987","24715062"]},"u_0d55b575bbc01b4887ec":{"10":["1489323","2366012"],"11":["161559904","83096121"],"12":["6717388","7747192"],"13":["223313309","127532775"],"15":["6801446","1959206"],"16":["17878934","9775685"],"18":["186770515","135772260"],"21":["492560","2045376"],"22":["49650686","46761033"],"24":["27369195","17555314"],"25":["174602992","99742950"],"29":["14721404","17361101"],"30":["2307321","9547663"],"31":["15095527","21799059"],"03":["63124","53427"],"04":["12436455","10917407"],"06":["160186","495184"],"07":["98285690","48195552"],"08":["65215819","40453066"]},"u_9948bf7778eb48b8f95c":{"10":["304816736","119742802"],"11":["199364278","100220881"],"12":["474306993","170040102"],"13":["543790868","283507575"],"14":["797810540","391772405"],"15":["351596210","235341597"],"16":["932126473","584778042"],"17":["355032150","188129264"],"18":["227028141","133478446"],"19":["1025621024","475999079"],"20":["735282989","340735939"],"21":["182731651","104933680"],"22":["596262638","317719181"],"24":["1248696444","640404902"],"25":["612979597","383798847"],"26":["715827642","436981121"],"27":["703025406","401442170"],"28":["118487279","74131092"],"29":["556123141","300003799"],"30":["86097108","50372294"],"02":["49362155","25260103"],"03":["160793560","65731273"],"04":["223213199","99578743"],"05":["8925542","3955870"],"06":["262100120","174380908"],"07":["86025276","43466551"],"08":["281361252","144084233"],"09":["158487019","73016979"]},"u_39b4681fa45856da9749":{"10":["14364938","11047243"],"13":["51569462","18521160"],"14":["92812801","55181268"],"15":["37287433","18148355"],"16":["17420516","4944473"],"17":["65366282","79398261"],"18":["12955163","2916530"],"20":["64499693","21301532"],"21":["135882229","83510279"],"22":["99720275","52635821"],"23":["120412537","76054217"],"24":["11577036","5137233"],"25":["153380189","82925431"],"26":["365136022","135988693"],"27":["8811823","3492851"],"28":["169992102","65879549"],"29":["118440817","57609356"],"30":["111929367","47455357"],"31":["20462027","5147698"],"02":["45629185","26069727"],"03":["57828203","39073044"],"04":["10087696","4946152"],"05":["27874082","18021065"],"06":["46934249","20470596"],"07":["125276014","51269046"],"08":["48583487","25058349"],"09":["75129178","30412039"]},"u_44227fb283449a3d3008":{"11":["69970281","18713056"],"12":["76764669","27022448"],"13":["8385930","2423898"],"14":["28459613","9048697"],"15":["73404784","8537214"],"16":["87840521","23343974"],"17":["23292951","14802239"],"18":["2674880","3056619"],"19":["23508886","15020745"],"20":["10474368","7753280"],"21":["21352647","12583732"],"22":["8612570","11363238"],"23":["2552252","2338494"],"24":["4554585","1432673"],"25":["4940568","8200413"],"26":["5679787","1723867"],"28":["53884610","16410588"],"02":["2331616","894516"],"03":["13851158","4007976"],"04":["3213238","869414"],"05":["17986242","6402410"],"06":["2070009","1620916"],"09":["28844257","7259807"]},"u_0f94149163544ee448dd":{"10":["1256809","1497304"],"14":["41322","141048"],"15":["883932","668236"],"17":["6762486","2454865"],"22":["6000778","3750386"],"23":["10560691","6198931"],"24":["18555251","12048714"],"25":["13088549","5839238"],"28":["2967851","1406376"],"29":["11211700","5656538"],"30":["17285733","12763903"],"02":["11904437","8736707"],"03":["6924394","6171025"],"04":["3054934","1131615"],"07":["5791517","3584242"],"08":["4790215","3044026"]},"u_335f8a4a00a3e443113f":{"10":["30705066","7453862"],"11":["8010449","1899340"],"14":["1832905","1757440"],"15":["15090","4925"],"16":["8937430","7987005"],"17":["6761780","5367937"],"18":["180872904","24449900"],"19":["79060466","7724536"],"20":["9785673","6287501"],"21":["32255960","20508896"],"22":["31919993","20364834"],"23":["16138760","11379650"],"24":["783831","1221449"],"25":["439215","987121"],"02":["4415184","964580"],"03":["58058187","18870473"],"04":["109476768","29882697"],"07":["23549986","9434823"],"09":["2060150","791742"]},"u_7f8354d9cc3ce56ecca3":{"12":["67965251","9588547"],"14":["70990439","70867876"],"15":["129631775","125070143"],"16":["175650160","173544653"],"17":["103253844","84809317"],"18":["313419880","164507570"],"19":["834752419","427315523"],"20":["1114745895","657422914"],"21":["518772657","330226787"],"22":["194543879","94450975"],"23":["276081243","131577640"],"24":["319252639","163913182"],"25":["246457487","115589103"],"26":["703705701","360924760"],"27":["2152283219","1060920683"],"28":["1722368418","815214835"],"29":["1671483096","808975990"],"30":["1118754646","561907539"],"31":["524699864","259343068"],"06":["102422460","19622091"]},"u_4b5c233ddca903bf6c18":{"18":["18380543","8679294"],"19":["94772911","43775386"],"20":["34808166","29030822"],"21":["14532995","11111790"],"23":["6745473","5559682"],"24":["1107785","969130"],"25":["59682071","38528563"],"26":["8005006","5570221"],"27":["1079580","1557334"],"28":["3224908","3738611"],"29":["36937732","29429579"],"30":["43940259","31961095"],"04":["3105196","931306"]},"u_a7f776bb98c8195f8f6c":{"10":["19024414","7263144"],"11":["7845345","5732179"],"13":["26509566","23632655"],"14":["5105188","6383956"],"15":["10586479","13189371"],"17":["4953045","7684835"],"18":["14587954","19622897"],"19":["42206964","49053112"],"20":["2846052","4972564"],"21":["42473230","26875804"],"22":["48657671","25882288"],"23":["23085209","14873320"],"24":["8175441","6894293"],"25":["26405889","11756490"],"26":["8139036","6326148"],"27":["3655788","1609128"],"02":["4245586","1689534"],"03":["2312126","1523803"],"04":["25880039","11952820"],"05":["33194107","15585290"],"06":["15014979","9303407"],"07":["33786981","18367172"],"08":["36362572","19563590"],"09":["1753802","507470"]},"u_2eb57ee7f21f225c27b2":{"10":["10326959","2192687"],"11":["7823423","5950516"],"12":["356134","535467"],"13":["473248","597707"],"14":["521477","657821"],"15":["3149270","2853433"],"16":["655359","920714"],"17":["1615056","2029150"],"18":["2279892","2004947"],"19":["3840849","3500252"],"20":["163845825","84689241"],"21":["214852858","188319051"],"22":["127310182","11333928"],"23":["203475202","18505275"],"24":["7607566","701878"],"25":["16736948","377854"],"26":["217845834","4686919"],"27":["11403354","376266"],"28":["6789156","263937"],"29":["15004497","450615"],"30":["117322813","2007926"],"09":["4721579","798253"]},"u_1fdc449e52893b30d3a6":{"10":["765719","1161875"],"11":["75214699","29154685"],"14":["702749","1619793"],"15":["123320616","75322709"],"16":["77659448","28977439"],"17":["75830583","30568812"],"18":["117796029","44064911"],"20":["241938536","195018768"],"21":["86947606","80734471"],"22":["33574838","25094665"],"23":["14508413","8117511"],"24":["41144782","28421020"],"25":["62628918","33785531"],"26":["18332666","12516174"],"27":["134277149","79652761"],"28":["71478058","41490048"],"29":["124058324","54440336"],"30":["92068813","44928141"],"02":["600635","1518218"],"03":["2861002","5193017"],"04":["25688143","20357762"],"05":["1501930","1461117"],"07":["101761232","30368123"],"08":["51584540","34892917"],"09":["9380814","5038976"]},"u_237c73421fae1e09e03a":{"13":["7445885","9900525"],"14":["78932127","47041740"],"16":["22413127","23444284"],"17":["4779774","9891053"],"18":["6206085","3854263"],"21":["2592024","2121447"],"22":["63963614","27282830"],"23":["29215482","16407535"],"24":["2818862","3040399"],"25":["36659988","18247489"],"28":["18210464","12646259"],"29":["49866921","25530919"],"30":["1279285","932997"]}};

  const CURATED_ROSTER_TITLES = {
    u_58ba9a979e7d08567e67: {
      title: '2026 年度 & 12 月双冠霸主',
      roast: '全年狂吞全站四成算力，连续 10 个月一路暴涨的算力永动机。'
    },
    u_7f8354d9cc3ce56ecca3: {
      title: '单日核爆王 · OpenAI 纯血铁卫',
      roast: (e) => `100% 纯血 OpenAI/Codex 信仰，${e.maxTokDay ? fmtShortDate(e.maxTokDay.date) : '12-27'} 单日 ${e.maxTokDay ? formatTokensDisplay(e.maxTokDay.tokens.toString()) : '2.15B'} 轰穿月度极值。`
    },
    u_9948bf7778eb48b8f95c: {
      title: '御三家端水宗师 · 平安夜肝帝',
      roast: (e) => `42% / 29% / 29% 教科书级雨露均沾，平安夜单日狂飙 ${e.maxTokDay ? formatTokensDisplay(e.maxTokDay.tokens.toString()) : '1.24B'}。`
    },
    owner: {
      title: '12 月钞能力氪金王 · 五机总司令',
      roast: (e) => `五机齐开猛灌 opus6.3 与 carbon，12 月 ${fmtUsdCompact(e.decCostMicro)} 账单冠绝全场。`
    },
    u_39b4681fa45856da9749: {
      title: 'Google 首席野生护法',
      roast: '12 月活跃 27 天，Gemini 阵营独占 89%，把 neon 盘出包浆。'
    },
    u_1fdc449e52893b30d3a6: {
      title: '三栖全栈混编特种兵',
      roast: '3 台主力机跨 9 个月联合作战，GPT 与 Gemini 全型号立体调度。'
    },
    u_44227fb283449a3d3008: {
      title: 'Sol 系定海神针',
      roast: '连续 6 个月稳如节拍器，专注盘透 gpt-5.6 / 6.1 / 6.2-sol 三代主力。'
    },
    u_0d55b575bbc01b4887ec: {
      title: '双子星对称冲刺黑马',
      roast: '12 月一脚油门干出全年近八成算力，neon 与 carbon 近乎 1:1 对称双持。'
    },
    u_e3e3f64e4d337604cfe2: {
      title: '跨代换血老船长',
      roast: '5 月 gpt-5.5 初代元老，年末 98% 算力果断换装 Gemini 4 全家桶。'
    },
    u_2eb57ee7f21f225c27b2: {
      title: 'DeepSeek 省钱仙人',
      roast: (e) => `十亿俱乐部里花出百亿补贴价，${formatTokensDisplay(e.decTokens.toString())} 仅 ${fmtUsdCompact(e.decCostMicro)}，22 天连签不断。`
    },
    u_335f8a4a00a3e443113f: {
      title: '三分天下精算师',
      roast: '两月速通十亿俱乐部，6.2-sol / 6.3-astra / deepseek-flash 严丝合缝三等分。'
    },
    u_4b5c233ddca903bf6c18: {
      title: '周末修仙大居士',
      roast: '周末 Token 占比 42.5% 全站第一，一到周六周日就开启闭关顿悟模式。'
    },
    u_a7f776bb98c8195f8f6c: {
      title: '日更打卡养生标兵',
      roast: '12 月高频出勤 24 天，单日峰值克制在 48.7M，细水长流绝不暴饮暴食。'
    },
    u_237c73421fae1e09e03a: {
      title: '压哨双机新星 · 准点下班侠',
      roast: (e) => `12 月双机出道即轰 ${formatTokensDisplay(e.decTokens.toString())}，周末占比仅 ${e.weekendPct.toFixed(1)}%，严守工作日编码纪律。`
    },
    u_0f94149163544ee448dd: {
      title: '周末 0% 反内卷天花板',
      roast: '16 个活跃日周末占比严格 0.0%，周五下班准时神隐的护肝模范。'
    }
  };

  const CURATED_HEADLINE_IDS = [
    'u_58ba9a979e7d08567e67',
    'owner',
    'u_7f8354d9cc3ce56ecca3',
    'u_9948bf7778eb48b8f95c',
    'u_2eb57ee7f21f225c27b2',
    'u_0f94149163544ee448dd',
    'u_237c73421fae1e09e03a'
  ];

  function readGalaCollapsed() {
    try {
      return localStorage.getItem(GALA_COLLAPSED_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function writeGalaCollapsed(flag) {
    try {
      if (flag) localStorage.setItem(GALA_COLLAPSED_KEY, '1');
      else localStorage.removeItem(GALA_COLLAPSED_KEY);
    } catch (_) {}
  }

  function parseBigIntSafe(val) {
    try {
      if (typeof val === 'bigint') return val;
      if (val === null || val === undefined || val === '') return 0n;
      return BigInt(String(val));
    } catch (_) {
      return 0n;
    }
  }

  function fmtShortDate(dateKey) {
    const s = String(dateKey || '');
    return s.length >= 10 ? s.slice(5) : s;
  }

  function fmtUsdCompact(microBig) {
    const v = parseBigIntSafe(microBig);
    const centsTotal = (v + 5_000n) / 10_000n;
    const dWhole = centsTotal / 100n;
    const dFrac = (centsTotal % 100n).toString().padStart(2, '0');
    if (dWhole >= 1000n && dFrac === '00') {
      return `$${formatBigIntWithCommas(dWhole)}`;
    }
    return `$${formatBigIntWithCommas(dWhole)}.${dFrac}`;
  }

  function mergeModelListIntoMap(targetMap, models) {
    for (const item of (Array.isArray(models) ? models : [])) {
      const name = String(item && item.name || '').trim();
      if (!name) continue;
      const t = parseBigIntSafe(item.totalTokens);
      const c = parseBigIntSafe(item.costMicroUsd);
      if (t <= 0n && c <= 0n) continue;
      const prev = targetMap.get(name) || { name, totalTokens: 0n, costMicroUsd: 0n };
      prev.totalTokens += t;
      prev.costMicroUsd += c;
      targetMap.set(name, prev);
    }
  }

  function mapToSortedModels(modelMap) {
    return Array.from(modelMap.values())
      .filter((x) => x.totalTokens > 0n)
      .sort((a, b) => (b.totalTokens > a.totalTokens ? 1 : b.totalTokens < a.totalTokens ? -1 : a.name.localeCompare(b.name)))
      .map((x) => ({
        name: x.name,
        totalTokens: x.totalTokens.toString(),
        costMicroUsd: x.costMicroUsd.toString()
      }));
  }

  function computeVendorTop(models) {
    const byV = new Map();
    let total = 0n;
    for (const item of (Array.isArray(models) ? models : [])) {
      const t = parseBigIntSafe(item && item.totalTokens);
      if (t <= 0n) continue;
      const v = resolveAiVendor(item.name);
      const cur = byV.get(v.id) || { vendor: v, tok: 0n };
      cur.tok += t;
      byV.set(v.id, cur);
      total += t;
    }
    if (total <= 0n || byV.size === 0) return { id: 'other', label: 'Other', pct: 0 };
    const top = Array.from(byV.values()).sort((a, b) => (b.tok > a.tok ? 1 : b.tok < a.tok ? -1 : 0))[0];
    return {
      id: top.vendor.id,
      label: top.vendor.label,
      pct: Number((top.tok * 1000n) / total) / 10
    };
  }

  function buildDynamicMemberAward(entry) {
    const tokStr = formatTokensDisplay(entry.yearTokens.toString());
    const decTokStr = formatTokensDisplay(entry.decTokens.toString());
    const decCostStr = fmtUsdCompact(entry.decCostMicro);
    if (entry.yearTokens >= 1_000_000_000n) {
      return {
        title: '十亿算力先锋',
        roast: `2026 全年轰出 ${tokStr}，12 月收官 ${decTokStr}（${decCostStr}），主力 ${entry.topVendor.label}。`
      };
    }
    if (entry.deviceCount >= 2) {
      return {
        title: '多机协同先锋',
        roast: `${entry.deviceCount} 台设备并肩作战，全年累计 ${tokStr}，12 月活跃 ${entry.decActiveDays} 天。`
      };
    }
    if (entry.decActiveDays >= 15) {
      return {
        title: '年末全勤标兵',
        roast: `12 月打卡 ${entry.decActiveDays} 天贡献 ${decTokStr}，稳步推进年度算力版图。`
      };
    }
    return {
      title: '2026 算力新锐',
      roast: `全年累计 ${tokStr}，12 月收官 ${decTokStr}（${decCostStr}），火力全开蓄势待发。`
    };
  }

  function compute2026Awards(snap) {
    if (!snap || !Array.isArray(snap.members) || snap.members.length === 0) return null;
    if (state.lastGalaSnapRef === snap && state.lastGalaAwards) return state.lastGalaAwards;

    const todayStr = String(snap.shanghaiToday || '');
    const monthStr = String(snap.shanghaiMonth || '');
    const isStill2026 = todayStr.startsWith('2026-');
    const isDec2026 = monthStr === '2026-12';

    const entries = [];
    const byId = new Map();
    let siteYearTokens = 0n;
    let siteYearCostMicro = 0n;
    let siteDecTokens = 0n;
    let siteDecCostMicro = 0n;

    for (const m of snap.members) {
      if (!m || !m.id) continue;
      const monthly = Array.isArray(m.monthly24) ? m.monthly24 : [];
      const y26Buckets = monthly.filter((x) => x && String(x.month || '').startsWith('2026-'));

      let yearTokens = 0n;
      let yearCostMicro = 0n;
      let activeMonths = 0;
      let firstMonth = null;
      let peakMonth = null;
      const yearModelMap = new Map();

      for (const b of y26Buckets) {
        const bt = parseBigIntSafe(b.totalTokens);
        const bc = parseBigIntSafe(b.costMicroUsd);
        yearTokens += bt;
        yearCostMicro += bc;
        if (bt > 0n) {
          activeMonths += 1;
          if (!firstMonth || b.month < firstMonth) firstMonth = b.month;
          if (!peakMonth || bt > peakMonth.tokens) {
            peakMonth = { month: b.month, tokens: bt, costMicro: bc };
          }
        }
        mergeModelListIntoMap(yearModelMap, b.models);
      }

      const allTimeP = m.periods && m.periods.allTime ? m.periods.allTime : null;
      const allTimeTok = allTimeP ? parseBigIntSafe(allTimeP.totalTokens) : 0n;
      const allTimeCost = allTimeP ? parseBigIntSafe(allTimeP.costMicroUsd) : 0n;

      if (yearTokens <= 0n && isStill2026 && allTimeP) {
        yearTokens = allTimeTok;
        yearCostMicro = allTimeCost;
        if (allTimeTok > 0n) {
          activeMonths = Math.max(activeMonths, 1);
          if (!firstMonth) firstMonth = monthStr || '2026-12';
          if (!peakMonth) peakMonth = { month: monthStr || '2026-12', tokens: allTimeTok, costMicro: allTimeCost };
        }
        mergeModelListIntoMap(yearModelMap, allTimeP.models);
      } else if (isStill2026 && allTimeP) {
        if (allTimeTok > yearTokens) {
          yearTokens = allTimeTok;
          if (yearModelMap.size === 0 && Array.isArray(allTimeP.models)) {
            mergeModelListIntoMap(yearModelMap, allTimeP.models);
          }
        }
        if (allTimeCost > yearCostMicro) {
          yearCostMicro = allTimeCost;
        }
      }
      const yearModels = mapToSortedModels(yearModelMap);

      // December 2026 rollover-proof stats
      const decBucket = monthly.find((x) => x && x.month === '2026-12') || null;
      let decTokens = decBucket ? parseBigIntSafe(decBucket.totalTokens) : 0n;
      let decCostMicro = decBucket ? parseBigIntSafe(decBucket.costMicroUsd) : 0n;
      let decModels = decBucket && Array.isArray(decBucket.models) ? decBucket.models : [];

      if (isDec2026 && m.periods && m.periods.month) {
        const liveMonth = m.periods.month;
        const liveTok = parseBigIntSafe(liveMonth.totalTokens);
        const liveCost = parseBigIntSafe(liveMonth.costMicroUsd);
        if (liveTok > decTokens || (liveTok === decTokens && liveCost > decCostMicro)) {
          decTokens = liveTok;
          decCostMicro = liveCost;
          decModels = Array.isArray(liveMonth.models) ? liveMonth.models : decModels;
        }
      }

      // December 2026 daily baseline merged with live daily30
      const decDailyMap = new Map();
      const baseDays = DEC_2026_DAILY_BASELINE[m.id];
      if (baseDays && typeof baseDays === 'object') {
        for (const dd of Object.keys(baseDays)) {
          const pair = baseDays[dd];
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const dateKey = `2026-12-${String(dd).padStart(2, '0')}`;
          decDailyMap.set(dateKey, {
            date: dateKey,
            tokens: parseBigIntSafe(pair[0]),
            costMicro: parseBigIntSafe(pair[1])
          });
        }
      }
      if (Array.isArray(m.daily30)) {
        for (const d of m.daily30) {
          const dk = String(d && d.date || '');
          if (!dk.startsWith('2026-12-')) continue;
          const lt = parseBigIntSafe(d.totalTokens);
          const lc = parseBigIntSafe(d.costMicroUsd);
          const prev = decDailyMap.get(dk);
          if (prev) {
            decDailyMap.set(dk, {
              date: dk,
              tokens: lt > prev.tokens ? lt : prev.tokens,
              costMicro: lc > prev.costMicro ? lc : prev.costMicro
            });
          } else if (lt > 0n || lc > 0n) {
            decDailyMap.set(dk, { date: dk, tokens: lt, costMicro: lc });
          }
        }
      }

      let decActiveDays = 0;
      let maxTokDay = null;
      let maxCostDay = null;
      let totalDecDailyTok = 0n;
      let weekendTok = 0n;
      for (const item of decDailyMap.values()) {
        if (item.tokens > 0n) {
          decActiveDays += 1;
          totalDecDailyTok += item.tokens;
          const dayNum = Number(item.date.slice(8, 10));
          if (Number.isFinite(dayNum) && dayNum >= 1 && dayNum <= 31) {
            const dow = new Date(Date.UTC(2026, 11, dayNum)).getUTCDay();
            if (dow === 0 || dow === 6) weekendTok += item.tokens;
          }
        }
        if (!maxTokDay || item.tokens > maxTokDay.tokens) maxTokDay = item;
        if (!maxCostDay || item.costMicro > maxCostDay.costMicro) maxCostDay = item;
      }
      const weekendPct = totalDecDailyTok > 0n
        ? Number((weekendTok * 1000n) / totalDecDailyTok) / 10
        : 0;

      const deviceCount = Math.max(0, Number(m.deviceCount || 0) || 0);
      const topVendor = computeVendorTop(decModels.length > 0 ? decModels : yearModels);
      const curated = CURATED_ROSTER_TITLES[m.id] || null;

      const entry = {
        id: m.id,
        nickname: String(m.nickname || m.id),
        avatarColor: m.avatarColor || '#FF4D9D',
        avatarUrl: m.avatarUrl || '',
        deviceCount,
        yearTokens,
        yearCostMicro,
        activeMonths,
        firstMonth,
        peakMonth,
        yearModels,
        decTokens,
        decCostMicro,
        decModels,
        decActiveDays,
        maxTokDay,
        maxCostDay,
        weekendPct,
        topVendor,
        title: '',
        roast: ''
      };
      if (curated) {
        entry.title = curated.title;
        entry.roast = typeof curated.roast === 'function' ? curated.roast(entry) : curated.roast;
      } else {
        const dyn = buildDynamicMemberAward(entry);
        entry.title = dyn.title;
        entry.roast = dyn.roast;
      }

      siteYearTokens += yearTokens;
      siteYearCostMicro += yearCostMicro;
      siteDecTokens += decTokens;
      siteDecCostMicro += decCostMicro;
      entries.push(entry);
      byId.set(entry.id, entry);
    }

    entries.sort((a, b) => {
      if (b.yearTokens !== a.yearTokens) return b.yearTokens > a.yearTokens ? 1 : -1;
      if (b.decTokens !== a.decTokens) return b.decTokens > a.decTokens ? 1 : -1;
      return a.nickname.localeCompare(b.nickname);
    });
    entries.forEach((e, idx) => { e.rank = idx + 1; });

    // Build headline awards (curated if >= 3 curated members exist, else dynamic)
    const curatedMatches = CURATED_HEADLINE_IDS.filter((id) => byId.has(id)).length;
    const headline = [];

    if (curatedMatches >= 3) {
      const mHhh = byId.get('u_58ba9a979e7d08567e67');
      if (mHhh) {
        headline.push({
          key: 'annual-champ',
          title: '2026 年度总霸主 & 12 月流量双冠王',
          accent: 'red',
          winners: [mHhh],
          stat: `全年 ${formatTokensDisplay(mHhh.yearTokens.toString())} (${fmtUsdCompact(mHhh.yearCostMicro)}) · 12月 ${formatTokensDisplay(mHhh.decTokens.toString())}`,
          roast: '一人干出全站四成吞吐量，从 3 月一路十连涨杀穿 12 月——Token 粉碎机本机，大模型发电厂荣誉股东。'
        });
      }
      const mOwner = byId.get('owner');
      if (mOwner) {
        const maxDayCost = mOwner.maxCostDay ? fmtUsdCompact(mOwner.maxCostDay.costMicro) : '$0.00';
        const devLabel = mOwner.deviceCount > 0 ? mOwner.deviceCount : 5;
        headline.push({
          key: 'whale-king',
          title: '12 月钞能力氪金王 & 五机总司令',
          accent: 'pink',
          winners: [mOwner],
          stat: `12月账单 ${fmtUsdCompact(mOwner.decCostMicro)} · 单日最高 ${maxDayCost} · ${devLabel} 机联战`,
          roast: 'Token 数排第四，账单直接干穿天花板！五台设备满载猛灌 opus6.3 与 gemini-4-carbon，别人按斤批发，站长只点刺身头盘。'
        });
      }
      const mZhang = byId.get('u_7f8354d9cc3ce56ecca3');
      if (mZhang) {
        const peakStr = mZhang.maxTokDay
          ? `${fmtShortDate(mZhang.maxTokDay.date)} 单日 ${formatTokensDisplay(mZhang.maxTokDay.tokens.toString())}`
          : '12-27 单日 2.15B';
        headline.push({
          key: 'burst-king',
          title: '单日核爆纪录王 & OpenAI 纯血死忠',
          accent: 'yellow',
          winners: [mZhang],
          stat: `全年 ${formatTokensDisplay(mZhang.yearTokens.toString())} · ${peakStr} · OpenAI 100%`,
          roast: '全年近三百亿 Token 一滴 Claude 和 Gemini 都不沾，纯度 100% 的奥特曼铁卫；一出手单日 2.15B 原地升起蘑菇云。'
        });
      }
      const mDreamer = byId.get('u_9948bf7778eb48b8f95c');
      if (mDreamer) {
        const peakStr = mDreamer.maxTokDay
          ? `${fmtShortDate(mDreamer.maxTokDay.date)} 峰值 ${formatTokensDisplay(mDreamer.maxTokDay.tokens.toString())}`
          : '12-24 峰值 1.25B';
        headline.push({
          key: 'balancer',
          title: '御三家端水宗师 & 平安夜肝帝',
          accent: 'blue',
          winners: [mDreamer],
          stat: `全年 ${formatTokensDisplay(mDreamer.yearTokens.toString())} · 12月 42/29/29 黄金配比 · ${peakStr}`,
          roast: 'OpenAI、Gemini、Claude 三大家族雨露均沾，配比精准得像拿游标卡尺量过；别人在平安夜吃苹果，他在平安夜喂饱了硅谷三巨头。'
        });
      }
      const mOwlish = byId.get('u_2eb57ee7f21f225c27b2');
      if (mOwlish) {
        headline.push({
          key: 'frugal-sage',
          title: 'DeepSeek 省钱仙人（极致性价比奖）',
          accent: 'green',
          winners: [mOwlish],
          stat: `12月 ${formatTokensDisplay(mOwlish.decTokens.toString())} 仅花 ${fmtUsdCompact(mOwlish.decCostMicro)} · 12-26 刷 218M 仅 $4.69`,
          roast: '堂堂十亿 Token 俱乐部成员，硬是刷出了百亿补贴批发价——别人烧的是美刀，他把 deepseek-v4.1-flash 盘出了省钱艺术。'
        });
      }
      const mAyi = byId.get('u_0f94149163544ee448dd');
      const mUranus = byId.get('u_237c73421fae1e09e03a');
      const chillWinners = [mAyi, mUranus].filter(Boolean);
      if (chillWinners.length > 0) {
        const chillStat = chillWinners
          .map((w) => `${w.nickname} 周末 ${w.weekendPct.toFixed(1)}%`)
          .join(' · ');
        headline.push({
          key: 'work-life-balance',
          title: '反内卷护肝模范（双侠联席）',
          accent: 'cyan',
          winners: chillWinners,
          stat: chillStat,
          roast: '工作日键盘冒火星，周五下班准时拔网线神隐；在算力狂飙的修罗场里，硬生生守住了人类健康作息的最后防线。'
        });
      }
    } else if (entries.length > 0) {
      const topYear = entries[0];
      headline.push({
        key: 'annual-champ',
        title: '年度算力霸主',
        accent: 'red',
        winners: [topYear],
        stat: `全年 ${formatTokensDisplay(topYear.yearTokens.toString())} (${fmtUsdCompact(topYear.yearCostMicro)}) · 12月 ${formatTokensDisplay(topYear.decTokens.toString())}`,
        roast: `稳坐年度算力头把交椅，全年吞吐 ${formatTokensDisplay(topYear.yearTokens.toString())}，12 月收官依旧火力全开。`
      });
      const topCost = [...entries].sort((a, b) => (b.decCostMicro > a.decCostMicro ? 1 : b.decCostMicro < a.decCostMicro ? -1 : 0))[0];
      if (topCost) {
        headline.push({
          key: 'whale-king',
          title: '12 月钞能力氪金王',
          accent: 'pink',
          winners: [topCost],
          stat: `12月账单 ${fmtUsdCompact(topCost.decCostMicro)} · 12月 ${formatTokensDisplay(topCost.decTokens.toString())}`,
          roast: `12 月账单 ${fmtUsdCompact(topCost.decCostMicro)} 领跑全场，钞能力与算力同步拉满。`
        });
      }
      const topBurst = [...entries]
        .filter((e) => e.maxTokDay && e.maxTokDay.tokens > 0n)
        .sort((a, b) => (b.maxTokDay.tokens > a.maxTokDay.tokens ? 1 : b.maxTokDay.tokens < a.maxTokDay.tokens ? -1 : 0))[0];
      if (topBurst) {
        headline.push({
          key: 'burst-king',
          title: '单日核爆纪录王',
          accent: 'yellow',
          winners: [topBurst],
          stat: `${fmtShortDate(topBurst.maxTokDay.date)} 单日 ${formatTokensDisplay(topBurst.maxTokDay.tokens.toString())}`,
          roast: `单日轰出 ${formatTokensDisplay(topBurst.maxTokDay.tokens.toString())} 刷新 12 月峰值纪录。`
        });
      }
    }

    const result = {
      siteYearTokens,
      siteYearCostMicro,
      siteDecTokens,
      siteDecCostMicro,
      memberCount: entries.length,
      headline,
      roster: entries,
      rosterById: byId
    };
    state.lastGalaSnapRef = snap;
    state.lastGalaAwards = result;
    return result;
  }

  function buildGalaAnnouncementText(awards) {
    if (!awards) return '';
    const lines = [];
    lines.push('🏆 TOKEN RANK · 2026 年终 & 12 月收官颁奖盛典');
    lines.push(
      `全年总计：${formatTokensDisplay(awards.siteYearTokens.toString())} · ${fmtUsdCompact(awards.siteYearCostMicro)}`
      + ` ｜ 12月收官：${formatTokensDisplay(awards.siteDecTokens.toString())} · ${fmtUsdCompact(awards.siteDecCostMicro)}`
      + ` ｜ ${awards.memberCount} 人全员授勋`
    );
    lines.push('');
    lines.push('【头牌大奖】');
    awards.headline.forEach((item, i) => {
      const winnerNames = item.winners.map((w) => w.nickname).join(' & ');
      lines.push(`${i + 1}. ${item.title} —— ${winnerNames}`);
      lines.push(`   ${item.stat}`);
      lines.push(`   ${item.roast}`);
    });
    lines.push('');
    lines.push('【全员封神榜（按 2026 全年 Token 排序）】');
    for (const m of awards.roster) {
      lines.push(
        `#${m.rank} ${m.nickname}「${m.title}」`
        + ` — 全年 ${formatTokensDisplay(m.yearTokens.toString())} (${fmtUsdCompact(m.yearCostMicro)})`
        + ` / 12月 ${formatTokensDisplay(m.decTokens.toString())} (${fmtUsdCompact(m.decCostMicro)})`
      );
      lines.push(`   ${m.roast}`);
    }
    lines.push('');
    lines.push('2027 继续算力狂飙 🚀');
    return lines.join('\n');
  }

  async function copyTextWithFallback(text) {
    if (!text) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'readonly');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return Boolean(ok);
      }
    } catch (_) {}
    return false;
  }

  function showGalaActionMsg(text) {
    const msgEl = document.getElementById('galaActionMsg');
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.classList.remove('is-hidden');
    if (state.galaActionTimer) clearTimeout(state.galaActionTimer);
    state.galaActionTimer = setTimeout(() => {
      msgEl.classList.add('is-hidden');
      state.galaActionTimer = null;
    }, 3200);
  }

  function wrapCanvasText(ctx, text, maxWidth) {
    const chars = Array.from(String(text || ''));
    const lines = [];
    let current = '';
    for (const ch of chars) {
      const test = current + ch;
      if (ctx.measureText(test).width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
    return lines;
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function drawPosterAvatarBadge(ctx, member, x, y, size) {
    drawRoundedRectPath(ctx, x, y, size, size, 10);
    ctx.fillStyle = member.avatarColor || '#FF4D9D';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#111115';
    ctx.stroke();

    ctx.fillStyle = '#111115';
    ctx.font = `900 ${Math.round(size * 0.48)}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const initial = (member.nickname || '?').slice(0, 1).toUpperCase();
    ctx.fillText(initial, x + size / 2, y + size / 2 + 1);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
  }

  function resolveAccentHex(accent) {
    if (accent === 'red') return '#E83A3A';
    if (accent === 'pink') return '#FF4D9D';
    if (accent === 'yellow') return '#FFD23F';
    if (accent === 'blue') return '#1E5EFF';
    if (accent === 'green') return '#10A37F';
    if (accent === 'cyan') return '#00D2FF';
    return '#FFD23F';
  }

  function downloadGalaPoster(awards) {
    if (!awards) return;
    const W = 1080;
    const PAD = 48;
    const INNER_W = W - PAD * 2;
    const FONT_SANS = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    const FONT_MONO = 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace';

    const measureCanvas = document.createElement('canvas');
    const mCtx = measureCanvas.getContext('2d');
    if (!mCtx) {
      showGalaActionMsg('当前浏览器不支持生成长图');
      return;
    }

    // Measure headline cards (2-col grid)
    const colGap = 24;
    const cardW = (INNER_W - colGap) / 2;
    const headlineLayouts = awards.headline.map((h) => {
      mCtx.font = `800 18px ${FONT_MONO}`;
      const statLines = wrapCanvasText(mCtx, h.stat, cardW - 44);
      mCtx.font = `600 19px ${FONT_SANS}`;
      const roastLines = wrapCanvasText(mCtx, h.roast, cardW - 40);
      const height = 22 + 34 + 54 + statLines.length * 24 + 14 + roastLines.length * 27 + 20;
      return { item: h, statLines, roastLines, height };
    });
    const headlineRows = [];
    for (let i = 0; i < headlineLayouts.length; i += 2) {
      const pair = headlineLayouts.slice(i, i + 2);
      const rowH = Math.max(...pair.map((p) => p.height));
      headlineRows.push({ pair, rowH });
    }

    // Measure roster cards
    const rosterLayouts = awards.roster.map((m) => {
      const textW = INNER_W - 148;
      mCtx.font = `600 18px ${FONT_SANS}`;
      const roastLines = wrapCanvasText(mCtx, m.roast, textW);
      const height = 18 + 34 + 28 + roastLines.length * 25 + 18;
      return { member: m, roastLines, height };
    });

    const headerH = 186;
    const kpiH = 104;
    const headlineHeadH = headlineRows.length > 0 ? 64 : 0;
    const headlineTotalH = headlineRows.reduce((acc, r) => acc + r.rowH + 20, 0);
    const rosterHeadH = 68;
    const rosterTotalH = rosterLayouts.reduce((acc, r) => acc + r.height + 14, 0);
    const footerH = 88;
    const H = PAD + headerH + 24 + kpiH + 28 + headlineHeadH + headlineTotalH + 14 + rosterHeadH + rosterTotalH + footerH;

    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = W * scale;
    canvas.height = H * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      showGalaActionMsg('当前浏览器不支持生成长图');
      return;
    }
    ctx.scale(scale, scale);
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    // Background & outer border
    ctx.fillStyle = '#FAF6F0';
    ctx.fillRect(0, 0, W, H);
    const barColors = ['#FF4D9D', '#FFD000', '#1E5EFF', '#FF2E3B'];
    barColors.forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.fillRect((W / 4) * idx, 0, W / 4 + 1, 14);
    });

    // Header
    let y = PAD;
    drawRoundedRectPath(ctx, PAD, y, 180, 38, 19);
    ctx.fillStyle = '#E83A3A';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#111115';
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `900 18px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('2026 收官盛典', PAD + 90, y + 19);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    ctx.fillStyle = '#111115';
    ctx.font = `900 46px ${FONT_SANS}`;
    ctx.fillText('TOKEN RANK', PAD, y + 52);
    ctx.font = `900 34px ${FONT_SANS}`;
    ctx.fillText('2026 年终 & 12 月颁奖战报', PAD, y + 108);
    y += headerH;

    // 3 KPI tiles
    const kpiW = (INNER_W - 32) / 3;
    const kpis = [
      { label: '2026 全年总计', val: `${formatTokensDisplay(awards.siteYearTokens.toString())} · ${fmtUsdCompact(awards.siteYearCostMicro)}`, color: '#FF4D9D' },
      { label: '12 月收官狂飙', val: `${formatTokensDisplay(awards.siteDecTokens.toString())} · ${fmtUsdCompact(awards.siteDecCostMicro)}`, color: '#FFD23F' },
      { label: '全员授勋人数', val: `${awards.memberCount} 位算力骑士`, color: '#1E5EFF' }
    ];
    kpis.forEach((k, idx) => {
      const kx = PAD + idx * (kpiW + 16);
      ctx.fillStyle = '#111115';
      drawRoundedRectPath(ctx, kx + 5, y + 5, kpiW, kpiH, 14);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      drawRoundedRectPath(ctx, kx, y, kpiW, kpiH, 14);
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#111115';
      ctx.stroke();
      ctx.fillStyle = k.color;
      ctx.fillRect(kx + 2, y + 2, kpiW - 4, 12);
      ctx.fillStyle = '#52525B';
      ctx.font = `800 17px ${FONT_SANS}`;
      ctx.fillText(k.label, kx + 18, y + 26);
      ctx.fillStyle = '#111115';
      ctx.font = `900 22px ${FONT_MONO}`;
      ctx.fillText(k.val, kx + 18, y + 58);
    });
    y += kpiH + 34;

    // Headline trophies
    if (headlineRows.length > 0) {
      ctx.fillStyle = '#111115';
      ctx.font = `900 28px ${FONT_SANS}`;
      ctx.fillText(`头牌大奖 (${awards.headline.length})`, PAD, y);
      y += 50;
      for (const row of headlineRows) {
        row.pair.forEach((layout, ci) => {
          const cx = PAD + ci * (cardW + colGap);
          const ch = row.rowH;
          ctx.fillStyle = '#111115';
          drawRoundedRectPath(ctx, cx + 5, y + 5, cardW, ch, 14);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          drawRoundedRectPath(ctx, cx, y, cardW, ch, 14);
          ctx.fill();
          ctx.lineWidth = 4;
          ctx.strokeStyle = '#111115';
          ctx.stroke();
          ctx.fillStyle = resolveAccentHex(layout.item.accent);
          ctx.fillRect(cx + 2, y + 2, cardW - 4, 12);

          let cy = y + 24;
          ctx.fillStyle = '#111115';
          ctx.font = `900 22px ${FONT_SANS}`;
          ctx.fillText(layout.item.title, cx + 20, cy);
          cy += 34;

          let wx = cx + 20;
          for (const w of layout.item.winners) {
            drawPosterAvatarBadge(ctx, w, wx, cy, 40);
            ctx.fillStyle = '#111115';
            ctx.font = `900 20px ${FONT_SANS}`;
            ctx.fillText(w.nickname, wx + 48, cy + 9);
            wx += 56 + ctx.measureText(w.nickname).width + 18;
          }
          cy += 54;

          const statBoxH = layout.statLines.length * 24 + 12;
          drawRoundedRectPath(ctx, cx + 20, cy, cardW - 40, statBoxH, 8);
          ctx.fillStyle = '#FAF6F0';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#111115';
          ctx.stroke();
          ctx.fillStyle = '#111115';
          ctx.font = `800 16px ${FONT_MONO}`;
          layout.statLines.forEach((ln, li) => {
            ctx.fillText(ln, cx + 28, cy + 7 + li * 24);
          });
          cy += statBoxH + 12;

          ctx.fillStyle = '#27272A';
          ctx.font = `600 18px ${FONT_SANS}`;
          layout.roastLines.forEach((ln, li) => {
            ctx.fillText(ln, cx + 20, cy + li * 26);
          });
        });
        y += row.rowH + 20;
      }
    }

    // Roster section
    y += 14;
    ctx.fillStyle = '#111115';
    ctx.font = `900 28px ${FONT_SANS}`;
    ctx.fillText(`全员封神榜 (${awards.memberCount})`, PAD, y);
    y += 50;

    for (const layout of rosterLayouts) {
      const m = layout.member;
      const rh = layout.height;
      drawRoundedRectPath(ctx, PAD, y, INNER_W, rh, 12);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#111115';
      ctx.stroke();

      // Rank badge
      drawRoundedRectPath(ctx, PAD + 16, y + 18, 44, 44, 10);
      ctx.fillStyle = m.rank === 1 ? '#FFD000' : m.rank === 2 ? '#FF4D9D' : m.rank === 3 ? '#00D2FF' : '#FAF6F0';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#111115';
      ctx.stroke();
      ctx.fillStyle = '#111115';
      ctx.font = `900 20px ${FONT_MONO}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(m.rank), PAD + 38, y + 40);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';

      drawPosterAvatarBadge(ctx, m, PAD + 74, y + 18, 44);

      const tx = PAD + 132;
      ctx.fillStyle = '#111115';
      ctx.font = `900 21px ${FONT_SANS}`;
      ctx.fillText(m.nickname, tx, y + 18);
      const nameW = ctx.measureText(m.nickname).width;

      ctx.font = `900 16px ${FONT_SANS}`;
      const pillW = Math.min(INNER_W - 150 - nameW - 18, ctx.measureText(m.title).width + 24);
      drawRoundedRectPath(ctx, tx + nameW + 14, y + 15, pillW, 30, 15);
      ctx.fillStyle = '#FFD000';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#111115';
      ctx.stroke();
      ctx.fillStyle = '#111115';
      ctx.fillText(m.title, tx + nameW + 26, y + 21);

      ctx.fillStyle = '#52525B';
      ctx.font = `800 16px ${FONT_MONO}`;
      ctx.fillText(
        `全年 ${formatTokensDisplay(m.yearTokens.toString())} · ${fmtUsdCompact(m.yearCostMicro)} ｜ 12月 ${formatTokensDisplay(m.decTokens.toString())} · ${fmtUsdCompact(m.decCostMicro)}`,
        tx,
        y + 52
      );

      ctx.fillStyle = '#27272A';
      ctx.font = `600 18px ${FONT_SANS}`;
      layout.roastLines.forEach((ln, li) => {
        ctx.fillText(ln, tx, y + 80 + li * 25);
      });

      y += rh + 14;
    }

    // Footer
    ctx.fillStyle = '#52525B';
    ctx.font = `800 18px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText('token.nosleeplu.com · 2026 收官纪念', W / 2, y + 24);

    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => {
        if (!blob) {
          showGalaActionMsg('生成长图失败，请重试');
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'TOKEN_RANK_2026_年终颁奖战报.png';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showGalaActionMsg('战报长图已开始下载 ✓');
      }, 'image/png');
    } else {
      showGalaActionMsg('当前浏览器不支持导出 PNG');
    }
  }

  function renderAwardsModal(highlightMemberId = null) {
    const awards = compute2026Awards(state.snapshot);
    const kpiStrip = document.getElementById('galaKpiStrip');
    const headlinePanel = document.getElementById('galaPanelHeadline');
    const rosterPanel = document.getElementById('galaPanelRoster');
    const headlineTab = document.getElementById('galaTabHeadline');
    const rosterTab = document.getElementById('galaTabRoster');
    if (!awards || !kpiStrip || !headlinePanel || !rosterPanel) return;

    if (headlineTab) {
      headlineTab.textContent = `头牌大奖 (${awards.headline.length})`;
      const isH = state.galaTab === 'headline';
      headlineTab.classList.toggle('is-active', isH);
      headlineTab.setAttribute('aria-selected', isH ? 'true' : 'false');
    }
    if (rosterTab) {
      rosterTab.textContent = `全员封神榜 (${awards.memberCount})`;
      const isR = state.galaTab === 'roster';
      rosterTab.classList.toggle('is-active', isR);
      rosterTab.setAttribute('aria-selected', isR ? 'true' : 'false');
    }

    headlinePanel.classList.toggle('is-hidden', state.galaTab !== 'headline');
    rosterPanel.classList.toggle('is-hidden', state.galaTab !== 'roster');

    clearChildren(kpiStrip);
    const kpiDefs = [
      { cls: 'gala-kpi-chip is-pink', label: '2026 全年总计', val: `${formatTokensDisplay(awards.siteYearTokens.toString())} · ${fmtUsdCompact(awards.siteYearCostMicro)}` },
      { cls: 'gala-kpi-chip is-yellow', label: '12 月收官狂飙', val: `${formatTokensDisplay(awards.siteDecTokens.toString())} · ${fmtUsdCompact(awards.siteDecCostMicro)}` },
      { cls: 'gala-kpi-chip is-blue', label: '全员授勋人数', val: `${awards.memberCount} 人` }
    ];
    for (const k of kpiDefs) {
      const chip = el('div', k.cls);
      chip.append(el('p', 'gala-kpi-label', k.label), el('p', 'gala-kpi-value', k.val));
      kpiStrip.appendChild(chip);
    }

    clearChildren(headlinePanel);
    for (const item of awards.headline) {
      const card = el('article', `gala-trophy-card accent-${item.accent || 'yellow'}`);
      card.appendChild(el('h3', 'gala-trophy-title', item.title));
      const winnersRow = el('div', 'gala-winners-row');
      for (const w of item.winners) {
        const wChip = el('div', 'gala-winner-chip');
        wChip.append(
          buildAvatarNode(w.nickname, w.avatarColor, w.avatarUrl),
          el('span', 'gala-winner-name', w.nickname)
        );
        winnersRow.appendChild(wChip);
      }
      card.append(
        winnersRow,
        el('p', 'gala-stat-pill', item.stat),
        el('p', 'gala-roast', item.roast)
      );
      headlinePanel.appendChild(card);
    }

    clearChildren(rosterPanel);
    for (const m of awards.roster) {
      const card = el('article', `gala-roster-card${highlightMemberId === m.id ? ' is-highlighted' : ''}`);
      card.dataset.awardMemberId = m.id;
      const badge = el('span', m.rank <= 3 ? `rank-badge rank-${m.rank}` : 'rank-badge', String(m.rank));
      const avatar = buildAvatarNode(m.nickname, m.avatarColor, m.avatarUrl);
      const body = el('div', 'gala-roster-body');
      const head = el('div', 'gala-roster-head');
      head.append(
        el('span', 'gala-roster-name', m.nickname),
        el('span', 'gala-title-pill', m.title)
      );
      const statLine = `全年 ${formatTokensDisplay(m.yearTokens.toString())} · ${fmtUsdCompact(m.yearCostMicro)} ｜ 12月 ${formatTokensDisplay(m.decTokens.toString())} · ${fmtUsdCompact(m.decCostMicro)}`;
      body.append(
        head,
        el('p', 'gala-roster-stats', statLine),
        el('p', 'gala-roster-roast', m.roast)
      );
      card.append(badge, avatar, body);
      rosterPanel.appendChild(card);
    }
  }

  function openAwardsModal(tab = 'headline', highlightMemberId = null) {
    const awards = compute2026Awards(state.snapshot);
    if (!awards) return;
    state.galaTab = tab === 'roster' ? 'roster' : 'headline';
    state.galaHighlightId = highlightMemberId || null;
    const msgEl = document.getElementById('galaActionMsg');
    if (msgEl) msgEl.classList.add('is-hidden');
    renderAwardsModal(state.galaHighlightId);
    openModal('awardsModal');
    if (state.galaTab === 'roster' && state.galaHighlightId) {
      const panel = document.getElementById('galaPanelRoster');
      if (panel && typeof panel.querySelector === 'function') {
        const target = panel.querySelector(`[data-award-member-id="${state.galaHighlightId}"]`);
        if (target && typeof target.scrollIntoView === 'function') {
          try { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
        }
      }
    }
  }

  function renderYearEndGala(snap) {
    const section = document.getElementById('yearEndGalaSection');
    const banner = document.getElementById('yearEndGalaBanner');
    const openBtn = document.getElementById('openAwardsBtn');
    const awards = compute2026Awards(snap);

    if (!awards || awards.memberCount === 0) {
      if (section) section.classList.add('is-hidden');
      if (openBtn) openBtn.classList.add('is-hidden');
      if (banner && banner.dataset) banner.dataset.galaSig = '';
      return;
    }

    if (openBtn) openBtn.classList.remove('is-hidden');
    if (section) section.classList.toggle('is-hidden', Boolean(state.galaCollapsed));

    if (banner) {
      const statsText = `全年 ${formatTokensDisplay(awards.siteYearTokens.toString())} · ${fmtUsdCompact(awards.siteYearCostMicro)}`;
      if (!banner.dataset || banner.dataset.galaSig !== statsText) {
        if (banner.dataset) banner.dataset.galaSig = statsText;
        clearChildren(banner);

        const left = el('div', 'gala-banner-left');
        const titleRow = el('div', 'gala-banner-title-row');
        titleRow.append(
          el('span', 'gala-badge', '2026 收官盛典'),
          el('h2', 'gala-banner-title', '年终 & 12 月颁奖台')
        );
        left.append(titleRow, el('p', 'gala-banner-stats', statsText));

        const actions = el('div', 'gala-banner-actions');
        const revealBtn = el('button', 'btn btn-red', '揭晓奖项');
        revealBtn.type = 'button';
        revealBtn.addEventListener('click', () => openAwardsModal('headline'));

        const copyBtn = el('button', 'btn btn-outline', '复制战报');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          const curAwards = compute2026Awards(state.snapshot);
          const ok = await copyTextWithFallback(buildGalaAnnouncementText(curAwards));
          if (ok) {
            copyBtn.textContent = '已复制 ✓';
            setTimeout(() => { copyBtn.textContent = '复制战报'; }, 2200);
          }
        });

        const collapseBtn = el('button', 'btn btn-ghost btn-compact', '收起');
        collapseBtn.type = 'button';
        collapseBtn.addEventListener('click', () => {
          state.galaCollapsed = true;
          writeGalaCollapsed(true);
          if (section) section.classList.add('is-hidden');
        });

        actions.append(revealBtn, copyBtn, collapseBtn);
        banner.append(left, actions);
      }
    }

    const modal = document.getElementById('awardsModal');
    if (modal && modal.classList && !modal.classList.contains('is-hidden')) {
      renderAwardsModal(state.galaHighlightId);
    }
  }

  state.galaCollapsed = readGalaCollapsed();
  const openAwardsBtnEl = document.getElementById('openAwardsBtn');
  if (openAwardsBtnEl) {
    openAwardsBtnEl.addEventListener('click', () => openAwardsModal('headline'));
  }
  for (const tabBtn of document.querySelectorAll('[data-gala-tab]')) {
    tabBtn.addEventListener('click', () => {
      state.galaTab = tabBtn.dataset.galaTab === 'roster' ? 'roster' : 'headline';
      state.galaHighlightId = null;
      renderAwardsModal(null);
    });
  }
  const copyGalaTextBtn = document.getElementById('copyGalaTextBtn');
  if (copyGalaTextBtn) {
    copyGalaTextBtn.addEventListener('click', async () => {
      const awards = compute2026Awards(state.snapshot);
      const ok = await copyTextWithFallback(buildGalaAnnouncementText(awards));
      if (ok) {
        copyGalaTextBtn.textContent = '已复制群聊文案 ✓';
        showGalaActionMsg('已复制完整颁奖词到剪贴板 ✓');
        setTimeout(() => { copyGalaTextBtn.textContent = '复制群聊颁奖词'; }, 2500);
      } else {
        showGalaActionMsg('复制失败，请手动检查剪贴板权限');
      }
    });
  }
  const downloadGalaPosterBtn = document.getElementById('downloadGalaPosterBtn');
  if (downloadGalaPosterBtn) {
    downloadGalaPosterBtn.addEventListener('click', () => {
      const awards = compute2026Awards(state.snapshot);
      downloadGalaPoster(awards);
    });
  }
  const awardsModalEl = document.getElementById('awardsModal');
  if (awardsModalEl) {
    awardsModalEl.addEventListener('click', (ev) => {
      if (ev && ev.target === awardsModalEl) closeModal('awardsModal');
    });
  }
  document.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape') {
      const modal = document.getElementById('awardsModal');
      if (modal && modal.classList && !modal.classList.contains('is-hidden')) {
        closeModal('awardsModal');
      }
    }
  });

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

  // --- Section 1.95 & Modal 5: 2026 New Year Raffle Arena ---
  const RAFFLE_COLLAPSED_KEY = 'token-rank:raffle2026:collapsed';
  const RAFFLE_SEEN_DRAW_KEY = 'token-rank:raffle2026:seenDrawId';
  const RAFFLE_DOMAIN_PREFIX = 'TOKEN_RANK_2026_RAFFLE_V1';
  const RAFFLE_ALGO_ID = 'SHA256-MAX-V1';
  const RAFFLE_PRIZE_LABELS = {
    chatgpt_plus: 'ChatGPT Plus',
    gemini_pro: 'Gemini Pro'
  };
  const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function sha256HexUtf8(text) {
    const bytes = [];
    for (const ch of String(text)) {
      const cp = ch.codePointAt(0);
      if (cp <= 0x7F) {
        bytes.push(cp);
      } else if (cp <= 0x7FF) {
        bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
      } else if (cp <= 0xFFFF) {
        bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      } else {
        bytes.push(
          0xF0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3F),
          0x80 | ((cp >> 6) & 0x3F),
          0x80 | (cp & 0x3F)
        );
      }
    }
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while ((bytes.length % 64) !== 56) bytes.push(0);
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    bytes.push(
      (hi >>> 24) & 0xFF, (hi >>> 16) & 0xFF, (hi >>> 8) & 0xFF, hi & 0xFF,
      (lo >>> 24) & 0xFF, (lo >>> 16) & 0xFF, (lo >>> 8) & 0xFF, lo & 0xFF
    );

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Array(64);

    for (let off = 0; off < bytes.length; off += 64) {
      for (let i = 0; i < 16; i += 1) {
        const j = off + i * 4;
        w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i += 1) {
        const x = w[i - 15];
        const y = w[i - 2];
        const s0 = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) >>> 0;
        const s1 = (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) >>> 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i += 1) {
        const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
        const ch = ((e & f) ^ ((~e) & g)) >>> 0;
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
        const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e;
        e = (d + temp1) >>> 0;
        d = c; c = b; b = a;
        a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map((n) => (n >>> 0).toString(16).padStart(8, '0'))
      .join('');
  }

  function sanitizeSimPassphrase(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/\s+/g, ' ')
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim();
  }

  function readRaffleCollapsed() {
    try { return localStorage.getItem(RAFFLE_COLLAPSED_KEY) === '1'; } catch (_) { return false; }
  }

  function writeRaffleCollapsed(flag) {
    try {
      if (flag) localStorage.setItem(RAFFLE_COLLAPSED_KEY, '1');
      else localStorage.removeItem(RAFFLE_COLLAPSED_KEY);
    } catch (_) {}
  }

  function readRaffleSeenDrawId() {
    try { return localStorage.getItem(RAFFLE_SEEN_DRAW_KEY) || ''; } catch (_) { return ''; }
  }

  function writeRaffleSeenDrawId(drawId) {
    try {
      if (drawId) localStorage.setItem(RAFFLE_SEEN_DRAW_KEY, String(drawId));
      else localStorage.removeItem(RAFFLE_SEEN_DRAW_KEY);
    } catch (_) {}
  }

  function secureRandomInt(maxExclusive) {
    if (!Number.isFinite(maxExclusive) || maxExclusive <= 1) return 0;
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
      let val = 0;
      do {
        crypto.getRandomValues(buf);
        val = buf[0];
      } while (val >= limit);
      return val % maxExclusive;
    }
    return Math.floor(Math.random() * maxExclusive);
  }

  function prefersReducedMotion() {
    try {
      return Boolean(
        typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    } catch (_) {
      return false;
    }
  }

  function computeLocalDominantVendor(member) {
    if (!member) return 'none';
    const models = (member.periods && member.periods.allTime && Array.isArray(member.periods.allTime.models) && member.periods.allTime.models.length > 0)
      ? member.periods.allTime.models
      : (member.periods && member.periods.month && Array.isArray(member.periods.month.models) ? member.periods.month.models : []);
    let oa = 0n;
    let gg = 0n;
    let an = 0n;
    let total = 0n;
    for (const item of models) {
      const tok = parseBigIntSafe(item && item.totalTokens);
      if (tok <= 0n) continue;
      total += tok;
      const v = resolveAiVendor(item && item.name);
      if (v.id === 'openai') oa += tok;
      else if (v.id === 'gemini') gg += tok;
      else if (v.id === 'claude') an += tok;
    }
    if (total <= 0n) return 'none';
    const other = total - (oa + gg + an);
    const ranked = [
      { key: 'openai', tok: oa },
      { key: 'google', tok: gg },
      { key: 'anthropic', tok: an },
      { key: 'other', tok: other > 0n ? other : 0n }
    ].sort((a, b) => (b.tok > a.tok ? 1 : b.tok < a.tok ? -1 : 0));
    const top = ranked[0];
    if (top.tok * 100n < total * 55n) return 'balanced';
    return top.key;
  }

  function getRaffleRoast(winner, prizeKey) {
    const id = winner && winner.id ? String(winner.id) : '';
    const vendor = winner && winner.dominantVendor ? String(winner.dominantVendor) : 'none';
    const isGpt = prizeKey === 'chatgpt_plus';
    if (id === 'owner') {
      return isGpt
        ? '站长抽中自己？！公开种子哈希铁证如山绝无黑幕——左手刚氪完旗舰账单，右手再给自己续一张 Plus，建议群友起哄让老板大气重抽！'
        : '站长喜提自家奖池 Gemini Pro！公开哈希全场可验，至于发给自己还是群里加赛一轮，全看群友起哄声有多大！';
    }
    if (vendor === 'openai') {
      return isGpt
        ? '纯血 OpenAI 铁杆死忠喜提本命月卡，奥特曼连夜发来贺电：信仰充值成功，Codex 继续冒火星！'
        : '重度 OpenAI 钉子户竟然翻牌 Gemini Pro？！跨年夜上演世纪大叛变，劈柴哥笑出了声！';
    }
    if (vendor === 'google') {
      return isGpt
        ? 'Gemini 护法跨年夜公然投奔奥特曼阵营！劈柴哥连夜挽留未果，从此开启双修之路！'
        : '重度 Gemini 党精准命中本命神装！百万上下文继续狂飙，这波属于专业对口！';
    }
    if (vendor === 'anthropic') {
      return isGpt
        ? '平时主力狂烧 Claude，抽奖反手白嫖奥特曼月卡——拿隔壁的粮养自家的码，算盘珠子崩脸上了！'
        : 'Claude 主力党顺手牵走劈柴哥的 Gemini Pro，三大厂雨露均沾，端水大师实至名归！';
    }
    if (vendor === 'other') {
      return isGpt
        ? '平时靠高性价比开源模型极致省钱修仙，跨年反手白嫖一张 ChatGPT Plus——省钱仙人下山进货了！'
        : '平时精打细算烧着开源模型，转头抽走劈柴哥的 Gemini Pro——省钱仙人今天终于奢侈一把！';
    }
    return isGpt
      ? '全栈端水大师翻牌 ChatGPT Plus！推理写码两开花，2027 算力火力全开！'
      : '多修玩家翻牌 Gemini Pro！超长上下文收入囊中，2027 算力再上一层楼！';
  }

  function getActiveRaffleMembers() {
    const snapMembers = (state.snapshot && Array.isArray(state.snapshot.members)) ? state.snapshot.members : [];
    const deduped = new Map();
    for (const m of snapMembers) {
      if (!m || typeof m !== 'object') continue;
      const id = String(m.id || '').trim();
      const nickname = String(m.nickname || m.id || '?').trim();
      if (!id || !nickname || deduped.has(id)) continue;
      deduped.set(id, {
        id,
        nickname,
        avatarColor: m.avatarColor || '#FF4D9D',
        avatarUrl: m.avatarUrl || '',
        dominantVendor: computeLocalDominantVendor(m),
        scorePrefix: ''
      });
    }
    return Array.from(deduped.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  function formatRaffleOdds(n) {
    const count = Math.max(1, Number(n) || 1);
    const pct = ((100 / count)).toFixed(1);
    return `1/${count} · ${pct}%`;
  }

  function getCurrentRaffleDrawForView() {
    if (state.raffleViewMode === 'sim' && state.raffleSimDraw) {
      return state.raffleSimDraw;
    }
    if (state.raffle && state.raffle.status === 'drawn' && state.raffle.draw) {
      return state.raffle.draw;
    }
    return null;
  }

  function getRaffleRosterForView(draw) {
    if (draw && Array.isArray(draw.rankings) && draw.rankings.length > 0) {
      return [...draw.rankings].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    }
    return getActiveRaffleMembers();
  }

  function getRafflePrizeBannerLabel(draw) {
    if (!draw) return '';
    if (draw.prizeChoice === 'chatgpt_plus') return '已翻牌 ChatGPT Plus';
    if (draw.prizeChoice === 'gemini_pro') return '已翻牌 Gemini Pro';
    return 'ChatGPT Plus / Gemini Pro 任选';
  }

  function showRaffleActionMsg(text) {
    const msgEl = document.getElementById('raffleActionMsg');
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.classList.remove('is-hidden');
    if (state.raffleActionTimer) clearTimeout(state.raffleActionTimer);
    state.raffleActionTimer = setTimeout(() => {
      const node = document.getElementById('raffleActionMsg');
      if (node) node.classList.add('is-hidden');
      state.raffleActionTimer = null;
    }, 3200);
  }

  function showAdminRaffleMsg(text, isError = false) {
    const msgEl = document.getElementById('adminRaffleMsg');
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.classList.toggle('is-error', Boolean(isError));
    msgEl.classList.remove('is-hidden');
  }

  function setRaffleSprites(gptFrame, geminiFrame) {
    const gpt = document.getElementById('raffleSpriteGpt');
    const gem = document.getElementById('raffleSpriteGemini');
    if (gpt) {
      const nextSrc = `/cast-assets/chatgpt-${gptFrame}.webp`;
      if (gpt.getAttribute('src') !== nextSrc) gpt.src = nextSrc;
    }
    if (gem) {
      const nextSrc = `/cast-assets/gemini-${geminiFrame}.webp`;
      if (gem.getAttribute('src') !== nextSrc) gem.src = nextSrc;
    }
  }

  function cancelRaffleAnimation() {
    if (Array.isArray(state.raffleAnimTimers)) {
      for (const tid of state.raffleAnimTimers) {
        clearTimeout(tid);
      }
    }
    state.raffleAnimTimers = [];
    state.raffleAnimating = false;
    const stage = document.getElementById('raffleVsStage');
    if (stage) stage.classList.remove('is-counter-burst');
  }

  function scheduleRaffleTimer(fn, delayMs) {
    const tid = setTimeout(() => {
      state.raffleAnimTimers = state.raffleAnimTimers.filter((x) => x !== tid);
      fn();
    }, delayMs);
    state.raffleAnimTimers.push(tid);
    return tid;
  }

  function buildRaffleLocalSimDraw(rawPassphrase) {
    const roster = getActiveRaffleMembers();
    if (roster.length === 0) return null;
    const simInput = document.getElementById('raffleSimPassphraseInput');
    const sourcePhrase = rawPassphrase !== undefined ? rawPassphrase : (simInput ? simInput.value : '');
    const cleanedPhrase = sanitizeSimPassphrase(sourcePhrase);

    if (cleanedPhrase.length > 0) {
      const scored = roster.map((m) => {
        const fullHash = sha256HexUtf8(`${RAFFLE_DOMAIN_PREFIX}|${cleanedPhrase}|${m.id}`);
        return {
          ...m,
          scorePrefix: fullHash.slice(0, 8),
          fullHash
        };
      });
      scored.sort((a, b) => (
        a.fullHash < b.fullHash ? 1
          : a.fullHash > b.fullHash ? -1
            : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      ));
      const rankings = scored.map((c, idx) => ({
        rank: idx + 1,
        id: c.id,
        nickname: c.nickname,
        avatarColor: c.avatarColor,
        avatarUrl: c.avatarUrl,
        dominantVendor: c.dominantVendor,
        scorePrefix: c.scorePrefix
      }));
      return {
        isSim: true,
        drawId: `sim_pwd_${Date.now()}`,
        round: 0,
        drawnAt: new Date().toISOString(),
        algorithm: RAFFLE_ALGO_ID,
        domainPrefix: RAFFLE_DOMAIN_PREFIX,
        seedMode: 'passphrase',
        seedPublic: cleanedPhrase,
        poolSize: rankings.length,
        prizeChoice: null,
        winner: { ...rankings[0] },
        runnerUp: rankings.length > 1 ? { ...rankings[1] } : null,
        rankings
      };
    }

    const pool = [...roster];
    // Fisher-Yates shuffle with unbiased crypto RNG (or Math.random fallback)
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = secureRandomInt(i + 1);
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }
    const winner = pool[0];
    const runnerUp = pool.length > 1 ? pool[1] : null;
    return {
      isSim: true,
      drawId: `sim_${Date.now()}`,
      round: 0,
      drawnAt: new Date().toISOString(),
      algorithm: 'LOCAL-SIM',
      domainPrefix: 'SIM',
      seedMode: 'random',
      seedPublic: '留空真随机（不计入正式结果）',
      poolSize: pool.length,
      prizeChoice: null,
      winner,
      runnerUp,
      rankings: pool.map((m, idx) => ({ ...m, rank: idx + 1 }))
    };
  }

  function triggerRaffleSimulation() {
    const simDraw = buildRaffleLocalSimDraw();
    if (!simDraw) return;
    state.raffleViewMode = 'sim';
    state.raffleSimDraw = simDraw;
    state.raffleSelectedPrize = 'chatgpt_plus';
    startRaffleAnimation(simDraw);
  }

  function getWinnerGalaTitle(memberId) {
    if (!memberId) return '';
    try {
      const awards = compute2026Awards(state.snapshot);
      if (awards && awards.rosterById && awards.rosterById.has(memberId)) {
        return awards.rosterById.get(memberId).title || '';
      }
    } catch (_) {}
    return '';
  }

  function buildRaffleAnnouncementText(draw) {
    if (!draw || !draw.winner) return '';
    const odds = formatRaffleOdds(draw.poolSize);
    const prizeText = getRafflePrizeBannerLabel(draw);
    const chosenKey = draw.prizeChoice || 'chatgpt_plus';
    const lines = [
      `🎉【TOKEN RANK 跨年算力欧皇喜报 · 第 ${draw.round || 1} 轮】`,
      `🏆 天选欧皇：${draw.winner.nickname}（${odds} 等概率中奖）`,
      `🎁 跨年大奖：${prizeText}`
    ];
    if (draw.runnerUp && draw.runnerUp.nickname) {
      lines.push(`😱 惜败亚军：${draw.runnerUp.nickname}（差半步被双神反击跳格！）`);
    }
    lines.push(`💬 ${getRaffleRoast(draw.winner, chosenKey)}`);
    lines.push('');
    lines.push(`🔒 公平验算（${draw.algorithm || 'SHA256-MAX-V1'}）`);
    lines.push(`公开种子：${draw.seedPublic || '--'}`);
    lines.push(`#1 哈希前 8 位：${draw.winner.scorePrefix || '--'}`);
    lines.push(`验算公式：SHA-256("${draw.domainPrefix || 'TOKEN_RANK_2026_RAFFLE_V1'}|" + 公开种子 + "|" + 成员ID)`);
    return lines.join('\n');
  }

  function downloadRafflePoster(draw) {
    if (!draw || !draw.winner) return;
    const W = 1080;
    const PAD = 52;
    const INNER_W = W - PAD * 2;
    const FONT_SANS = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    const FONT_MONO = 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace';

    const prizeKey = draw.prizeChoice || 'chatgpt_plus';
    const prizeLabel = draw.prizeChoice
      ? `欧皇已钦定：${RAFFLE_PRIZE_LABELS[draw.prizeChoice]}`
      : 'ChatGPT Plus / Gemini Pro 任选其一';
    const roastText = getRaffleRoast(draw.winner, prizeKey);
    const galaTitle = getWinnerGalaTitle(draw.winner.id);

    const measureCanvas = document.createElement('canvas');
    const mCtx = measureCanvas.getContext('2d');
    if (!mCtx) {
      showRaffleActionMsg('当前浏览器不支持生成喜报海报');
      return;
    }

    mCtx.font = `700 22px ${FONT_SANS}`;
    const roastLines = wrapCanvasText(mCtx, roastText, INNER_W - 88);
    const seedDisplay = String(draw.seedPublic || '--');
    const seedPreview = seedDisplay.length > 180 ? `${seedDisplay.slice(0, 180)}...（共 ${seedDisplay.length} 字）` : seedDisplay;
    mCtx.font = `700 17px ${FONT_MONO}`;
    const seedLines = wrapCanvasText(mCtx, `公开种子：${seedPreview}   ｜   #1 哈希：${draw.winner.scorePrefix || '--'}`, INNER_W - 52);
    const proofFormula = `SHA-256("${draw.domainPrefix || 'TOKEN_RANK_2026_RAFFLE_V1'}|" + 公开种子 + "|" + 成员ID)`;
    mCtx.font = `700 16px ${FONT_MONO}`;
    const formulaLines = wrapCanvasText(mCtx, proofFormula, INNER_W - 80);

    const topBarH = 18;
    const headerH = 170;
    const winnerCardH = galaTitle ? 210 : 178;
    const prizeCardH = 112 + roastLines.length * 32 + 34;
    const runnerH = draw.runnerUp ? 84 : 0;
    const proofH = 96 + seedLines.length * 25 + formulaLines.length * 24;
    const footerH = 76;
    const H = topBarH + 38 + headerH + 24 + winnerCardH + 22 + prizeCardH + (runnerH ? 20 + runnerH : 0) + 22 + proofH + footerH;

    const canvas = document.createElement('canvas');
    const scale = 2;
    canvas.width = W * scale;
    canvas.height = H * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      showRaffleActionMsg('当前浏览器不支持导出 PNG');
      return;
    }
    ctx.scale(scale, scale);

    // Background cream
    ctx.fillStyle = '#FAF6F0';
    ctx.fillRect(0, 0, W, H);

    // Kessoku 4-color top bar
    const segColors = ['#FF4D9D', '#FFD000', '#1E5EFF', '#FF2E3B'];
    segColors.forEach((hex, idx) => {
      ctx.fillStyle = hex;
      ctx.fillRect((W / 4) * idx, 0, W / 4 + 1, topBarH);
    });

    let y = topBarH + 38;
    // Badge
    drawRoundedRectPath(ctx, PAD, y, 240, 40, 20);
    ctx.fillStyle = '#FF2E3B';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#111115';
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `900 18px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`第 ${draw.round || 1} 轮 · 公平开奖`, PAD + 120, y + 20);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    ctx.fillStyle = '#111115';
    ctx.font = `900 48px ${FONT_SANS}`;
    ctx.fillText('TOKEN RANK', PAD, y + 54);
    ctx.font = `900 36px ${FONT_SANS}`;
    ctx.fillText('跨年算力欧皇喜报', PAD, y + 114);
    y += headerH + 24;

    // Winner Hero Card
    ctx.fillStyle = '#111115';
    drawRoundedRectPath(ctx, PAD + 6, y + 6, INNER_W, winnerCardH, 18);
    ctx.fill();
    ctx.fillStyle = '#FFD000';
    drawRoundedRectPath(ctx, PAD, y, INNER_W, winnerCardH, 18);
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#111115';
    ctx.stroke();

    drawPosterAvatarBadge(ctx, draw.winner, PAD + 34, y + Math.round((winnerCardH - 108) / 2), 108);
    const wx = PAD + 168;
    ctx.fillStyle = '#111115';
    ctx.font = `900 20px ${FONT_MONO}`;
    ctx.fillText(`天选欧皇 · 全员 ${formatRaffleOdds(draw.poolSize)}`, wx, y + 32);
    ctx.font = `900 50px ${FONT_SANS}`;
    ctx.fillText(String(draw.winner.nickname || ''), wx, y + 68);
    if (galaTitle) {
      ctx.font = `800 20px ${FONT_SANS}`;
      const pillW = Math.min(INNER_W - 210, ctx.measureText(galaTitle).width + 36);
      drawRoundedRectPath(ctx, wx, y + 136, pillW, 38, 19);
      ctx.fillStyle = '#111115';
      ctx.fill();
      ctx.fillStyle = '#FFD000';
      ctx.fillText(galaTitle, wx + 18, y + 144);
    }
    y += winnerCardH + 22;

    // Prize + Roast Card
    ctx.fillStyle = '#111115';
    drawRoundedRectPath(ctx, PAD + 6, y + 6, INNER_W, prizeCardH, 16);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    drawRoundedRectPath(ctx, PAD, y, INNER_W, prizeCardH, 16);
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#111115';
    ctx.stroke();
    ctx.fillStyle = draw.prizeChoice === 'gemini_pro' ? '#1E5EFF' : (draw.prizeChoice === 'chatgpt_plus' ? '#10A37F' : '#FF4D9D');
    ctx.fillRect(PAD + 2, y + 2, INNER_W - 4, 14);

    ctx.fillStyle = '#111115';
    ctx.font = `900 30px ${FONT_SANS}`;
    ctx.fillText(prizeLabel, PAD + 36, y + 34);

    const roastBoxY = y + 86;
    const roastBoxH = roastLines.length * 32 + 28;
    drawRoundedRectPath(ctx, PAD + 30, roastBoxY, INNER_W - 60, roastBoxH, 12);
    ctx.fillStyle = '#FAF6F0';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#111115';
    ctx.stroke();

    ctx.fillStyle = '#111115';
    ctx.font = `700 22px ${FONT_SANS}`;
    roastLines.forEach((ln, li) => {
      ctx.fillText(ln, PAD + 44, roastBoxY + 14 + li * 32);
    });
    y += prizeCardH + 20;

    // Runner-up Fake-out Note
    if (draw.runnerUp) {
      drawRoundedRectPath(ctx, PAD, y, INNER_W, runnerH, 14);
      ctx.fillStyle = '#FFE4E6';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#111115';
      ctx.stroke();
      ctx.fillStyle = '#111115';
      ctx.font = `800 22px ${FONT_SANS}`;
      ctx.fillText(`😱 惜败亚军：${draw.runnerUp.nickname} · 差半步被双神反击跳格！`, PAD + 28, y + 28);
      y += runnerH + 22;
    }

    // Fairness Proof Receipt
    drawRoundedRectPath(ctx, PAD, y, INNER_W, proofH, 14);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#111115';
    ctx.stroke();
    ctx.fillStyle = '#111115';
    ctx.font = `900 18px ${FONT_MONO}`;
    const modeLabel = draw.seedMode === 'passphrase' ? '群友口令公开种子' : '服务端加密真随机种子';
    ctx.fillText(`公平验算凭据 · ${draw.algorithm || 'SHA256-MAX-V1'} · ${modeLabel}`, PAD + 26, y + 22);
    ctx.font = `700 17px ${FONT_MONO}`;
    seedLines.forEach((ln, li) => {
      ctx.fillText(ln, PAD + 26, y + 54 + li * 25);
    });
    const formulaTop = y + 54 + seedLines.length * 25 + 10;
    ctx.fillStyle = '#52525B';
    ctx.font = `700 16px ${FONT_MONO}`;
    formulaLines.forEach((ln, li) => {
      ctx.fillText(ln, PAD + 26, formulaTop + li * 24);
    });
    y += proofH;

    // Footer
    ctx.fillStyle = '#52525B';
    ctx.font = `800 18px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText('token.nosleeplu.com · 2026 跨年纪念', W / 2, y + 26);

    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => {
        if (!blob) {
          showRaffleActionMsg('生成喜报海报失败，请重试');
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'TOKEN_RANK_跨年欧皇喜报.png';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showRaffleActionMsg('喜报海报已开始下载 ✓');
      }, 'image/png');
    } else {
      showRaffleActionMsg('当前浏览器不支持导出 PNG');
    }
  }

  function renderRaffleBanner() {
    const section = document.getElementById('raffleSection');
    const banner = document.getElementById('raffleBanner');
    const openBtn = document.getElementById('openRaffleBtn');
    const members = getActiveRaffleMembers();
    const isDrawn = state.raffle && state.raffle.status === 'drawn' && state.raffle.draw && state.raffle.draw.winner;

    if (!isDrawn && members.length === 0) {
      if (section) section.classList.add('is-hidden');
      if (openBtn) openBtn.classList.add('is-hidden');
      if (banner && banner.dataset) banner.dataset.raffleSig = '';
      return;
    }

    if (openBtn) openBtn.classList.remove('is-hidden');
    if (section) section.classList.toggle('is-hidden', Boolean(state.raffleCollapsed));

    if (!banner) return;
    const sig = isDrawn
      ? `drawn|${state.raffle.draw.drawId}|${state.raffle.draw.prizeChoice || ''}|${state.raffle.draw.winner.nickname}`
      : `idle|${members.length}`;
    if (banner.dataset && banner.dataset.raffleSig === sig) return;
    if (banner.dataset) banner.dataset.raffleSig = sig;

    banner.classList.toggle('is-drawn', Boolean(isDrawn));
    clearChildren(banner);

    const left = el('div', 'raffle-banner-left');
    const titleRow = el('div', 'raffle-banner-title-row');
    const actions = el('div', 'raffle-banner-actions');

    if (isDrawn) {
      const draw = state.raffle.draw;
      titleRow.append(
        el('span', 'raffle-badge is-drawn', '欧皇诞生'),
        el('h2', 'raffle-banner-title', `恭喜 ${draw.winner.nickname} 斩获跨年大奖`)
      );
      left.append(
        titleRow,
        el('p', 'raffle-banner-stats', `${getRafflePrizeBannerLabel(draw)} · 公开种子可验算`)
      );

      const replayBtn = el('button', 'btn btn-yellow', '开奖回放');
      replayBtn.type = 'button';
      replayBtn.addEventListener('click', () => openRaffleModal({ mode: 'official', replay: false }));

      const copyBtn = el('button', 'btn btn-outline', '复制喜报');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(buildRaffleAnnouncementText(state.raffle.draw));
        if (ok) {
          copyBtn.textContent = '已复制 ✓';
          setTimeout(() => { copyBtn.textContent = '复制喜报'; }, 2200);
        }
      });

      const collapseBtn = el('button', 'btn btn-ghost btn-compact', '收起');
      collapseBtn.type = 'button';
      collapseBtn.addEventListener('click', () => {
        state.raffleCollapsed = true;
        writeRaffleCollapsed(true);
        if (section) section.classList.add('is-hidden');
      });
      actions.append(replayBtn, copyBtn, collapseBtn);
    } else {
      const n = members.length;
      titleRow.append(
        el('span', 'raffle-badge', '跨年福利'),
        el('h2', 'raffle-banner-title', 'GPT Plus / Gemini Pro 欧皇擂台')
      );
      left.append(
        titleRow,
        el('p', 'raffle-banner-stats', `全员 ${n} 人 · 每人 1/${n} 等概率拼手气`)
      );

      const enterBtn = el('button', 'btn btn-pink', '试手气 / 进擂台');
      enterBtn.type = 'button';
      enterBtn.addEventListener('click', () => openRaffleModal({ mode: 'sim', replay: false }));

      const collapseBtn = el('button', 'btn btn-ghost btn-compact', '收起');
      collapseBtn.type = 'button';
      collapseBtn.addEventListener('click', () => {
        state.raffleCollapsed = true;
        writeRaffleCollapsed(true);
        if (section) section.classList.add('is-hidden');
      });
      actions.append(enterBtn, collapseBtn);
    }

    banner.append(left, actions);
  }

  function syncRaffleGodPrizeHighlight(prizeKey) {
    const gptCard = document.getElementById('raffleGodGpt');
    const gemCard = document.getElementById('raffleGodGemini');
    if (gptCard) gptCard.classList.toggle('is-active-prize', prizeKey === 'chatgpt_plus');
    if (gemCard) gemCard.classList.toggle('is-active-prize', prizeKey === 'gemini_pro');
  }

  function renderRaffleResultCard(draw) {
    const card = document.getElementById('raffleResultCard');
    if (!card) return;
    if (!draw || !draw.winner || state.raffleAnimPhase !== 'revealed') {
      card.classList.add('is-hidden');
      syncRaffleGodPrizeHighlight('');
      clearChildren(card);
      return;
    }

    const isOfficial = !draw.isSim;
    const defaultPrize = (isOfficial && (draw.prizeChoice === 'chatgpt_plus' || draw.prizeChoice === 'gemini_pro'))
      ? draw.prizeChoice
      : (state.raffleSelectedPrize === 'gemini_pro' ? 'gemini_pro' : 'chatgpt_plus');
    state.raffleSelectedPrize = defaultPrize;
    syncRaffleGodPrizeHighlight(defaultPrize);

    card.classList.remove('is-hidden');
    card.classList.toggle('is-sim', !isOfficial);
    clearChildren(card);

    // Top row: Winner Podium Head + Inline Compact Tools (Proof / Copy / Poster)
    const topRow = el('div', 'raffle-podium-top');
    const head = el('div', 'raffle-podium-head');
    head.appendChild(buildAvatarNode(draw.winner.nickname, draw.winner.avatarColor, draw.winner.avatarUrl));
    const meta = el('div', 'raffle-podium-meta');
    const nameRow = el('div', 'raffle-podium-name-row');
    nameRow.appendChild(el('h3', 'raffle-podium-name', draw.winner.nickname));
    const galaTitle = getWinnerGalaTitle(draw.winner.id);
    if (galaTitle) nameRow.appendChild(el('span', 'gala-title-pill', galaTitle));
    if (!isOfficial) nameRow.appendChild(el('span', 'raffle-sim-pill', '模拟演练 · 非正式开奖'));
    meta.appendChild(nameRow);
    const runnerLine = draw.runnerUp
      ? `差半步被反杀惜败：${draw.runnerUp.nickname} · 等概率 ${formatRaffleOdds(draw.poolSize)}`
      : `等概率 ${formatRaffleOdds(draw.poolSize)}`;
    meta.appendChild(el('p', 'raffle-runner-gag', runnerLine));
    head.appendChild(meta);
    topRow.appendChild(head);

    const tools = el('div', 'raffle-podium-tools');
    const showHashProof = isOfficial || draw.seedMode === 'passphrase';
    let proofToggle = null;
    let proofBox = null;

    if (showHashProof) {
      proofToggle = el('button', 'btn btn-ghost btn-compact', state.raffleProofOpen ? '收起凭据 ▴' : '哈希凭据 ▾');
      proofToggle.type = 'button';
      proofToggle.id = 'raffleProofToggle';
      proofToggle.setAttribute('aria-expanded', state.raffleProofOpen ? 'true' : 'false');
      tools.appendChild(proofToggle);
    }

    if (isOfficial) {
      const copyBtn = el('button', 'btn btn-yellow btn-compact', '复制喜报');
      copyBtn.type = 'button';
      copyBtn.id = 'copyRaffleTextBtn';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyTextWithFallback(buildRaffleAnnouncementText(draw));
        if (ok) {
          copyBtn.textContent = '已复制 ✓';
          showRaffleActionMsg('已复制开奖喜报到剪贴板 ✓');
          setTimeout(() => { copyBtn.textContent = '复制喜报'; }, 2400);
        } else {
          showRaffleActionMsg('复制失败，请检查剪贴板权限');
        }
      });

      const posterBtn = el('button', 'btn btn-pink btn-compact', '喜报海报');
      posterBtn.type = 'button';
      posterBtn.id = 'downloadRafflePosterBtn';
      posterBtn.addEventListener('click', () => downloadRafflePoster(draw));

      tools.append(copyBtn, posterBtn);
    }

    if (tools.firstChild) {
      topRow.appendChild(tools);
    }
    card.appendChild(topRow);

    // Two Interactive Prize Cards
    const prizeGrid = el('div', 'raffle-prize-grid');
    const roastBox = el('div', 'raffle-roast-box', getRaffleRoast(draw.winner, defaultPrize));
    const prizeDefs = [
      { key: 'chatgpt_plus', label: '选 ChatGPT Plus', cls: 'is-gpt' },
      { key: 'gemini_pro', label: '选 Gemini Pro', cls: 'is-gemini' }
    ];
    for (const p of prizeDefs) {
      const btn = el('button', `raffle-prize-btn ${p.cls}${defaultPrize === p.key ? ' is-selected' : ''}`);
      btn.type = 'button';
      const pHead = el('div', 'raffle-prize-head');
      pHead.appendChild(el('span', 'raffle-prize-name', p.label));
      if (isOfficial && draw.prizeChoice === p.key) {
        pHead.appendChild(el('span', 'raffle-prize-picked', '欧皇已钦定 ✓'));
      }
      btn.appendChild(pHead);
      btn.addEventListener('click', () => {
        state.raffleSelectedPrize = p.key;
        syncRaffleGodPrizeHighlight(p.key);
        for (const sibling of prizeGrid.children) {
          sibling.classList.remove('is-selected');
        }
        btn.classList.add('is-selected');
        roastBox.textContent = getRaffleRoast(draw.winner, p.key);
      });
      prizeGrid.appendChild(btn);
    }
    card.append(prizeGrid, roastBox);

    // Floating Overlay Fairness Hash Proof (does not expand modal height)
    if (showHashProof && proofToggle) {
      proofBox = el('div', `raffle-proof-box${state.raffleProofOpen ? '' : ' is-hidden'}`);
      proofBox.id = 'raffleProofBox';
      const roundLine = isOfficial
        ? `开奖轮次：第 ${draw.round} 轮 ｜ 方式：${draw.seedMode === 'passphrase' ? '群友口令公开种子' : '服务端加密真随机种子'}`
        : '演练模式：模拟口令验算（与正式开奖 100% 同源公式，同口令同结果）';
      const headBar = el('div', 'raffle-proof-head');
      headBar.appendChild(el('p', 'raffle-proof-line', roundLine));
      const closeProofBtn = el('button', 'btn btn-outline btn-compact', '收起');
      closeProofBtn.type = 'button';
      closeProofBtn.addEventListener('click', () => {
        state.raffleProofOpen = false;
        proofToggle.textContent = '哈希凭据 ▾';
        proofToggle.setAttribute('aria-expanded', 'false');
        proofBox.classList.add('is-hidden');
      });
      headBar.appendChild(closeProofBtn);
      proofBox.append(
        headBar,
        el('p', 'raffle-proof-line', `公开种子：${draw.seedPublic || '--'}`),
        el('p', 'raffle-proof-line', `验算公式：SHA-256("${draw.domainPrefix || 'TOKEN_RANK_2026_RAFFLE_V1'}|" + 公开种子 + "|" + 成员ID) 按十六进制降序取第 1 名（严格 1/${draw.poolSize} 等概率）`)
      );
      if (Array.isArray(draw.rankings) && draw.rankings.length > 0) {
        const list = el('div', 'raffle-proof-rankings');
        for (const r of draw.rankings) {
          const row = el('div', `raffle-proof-row${r.rank === 1 ? ' is-top' : ''}`);
          row.append(
            el('span', 'raffle-proof-row-name', `#${r.rank} ${r.nickname}`),
            el('span', 'raffle-proof-row-hex', r.scorePrefix || '--')
          );
          list.appendChild(row);
        }
        proofBox.appendChild(list);
      }

      proofToggle.addEventListener('click', () => {
        state.raffleProofOpen = !state.raffleProofOpen;
        proofToggle.textContent = state.raffleProofOpen ? '收起凭据 ▴' : '哈希凭据 ▾';
        proofToggle.setAttribute('aria-expanded', state.raffleProofOpen ? 'true' : 'false');
        proofBox.classList.toggle('is-hidden', !state.raffleProofOpen);
      });
      card.appendChild(proofBox);
    }
  }

  function renderRaffleModal() {
    const modeBadge = document.getElementById('raffleModeBadge');
    const stage = document.getElementById('raffleVsStage');
    const spotlight = document.getElementById('raffleSpotlight');
    const spotHead = document.getElementById('raffleSpotlightHead');
    const spotBody = document.getElementById('raffleSpotlightBody');
    const grid = document.getElementById('raffleFighterGrid');
    const controlBar = document.getElementById('raffleControlBar');

    const hasOfficial = Boolean(state.raffle && state.raffle.status === 'drawn' && state.raffle.draw && state.raffle.draw.winner);
    const activeDraw = getCurrentRaffleDrawForView();
    const isOfficialView = hasOfficial && state.raffleViewMode === 'official';
    const roster = getRaffleRosterForView(activeDraw);
    const n = roster.length || 1;
    const byId = new Map(roster.map((m) => [m.id, m]));
    const activeMember = state.raffleActiveId ? byId.get(state.raffleActiveId) : null;

    if (modeBadge) {
      modeBadge.classList.remove('is-official', 'is-sim');
      if (isOfficialView) {
        modeBadge.textContent = `正式开奖已锁定 · 第 ${state.raffle.draw.round} 轮`;
        modeBadge.classList.add('is-official');
      } else if (state.raffleViewMode === 'sim' && (state.raffleAnimating || state.raffleSimDraw)) {
        modeBadge.textContent = '模拟试手气 · 娱乐不作数';
        modeBadge.classList.add('is-sim');
      } else {
        modeBadge.textContent = '待正式开奖 · 演练开放中';
      }
    }

    if (stage) {
      stage.classList.toggle('is-counter-burst', state.raffleAnimPhase === 'counter');
    }

    const isRevealed = Boolean(state.raffleAnimPhase === 'revealed' && activeDraw && activeDraw.winner);

    if (spotlight) {
      spotlight.classList.remove('is-brake', 'is-counter', 'is-revealed', 'is-sim-revealed');
      if (state.raffleAnimPhase === 'brake') spotlight.classList.add('is-brake');
      if (state.raffleAnimPhase === 'counter') spotlight.classList.add('is-counter');
      if (isRevealed) {
        spotlight.classList.add('is-revealed');
        if (activeDraw.isSim) spotlight.classList.add('is-sim-revealed');
      }
    }

    if (spotHead && spotBody) {
      spotHead.classList.toggle('is-hidden', isRevealed);
      spotBody.classList.toggle('is-hidden', isRevealed);
      clearChildren(spotBody);
      if (!isRevealed) {
        if (state.raffleAnimPhase === 'spinning') {
          spotHead.textContent = '高速摇号中...';
          if (activeMember) {
            spotBody.append(
              buildAvatarNode(activeMember.nickname, activeMember.avatarColor, activeMember.avatarUrl),
              el('span', 'raffle-spotlight-name', activeMember.nickname)
            );
          }
        } else if (state.raffleAnimPhase === 'brake' && activeDraw && activeDraw.runnerUp) {
          spotHead.textContent = `刹车锁定... 难道是 ${activeDraw.runnerUp.nickname}？！`;
          spotBody.append(
            buildAvatarNode(activeDraw.runnerUp.nickname, activeDraw.runnerUp.avatarColor, activeDraw.runnerUp.avatarUrl),
            el('span', 'raffle-spotlight-name', activeDraw.runnerUp.nickname)
          );
        } else if (state.raffleAnimPhase === 'counter' && activeDraw && activeDraw.winner) {
          spotHead.textContent = '双神反击跳格！欧皇易主！';
          spotBody.append(
            buildAvatarNode(activeDraw.winner.nickname, activeDraw.winner.avatarColor, activeDraw.winner.avatarUrl),
            el('span', 'raffle-spotlight-name', activeDraw.winner.nickname)
          );
        } else {
          spotHead.textContent = `全员 ${roster.length} 人等概率 (1/${n}) · 抽 1 位任选其一`;
          spotBody.appendChild(el('p', 'raffle-spotlight-sub', 'ChatGPT Plus vs Gemini Pro'));
        }
      }
    }

    if (grid) {
      grid.dataset.cols = roster.length > 20 ? '6' : (roster.length > 16 ? '5' : '4');
      clearChildren(grid);
      const oddsShort = `1/${n}`;
      for (const m of roster) {
        const isCursor = state.raffleAnimating && state.raffleActiveId === m.id;
        const isWinner = (state.raffleAnimPhase === 'revealed' || state.raffleAnimPhase === 'counter') && activeDraw && activeDraw.winner && activeDraw.winner.id === m.id;
        const isRunner = (state.raffleAnimPhase === 'revealed' || state.raffleAnimPhase === 'brake') && activeDraw && activeDraw.runnerUp && activeDraw.runnerUp.id === m.id;

        const cls = ['raffle-fighter'];
        if (isCursor) cls.push('is-cursor');
        if (isWinner) cls.push('is-winner');
        else if (isRunner) cls.push('is-runner-up');

        const tile = el('div', cls.join(' '));
        tile.appendChild(buildAvatarNode(m.nickname, m.avatarColor, m.avatarUrl));
        tile.appendChild(el('span', 'raffle-fighter-name', m.nickname));
        const tagText = isWinner ? '欧皇#1' : (isRunner ? '惜败#2' : oddsShort);
        tile.appendChild(el('span', 'raffle-fighter-tag', tagText));
        grid.appendChild(tile);
      }
    }

    if (controlBar) {
      clearChildren(controlBar);
      if (!hasOfficial) {
        const simBtn = el('button', 'btn btn-pink', state.raffleAnimating ? '摇号中...' : `模拟试手气（全员 1/${n} 演练）`);
        simBtn.type = 'button';
        simBtn.disabled = roster.length === 0;
        simBtn.addEventListener('click', triggerRaffleSimulation);
        controlBar.appendChild(simBtn);
      } else if (isOfficialView) {
        const replayBtn = el('button', 'btn btn-yellow', '重播开奖瞬间');
        replayBtn.type = 'button';
        replayBtn.addEventListener('click', () => {
          startRaffleAnimation(state.raffle.draw);
        });
        const simBtn = el('button', 'btn btn-outline', '模拟试手气 / 口令验算');
        simBtn.type = 'button';
        simBtn.addEventListener('click', triggerRaffleSimulation);
        controlBar.append(replayBtn, simBtn);
      } else {
        const againBtn = el('button', 'btn btn-pink', '再试一次手气');
        againBtn.type = 'button';
        againBtn.addEventListener('click', triggerRaffleSimulation);
        const backBtn = el('button', 'btn btn-yellow', '返回正式开奖结果');
        backBtn.type = 'button';
        backBtn.addEventListener('click', () => {
          cancelRaffleAnimation();
          state.raffleViewMode = 'official';
          state.raffleAnimPhase = 'revealed';
          state.raffleActiveId = state.raffle.draw.winner.id;
          state.raffleSelectedPrize = state.raffle.draw.prizeChoice || 'chatgpt_plus';
          setRaffleSprites('idle', 'watch');
          renderRaffleModal();
        });
        controlBar.append(againBtn, backBtn);
      }
    }

    renderRaffleResultCard(activeDraw);
  }

  function startRaffleAnimation(draw) {
    if (!draw || !draw.winner) return;
    cancelRaffleAnimation();
    const roster = getRaffleRosterForView(draw);
    if (roster.length === 0) return;

    const reduced = prefersReducedMotion();
    const winnerId = draw.winner.id;
    const runnerId = (draw.runnerUp && draw.runnerUp.id && draw.runnerUp.id !== winnerId)
      ? draw.runnerUp.id
      : '';

    state.raffleAnimating = true;

    if (reduced || roster.length === 1) {
      state.raffleAnimPhase = 'revealed';
      state.raffleActiveId = winnerId;
      state.raffleAnimating = false;
      setRaffleSprites('counter', 'counter');
      renderRaffleModal();
      return;
    }

    state.raffleAnimPhase = 'spinning';
    const spinFrames = [
      ['watch', 'hit-left'],
      ['hit-right', 'watch'],
      ['hit-left', 'hit-right'],
      ['watch', 'watch']
    ];
    let lastPickedId = '';
    let elapsed = 0;
    const steps = 16;

    for (let i = 0; i < steps; i += 1) {
      const candidates = roster.filter((m) => m.id !== lastPickedId);
      const chosen = candidates[secureRandomInt(candidates.length)] || roster[0];
      lastPickedId = chosen.id;
      const framePair = spinFrames[i % spinFrames.length];
      scheduleRaffleTimer(() => {
        state.raffleAnimPhase = 'spinning';
        state.raffleActiveId = chosen.id;
        setRaffleSprites(framePair[0], framePair[1]);
        renderRaffleModal();
      }, elapsed);
      elapsed += 65 + Math.floor(i * i * 1.1);
    }

    if (runnerId) {
      scheduleRaffleTimer(() => {
        state.raffleAnimPhase = 'brake';
        state.raffleActiveId = runnerId;
        setRaffleSprites('dizzy', 'watch');
        renderRaffleModal();
      }, elapsed);
      elapsed += 680;

      scheduleRaffleTimer(() => {
        state.raffleAnimPhase = 'counter';
        state.raffleActiveId = winnerId;
        setRaffleSprites('counter', 'counter');
        renderRaffleModal();
      }, elapsed);
      elapsed += 620;
    }

    scheduleRaffleTimer(() => {
      state.raffleAnimPhase = 'revealed';
      state.raffleActiveId = winnerId;
      state.raffleAnimating = false;
      setRaffleSprites('idle', 'watch');
      renderRaffleModal();
    }, elapsed);
  }

  function openRaffleModal({ mode = 'official', replay = false } = {}) {
    cancelRaffleAnimation();
    const msgEl = document.getElementById('raffleActionMsg');
    if (msgEl) msgEl.classList.add('is-hidden');

    const hasOfficial = Boolean(state.raffle && state.raffle.status === 'drawn' && state.raffle.draw && state.raffle.draw.winner);
    if (hasOfficial && mode !== 'sim') {
      state.raffleViewMode = 'official';
      state.raffleSelectedPrize = state.raffle.draw.prizeChoice || 'chatgpt_plus';
      writeRaffleSeenDrawId(state.raffle.draw.drawId);
      openModal('raffleModal');
      if (replay) {
        startRaffleAnimation(state.raffle.draw);
      } else {
        state.raffleAnimPhase = 'revealed';
        state.raffleActiveId = state.raffle.draw.winner.id;
        setRaffleSprites('idle', 'watch');
        renderRaffleModal();
      }
    } else {
      state.raffleViewMode = 'sim';
      if (state.raffleSimDraw) {
        state.raffleAnimPhase = 'revealed';
        state.raffleActiveId = state.raffleSimDraw.winner.id;
      } else {
        state.raffleAnimPhase = 'idle';
        state.raffleActiveId = null;
      }
      setRaffleSprites('idle', 'idle');
      openModal('raffleModal');
      renderRaffleModal();
    }
  }

  function applyIncomingRafflePayload(payload, { fromSse = false, fromReconnect = false } = {}) {
    if (!payload || !payload.ok || (payload.status !== 'idle' && payload.status !== 'drawn')) return;
    const prevDrawId = (state.raffle && state.raffle.draw && state.raffle.draw.drawId) ? state.raffle.draw.drawId : '';
    const nextDraw = payload.status === 'drawn' ? payload.draw : null;
    const nextDrawId = (nextDraw && nextDraw.drawId) ? String(nextDraw.drawId) : '';
    const isFirstLoad = !state.raffleLoaded;
    const isBrandNewLiveDraw = (fromSse || (!isFirstLoad && fromReconnect)) && Boolean(nextDrawId) && nextDrawId !== prevDrawId;

    state.raffle = {
      ok: true,
      status: payload.status,
      round: Number(payload.round || (nextDraw && nextDraw.round) || 0),
      draw: nextDraw
    };
    state.raffleLoaded = true;

    if (isFirstLoad && nextDrawId) {
      if (readRaffleSeenDrawId() !== nextDrawId) {
        state.raffleCollapsed = false;
        writeRaffleCollapsed(false);
        writeRaffleSeenDrawId(nextDrawId);
      }
    }

    renderRaffleBanner();

    if (isBrandNewLiveDraw) {
      state.raffleCollapsed = false;
      writeRaffleCollapsed(false);
      writeRaffleSeenDrawId(nextDrawId);
      state.raffleViewMode = 'official';
      state.raffleProofOpen = false;
      state.raffleSelectedPrize = nextDraw.prizeChoice || 'chatgpt_plus';
      renderRaffleBanner();
      openModal('raffleModal');
      startRaffleAnimation(nextDraw);
      return;
    }

    const modal = document.getElementById('raffleModal');
    const isModalOpen = Boolean(modal && modal.classList && !modal.classList.contains('is-hidden'));
    if (isModalOpen && !state.raffleAnimating && state.raffleViewMode === 'official') {
      if (nextDraw) {
        state.raffleAnimPhase = 'revealed';
        state.raffleActiveId = nextDraw.winner.id;
        state.raffleSelectedPrize = nextDraw.prizeChoice || state.raffleSelectedPrize || 'chatgpt_plus';
      } else {
        state.raffleAnimPhase = 'idle';
        state.raffleActiveId = null;
      }
      renderRaffleModal();
    }
  }

  async function fetchRaffleState({ initial = false, fromReconnect = false } = {}) {
    try {
      const res = await fetch('/portal/api/raffle', { cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json();
      applyIncomingRafflePayload(data, { fromSse: false, fromReconnect: !initial && fromReconnect });
      return true;
    } catch (_) {
      return false;
    }
  }

  function renderAdminRafflePanel(data) {
    const statusBox = document.getElementById('adminRaffleStatusBox');
    const drawBtn = document.getElementById('adminRaffleDrawBtn');
    const manageRow = document.getElementById('adminRaffleManageRow');
    const pickGptBtn = document.getElementById('adminRafflePickGptBtn');
    const pickGemBtn = document.getElementById('adminRafflePickGeminiBtn');
    const poolCount = getActiveRaffleMembers().length;

    const status = data && data.status === 'drawn' && data.draw ? 'drawn' : 'idle';
    if (statusBox) {
      if (status === 'drawn') {
        const d = data.draw;
        const pLabel = getRafflePrizeBannerLabel(d);
        const seedShort = (d.seedPublic && d.seedPublic.length > 80) ? `${d.seedPublic.slice(0, 80)}...（共 ${d.seedPublic.length} 字）` : d.seedPublic;
        statusBox.textContent = `当前状态：第 ${d.round} 轮已开奖 · 欧皇：${d.winner.nickname} · ${pLabel} · 种子：${seedShort} ｜ 当前奖池范围：全部上榜成员共 ${poolCount} 人（含站长），每人严格 1/${Math.max(1, poolCount)} 等概率`;
      } else {
        statusBox.textContent = `当前状态：待正式开奖 ｜ 奖池范围：全部上榜成员共 ${poolCount} 人（含站长），每人严格 1/${Math.max(1, poolCount)} 等概率`;
      }
    }
    if (drawBtn) {
      drawBtn.textContent = status === 'drawn' ? '开启新一轮重抽' : '正式开奖并全站广播';
      drawBtn.disabled = Boolean(state.adminRaffleBusy);
    }
    if (manageRow) {
      manageRow.classList.toggle('is-hidden', status !== 'drawn');
    }
    if (status === 'drawn' && data.draw) {
      if (pickGptBtn) pickGptBtn.classList.toggle('is-active', data.draw.prizeChoice === 'chatgpt_plus');
      if (pickGemBtn) pickGemBtn.classList.toggle('is-active', data.draw.prizeChoice === 'gemini_pro');
    }
  }

  async function loadAdminRaffle() {
    if (!state.adminCsrf) return;
    try {
      const res = await fetch('/portal/api/admin/raffle', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      state.adminRaffleState = data;
      renderAdminRafflePanel(data);
    } catch (_) {}
  }

  state.raffleCollapsed = readRaffleCollapsed();

  const openRaffleBtnEl = document.getElementById('openRaffleBtn');
  if (openRaffleBtnEl) {
    openRaffleBtnEl.addEventListener('click', () => {
      const hasOfficial = Boolean(state.raffle && state.raffle.status === 'drawn' && state.raffle.draw);
      openRaffleModal({ mode: hasOfficial ? 'official' : 'sim', replay: false });
    });
  }

  const simPassphraseInputEl = document.getElementById('raffleSimPassphraseInput');
  if (simPassphraseInputEl) {
    simPassphraseInputEl.addEventListener('keydown', (ev) => {
      if (ev && ev.key === 'Enter') {
        ev.preventDefault();
        triggerRaffleSimulation();
      }
    });
  }

  const raffleModalEl = document.getElementById('raffleModal');
  if (raffleModalEl) {
    raffleModalEl.addEventListener('click', (ev) => {
      if (ev && ev.target === raffleModalEl) closeModal('raffleModal');
    });
  }

  document.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape') {
      const modal = document.getElementById('raffleModal');
      if (modal && modal.classList && !modal.classList.contains('is-hidden')) {
        closeModal('raffleModal');
      }
    }
  });

  const adminRaffleFormEl = document.getElementById('adminRaffleForm');
  if (adminRaffleFormEl) {
    adminRaffleFormEl.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (state.adminRaffleBusy) return;
      const inputEl = document.getElementById('adminRafflePassphraseInput');
      const passphrase = inputEl ? inputEl.value.trim() : '';
      state.adminRaffleBusy = true;
      renderAdminRafflePanel(state.adminRaffleState);
      try {
        const { res, data } = await adminJsonFetch('/portal/api/admin/raffle/draw', 'POST', { passphrase });
        if (!res.ok || !data.ok) {
          showAdminRaffleMsg(`开奖失败：${(data && data.error) || res.status}`, true);
          return;
        }
        state.adminRaffleState = data;
        if (inputEl) inputEl.value = '';
        renderAdminRafflePanel(data);
        showAdminRaffleMsg(`第 ${data.draw.round} 轮正式开奖成功，已向全站广播！`);
        closeModal('adminModal');
        applyIncomingRafflePayload(data, { fromSse: true });
      } catch (_) {
        showAdminRaffleMsg('网络请求失败，请重试', true);
      } finally {
        state.adminRaffleBusy = false;
        renderAdminRafflePanel(state.adminRaffleState);
      }
    });
  }

  async function adminUpdateRafflePrize(prizeChoice) {
    if (state.adminRaffleBusy) return;
    state.adminRaffleBusy = true;
    try {
      const { res, data } = await adminJsonFetch('/portal/api/admin/raffle', 'PATCH', { prizeChoice });
      if (!res.ok || !data.ok) {
        showAdminRaffleMsg(`更新失败：${(data && data.error) || res.status}`, true);
        return;
      }
      state.adminRaffleState = data;
      renderAdminRafflePanel(data);
      applyIncomingRafflePayload(data, { fromSse: false });
      const label = prizeChoice ? RAFFLE_PRIZE_LABELS[prizeChoice] : '未选择';
      showAdminRaffleMsg(`已更新奖品标记：${label}`);
    } catch (_) {
      showAdminRaffleMsg('网络请求失败，请重试', true);
    } finally {
      state.adminRaffleBusy = false;
      renderAdminRafflePanel(state.adminRaffleState);
    }
  }

  const pickGptBtnEl = document.getElementById('adminRafflePickGptBtn');
  if (pickGptBtnEl) pickGptBtnEl.addEventListener('click', () => adminUpdateRafflePrize('chatgpt_plus'));
  const pickGemBtnEl = document.getElementById('adminRafflePickGeminiBtn');
  if (pickGemBtnEl) pickGemBtnEl.addEventListener('click', () => adminUpdateRafflePrize('gemini_pro'));
  const clearPrizeBtnEl = document.getElementById('adminRaffleClearPrizeBtn');
  if (clearPrizeBtnEl) clearPrizeBtnEl.addEventListener('click', () => adminUpdateRafflePrize(null));

  const resetRaffleBtnEl = document.getElementById('adminRaffleResetBtn');
  if (resetRaffleBtnEl) {
    resetRaffleBtnEl.addEventListener('click', async () => {
      if (state.adminRaffleBusy) return;
      state.adminRaffleBusy = true;
      try {
        const { res, data } = await adminJsonFetch('/portal/api/admin/raffle', 'DELETE');
        if (!res.ok || !data.ok) {
          showAdminRaffleMsg(`重置失败：${(data && data.error) || res.status}`, true);
          return;
        }
        state.adminRaffleState = data;
        renderAdminRafflePanel(data);
        applyIncomingRafflePayload(data, { fromSse: false });
        showAdminRaffleMsg('已重置回待开奖状态');
      } catch (_) {
        showAdminRaffleMsg('网络请求失败，请重试', true);
      } finally {
        state.adminRaffleBusy = false;
        renderAdminRafflePanel(state.adminRaffleState);
      }
    });
  }

  fetchQuotaIntel();
  fetchQuotaCarnival();
  fetchRaffleState({ initial: true });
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
