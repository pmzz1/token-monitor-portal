'use strict';

const crypto = require('node:crypto');

const RAFFLE_ALGO_ID = 'SHA256-MAX-V1';
const RAFFLE_DOMAIN_PREFIX = 'TOKEN_RANK_2026_RAFFLE_V1';
const PRIZE_CHOICES = Object.freeze(['chatgpt_plus', 'gemini_pro']);
const MAX_PASSPHRASE_CHARS = 200000;

const ANTHROPIC_MODEL_RE = /claude|opus|sonnet|haiku|fable/i;
const OPENAI_MODEL_RE = /gpt|o1|o3|o4|codex|openai|chatgpt|astra|sol\b|terra/i;
const GOOGLE_MODEL_RE = /gemini|gemma|helium|neon|carbon|hydrogen/i;

function toNonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value > 0n ? value : 0n;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0n;
    return BigInt(Math.floor(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

function sanitizeRafflePassphrase(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('invalid_passphrase'), { status: 400, code: 'invalid_passphrase' });
  }
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if ([...cleaned].length > MAX_PASSPHRASE_CHARS) {
    throw Object.assign(new Error('invalid_passphrase'), { status: 400, code: 'invalid_passphrase' });
  }
  return cleaned;
}

function classifyMemberDominantVendor(member) {
  const allTimeModels = member?.periods?.allTime?.models;
  const monthModels = member?.periods?.month?.models;
  const models = Array.isArray(allTimeModels) && allTimeModels.length > 0
    ? allTimeModels
    : (Array.isArray(monthModels) && monthModels.length > 0 ? monthModels : []);

  let openai = 0n;
  let google = 0n;
  let anthropic = 0n;
  let totalAll = 0n;

  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    const tokens = toNonNegativeBigInt(item.totalTokens);
    if (tokens <= 0n) continue;
    totalAll += tokens;
    const name = String(item.name || item.model || '');
    if (ANTHROPIC_MODEL_RE.test(name)) {
      anthropic += tokens;
    } else if (OPENAI_MODEL_RE.test(name)) {
      openai += tokens;
    } else if (GOOGLE_MODEL_RE.test(name)) {
      google += tokens;
    }
  }

  if (totalAll <= 0n) {
    return 'none';
  }

  const other = totalAll - (openai + google + anthropic);
  const buckets = [
    ['openai', openai],
    ['google', google],
    ['anthropic', anthropic],
    ['other', other > 0n ? other : 0n]
  ];
  let topVendor = buckets[0][0];
  let topTokens = buckets[0][1];
  for (let i = 1; i < buckets.length; i += 1) {
    if (buckets[i][1] > topTokens) {
      topVendor = buckets[i][0];
      topTokens = buckets[i][1];
    }
  }

  return topTokens * 100n >= totalAll * 55n ? topVendor : 'balanced';
}

function computeDeterministicRaffleDraw({
  members,
  passphrase = '',
  round = 1,
  nowIso = new Date().toISOString(),
  randomSeedHex = null
} = {}) {
  if (!Array.isArray(members)) {
    throw Object.assign(new Error('empty_raffle_pool'), { status: 409, code: 'empty_raffle_pool' });
  }

  const deduped = new Map();
  for (const m of members) {
    if (!m || typeof m !== 'object') continue;
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    const nickname = typeof m.nickname === 'string' ? m.nickname.trim() : '';
    if (!id || !nickname) continue;
    if (!deduped.has(id)) {
      deduped.set(id, { ...m, id, nickname });
    }
  }

  const validMembers = Array.from(deduped.values()).sort((a, b) => (
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  ));
  if (validMembers.length === 0) {
    throw Object.assign(new Error('empty_raffle_pool'), { status: 409, code: 'empty_raffle_pool' });
  }

  const cleanedPassphrase = sanitizeRafflePassphrase(passphrase);
  const seedMode = cleanedPassphrase.length > 0 ? 'passphrase' : 'random';
  const seedPublic = seedMode === 'passphrase'
    ? cleanedPassphrase
    : `RND-${randomSeedHex || crypto.randomBytes(16).toString('hex')}`;

  const scored = validMembers.map((m) => {
    const fullHash = crypto
      .createHash('sha256')
      .update(`${RAFFLE_DOMAIN_PREFIX}|${seedPublic}|${m.id}`, 'utf8')
      .digest('hex');
    return {
      id: m.id,
      nickname: m.nickname,
      avatarColor: (typeof m.avatarColor === 'string' && m.avatarColor) ? m.avatarColor : '#FF4D9D',
      avatarUrl: (typeof m.avatarUrl === 'string' && m.avatarUrl) ? m.avatarUrl : null,
      dominantVendor: classifyMemberDominantVendor(m),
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

  const winner = {
    id: rankings[0].id,
    nickname: rankings[0].nickname,
    avatarColor: rankings[0].avatarColor,
    avatarUrl: rankings[0].avatarUrl,
    dominantVendor: rankings[0].dominantVendor,
    scorePrefix: rankings[0].scorePrefix
  };
  const runnerUp = rankings.length >= 2
    ? {
      id: rankings[1].id,
      nickname: rankings[1].nickname,
      avatarColor: rankings[1].avatarColor,
      avatarUrl: rankings[1].avatarUrl,
      dominantVendor: rankings[1].dominantVendor,
      scorePrefix: rankings[1].scorePrefix
    }
    : null;

  const drawIdSuffix = crypto
    .createHash('sha256')
    .update(`${round}|${nowIso}|${seedPublic}|${winner.id}`, 'utf8')
    .digest('hex')
    .slice(0, 12);

  return {
    drawId: `rf_${round}_${drawIdSuffix}`,
    round,
    drawnAt: nowIso,
    algorithm: RAFFLE_ALGO_ID,
    domainPrefix: RAFFLE_DOMAIN_PREFIX,
    seedMode,
    seedPublic,
    poolSize: rankings.length,
    prizeChoice: null,
    winner,
    runnerUp,
    rankings
  };
}

module.exports = {
  RAFFLE_ALGO_ID,
  RAFFLE_DOMAIN_PREFIX,
  PRIZE_CHOICES,
  MAX_PASSPHRASE_CHARS,
  sanitizeRafflePassphrase,
  classifyMemberDominantVendor,
  computeDeterministicRaffleDraw
};
