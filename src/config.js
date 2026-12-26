'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

function readSecretFromFileOrEnv(fileEnvName, directEnvName, label) {
  const filePath = String(process.env[fileEnvName] || '').trim();
  if (filePath) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8').trim();
    } catch (err) {
      throw new Error(`Failed to read ${label} from ${fileEnvName}: ${err.code || err.message}`);
    }
    if (!raw) throw new Error(`${label} file (${fileEnvName}) is empty`);
    return raw;
  }
  const direct = String(process.env[directEnvName] || '').trim();
  if (!direct) {
    throw new Error(`Missing required ${label}: set ${fileEnvName} or ${directEnvName}`);
  }
  return direct;
}

function parseCidrEntry(entry) {
  const trimmed = String(entry || '').trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  const ipStr = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const version = net.isIP(ipStr);
  if (version !== 4 && version !== 6) return null;
  const maxBits = version === 4 ? 32 : 128;
  const prefix = slash === -1 ? maxBits : Number(trimmed.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return null;
  return { version, ip: ipStr, prefix };
}

function ip4ToBigInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (BigInt(parts[0]) << 24n) | (BigInt(parts[1]) << 16n) | (BigInt(parts[2]) << 8n) | BigInt(parts[3]);
}

function ip6ToBigInt(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  // Handle IPv4-mapped IPv6
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = ip4ToBigInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

function normalizeRemoteIp(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('::ffff:')) {
    const maybeV4 = s.slice(7);
    if (net.isIP(maybeV4) === 4) s = maybeV4;
  }
  return s;
}

function ipMatchesCidr(rawIp, parsedCidrs) {
  const ip = normalizeRemoteIp(rawIp);
  const version = net.isIP(ip);
  if (version !== 4 && version !== 6) return false;
  const ipNum = version === 4 ? ip4ToBigInt(ip) : ip6ToBigInt(ip);
  if (ipNum === null) return false;
  for (const cidr of parsedCidrs) {
    if (cidr.version !== version) continue;
    const cidrNum = version === 4 ? ip4ToBigInt(cidr.ip) : ip6ToBigInt(cidr.ip);
    if (cidrNum === null) continue;
    const totalBits = version === 4 ? 32n : 128n;
    const shift = totalBits - BigInt(cidr.prefix);
    if (shift === totalBits) return true;
    if ((ipNum >> shift) === (cidrNum >> shift)) return true;
  }
  return false;
}

function finiteIntOrFallback(raw, fallback, { min = 1 } = {}) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return fallback;
  return n;
}

function loadConfig(overrides = {}) {
  const ownerSecret = overrides.ownerSecret !== undefined
    ? String(overrides.ownerSecret).trim()
    : readSecretFromFileOrEnv('OWNER_SECRET_FILE', 'TOKEN_MONITOR_SECRET', 'Owner Hub Secret');
  const adminPassword = overrides.adminPassword !== undefined
    ? String(overrides.adminPassword).trim()
    : readSecretFromFileOrEnv('ADMIN_PASSWORD_FILE', 'PORTAL_ADMIN_PASSWORD', 'Portal Admin Password');

  if (!ownerSecret) throw new Error('Owner Hub Secret cannot be empty');
  if (!adminPassword) throw new Error('Portal Admin Password cannot be empty');

  const dataDir = path.resolve(overrides.dataDir || process.env.PORTAL_DATA_DIR || path.join(__dirname, '..', 'portal-data'));
  const rawCidrs = overrides.trustedIngressCidrs !== undefined
    ? overrides.trustedIngressCidrs
    : String(process.env.TRUSTED_INGRESS_CIDRS || '127.0.0.1/32,::1/128');
  const trustedIngressCidrs = (Array.isArray(rawCidrs) ? rawCidrs : String(rawCidrs).split(','))
    .map(parseCidrEntry)
    .filter(Boolean);

  const resolvedOwnerDataFile = overrides.ownerDataFile !== undefined
    ? String(overrides.ownerDataFile || '')
    : String(process.env.OWNER_DATA_FILE || '');
  const defaultSub2apiQuotaFile = resolvedOwnerDataFile
    ? path.join(path.dirname(resolvedOwnerDataFile), 'sub2api-quota.json')
    : '';

  return {
    ownerSecret,
    adminPassword,
    dataDir,
    ownerHubUrl: String(overrides.ownerHubUrl || process.env.OWNER_HUB_URL || 'http://token-monitor-hub:17321').replace(/\/+$/, ''),
    ownerDataFile: resolvedOwnerDataFile,
    sub2apiQuotaFile: overrides.sub2apiQuotaFile !== undefined
      ? String(overrides.sub2apiQuotaFile || '').trim()
      : String(process.env.SUB2API_QUOTA_FILE !== undefined ? process.env.SUB2API_QUOTA_FILE : defaultSub2apiQuotaFile).trim(),
    host: String(overrides.host || process.env.PORTAL_HOST || '0.0.0.0'),
    port: finiteIntOrFallback(overrides.port ?? process.env.PORTAL_PORT, 17321, { min: 0 }),
    internalHost: String(overrides.internalHost || process.env.PORTAL_INTERNAL_HOST || '127.0.0.1'),
    internalPort: finiteIntOrFallback(overrides.internalPort ?? process.env.PORTAL_INTERNAL_PORT, 17322, { min: 0 }),
    publicOrigin: String(overrides.publicOrigin || process.env.PUBLIC_ORIGIN || 'http://localhost:17321').replace(/\/+$/, ''),
    trustedIngressCidrs,
    ownerDefaultNickname: String(overrides.ownerDefaultNickname || process.env.OWNER_DEFAULT_NICKNAME || 'nosleep'),
    bootstrapOwnerVisible: overrides.bootstrapOwnerVisible !== undefined
      ? Boolean(overrides.bootstrapOwnerVisible)
      : process.env.BOOTSTRAP_OWNER_VISIBLE === '1',
    maxActiveFullHubs: finiteIntOrFallback(overrides.maxActiveFullHubs ?? process.env.MAX_ACTIVE_FULL_HUBS, 64, { min: 1 }),
    maxFullUploadBytes: finiteIntOrFallback(overrides.maxFullUploadBytes ?? process.env.MAX_FULL_UPLOAD_BYTES, 8 * 1024 * 1024, { min: 1 }),
    maxTenantUploadConcurrency: finiteIntOrFallback(overrides.maxTenantUploadConcurrency ?? process.env.MAX_TENANT_UPLOAD_CONCURRENCY, 10, { min: 1 }),
    maxPublicSse: finiteIntOrFallback(overrides.maxPublicSse ?? process.env.MAX_PUBLIC_SSE, 100, { min: 1 }),
    maxPrivateSse: finiteIntOrFallback(overrides.maxPrivateSse ?? process.env.MAX_PRIVATE_SSE, 48, { min: 1 }),
    tenantIdleEvictMs: finiteIntOrFallback(overrides.tenantIdleEvictMs ?? process.env.TENANT_IDLE_EVICT_MS, 30 * 60 * 1000, { min: 0 }),
    persistIntervalMs: finiteIntOrFallback(overrides.persistIntervalMs ?? process.env.TENANT_PERSIST_INTERVAL_MS, 120000, { min: 0 }),
    ownerPollIntervalMs: finiteIntOrFallback(overrides.ownerPollIntervalMs ?? process.env.OWNER_POLL_INTERVAL_MS, 30000, { min: 0 }),
    quotaIntelUrl: overrides.quotaIntelUrl !== undefined
      ? String(overrides.quotaIntelUrl).trim()
      : String(process.env.QUOTA_INTEL_URL !== undefined ? process.env.QUOTA_INTEL_URL : 'https://dot.nosleeplu.com/tokens/latest.json').trim(),
    quotaIntelPollMs: finiteIntOrFallback(overrides.quotaIntelPollMs ?? process.env.QUOTA_INTEL_POLL_MS, 60 * 60 * 1000, { min: 0 }),
    adminSessionTtlMs: finiteIntOrFallback(overrides.adminSessionTtlMs ?? process.env.ADMIN_SESSION_TTL_MS, 8 * 60 * 60 * 1000, { min: 1 }),
    cookieSecure: overrides.cookieSecure !== undefined
      ? Boolean(overrides.cookieSecure)
      : process.env.PORTAL_COOKIE_SECURE !== '0',
    skipInstanceLock: Boolean(overrides.skipInstanceLock)
  };
}

module.exports = {
  loadConfig,
  parseCidrEntry,
  normalizeRemoteIp,
  ipMatchesCidr
};
