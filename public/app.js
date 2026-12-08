'use strict';

(() => {
  const MAX_SOURCE_AVATAR_BYTES = 10 * 1024 * 1024; // 10 MiB browser source cap
  const MAX_SOURCE_AVATAR_DIM = 4096;
  const AVATAR_CROP_SIZE = 160;
  const APPROVED_COLORS = ['#FF4D9D', '#FFD000', '#1E5EFF', '#FF2E3B', '#00D2FF', '#111115'];
  const CONSENT_NOTICE_VERSION = 'v11-2026-12';
  const SITE_MODELS_COLLAPSED_COUNT = 8;
  const MEMBER_MODELS_COLLAPSED_COUNT = 6;

  const state = {
    period: 'today',
    snapshot: null,
    expandedMemberId: null,
    showAllSiteModels: false,
    expandedMemberModels: new Set(),
    sse: null,
    // Strictly in-memory credentials (NEVER written to localStorage / sessionStorage / URL)
    issuedKeyInMemory: null,
    meKeyInMemory: null,
    meUser: null,
    meSelectedColor: '#FF4D9D',
    adminCsrf: null,
    ownerSelectedColor: '#FF4D9D',
    regPendingBlob: null,
    mePendingBlob: null,
    ownerPendingBlob: null,
    activePreviewUrls: new Map()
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

  function buildAvatarNode(nickname, avatarColor, avatarUrl) {
    const box = el('div', 'avatar-box');
    const safeColor = APPROVED_COLORS.includes(avatarColor) ? avatarColor : '#FF4D9D';
    box.style.background = safeColor;
    if (safeColor === '#111115' || safeColor === '#1E5EFF') {
      box.style.color = '#FFFFFF';
    }
    if (avatarUrl) {
      const img = document.createElement('img');
      img.src = avatarUrl;
      img.alt = `${nickname} 头像`;
      img.width = 48;
      img.height = 48;
      img.onerror = () => {
        clearChildren(box);
        box.textContent = (nickname || '?').slice(0, 1).toUpperCase();
      };
      box.appendChild(img);
    } else {
      box.textContent = (nickname || '?').slice(0, 1).toUpperCase();
    }
    return box;
  }

  function buildDailySvgChart(daily30, historyState) {
    const wrap = el('div');
    if (!Array.isArray(daily30) || daily30.length === 0) {
      const msg = historyState === 'partial'
        ? '暂无完整历史数据（设备仅上报了部分周期）'
        : '暂无每日趋势历史数据';
      wrap.appendChild(el('p', 'muted-text', msg));
      return wrap;
    }

    const slice = daily30.slice(-14);
    let maxTok = 1n;
    for (const row of slice) {
      const t = BigInt(row.totalTokens || '0');
      if (t > maxTok) maxTok = t;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 420 180');
    svg.setAttribute('class', 'chart-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '近 14 天每日用量柱状图');

    const padLeft = 10;
    const padBottom = 34;
    const chartH = 128;
    const barGap = 6;
    const barW = Math.max(12, Math.floor((400 - barGap * (slice.length - 1)) / slice.length));

    slice.forEach((row, idx) => {
      const t = BigInt(row.totalTokens || '0');
      const ratio = Number((t * 1000n) / maxTok) / 1000;
      const h = t > 0n ? Math.max(6, Math.round(ratio * chartH)) : 2;
      const x = padLeft + idx * (barW + barGap);
      const y = 14 + (chartH - h);

      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', String(barW));
      rect.setAttribute('height', String(h));
      rect.setAttribute('rx', '3');
      rect.setAttribute('fill', idx === slice.length - 1 ? '#FF4D9D' : '#1E5EFF');
      rect.setAttribute('stroke', '#111115');
      rect.setAttribute('stroke-width', '2');

      const title = document.createElementNS(ns, 'title');
      title.textContent = `${row.date}: ${formatTokensDisplay(row.totalTokens)} Tokens / ${formatMicroUsdDisplay(row.costMicroUsd)}`;
      rect.appendChild(title);
      svg.appendChild(rect);

      // Show first, middle, last date labels at >= 14px font-size
      if (idx === 0 || idx === slice.length - 1 || idx === Math.floor(slice.length / 2)) {
        const label = document.createElementNS(ns, 'text');
        label.setAttribute('x', String(x + Math.floor(barW / 2)));
        label.setAttribute('y', '168');
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('font-size', '14');
        label.setAttribute('font-weight', '700');
        label.setAttribute('fill', 'currentColor');
        label.textContent = row.date.slice(5);
        svg.appendChild(label);
      }
    });

    wrap.appendChild(svg);
    if (historyState === 'partial') {
      wrap.appendChild(el('p', 'muted-text', '提示：当前仅包含部分历史日期（未上报日期未计为 0）。'));
    }
    return wrap;
  }

  function renderLeaderboard() {
    const snap = state.snapshot;
    if (!snap || !snap.summary) return;

    const pKey = state.period;
    const siteP = snap.summary.periods[pKey];
    document.getElementById('kpiTotalTokens').textContent = formatTokensDisplay(siteP.totalTokens);
    document.getElementById('kpiTotalCost').textContent = formatMicroUsdDisplay(siteP.costMicroUsd);
    document.getElementById('kpiMembers').textContent = `${snap.summary.onlineMembers} / ${snap.summary.memberCount}`;
    document.getElementById('calendarNote').textContent = `${snap.calendarLabel}（${snap.shanghaiToday}）`;

    const updatedTime = snap.snapshotAt ? new Date(snap.snapshotAt).toLocaleTimeString('zh-CN', { hour12: false }) : '--';
    const ownerWarn = snap.ownerStatus === 'degraded' ? ' · 站长源短暂降级' : '';
    document.getElementById('snapshotMeta').textContent = `更新于 ${updatedTime}${ownerWarn}`;

    const listEl = document.getElementById('leaderboardList');
    clearChildren(listEl);

    const sorted = [...snap.members].sort((a, b) => {
      const diff = BigInt(b.periods[pKey].totalTokens || '0') - BigInt(a.periods[pKey].totalTokens || '0');
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return a.nickname.localeCompare(b.nickname);
    });

    if (sorted.length === 0) {
      listEl.appendChild(el('div', 'zine-card empty-box', '暂无公开上榜成员，点击右上角「申请密钥」加入'));
    } else {
      const topTokens = sorted[0].periods[pKey].totalTokens || '0';
      sorted.forEach((m, idx) => {
        const card = el('article', 'zine-card member-card');
        const btn = el('button', 'member-row-btn');
        btn.type = 'button';
        btn.setAttribute('aria-expanded', state.expandedMemberId === m.id ? 'true' : 'false');

        const rank = el('span', `rank-badge ${idx < 3 ? `rank-${idx + 1}` : ''}`, String(idx + 1));
        const avatar = buildAvatarNode(m.nickname, m.avatarColor, m.avatarUrl);

        const ident = el('div', 'member-identity');
        const nameLine = el('div', 'member-name-line');
        nameLine.appendChild(el('span', 'member-name', m.nickname));
        const onlineBadge = el('span', 'online-badge');
        onlineBadge.appendChild(el('span', `status-dot ${m.online ? 'is-online' : 'is-offline'}`));
        onlineBadge.appendChild(el('span', '', m.online ? '在线' : '离线'));
        nameLine.appendChild(onlineBadge);
        ident.appendChild(nameLine);

        const chips = el('div', 'model-chips');
        const mp = m.periods[pKey];
        const topModels = (mp.models || []).slice(0, 2);
        if (topModels.length === 0) {
          chips.appendChild(el('span', 'model-chip', '暂无用量'));
        } else {
          for (const mod of topModels) {
            chips.appendChild(el('span', 'model-chip', mod.name));
          }
        }
        ident.appendChild(chips);

        const barWrap = el('div', 'bar-wrap');
        const track = el('div', 'bar-track');
        const fill = el('div', 'bar-fill');
        const pct = bigPercent(mp.totalTokens, topTokens);
        fill.style.width = `${pct}%`;
        fill.style.background = APPROVED_COLORS.includes(m.avatarColor) ? m.avatarColor : '#FF4D9D';
        track.appendChild(fill);
        barWrap.appendChild(track);

        const nums = el('div', 'member-numbers');
        nums.appendChild(el('p', 'num-tokens', `${formatTokensDisplay(mp.totalTokens)}`));
        const costP = el('p', 'num-cost', `估算 ${formatMicroUsdDisplay(mp.costMicroUsd)}`);
        costP.title = `精确微美元估算：${formatMicroUsdDisplay(mp.costMicroUsd, true)}`;
        nums.appendChild(costP);

        btn.append(rank, avatar, ident, barWrap, nums);
        btn.addEventListener('click', () => {
          state.expandedMemberId = state.expandedMemberId === m.id ? null : m.id;
          renderLeaderboard();
        });
        card.appendChild(btn);

        if (state.expandedMemberId === m.id) {
          const drawer = el('div', 'member-drawer');

          const leftCol = el('div');
          leftCol.appendChild(el('h3', 'drawer-block-title', '主力模型用量分布'));
          if (!mp.models || mp.models.length === 0) {
            leftCol.appendChild(el('p', 'muted-text', '本周期暂无模型记录'));
          } else {
            const mList = el('div', 'stack-form');
            const showAllMemberModels = state.expandedMemberModels.has(m.id);
            const visibleMemberModels = showAllMemberModels
              ? mp.models
              : mp.models.slice(0, MEMBER_MODELS_COLLAPSED_COUNT);
            for (const item of visibleMemberModels) {
              const row = el('div', 'model-bar-row');
              row.appendChild(el('span', 'model-bar-name', item.name));
              const mTrack = el('div', 'bar-track');
              const mFill = el('div', 'bar-fill');
              mFill.style.width = `${bigPercent(item.totalTokens, mp.totalTokens)}%`;
              mTrack.appendChild(mFill);
              row.appendChild(mTrack);
              const valEl = el('span', 'model-bar-val', `${formatTokensDisplay(item.totalTokens)}`);
              valEl.title = formatMicroUsdDisplay(item.costMicroUsd);
              row.appendChild(valEl);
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
              toggleBtn.setAttribute('aria-expanded', showAllMemberModels ? 'true' : 'false');
              toggleBtn.addEventListener('click', () => {
                if (state.expandedMemberModels.has(m.id)) {
                  state.expandedMemberModels.delete(m.id);
                } else {
                  state.expandedMemberModels.add(m.id);
                }
                renderLeaderboard();
              });
              toggleRow.appendChild(toggleBtn);
              leftCol.appendChild(toggleRow);
            }
          }

          const rightCol = el('div');
          rightCol.appendChild(el('h3', 'drawer-block-title', '近 14 天每日用量趋势'));
          rightCol.appendChild(buildDailySvgChart(m.daily30, m.historyState));

          drawer.append(leftCol, rightCol);
          card.appendChild(drawer);
        }

        listEl.appendChild(card);
      });
    }

    // Section 3: Site-wide model breakdown
    const siteCard = document.getElementById('siteModelsCard');
    clearChildren(siteCard);
    if (!siteP.models || siteP.models.length === 0) {
      siteCard.appendChild(el('p', 'muted-text', '本周期暂无全站模型统计'));
    } else {
      const palette = ['#FF4D9D', '#FFD000', '#1E5EFF', '#FF2E3B', '#00D2FF'];
      const visibleSiteModels = state.showAllSiteModels
        ? siteP.models
        : siteP.models.slice(0, SITE_MODELS_COLLAPSED_COUNT);
      visibleSiteModels.forEach((item, idx) => {
        const row = el('div', 'model-bar-row');
        row.appendChild(el('span', 'model-bar-name', item.name));
        const track = el('div', 'bar-track');
        const fill = el('div', 'bar-fill');
        fill.style.width = `${bigPercent(item.totalTokens, siteP.totalTokens)}%`;
        fill.style.background = palette[idx % palette.length];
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
      }
    }
  }

  function setLiveIndicator(status, text) {
    const dot = document.getElementById('liveDot');
    dot.className = `status-dot is-${status}`;
    document.getElementById('liveLabel').textContent = text;
  }

  async function fetchLeaderboardInitial() {
    try {
      const res = await fetch('/portal/api/leaderboard', { cache: 'no-store' });
      if (res.ok) {
        state.snapshot = await res.json();
        renderLeaderboard();
      }
    } catch (_) {}
  }

  function connectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch (_) {}
    }
    const es = new EventSource('/portal/api/leaderboard/stream');
    state.sse = es;
    es.addEventListener('open', () => setLiveIndicator('online', '实时推送已连接'));
    es.addEventListener('snapshot', (ev) => {
      try {
        state.snapshot = JSON.parse(ev.data);
        setLiveIndicator(state.snapshot.ownerStatus === 'degraded' ? 'degraded' : 'online',
          state.snapshot.ownerStatus === 'degraded' ? '实时连接（站长源降级）' : '实时推送已连接');
        renderLeaderboard();
      } catch (_) {}
    });
    es.addEventListener('error', () => {
      setLiveIndicator('connecting', '连接重连中...');
    });
  }

  // Modal helpers
  function openModal(id) {
    document.getElementById(id).classList.remove('is-hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('is-hidden');
    if (id === 'registerModal') {
      state.issuedKeyInMemory = null;
      state.regPendingBlob = null;
      revokePreview('reg');
      document.getElementById('issuedKeyText').textContent = '';
    }
    if (id === 'meModal') {
      state.mePendingBlob = null;
      revokePreview('me');
    }
    if (id === 'adminModal') {
      state.ownerPendingBlob = null;
      revokePreview('owner');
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
      document.getElementById('issuedKeyText').textContent = data.key;
      document.getElementById('registerForm').classList.add('is-hidden');
      document.getElementById('registerSuccess').classList.remove('is-hidden');
      document.getElementById('regAvatarStatus').classList.add('is-hidden');
      document.getElementById('regUploadAvatarBtn').disabled = true;
      document.getElementById('regAvatarInput').value = '';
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
    const res = await fetch('/portal/api/me', {
      headers: { authorization: `Bearer ${key}` },
      cache: 'no-store'
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '密钥无效');
    state.meKeyInMemory = key;
    state.meUser = data.user;
    state.meSelectedColor = data.user.avatarColor;
    document.getElementById('meNicknameInput').value = data.user.nickname;
    document.getElementById('meShowCheck').checked = data.user.showOnLeaderboard;
    document.getElementById('meFullSyncCheck').checked = data.user.syncMode === 'full';
    document.getElementById('meUpgradeWarning').classList.add('is-hidden');
    renderPalette('meColorPalette', state.meSelectedColor, (c) => { state.meSelectedColor = c; });
    const prev = document.getElementById('meAvatarPreview');
    if (data.user.avatarId) {
      const avRes = await fetch('/portal/api/me/avatar', { headers: { authorization: `Bearer ${key}` }, cache: 'no-store' });
      if (avRes.ok) {
        const blob = await avRes.blob();
        revokePreview('me');
        const url = URL.createObjectURL(blob);
        state.activePreviewUrls.set('me', url);
        prev.src = url;
        prev.classList.remove('is-hidden');
      }
    } else {
      prev.classList.add('is-hidden');
    }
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
      state.mePendingBlob = await cropImageFileTo160Png(ev.target.files[0], document.getElementById('meAvatarPreview'), 'me');
      document.getElementById('meUploadAvatarBtn').disabled = false;
    } catch (err) {
      state.mePendingBlob = null;
      document.getElementById('meUploadAvatarBtn').disabled = true;
      msg.textContent = err.message;
      msg.classList.remove('is-hidden');
    }
  });

  document.getElementById('meUploadAvatarBtn').addEventListener('click', async () => {
    const msg = document.getElementById('meAvatarMsg');
    if (!state.meKeyInMemory || !state.mePendingBlob) return;
    const res = await fetch('/portal/api/me/avatar', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${state.meKeyInMemory}`,
        'content-type': 'image/png'
      },
      body: state.mePendingBlob
    });
    const data = await res.json();
    msg.textContent = res.ok ? '头像已更新' : `上传失败：${data.error || res.status}`;
    msg.classList.remove('is-hidden');
  });

  document.getElementById('meDeleteAvatarBtn').addEventListener('click', async () => {
    if (!state.meKeyInMemory) return;
    const msg = document.getElementById('meAvatarMsg');
    const res = await fetch('/portal/api/me/avatar', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${state.meKeyInMemory}` }
    });
    if (res.ok) {
      document.getElementById('meAvatarPreview').classList.add('is-hidden');
      revokePreview('me');
      msg.textContent = '已恢复默认色块头像';
      msg.classList.remove('is-hidden');
    }
  });

  document.getElementById('meRotateKeyBtn').addEventListener('click', async () => {
    if (!state.meKeyInMemory) return;
    const res = await fetch('/portal/api/me/rotate-key', {
      method: 'POST',
      headers: { authorization: `Bearer ${state.meKeyInMemory}` }
    });
    const data = await res.json();
    if (res.ok) {
      state.meKeyInMemory = data.key;
      document.getElementById('meRotatedKeyText').textContent = data.key;
      document.getElementById('meRotatedKeyBox').classList.remove('is-hidden');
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
  });

  document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
    if (!state.adminCsrf) return;
    await fetch('/portal/api/admin/logout', {
      method: 'POST',
      headers: { 'x-csrf-token': state.adminCsrf }
    });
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
  fetchLeaderboardInitial();
  connectSse();
})();
