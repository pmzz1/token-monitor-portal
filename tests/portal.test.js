'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const { createHub } = require('../vendored/src/hub/server');
const { createPortalServer, classifyRouteLabel } = require('../src/server');
const { QuotaIntelService } = require('../src/quotaIntel');
const { sanitizeSub2apiQuotaPayload } = require('../src/sub2apiQuota');
const { acquireInstanceLock } = require('../src/instanceLock');
const { reconcileRestoredData } = require('../src/backupCoordinator');
const { canonicalizePng, makeChunk, PNG_SIG } = require('../src/avatarWorker');
const { parseWireTokenBigInt, parseWireUsdToMicroBigInt, formatMicroUsdExact } = require('../src/wireNumbers');
const { getShanghaiCalendarKeys, sanitizeModelName, extractSanitizedDevicesFromHub, addDaysToDateKey } = require('../src/sanitizer');
const { FULL_TENANT_MAX_BYTES } = require('../src/tenantManager');

const ORIGIN = 'https://token.example.com';
const OWNER_SECRET = 'test-owner-secret-super-strong-001';
const ADMIN_PASSWORD = 'test-admin-password-independent-999';

function makeTempDir(prefix = 'tm-portal-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpReq({ port, host = '127.0.0.1', method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(rawBuf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, rawBuf, text: rawBuf.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// Helper to build synthetic valid PNG buffers with selectable colorType, filterType, tRNS, and ancillary chunks
function buildSyntheticPng({ width = 4, height = 4, colorType = 6, filterType = 0, rgbaPixels = null, plte = null, trns = null, extraChunks = [], trailingCompressed = null, trailingFileBytes = null }) {
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
  const stride = width * bpp;
  const rawPixels = Buffer.alloc(height * stride);
  if (rgbaPixels && colorType === 6) {
    rgbaPixels.copy(rawPixels);
  } else if (colorType === 2) {
    for (let i = 0; i < width * height; i += 1) {
      rawPixels[i * 3] = (i * 37) & 0xff;
      rawPixels[i * 3 + 1] = (i * 73) & 0xff;
      rawPixels[i * 3 + 2] = (i * 19) & 0xff;
    }
  } else if (colorType === 3) {
    for (let i = 0; i < width * height; i += 1) {
      rawPixels[i] = i % ((plte ? plte.length / 3 : 2));
    }
  } else {
    for (let i = 0; i < width * height; i += 1) {
      rawPixels[i * 4] = (i * 23) & 0xff;
      rawPixels[i * 4 + 1] = (i * 59) & 0xff;
      rawPixels[i * 4 + 2] = (i * 97) & 0xff;
      rawPixels[i * 4 + 3] = 255;
    }
  }

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  const filtered = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    filtered[y * (1 + stride)] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const cur = rawPixels[y * stride + x];
      const a = x >= bpp ? rawPixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? rawPixels[(y - 1) * stride + x] : 0;
      const c = (x >= bpp && y > 0) ? rawPixels[(y - 1) * stride + x - bpp] : 0;
      let val = cur;
      if (filterType === 1) val = (cur - a) & 0xff;
      else if (filterType === 2) val = (cur - b) & 0xff;
      else if (filterType === 3) val = (cur - ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) val = (cur - paeth(a, b, c)) & 0xff;
      filtered[y * (1 + stride) + 1 + x] = val;
    }
  }

  let idatData = zlib.deflateSync(filtered);
  if (trailingCompressed) {
    idatData = Buffer.concat([idatData, trailingCompressed]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [PNG_SIG, makeChunk('IHDR', ihdr)];
  if (plte) chunks.push(makeChunk('PLTE', plte));
  if (trns) chunks.push(makeChunk('tRNS', trns));
  for (const ec of extraChunks) chunks.push(ec);
  chunks.push(makeChunk('IDAT', idatData));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  if (trailingFileBytes) chunks.push(trailingFileBytes);

  return { buffer: Buffer.concat(chunks), expectedRawPixels: rawPixels };
}

async function setupHarness(opts = {}) {
  const dir = makeTempDir();
  const ownerDir = path.join(dir, 'owner-hub');
  fs.mkdirSync(ownerDir, { recursive: true });
  const ownerDataFile = path.join(ownerDir, 'devices.json');

  const ownerHub = createHub({
    port: 0,
    host: '127.0.0.1',
    secret: OWNER_SECRET,
    persistIntervalMs: 0,
    dataFile: ownerDataFile,
    logger: { log: () => {}, warn: () => {}, error: () => {} }
  });
  await ownerHub.start();
  const ownerPort = ownerHub.server.address().port;

  const logs = [];
  const portalDir = path.join(dir, 'portal-data');
  let portal;
  try {
    portal = await createPortalServer({
      ownerSecret: OWNER_SECRET,
      adminPassword: ADMIN_PASSWORD,
      dataDir: portalDir,
      ownerHubUrl: `http://127.0.0.1:${ownerPort}`,
      ownerDataFile,
      host: '127.0.0.1',
      port: 0,
      internalHost: '127.0.0.1',
      internalPort: 0,
      publicOrigin: ORIGIN,
      trustedIngressCidrs: ['127.0.0.1/32', '::1/128'],
      cookieSecure: false,
      bootstrapOwnerVisible: opts.bootstrapOwnerVisible ?? true,
      ownerDefaultNickname: 'nosleep',
      maxActiveFullHubs: opts.maxActiveFullHubs ?? 16,
      persistIntervalMs: opts.persistIntervalMs ?? 200,
      ownerPollIntervalMs: 60000,
      quotaIntelUrl: opts.quotaIntelUrl !== undefined ? opts.quotaIntelUrl : '',
      ...(opts.sub2apiQuotaFile !== undefined ? { sub2apiQuotaFile: opts.sub2apiQuotaFile } : {}),
      ...opts.configOverrides
    }, {
      testHooks: opts.testHooks || null,
      logger: (line) => logs.push(line)
    });
  } catch (err) {
    await ownerHub.stop();
    throw err;
  }

  const bound = await portal.start();

  async function adminLogin() {
    const res = await httpReq({
      port: bound.port,
      method: 'POST',
      path: '/portal/api/admin/login',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    assert.equal(res.status, 200);
    const cookie = res.headers['set-cookie'][0].split(';')[0];
    return { cookie, csrf: res.json.csrfToken };
  }

  async function createInvite(admin, { maxUses = 1, note = 'test' } = {}) {
    const res = await httpReq({
      port: bound.port,
      method: 'POST',
      path: '/portal/api/admin/invites',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        cookie: admin.cookie,
        'x-csrf-token': admin.csrf
      },
      body: JSON.stringify({ maxUses, note })
    });
    assert.equal(res.status, 201);
    return res.json.invite;
  }

  async function teardown() {
    await portal.stop();
    await ownerHub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { dir, portalDir, ownerDataFile, ownerHub, ownerPort, portal, port: bound.port, internalPort: bound.internalPort, logs, adminLogin, createInvite, teardown };
}

// =========================================================================
// SUITE 1: Wire-decimal BigInt precision, ingress/auth matrix, two-device privacy & closed logs
// =========================================================================
test('Suite 1: Wire-decimal BigInt precision, auth matrix, two-device hostname zero-retention & closed logs', async () => {
  // Unit assertions on exact wire-decimal parsing
  assert.equal(parseWireUsdToMicroBigInt('999999999.00000049'), 999999999000000n);
  assert.equal(parseWireUsdToMicroBigInt('999999999.0000005'), 999999999000001n);
  assert.equal(parseWireUsdToMicroBigInt('0.012345'), 12345n);
  assert.equal(parseWireUsdToMicroBigInt('1.23e-5'), 12n);
  assert.equal(parseWireUsdToMicroBigInt('5e-7'), 1n);
  assert.equal(parseWireUsdToMicroBigInt('4e-7'), 0n);
  assert.throws(() => parseWireUsdToMicroBigInt('1e999999999'), { code: 'cost_overflow' });
  assert.throws(() => parseWireTokenBigInt('999999999999999.01'), { code: 'non_integer_token' });
  assert.throws(() => parseWireTokenBigInt('1e999999999'), { code: 'token_overflow' });
  assert.equal(formatMicroUsdExact(9_999_999_999_999_999n), '9999999999.999999');

  const h = await setupHarness();
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 5 });

    // Synthetic unauthenticated /api/health (includes hubBuild, NO deviceCount!)
    const healthAnon = await httpReq({ port: h.port, path: '/api/health' });
    assert.equal(healthAnon.status, 200);
    assert.equal(healthAnon.json.ok, true);
    assert.equal(healthAnon.json.version, 1);
    assert.equal(healthAnon.json.hubBuild?.runtime, 'node-hub');
    assert.equal(healthAnon.json.hubBuild?.coreRevision, 184);
    assert.equal(healthAnon.json.hubBuild?.runtimeRevision, 27);
    assert.equal(healthAnon.json.deviceCount, undefined);

    // Public /portal/api/ready -> 404; internal loopback -> 200
    assert.equal((await httpReq({ port: h.port, path: '/portal/api/ready' })).status, 404);
    assert.equal((await httpReq({ port: h.internalPort, path: '/portal/api/ready' })).status, 200);

    // Query credentials forbidden (400)
    assert.equal((await httpReq({ port: h.port, path: `/api/stats?secret=${OWNER_SECRET}` })).status, 400);

    // Conflicting dual headers (400)
    const conflict = await httpReq({
      port: h.port,
      path: '/api/stats',
      headers: {
        authorization: `Bearer ${OWNER_SECRET}`,
        'x-token-monitor-secret': 'other-secret'
      }
    });
    assert.equal(conflict.status, 400);

    // Admin cookie cannot grant /api/* access
    assert.equal((await httpReq({ port: h.port, path: '/api/stats', headers: { cookie: admin.cookie } })).status, 401);

    // Unknown /api/* and /portal/api/* return JSON 404
    const unkApi = await httpReq({ port: h.port, path: '/api/unknown/CANARY-HOST?deviceId=CANARY-HOST' });
    assert.equal(unkApi.status, 404);
    assert.equal(unkApi.json.error, 'not_found');
    assert.equal((await httpReq({ port: h.port, path: '/portal/api/nope' })).status, 404);

    // Non-identity Content-Encoding rejected with 415
    const regRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Bocchi', inviteCode: inv.code })
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.json.showOnLeaderboard, true);
    assert.equal(regRes.json.syncMode, 'minimal');
    const userKey = regRes.json.key;
    const userId = regRes.json.userId;

    const healthMin = await httpReq({ port: h.port, path: '/api/health', headers: { authorization: `Bearer ${userKey}` } });
    assert.equal(healthMin.status, 200);
    assert.equal(healthMin.json.version, 1);
    assert.equal(healthMin.json.hubBuild?.runtime, 'node-hub');
    assert.equal(healthMin.json.hubBuild?.coreRevision, 184);
    assert.equal(healthMin.json.hubBuild?.runtimeRevision, 27);

    const gzipReq = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: {
        authorization: `Bearer ${userKey}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip'
      },
      body: zlib.gzipSync(Buffer.from('{}'))
    });
    assert.equal(gzipReq.status, 415);

    // >2 MiB body rejected with 413
    const over2m = Buffer.alloc(2 * 1024 * 1024 + 1, 0x20);
    const res413 = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${userKey}`, 'content-type': 'application/json' },
      body: over2m
    });
    assert.equal(res413.status, 413);

    // Reject fractional wire token `999999999999999.01`
    const fracTokRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${userKey}`, 'content-type': 'application/json' },
      body: '{"deviceId":"CANARY-HOST-A","periods":{"today":{"totalTokens":999999999999999.01,"costUsd":0.012345}}}'
    });
    assert.equal(fracTokRes.status, 400);

    // Send 10 devices with exact literal JSON numerals summing to 9,999,999,999,999,999 micro-USD & tokens!
    // Update user maxDevices to 10 via admin first.
    await httpReq({
      port: h.port,
      method: 'PATCH',
      path: `/portal/api/admin/users/${userId}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ maxDevices: 10 })
    });

    const { todayKey, monthKey } = getShanghaiCalendarKeys();
    for (let i = 0; i < 10; i += 1) {
      const tokLiteral = i < 9 ? '1000000000000000' : '999999999999999';
      const costLiteral = i < 9 ? '1000000000' : '999999999.999999';
      const literalBody = `{"deviceId":"CANARY-HOST-${i}","hostname":"SECRET-PC-${i}","updatedAt":"${new Date().toISOString()}","periodWindows":{"today":{"key":"${todayKey}"},"month":{"key":"${monthKey}"}},"periods":{"today":{"totalTokens":${tokLiteral},"costUsd":${costLiteral},"models":{"claude-3.7-sonnet":${tokLiteral}},"modelCosts":{"claude-3.7-sonnet":${costLiteral}}},"month":{"totalTokens":${tokLiteral},"costUsd":${costLiteral}},"allTime":{"totalTokens":${tokLiteral},"costUsd":${costLiteral}}}}`;
      const r = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/api/ingest',
        headers: { authorization: `Bearer ${userKey}`, 'content-type': 'application/json', 'x-token-monitor-response': 'minimal' },
        body: literalBody
      });
      assert.equal(r.status, 200);
      // Synchronous caller ACK transiently echoes raw deviceId per syncPayload.js:469
      assert.equal(r.json.deviceId, `CANARY-HOST-${i}`);
      // No delta/fixedRanges capabilities advertised in minimal mode!
      assert.equal(r.json.upload, undefined);
      assert.equal(r.json.fixedRanges, undefined);
      // Upstream CORS stripped, Cache-Control: no-store enforced
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.equal(r.headers['cache-control'], 'no-store');
    }

    // Verify 10-device exact BigInt sum in public leaderboard without Number rounding + gzip support!
    await h.portal.snapshotEngine.scheduleRebuild('test');
    const lb = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lb.status, 200);
    const lbGz = await httpReq({
      port: h.port,
      path: '/portal/api/leaderboard',
      headers: { 'accept-encoding': 'gzip' }
    });
    assert.equal(lbGz.status, 200);
    assert.equal(lbGz.headers['content-encoding'], 'gzip');
    const lbGzJson = JSON.parse(zlib.gunzipSync(lbGz.rawBuf).toString('utf8'));
    assert.equal(lbGzJson.members.length, lb.json.members.length);
    const bocchi = lb.json.members.find((m) => m.nickname === 'Bocchi');
    assert.ok(bocchi);
    assert.equal(bocchi.periods.today.totalTokens, '9999999999999999');
    assert.equal(bocchi.periods.today.costMicroUsd, '9999999999999999');
    assert.equal(bocchi.periods.today.costUsdExact, '9999999999.999999');

    // Duplicate raw ID merges into same device slot (10th device update does NOT fail max_devices=10)
    const dupBody = `{"deviceId":"CANARY-HOST-0","periodWindows":{"today":{"key":"${todayKey}"},"month":{"key":"${monthKey}"}},"periods":{"today":{"totalTokens":100,"costUsd":0.012345},"month":{"totalTokens":100,"costUsd":0.012345},"allTime":{"totalTokens":100,"costUsd":0.012345}}}`;
    const dupRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${userKey}`, 'content-type': 'application/json' },
      body: dupBody
    });
    assert.equal(dupRes.status, 200);

    // Desktop GET /api/stats & /api/devices return empty remote view (0 devices -> zero double counting!)
    const mStats = await httpReq({ port: h.port, path: '/api/stats', headers: { authorization: `Bearer ${userKey}` } });
    assert.equal(mStats.status, 200);
    assert.equal(mStats.json.deviceCount, 0);
    assert.deepEqual(mStats.json.devices, []);

    // Verify ZERO hostname canary in minimal.json on disk, public cache, leaderboard, and closed portal logs!
    const minDisk = fs.readFileSync(path.join(h.portalDir, 'tenants', userId, 'minimal.json'), 'utf8');
    assert.equal(minDisk.includes('CANARY-HOST'), false);
    assert.equal(minDisk.includes('SECRET-PC'), false);
    assert.equal(lb.text.includes('CANARY-HOST'), false);
    assert.equal(h.logs.join('\n').includes('CANARY-HOST'), false);

    // Delete device via raw ID -> works via HMAC, zero canary in logs
    const delRes = await httpReq({
      port: h.port,
      method: 'DELETE',
      path: '/api/devices/CANARY-HOST-0',
      headers: { authorization: `Bearer ${userKey}` }
    });
    assert.equal(delRes.status, 200);
    assert.equal(h.logs.join('\n').includes('CANARY-HOST'), false);

    // Upstream gzip response preservation on Owner Hub + CORS stripped
    const ownerGzip = await httpReq({
      port: h.port,
      path: '/api/stats',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'accept-encoding': 'gzip' }
    });
    assert.equal(ownerGzip.status, 200);
    assert.equal(ownerGzip.headers['access-control-allow-origin'], undefined);
    assert.equal(ownerGzip.headers['cache-control'], 'no-store');
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 2: Concurrent invite/nickname, minimal route matrix, accepted-ingest partial history & upgrade barrier
// =========================================================================
test('Suite 2: Invite race, minimal 403/409 contract, partial history without /compact, and upgrade write barrier', async () => {
  const h = await setupHarness();
  try {
    const admin = await h.adminLogin();
    const singleInv = await h.createInvite(admin, { maxUses: 1 });

    // Concurrent single-use invite race -> strictly 1 winner
    const [r1, r2] = await Promise.all([
      httpReq({
        port: h.port, method: 'POST', path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'Ryo', inviteCode: singleInv.code })
      }),
      httpReq({
        port: h.port, method: 'POST', path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'Nijika', inviteCode: singleInv.code })
      })
    ]);
    assert.equal([r1.status, r2.status].filter((s) => s === 201).length, 1);
    const winner = r1.status === 201 ? r1.json : r2.json;

    // Non-boolean rejection
    const badBool = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Kita', inviteCode: singleInv.code, showOnLeaderboard: 'false' })
    });
    assert.equal(badBool.status, 400);

    // Consent symmetry: admin CANNOT unilaterally enable full sync
    const adminEnableFull = await httpReq({
      port: h.port, method: 'PATCH', path: `/portal/api/admin/users/${winner.userId}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ enableFullSync: true })
    });
    assert.equal(adminEnableFull.status, 403);
    assert.equal(adminEnableFull.json.error, 'member_consent_required');

    // Minimal mode route matrix
    const syncContent = await httpReq({ port: h.port, path: '/api/sync/content', headers: { authorization: `Bearer ${winner.key}` } });
    assert.equal(syncContent.status, 200);
    assert.equal(syncContent.json.sharedSettings, false);
    assert.equal((await httpReq({ port: h.port, path: '/api/subscriptions', headers: { authorization: `Bearer ${winner.key}` } })).status, 403);
    assert.equal((await httpReq({ port: h.port, method: 'PUT', path: '/api/v2/subscriptions', headers: { authorization: `Bearer ${winner.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ subscriptions: [] }) })).status, 403);
    assert.equal((await httpReq({ port: h.port, path: '/api/sync/settings/customPricing', headers: { authorization: `Bearer ${winner.key}` } })).status, 403);
    assert.equal((await httpReq({ port: h.port, method: 'POST', path: '/api/ingest/delta', headers: { authorization: `Bearer ${winner.key}` }, body: '{}' })).status, 409);
    assert.equal((await httpReq({ port: h.port, method: 'POST', path: '/api/ingest/compact', headers: { authorization: `Bearer ${winner.key}` }, body: '{}' })).status, 409);

    // Accepted ingest with dailyTotalsOmitted > 0 sets historyState='partial' WITHOUT any /compact arriving!
    const { todayKey, monthKey } = getShanghaiCalendarKeys();
    await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${winner.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'ryo-pc',
        periodWindows: { today: { key: todayKey }, month: { key: monthKey } },
        periods: { today: { totalTokens: 500, costUsd: 0.05 }, month: { totalTokens: 500, costUsd: 0.05 }, allTime: { totalTokens: 500, costUsd: 0.05 } },
        history: { daily: [{ date: '2026-12-07', totalTokens: 100, costUsd: 0.01 }], dailyTotalsOmitted: 0 }
      })
    });
    await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${winner.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'ryo-pc',
        periodWindows: { today: { key: todayKey }, month: { key: monthKey } },
        periods: { today: { totalTokens: 800, costUsd: 0.08 }, month: { totalTokens: 800, costUsd: 0.08 }, allTime: { totalTokens: 800, costUsd: 0.08 } },
        history: { daily: [{ date: '2026-12-08', totalTokens: 300, costUsd: 0.03 }], dailyTotalsOmitted: 5, summary: { activeDaysComplete: false } }
      })
    });
    const minRec = h.portal.minimalStore.readMinimalStoreStrict(winner.userId).store;
    const devObj = Object.values(minRec.devices)[0];
    assert.equal(devObj.historyState, 'partial');
    assert.ok(devObj.daily['2026-12-07'], 'Prior daily bucket preserved on partial merge');
    assert.ok(devObj.daily['2026-12-08']);

    // Upgrade write barrier race: pause an admitted minimal write just before rename,
    // initiate minimal -> full upgrade, release paused writer ONLY after observing upgrade_pending!
    const userRow = h.portal.db.getUserById(winner.userId);
    let releasePausedWriter;
    let reachedBeforeRename;
    const beforeRenamePromise = new Promise((r) => { reachedBeforeRename = r; });
    const pauseGate = new Promise((r) => { releasePausedWriter = r; });

    const pausedIngestPromise = h.portal.minimalStore.ingest(userRow, JSON.stringify({
      deviceId: 'ryo-pc',
      periodWindows: { today: { key: todayKey }, month: { key: monthKey } },
      periods: { today: { totalTokens: 9999, costUsd: 1 }, month: { totalTokens: 9999, costUsd: 1 }, allTime: { totalTokens: 9999, costUsd: 1 } }
    }), {
      testHooks: {
        onBeforeRename: async () => {
          reachedBeforeRename();
          await pauseGate;
        }
      }
    });

    await beforeRenamePromise;

    // Commit upgrade_pending & run executeUpgradeCleanup (which waits for barrier!)
    const beganUpgrade = await h.portal.db.beginUpgradeToFull(winner.userId, { consentNoticeVersion: 'v11-2026-12' });
    assert.equal(h.portal.db.getUserById(winner.userId).syncMode, 'upgrade_pending');
    const upgradeCleanupPromise = h.portal.minimalStore.executeUpgradeCleanup(beganUpgrade.user);

    // Release the paused writer ONLY AFTER observing upgrade_pending committed!
    releasePausedWriter();
    await assert.rejects(pausedIngestPromise, { code: 'superseded_by_mode_change' });
    const upgradedUser = await upgradeCleanupPromise;
    assert.equal(upgradedUser.syncMode, 'full');
    assert.equal(fs.existsSync(h.portal.minimalStore.minimalFilePath(winner.userId)), false, 'minimal.json must NOT resurrect');
    assert.equal(h.portal.db.getTenantPublicCache(winner.userId), null, 'cache must NOT be repopulated by superseded minimal writer');

    // Consent events audit check
    const events = h.portal.db.listConsentEvents(winner.userId);
    assert.ok(events.some((e) => e.event_type === 'register' && e.accepted_full_sync === 0));
    assert.ok(events.some((e) => e.event_type === 'enable_full_sync' && e.accepted_full_sync === 1));

    // Upgraded full tenant supports v0.111.0+ hubBuild and v2 subscriptions write route
    const fullHealth = await httpReq({ port: h.port, path: '/api/health', headers: { authorization: `Bearer ${winner.key}` } });
    assert.equal(fullHealth.status, 200);
    assert.ok(fullHealth.json.hubBuild.coreRevision >= 184);
    assert.ok(fullHealth.json.hubBuild.runtimeRevision >= 27);
    const v1SubPut = await httpReq({
      port: h.port, method: 'PUT', path: '/api/subscriptions',
      headers: { authorization: `Bearer ${winner.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptions: [] })
    });
    assert.equal(v1SubPut.status, 426);
    assert.equal(v1SubPut.json.error, 'client_outdated');
    const v2SubPut = await httpReq({
      port: h.port, method: 'PUT', path: '/api/v2/subscriptions',
      headers: { authorization: `Bearer ${winner.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptions: [] })
    });
    assert.equal(v2SubPut.status, 200);
    assert.equal(v2SubPut.json.ok, true);
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 3: Minimal disk canary, limitsOnly heartbeat, custom alias -> Other, two-timezone rollover
// =========================================================================
test('Suite 3: Minimal disk canary, limitsOnly heartbeat, custom model alias -> Other & month rollover', async () => {
  let fakeNowMs = Date.parse('2026-12-31T15:59:00.000Z'); // 2026-12-31 23:59 Asia/Shanghai
  const h = await setupHarness({ testHooks: { nowFn: () => fakeNowMs } });
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 2 });
    const reg = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'Kita', inviteCode: inv.code })
    });
    const key = reg.json.key;
    const uid = reg.json.userId;

    // First-seen limitsOnly heartbeat creates NO zero-usage device
    const hbFirst = await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'ghost-hb', limitsOnly: true, limits: { providers: [{ accountEmail: 'secret@example.com' }] } })
    });
    assert.equal(hbFirst.status, 200);
    assert.equal(h.portal.minimalStore.getDeviceCount(uid), 0);

    // Ingest with sensitive canary fields + custom model alias
    const fullCanaryPayload = {
      deviceId: 'kita-laptop-corp',
      hostname: 'KITA-CORP-HOST',
      osVersion: 'Windows 11 Enterprise',
      updatedAt: '2026-12-31T15:58:00.000Z',
      periodWindows: { today: { key: '2026-12-31' }, month: { key: '2026-12' } },
      limits: { providers: [{ accountEmail: 'kita@secret.org', balanceUsd: 42.5 }] },
      history: {
        daily: [
          {
            date: '2026-12-28',
            tokens: 2000,
            cost: 0.2,
            perModel: { 'claude-3.7-sonnet': { tokens: 1500, cost: 0.15 }, 'gpt-5': { tokens: 500, cost: 0.05 } }
          },
          {
            date: '2026-12-31',
            tokens: 900,
            cost: 0.09,
            perModel: { 'claude-3.7-sonnet': { tokens: 900, cost: 0.09 } }
          }
        ]
      },
      periods: {
        today: {
          totalTokens: 1000, costUsd: 0.1,
          models: { 'claude-3.7-sonnet': 600, 'secret-client-project-alias': 400 },
          modelCosts: { 'claude-3.7-sonnet': 0.06, 'secret-client-project-alias': 0.04 },
          clients: { 'claude-code': 1000 },
          projects: { '/home/kita/secret-repo': { label: 'secret-repo', tokens: 1000 } },
          sessions: { s1: { title: 'My Private Chat Title', totalTokens: 1000 } }
        },
        month: { totalTokens: 2000, costUsd: 0.2, models: { 'claude-3.7-sonnet': 2000 } },
        allTime: { totalTokens: 5000, costUsd: 0.5, models: { 'claude-3.7-sonnet': 5000 } }
      }
    };
    assert.equal((await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(fullCanaryPayload)
    })).status, 200);

    // Check disk minimal.json contains ZERO private canary fields
    const diskText = fs.readFileSync(h.portal.minimalStore.minimalFilePath(uid), 'utf8');
    for (const forbidden of ['kita-laptop-corp', 'KITA-CORP-HOST', 'Windows 11', 'kita@secret.org', 'secret-repo', 'My Private Chat Title', 'secret-client-project-alias', 'claude-code', 'limits', 'projects', 'sessions', 'clients']) {
      assert.equal(diskText.includes(forbidden), false, `Forbidden token "${forbidden}" leaked into minimal.json`);
    }
    const minDev = Object.values(JSON.parse(diskText).devices)[0];
    assert.equal(minDev.periods.today.models.Other, '400', 'Custom model alias folded into Other');

    // Headless-agent device WITHOUT periodWindows reporting muse-spark & mimo-v2.5-free
    assert.equal((await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'kita-muse-headless',
        agentRuntime: 'headless-agent',
        updatedAt: '2026-12-31T15:58:00.000Z',
        periods: {
          today: { totalTokens: 500, costUsd: 0.05, models: { 'muse-spark': 300, 'mimo-v2.5-free': 200 }, modelCosts: { 'muse-spark': 0.03, 'mimo-v2.5-free': 0.02 } },
          month: { totalTokens: 1500, costUsd: 0.15, models: { 'muse-spark': 1000, 'mimo-v2.5-free': 500 }, modelCosts: { 'muse-spark': 0.1, 'mimo-v2.5-free': 0.05 } },
          allTime: { totalTokens: 2500, costUsd: 0.25, models: { 'muse-spark': 2000, 'mimo-v2.5-free': 500 }, modelCosts: { 'muse-spark': 0.2, 'mimo-v2.5-free': 0.05 } }
        }
      })
    })).status, 200);

    // Weekly calculation on Thursday 2026-12-31 (Monday = 2026-12-28):
    // Laptop: 2026-12-28 (2000) + fresher live periods.today 2026-12-31 (1000, overriding 900 in history.daily) = 3000
    // Headless Muse (no periodWindows, fallback from updatedAt -> 2026-12-31): +500 => 3500 total!
    await h.portal.snapshotEngine.scheduleRebuild('week_check');
    const lbBefore = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    const kitaWeekBefore = lbBefore.json.members.find((m) => m.nickname === 'Kita');
    assert.equal(kitaWeekBefore.periods.today.totalTokens, '1500', 'Today includes headless Muse device without periodWindows');
    assert.equal(kitaWeekBefore.periods.today.models.find((x) => x.name === 'muse-spark').totalTokens, '300');
    assert.equal(kitaWeekBefore.periods.today.models.find((x) => x.name === 'mimo-v2.5-free').totalTokens, '200');
    assert.equal(kitaWeekBefore.periods.month.totalTokens, '3500', 'Month includes headless Muse device without periodWindows');
    assert.equal(kitaWeekBefore.periods.month.models.find((x) => x.name === 'muse-spark').totalTokens, '1000');
    assert.equal(kitaWeekBefore.periods.week.totalTokens, '3500', 'Week sums Mon..Thu using fresher live today + headless device');
    assert.equal(kitaWeekBefore.periods.week.models.find((x) => x.name === 'claude-3.7-sonnet').totalTokens, '2100');
    assert.equal(kitaWeekBefore.periods.week.models.find((x) => x.name === 'gpt-5').totalTokens, '500');
    assert.equal(kitaWeekBefore.periods.week.models.find((x) => x.name === 'Other').totalTokens, '400');
    assert.equal(kitaWeekBefore.periods.week.models.find((x) => x.name === 'muse-spark').totalTokens, '300');
    assert.equal(kitaWeekBefore.periods.allTime.models.find((x) => x.name === 'muse-spark').totalTokens, '2000');

    // Verify daily30['2026-12-31'] uses fresher live periods.today (1000 > stale 900) + headless muse (500) = 1500 with per-model breakdown!
    const dec31Daily = kitaWeekBefore.daily30.find((d) => d.date === '2026-12-31');
    assert.ok(dec31Daily, 'daily30 contains 2026-12-31');
    assert.equal(dec31Daily.totalTokens, '1500', 'daily30 today reflects live periods.today + headless agent');
    assert.equal(dec31Daily.models.find((x) => x.name === 'claude-3.7-sonnet').totalTokens, '600');
    assert.equal(dec31Daily.models.find((x) => x.name === 'muse-spark').totalTokens, '300');
    assert.equal(dec31Daily.models.find((x) => x.name === 'mimo-v2.5-free').totalTokens, '200');

    // Verify daily30, weekly32, monthly24 period-linked trend series (redundant daily14/weekly12/monthly12 removed in v2.41)
    assert.equal(kitaWeekBefore.daily30.length, 30, 'daily30 has 30 consecutive calendar days');
    assert.equal(kitaWeekBefore.daily30[0].date, '2026-12-02');
    assert.equal(kitaWeekBefore.daily30[29].date, '2026-12-31');
    assert.equal(kitaWeekBefore.daily30[29].totalTokens, '1500');
    assert.equal(kitaWeekBefore.daily14, undefined, 'daily14 removed from public payload');
    assert.equal(kitaWeekBefore.weekly32.length, 32, 'weekly32 has 32 consecutive ISO weeks');
    assert.equal(kitaWeekBefore.weekly32[31].weekStart, '2026-12-28');
    assert.equal(kitaWeekBefore.weekly32[31].weekEnd, '2027-01-03');
    assert.equal(kitaWeekBefore.weekly32[31].totalTokens, '3500', 'weekly32 current week matches periods.week');
    assert.equal(kitaWeekBefore.weekly32[31].models.find((x) => x.name === 'claude-3.7-sonnet').totalTokens, '2100');
    assert.equal(kitaWeekBefore.weekly32[31].models.find((x) => x.name === 'muse-spark').totalTokens, '300');
    assert.equal(kitaWeekBefore.weekly12, undefined, 'weekly12 removed from public payload');
    assert.equal(kitaWeekBefore.monthly24.length, 24, 'monthly24 has 24 consecutive calendar months');
    assert.equal(kitaWeekBefore.monthly24[23].month, '2026-12');
    assert.equal(kitaWeekBefore.monthly24[23].totalTokens, kitaWeekBefore.periods.month.totalTokens, 'monthly24 current month matches periods.month 1:1');
    assert.ok(kitaWeekBefore.monthly24[23].models.some((x) => x.name === 'muse-spark'), 'monthly24 current month includes headless muse-spark');
    assert.equal(kitaWeekBefore.monthly12, undefined, 'monthly12 removed from public payload');

    assert.equal(sanitizeModelName('qwq-32b'), 'qwq-32b');
    assert.equal(sanitizeModelName('qvq-max'), 'qvq-max');

    // Cross midnight into Friday 2027-01-01 00:01 Asia/Shanghai (still same ISO week Mon 2026-12-28..Sun 2027-01-03!)
    fakeNowMs = Date.parse('2026-12-31T16:01:00.000Z');
    await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'kita-laptop-corp', limitsOnly: true, updatedAt: '2026-12-31T16:01:00.000Z' })
    });
    await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'kita-muse-headless', limitsOnly: true, updatedAt: '2026-12-31T16:01:00.000Z' })
    });
    await h.portal.snapshotEngine.scheduleRebuild('rollover');
    const lbAfter = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    const kitaRow = lbAfter.json.members.find((m) => m.nickname === 'Kita');
    assert.equal(kitaRow.periods.today.totalTokens, '0', 'Yesterday todayKey (incl. headless fallback) expired after Shanghai midnight');
    assert.equal(kitaRow.periods.week.totalTokens, '3500', 'Same ISO week totals still preserved on Friday Jan 1');
    assert.equal(kitaRow.periods.month.totalTokens, '0', 'Previous monthKey expired on Jan 1');
    assert.equal(kitaRow.periods.allTime.totalTokens, '7500', 'allTime preserved');

    // Cross into next Monday 2027-01-04 00:01 Asia/Shanghai -> week rolls over to 0!
    fakeNowMs = Date.parse('2027-01-03T16:01:00.000Z');
    await h.portal.snapshotEngine.scheduleRebuild('monday_rollover');
    const lbNextMon = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    const kitaMon = lbNextMon.json.members.find((m) => m.nickname === 'Kita');
    assert.equal(kitaMon.periods.week.totalTokens, '0', 'Week resets to 0 on next Monday');

    // Custom unlimited public invite code (maxUses=0) reusable across multiple friends + duplicate 409 + DELETE
    const pubInvRes = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/admin/invites',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ customCode: 'kessoku2026', maxUses: 0, note: 'shared' })
    });
    assert.equal(pubInvRes.status, 201);
    assert.equal(pubInvRes.json.invite.code, 'kessoku2026');
    assert.equal(pubInvRes.json.invite.maxUses, 0);

    const dupInvRes = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/admin/invites',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ customCode: 'kessoku2026', maxUses: 0 })
    });
    assert.equal(dupInvRes.status, 409);

    for (const nick of ['FriendA', 'FriendB', 'FriendC']) {
      const r = await httpReq({
        port: h.port, method: 'POST', path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: nick, inviteCode: 'kessoku2026' })
      });
      assert.equal(r.status, 201);
    }

    // Verify weekly32 captures 25-week-old week (outside weekly12) with per-model breakdown
    const rW32 = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FriendW32', inviteCode: 'kessoku2026' })
    });
    assert.equal(rW32.status, 201);
    assert.equal((await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${rW32.json.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'w32-dev',
        updatedAt: '2027-01-03T16:01:00.000Z',
        periodWindows: { today: { key: '2027-01-04' }, month: { key: '2027-01' } },
        history: {
          daily: [
            {
              date: '2026-07-08',
              tokens: 4200,
              cost: 0.42,
              perModel: { 'claude-4.5-sonnet': { tokens: 3000, cost: 0.3 }, 'gemini-2.5-pro': { tokens: 1200, cost: 0.12 } }
            }
          ],
          monthly: [
            {
              month: '2025-08',
              tokens: 9100,
              cost: 0.91,
              perModel: { 'claude-4.5-sonnet': { tokens: 6100, cost: 0.61 }, 'gpt-5': { tokens: 3000, cost: 0.3 } }
            }
          ]
        },
        periods: {
          today: { totalTokens: 0, costUsd: 0 },
          month: { totalTokens: 0, costUsd: 0 },
          allTime: { totalTokens: 4200, costUsd: 0.42 }
        }
      })
    })).status, 200);
    await h.portal.snapshotEngine.scheduleRebuild('weekly32_old_check');
    const lbW32 = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    const w32Member = lbW32.json.members.find((m) => m.nickname === 'FriendW32');
    assert.equal(w32Member.weekly32.length, 32);
    const oldWeekRow = w32Member.weekly32.find((w) => w.weekStart === '2026-07-06');
    assert.ok(oldWeekRow, 'weekly32 retains 26-week-old week bucket');
    assert.equal(oldWeekRow.totalTokens, '4200');
    assert.equal(oldWeekRow.models.find((x) => x.name === 'claude-4.5-sonnet').totalTokens, '3000');
    assert.equal(oldWeekRow.models.find((x) => x.name === 'gemini-2.5-pro').totalTokens, '1200');
    assert.equal(w32Member.weekly12, undefined);
    assert.equal(w32Member.monthly24.length, 24);
    const oldMonthRow = w32Member.monthly24.find((m) => m.month === '2025-08');
    assert.ok(oldMonthRow, 'monthly24 retains 18-month-old month bucket');
    assert.equal(oldMonthRow.totalTokens, '9100');
    assert.equal(oldMonthRow.models.find((x) => x.name === 'claude-4.5-sonnet').totalTokens, '6100');
    assert.equal(oldMonthRow.models.find((x) => x.name === 'gpt-5').totalTokens, '3000');
    assert.equal(w32Member.monthly12, undefined);

    const delInv = await httpReq({
      port: h.port, method: 'DELETE', path: `/portal/api/admin/invites/${pubInvRes.json.invite.inviteId}`,
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf }
    });
    assert.equal(delInv.status, 200);
    const afterDel = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FriendD', inviteCode: 'kessoku2026' })
    });
    assert.equal(afterDel.status, 403);
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 4: Two capacity fixtures, maximized folded Other, full invariant, post-unlink crash & unsynced-dir fault model
// =========================================================================
test('Suite 4: Capacity fixtures (<=435,340 B), maximized Other, full invariant & post-unlink downgrade recovery', async () => {
  const h = await setupHarness();
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 2 });
    const reg = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'CapacityUser', inviteCode: inv.code, enableFullSync: true })
    });
    const uid = reg.json.userId;
    const user = h.portal.db.getUserById(uid);

    // Fixture A & B: 10 devices with 60 models each (maximizing folded Other!) + 370 daily rows
    const fullDoc = { version: 1, devices: {} };
    for (let d = 0; d < 10; d += 1) {
      const models = {};
      const modelCosts = {};
      for (let m = 0; m < 60; m += 1) {
        const name = `claude-${String(m).padStart(2, '0')}-${'x'.repeat(50)}`;
        models[name] = 1_000_000_000_000_000; // 1e15 each -> folded Other gets 29 * 1e15 = 2.9e16!
        modelCosts[name] = 1_000_000_000;
      }
      const daily = [];
      const baseDate = Date.UTC(2025, 11, 1);
      for (let day = 0; day < 375; day += 1) {
        const dt = new Date(baseDate + day * 86400000).toISOString().slice(0, 10);
        daily.push({ date: dt, totalTokens: 1_000_000_000_000_000, costUsd: 1_000_000_000 });
      }
      fullDoc.devices[`full-dev-${d}`] = {
        deviceId: `full-dev-${d}`,
        hostname: `HOST-${d}`,
        updatedAt: '2026-12-08T00:00:00.000Z',
        periodWindows: { today: { key: '2026-12-08' }, month: { key: '2026-12' } },
        periods: {
          today: { totalTokens: 1_000_000_000_000_000, costUsd: 1_000_000_000, models, modelCosts },
          month: { totalTokens: 1_000_000_000_000_000, costUsd: 1_000_000_000, models, modelCosts },
          allTime: { totalTokens: 1_000_000_000_000_000, costUsd: 1_000_000_000, models, modelCosts }
        },
        history: { daily }
      };
    }

    const converted = h.portal.minimalStore.convertFullObjectToMinimal(fullDoc, user.deviceSalt, 2, 10);
    assert.ok(converted.byteLen <= 435_340, `Expected <= 435,340 B, got ${converted.byteLen}`);
    assert.ok(converted.byteLen <= 1_048_576);
    const firstConvDev = Object.values(converted.store.devices)[0];
    assert.equal(Object.keys(firstConvDev.periods.today.models).length, 32, 'Top 31 + Other === 32');
    assert.equal(firstConvDev.periods.today.models.Other, '29000000000000000', 'Exact folded Other BigInt');
    assert.equal(Object.keys(firstConvDev.daily).length, 370);
    assert.equal(firstConvDev.historyState, 'partial', '375 days truncated to 370 marked partial');

    // Raise maxDevices to 10 so downgrade retains all 10 capacity-fixture devices
    const bumpRes = await httpReq({
      port: h.port, method: 'PATCH', path: `/portal/api/admin/users/${uid}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ maxDevices: 10 })
    });
    assert.equal(bumpRes.status, 200);

    // Crash recovery test: crash right AFTER unlink(devices.json) & fsync(dir), BEFORE finishDowngradeToMinimal!
    const tDir = h.portal.minimalStore.tenantDir(uid);
    fs.mkdirSync(tDir, { recursive: true });
    fs.writeFileSync(path.join(tDir, 'devices.json'), JSON.stringify(fullDoc));

    const began = await h.portal.db.beginDowngradeToMinimal(uid, { actor: 'member' });
    const trace = [];
    await assert.rejects(
      h.portal.minimalStore.executeDowngradeScrub(began.user, {
        faultHooks: {
          recordRename: () => trace.push('rename'),
          recordUnlink: (p) => trace.push(`unlink:${path.basename(p)}`),
          recordDirFsync: () => trace.push('fsyncDir'),
          onAfterDirFsync: () => {
            if (trace.includes('unlink:devices.json')) {
              throw new Error('simulated_crash_after_unlink_before_db_commit');
            }
          }
        }
      }),
      { message: 'simulated_crash_after_unlink_before_db_commit' }
    );

    // Assert fsyncDir ran AFTER unlink:devices.json!
    const unlinkIdx = trace.indexOf('unlink:devices.json');
    const lastFsyncIdx = trace.lastIndexOf('fsyncDir');
    assert.ok(unlinkIdx !== -1 && lastFsyncIdx > unlinkIdx, 'fsync(tenantDir) MUST run after unlink(devices.json)');
    assert.equal(fs.existsSync(path.join(tDir, 'devices.json')), false);
    assert.equal(h.portal.db.getUserById(uid).syncMode, 'downgrade_pending');

    // Simulate startup resume -> must REUSE same-generation minimal.json instead of wiping usage!
    const resumed = await h.portal.minimalStore.resumePendingTransitionsOnStartup();
    assert.equal(resumed.completed.length, 1);
    assert.equal(h.portal.db.getUserById(uid).syncMode, 'minimal');
    const survived = h.portal.minimalStore.readMinimalStoreStrict(uid).store;
    assert.equal(Object.keys(survived.devices).length, 10, 'All 10 devices survived post-unlink crash resume!');

    // Also verify upgrade_pending startup replay transitions cleanly to full mode!
    const upBegan = await h.portal.db.beginUpgradeToFull(uid, 'v1');
    assert.equal(upBegan.user.syncMode, 'upgrade_pending');
    const resumedUp = await h.portal.minimalStore.resumePendingTransitionsOnStartup();
    assert.equal(resumedUp.completed.length, 1);
    assert.equal(h.portal.db.getUserById(uid).syncMode, 'full');
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 5: Backup ABA three-way check, single-flight 409, instance lock & restore reconciliation
// =========================================================================
test('Suite 5: Backup ABA detection, single-flight 409, instance lock & M1/C3 restore reconciliation', async () => {
  const h = await setupHarness({ bootstrapOwnerVisible: false });
  try {
    // Second instance lock on same dataDir fails fast
    assert.throws(() => acquireInstanceLock(h.portalDir), { code: 'EINSTANCE_LOCKED' });

    // Pre-lock ABA test: Owner starts hidden (V0), flips hidden -> visible (captured by VACUUM?) -> hidden BEFORE lock!
    // Even if Owner flips right after R0 before lock, monotonic policy_backup_rev advances twice -> R0 !== R1 -> discards & retries!
    let abaAttemptCount = 0;
    const backupRes = await h.portal.backupCoordinator.runBackup({
      onAfterVacuumBeforeLock: async ({ attempt }) => {
        abaAttemptCount += 1;
        if (attempt === 1) {
          // Owner hidden -> visible -> hidden ABA cycle!
          await h.portal.db.updateOwnerSettings({ showOnLeaderboard: true });
          await h.portal.db.updateOwnerSettings({ showOnLeaderboard: false });
        }
      }
    });
    assert.equal(backupRes.ok, true);
    assert.equal(abaAttemptCount, 2, 'ABA detected on attempt 1, discarded, and succeeded on clean attempt 2');

    // Concurrent backup -> 409 backup_in_progress
    let releaseBackup;
    let enteredLock;
    const enteredPromise = new Promise((r) => { enteredLock = r; });
    const holdGate = new Promise((r) => { releaseBackup = r; });

    const b1 = h.portal.backupCoordinator.runBackup({
      onAfterValidationBeforeRename: async () => {
        enteredLock();
        await holdGate;
      }
    });
    await enteredPromise;
    await assert.rejects(h.portal.backupCoordinator.runBackup(), { status: 409, code: 'backup_in_progress' });
    releaseBackup();
    const b1Res = await b1;
    assert.equal(b1Res.ok, true);

    // Restore reconciliation test (confirmed minimal preserved while stale devices.json removed; deleted dir removed)
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 5 });
    const uMin = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'MinUser', inviteCode: inv.code })
    })).json;
    const uDel = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'DelUser', inviteCode: inv.code })
    })).json;

    // Seed valid minimal.json + stale devices.json for uMin, and dir for uDel
    const { todayKey, monthKey } = getShanghaiCalendarKeys();
    await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { authorization: `Bearer ${uMin.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'min-dev',
        periodWindows: { today: { key: todayKey }, month: { key: monthKey } },
        periods: { today: { totalTokens: 777, costUsd: 0.77 }, month: { totalTokens: 777, costUsd: 0.77 }, allTime: { totalTokens: 777, costUsd: 0.77 } }
      })
    });
    fs.writeFileSync(path.join(h.portalDir, 'tenants', uMin.userId, 'devices.json'), '{"stale":true}');
    fs.mkdirSync(path.join(h.portalDir, 'tenants', uDel.userId), { recursive: true });
    fs.writeFileSync(path.join(h.portalDir, 'tenants', uDel.userId, 'minimal.json'), '{"stale":true}');

    await reconcileRestoredData({
      dataDir: h.portalDir,
      db: h.portal.db,
      scrubFullToMinimalFn: (u, o) => h.portal.minimalStore.executeDowngradeScrub(u, o),
      rebuildMinimalCacheFn: (u) => h.portal.minimalStore.rebuildCacheFromMinimalFile(u),
      authoritativeLog: {
        deletedUsers: [uDel.userId],
        downgradedToMinimal: [uMin.userId],
        ownerVisible: false
      }
    });

    // uMin preserved exact minimal.json totals while stale devices.json was removed!
    assert.equal(fs.existsSync(path.join(h.portalDir, 'tenants', uMin.userId, 'devices.json')), false);
    assert.equal(fs.existsSync(path.join(h.portalDir, 'tenants', uMin.userId, 'minimal.json')), true);
    const preserved = Object.values(h.portal.minimalStore.readMinimalStoreStrict(uMin.userId).store.devices)[0];
    assert.equal(preserved.periods.today.totalTokens, '777');
    // uDel entire directory removed!
    assert.equal(fs.existsSync(path.join(h.portalDir, 'tenants', uDel.userId)), false);

    // Fail-closed reconciliation when authoritativeLog is unavailable (null):
    // Owner defaults hidden and any full user is conservatively scrubbed to minimal!
    const uFull = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FullRestored', inviteCode: inv.code, enableFullSync: true })
    })).json;
    await h.portal.db.updateOwnerSettings({ showOnLeaderboard: true });
    fs.mkdirSync(path.join(h.portalDir, 'tenants', uFull.userId), { recursive: true });
    fs.writeFileSync(path.join(h.portalDir, 'tenants', uFull.userId, 'devices.json'), JSON.stringify({
      version: 1,
      devices: {
        d1: { deviceId: 'd1', hostname: 'SECRET-RESTORE-HOST', periods: { today: { totalTokens: 55, costUsd: 0.05 }, month: { totalTokens: 55, costUsd: 0.05 }, allTime: { totalTokens: 55, costUsd: 0.05 } } }
      }
    }));
    await reconcileRestoredData({
      dataDir: h.portalDir,
      db: h.portal.db,
      scrubFullToMinimalFn: (u, o) => h.portal.minimalStore.executeDowngradeScrub(u, o),
      rebuildMinimalCacheFn: (u) => h.portal.minimalStore.rebuildCacheFromMinimalFile(u),
      authoritativeLog: null
    });
    assert.equal(h.portal.db.getOwnerSettings().showOnLeaderboard, false, 'Fail-closed hides Owner');
    assert.equal(h.portal.db.getUserById(uFull.userId).syncMode, 'minimal', 'Fail-closed downgrades full user to minimal');
    assert.equal(fs.existsSync(path.join(h.portalDir, 'tenants', uFull.userId, 'devices.json')), false);
    assert.equal(fs.existsSync(path.join(h.portalDir, 'tenants', uFull.userId, 'minimal.json')), true);
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 6: PNG canonical validator & re-encoder fixtures
// =========================================================================
test('Suite 6: PNG canonicalizer handles all 5 filters, RGB/RGBA/Indexed/tRNS, strips EXIF & rejects malformed inputs', async () => {
  // All 5 PNG filters on RGBA with eXIf & tEXt metadata stripped
  for (let f = 0; f <= 4; f += 1) {
    const { buffer } = buildSyntheticPng({
      width: 8, height: 8, colorType: 6, filterType: f,
      extraChunks: [
        makeChunk('eXIf', Buffer.from('FAKE_GPS_COORDS')),
        makeChunk('tEXt', Buffer.from('Comment\0SECRET_TEXT'))
      ]
    });
    const out = await canonicalizePng(buffer);
    assert.equal(out.width, 8);
    assert.equal(out.height, 8);
    assert.equal(out.png.includes(Buffer.from('FAKE_GPS_COORDS')), false);
    assert.equal(out.png.includes(Buffer.from('SECRET_TEXT')), false);
  }

  // RGB + 6-byte tRNS color key
  const rgbTrns = buildSyntheticPng({ width: 4, height: 4, colorType: 2, filterType: 4, trns: Buffer.from([0, 0, 0, 0, 0, 0]) });
  assert.equal((await canonicalizePng(rgbTrns.buffer)).width, 4);

  // Indexed (PLTE + tRNS) with filter=4 (must unfilter BEFORE validating palette indices!)
  const plte = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255]);
  const idxPng = buildSyntheticPng({ width: 6, height: 6, colorType: 3, filterType: 4, plte, trns: Buffer.from([128, 255]) });
  assert.equal((await canonicalizePng(idxPng.buffer)).width, 6);

  // Reject tRNS on RGBA
  const badRgbaTrns = buildSyntheticPng({ width: 4, height: 4, colorType: 6, trns: Buffer.from([0, 0]) });
  await assert.rejects(canonicalizePng(badRgbaTrns.buffer), /png_trns_forbidden_for_rgba/);

  // Reject trailing compressed bytes inside IDAT!
  const trailingZlib = buildSyntheticPng({ width: 4, height: 4, colorType: 6, trailingCompressed: Buffer.from([0x01, 0x02, 0x03]) });
  await assert.rejects(canonicalizePng(trailingZlib.buffer), /png_trailing_compressed_bytes|png_invalid_zlib/);

  // Reject trailing bytes after IEND
  const trailingFile = buildSyntheticPng({ width: 4, height: 4, colorType: 6, trailingFileBytes: Buffer.from('<script>alert(1)</script>') });
  await assert.rejects(canonicalizePng(trailingFile.buffer), /png_trailing_bytes_after_iend/);

  // Reject unknown critical chunk (uppercase first letter)
  const unkCrit = buildSyntheticPng({ width: 4, height: 4, colorType: 6, extraChunks: [makeChunk('AbCd', Buffer.from([1]))] });
  await assert.rejects(canonicalizePng(unkCrit.buffer), /png_unknown_critical_chunk/);

  // Reject > 160x160
  const tooBigDim = buildSyntheticPng({ width: 161, height: 10, colorType: 6 });
  await assert.rejects(canonicalizePng(tooBigDim.buffer), /png_invalid_dimensions/);

  // Reject SVG disguised as PNG
  await assert.rejects(canonicalizePng(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), /png_bad_signature/);
});

// =========================================================================
// SUITE 7: Avatar stale-auth conditional commit, admin empty-avatar delete gen bump & public visibility race
// =========================================================================
test('Suite 7: Avatar stale-auth conditional commit, empty-avatar admin delete & public visibility race', async () => {
  let pauseCommit = null;
  let releaseCommit = null;
  let pauseRead = null;
  let releaseRead = null;

  const h = await setupHarness({
    testHooks: {
      avatarCommitHooks: {
        onAfterDurableBeforeCommit: async () => {
          if (pauseCommit) {
            const p = pauseCommit;
            pauseCommit = null;
            p();
            await releaseCommit;
          }
        }
      },
      avatarReadHooks: {
        onAfterReadBeforeWriteHead: async () => {
          if (pauseRead) {
            const p = pauseRead;
            pauseRead = null;
            p();
            await releaseRead;
          }
        }
      }
    }
  });

  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 2 });
    const reg = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'AvatarUser', inviteCode: inv.code })
    })).json;

    const validPng = buildSyntheticPng({ width: 16, height: 16, colorType: 6 }).buffer;

    // 7A: Pause upload AFTER file is durable, commit admin DELETE /avatar (on initially EMPTY avatar!), then release!
    let hitPause;
    const paused = new Promise((r) => { hitPause = r; });
    pauseCommit = hitPause;
    let doRelease;
    releaseCommit = new Promise((r) => { doRelease = r; });

    const uploadPromise = httpReq({
      port: h.port, method: 'PUT', path: '/portal/api/me/avatar',
      headers: { authorization: `Bearer ${reg.key}`, 'content-type': 'image/png' },
      body: validPng
    });
    await paused;

    // Admin deletes empty avatar -> MUST bump policy_generation to cancel in-flight first upload!
    const admDel = await httpReq({
      port: h.port, method: 'DELETE', path: `/portal/api/admin/users/${reg.userId}/avatar`,
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf }
    });
    assert.equal(admDel.status, 200);
    doRelease();

    const uploadRes = await uploadPromise;
    assert.equal(uploadRes.status, 409);
    assert.equal(h.portal.db.getUserById(reg.userId).avatarId, null);
    assert.equal(fs.readdirSync(path.join(h.portalDir, 'avatars')).length, 0, 'Unreferenced PNG cleaned up');

    // 7B: Normal upload succeeds, then pause public GET after read / before writeHead -> hide user -> 404!
    const okUp = await httpReq({
      port: h.port, method: 'PUT', path: '/portal/api/me/avatar',
      headers: { authorization: `Bearer ${reg.key}`, 'content-type': 'image/png' },
      body: validPng
    });
    assert.equal(okUp.status, 200);
    const avId = okUp.json.avatarId;

    const hitPublic = await httpReq({ port: h.port, path: `/portal/avatars/${avId}.png` });
    assert.equal(hitPublic.status, 200);
    assert.equal(hitPublic.headers['cache-control'], 'no-store');
    assert.equal(hitPublic.headers['x-content-type-options'], 'nosniff');
    assert.equal(hitPublic.headers['content-security-policy'], "default-src 'none'; sandbox");

    let hitReadPause;
    const readPaused = new Promise((r) => { hitReadPause = r; });
    pauseRead = hitReadPause;
    let doReleaseRead;
    releaseRead = new Promise((r) => { doReleaseRead = r; });

    const racingGet = httpReq({ port: h.port, path: `/portal/avatars/${avId}.png` });
    await readPaused;

    // Hide user while GET is mid-flight before writeHead!
    await httpReq({
      port: h.port, method: 'PATCH', path: '/portal/api/me',
      headers: { authorization: `Bearer ${reg.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ showOnLeaderboard: false })
    });
    doReleaseRead();

    const raceRes = await racingGet;
    assert.equal(raceRes.status, 404, 'Post-read visibility recheck blocks stale avatar response');
    assert.equal((await httpReq({ port: h.port, method: 'HEAD', path: `/portal/avatars/${avId}.png` })).status, 404);
    // Authenticated self-preview still works for the owner of the key
    assert.equal((await httpReq({ port: h.port, path: '/portal/api/me/avatar', headers: { authorization: `Bearer ${reg.key}` } })).status, 200);
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 8: Full mode exact 8,388,608 B quota, absent-ID DELETE zero tombstone, maxDevices race & 17th slot
// =========================================================================
test('Suite 8: Full mode exact 8 MiB quota, absent-ID DELETE zero tombstone, maxDevices race & slot limit', async () => {
  const h = await setupHarness({ maxActiveFullHubs: 2 });
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 5 });

    const reg1 = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FullUser1', inviteCode: inv.code, enableFullSync: true })
    })).json;

    // Limit FullUser1 to maxDevices = 1
    await httpReq({
      port: h.port, method: 'PATCH', path: `/portal/api/admin/users/${reg1.userId}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ maxDevices: 1 })
    });

    // Concurrent two new devices racing for last slot -> strictly 1 wins, 1 gets 403!
    const [d1, d2] = await Promise.all([
      httpReq({
        port: h.port, method: 'POST', path: '/api/ingest',
        headers: { authorization: `Bearer ${reg1.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev-alpha', today: { totalTokens: 100, costUsd: 0.01 } })
      }),
      httpReq({
        port: h.port, method: 'POST', path: '/api/ingest',
        headers: { authorization: `Bearer ${reg1.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'dev-beta', today: { totalTokens: 200, costUsd: 0.02 } })
      })
    ]);
    assert.equal([d1.status, d2.status].filter((s) => s === 200).length, 1);
    assert.equal([d1.status, d2.status].filter((s) => s === 403).length, 1);

    // Absent-ID DELETE must NOT write syncTitlePolicies tombstone!
    const ghostDel = await httpReq({
      port: h.port, method: 'DELETE', path: '/api/devices/non-existent-ghost-id',
      headers: { authorization: `Bearer ${reg1.key}` }
    });
    assert.equal(ghostDel.status, 200);
    const lease = await h.portal.fullTenantManager.acquireLease(h.portal.db.getUserById(reg1.userId));
    lease.hub.flushNow();
    lease.release();
    const savedDoc = JSON.parse(fs.readFileSync(path.join(h.portalDir, 'tenants', reg1.userId, 'devices.json'), 'utf8'));
    assert.equal(Object.hasOwn(savedDoc.syncTitlePolicies || {}, 'non-existent-ghost-id'), false);

    // 3rd full tenant with maxActiveFullHubs=2 -> LRU evicts idle 1st tenant cleanly, never exceeding 2 slots!
    const reg2 = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FullUser2', inviteCode: inv.code, enableFullSync: true })
    })).json;
    const reg3 = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'FullUser3', inviteCode: inv.code, enableFullSync: true })
    })).json;

    assert.equal((await httpReq({ port: h.port, path: '/api/stats', headers: { authorization: `Bearer ${reg2.key}` } })).status, 200);
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 2);
    assert.equal((await httpReq({ port: h.port, path: '/api/stats', headers: { authorization: `Bearer ${reg3.key}` } })).status, 200);
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 2);

    // Verify full tenant quota is raised to exact 64 MiB (67,108,864 B)
    assert.equal(FULL_TENANT_MAX_BYTES, 67_108_864, 'Full tenant quota must be exact 64 MiB');

    // Verify dailyTotalsOmitted is not misclassified as partial when history.daily already covers all active days
    const completeByDaily = extractSanitizedDevicesFromHub([{
      deviceId: 'full-hist-dev',
      updatedAt: '2026-12-17T02:00:00.000Z',
      history: {
        daily: [
          { date: '2026-12-16', tokens: 1000, cost: 0.1 },
          { date: '2026-12-17', tokens: 2000, cost: 0.2 }
        ],
        dailyTotalsOmitted: 2,
        summary: { activeDays: 2, activeDaysComplete: false }
      }
    }]);
    assert.equal(completeByDaily[0].historyState, 'complete');
    const genuinelyPartial = extractSanitizedDevicesFromHub([{
      deviceId: 'partial-hist-dev',
      updatedAt: '2026-12-17T02:00:00.000Z',
      history: {
        daily: [{ date: '2026-12-17', tokens: 2000, cost: 0.2 }],
        dailyTotalsOmitted: 5,
        summary: { activeDays: 5, activeDaysComplete: false }
      }
    }]);
    assert.equal(genuinelyPartial[0].historyState, 'partial');

    // Test exact 8,388,608 B vs 8,388,609 B UTF-8 boundary directly on vendored createHub
    const qDir = makeTempDir('tm-quota-');
    let qHub = null;
    try {
      const EXACT_LIMIT = 8_388_608;
      qHub = createHub({
        port: 0, host: '127.0.0.1', secret: 'q', persistIntervalMs: 0,
        dataFile: path.join(qDir, 'devices.json'),
        maxSerializedBytes: EXACT_LIMIT,
        logger: { log: () => {}, warn: () => {}, error: () => {} }
      });
      await qHub.start();
      // First ingest a small baseline to measure exact serialization overhead
      qHub.ingest({ deviceId: 'pad-dev', hostname: 'h', today: { totalTokens: 1 } });
      const baseBytes = qHub.getSerializedBytes();
      const fillLen = EXACT_LIMIT - baseBytes;
      // Exact 8,388,608 B must succeed!
      qHub.ingest({ deviceId: 'pad-dev', hostname: 'h' + 'a'.repeat(fillLen), today: { totalTokens: 1 } });
      assert.equal(qHub.getSerializedBytes(), EXACT_LIMIT, 'Exact 8,388,608 B must be accepted');
      // 8,388,609 B (+1 byte) must throw tenant_quota_exceeded and leave live state untouched!
      assert.throws(
        () => qHub.ingest({ deviceId: 'pad-dev', hostname: 'h' + 'a'.repeat(fillLen + 1), today: { totalTokens: 2 } }),
        { code: 'tenant_quota_exceeded' }
      );
      assert.equal(qHub.getSerializedBytes(), EXACT_LIMIT, 'State unchanged after +1 byte rejection');
      assert.equal(qHub.getDevices()[0].periods.today.totalTokens, 1);
      // Verify WeakMap byte calculator matches raw JSON.stringify byte-for-byte on subscriptions & multiple devices
      qHub.ingest({ deviceId: 'pad-dev', hostname: 'h', today: { totalTokens: 10 } });
      qHub.ingest({ deviceId: 'pad-dev-2', hostname: 'h2', today: { totalTokens: 5 } });
      qHub.setSubscriptions([
        { id: 's1', name: 'Claude', billingMode: 'subscription', currency: 'USD', monthlyCost: 20 }
      ]);
      const rawDiskForBytes = JSON.parse(fs.readFileSync(path.join(qDir, 'devices.json'), 'utf8'));
      const exactRawBytes = Buffer.byteLength(`${JSON.stringify({ ...rawDiskForBytes, version: 1, savedAt: '2099-12-31T23:59:59.999Z' })}\n`, 'utf8');
      assert.equal(qHub.getSerializedBytes(), exactRawBytes, 'WeakMap getSerializedBytes matches JSON.stringify byte-for-byte');
    } finally {
      if (qHub) await qHub.stop().catch(() => {});
      fs.rmSync(qDir, { recursive: true, force: true });
    }
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 9: Frontend typography >=14px floor, zero Google Fonts, zero innerHTML & strict CSP
// =========================================================================
test('Suite 9: Frontend >=14px typography floor, zero third-party fonts, zero innerHTML & strict CSP', async () => {
  const pubDir = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(pubDir, 'style.css'), 'utf8');
  const js = fs.readFileSync(path.join(pubDir, 'app.js'), 'utf8');
  const castJs = fs.readFileSync(path.join(pubDir, 'cast.js'), 'utf8');
  const hitsJs = fs.readFileSync(path.join(pubDir, 'hits.js'), 'utf8');

  assert.equal(html.includes('fonts.googleapis.com'), false, 'Zero external Google Fonts');
  assert.equal(html.includes('fonts.gstatic.com'), false, 'Zero external font CDN');
  assert.equal(html.includes('style="'), false, 'Zero inline styles (strict CSP style-src self)');
  assert.equal(html.includes('<title>Token Rank</title>'), true, 'Title updated to Token Rank');
  assert.equal(html.includes('>TOKEN RANK</h1>'), true, 'Header updated to TOKEN RANK');
  assert.equal(html.includes('data-period="today"') && html.includes('>日榜<'), true, 'Daily leaderboard tab present');
  assert.equal(html.includes('data-period="week"') && html.includes('>周榜<'), true, 'Weekly leaderboard tab present');
  assert.equal(html.includes('data-period="month"') && html.includes('>月榜<'), true, 'Monthly leaderboard tab present');
  assert.equal(html.includes('data-period="allTime"') && html.includes('>总榜<'), true, 'All-time leaderboard tab present');
  assert.ok(html.indexOf('data-period="allTime"') > html.indexOf('data-period="month"'), '总榜 tab sits immediately to the right of 月榜');
  assert.equal(html.includes('例如：'), false, 'No example placeholder clutter');
  assert.equal(html.includes('输入管理员'), false, 'No admin prompt placeholder clutter');
  assert.equal(js.includes('innerHTML'), false, 'Zero innerHTML in app.js');
  assert.equal(castJs.includes('innerHTML'), false, 'Zero innerHTML in cast.js');
  assert.equal(hitsJs.includes('innerHTML'), false, 'Zero innerHTML in hits.js');
  assert.equal(js.includes('showAllSiteModels'), true, 'Site-wide expand all models state present');
  assert.equal(js.includes('expandedMemberModels'), true, 'Per-member expand all models state present');
  assert.equal(js.includes('展开全部'), true, 'Expand all button label present');
  assert.equal(js.includes('resolveAiVendor'), true, 'AI vendor color resolver present');
  assert.equal(js.includes('formatExactTokens'), true, 'Exact token formatter present');
  assert.equal(js.includes('今日实时'), false, 'No 今日实时 suffix on today chart detail');
  assert.equal(js.includes('精确总计：'), false, 'No standalone member exact strip');
  assert.equal(js.includes('点击任意柱子'), false, 'No redundant chart click hint');
  assert.equal(js.includes('点击查看'), false, 'No redundant click tutorial suffix');
  for (const asset of ['style.css', 'app.js', 'cast.js', 'hits.js']) {
    assert.ok(html.includes('/' + asset + '?v=2.55'), asset + ' cache-buster v2.55 present');
  }
  assert.equal(html.includes('?v=2.53'), false, 'No stale v2.53 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.52'), false, 'No stale v2.52 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.51'), false, 'No stale v2.51 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.50'), false, 'No stale v2.50 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.49'), false, 'No stale v2.49 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.48'), false, 'No stale v2.48 cache-buster left in index.html');
  assert.equal(html.includes('maxlength="120"'), false, 'No 120-char cap on raffle passphrase inputs');
  assert.equal(html.includes('?v=2.47'), false, 'No stale v2.47 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.45'), false, 'No stale v2.45 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.42'), false, 'No stale v2.42 cache-buster left in index.html');
  assert.equal(html.includes('?v=2.41'), false, 'No stale v2.41 cache-buster left in index.html');
  assert.equal(html.includes('id="yearEndGalaSection"'), true, 'Year-end gala banner section mounted');
  assert.equal(html.includes('id="openAwardsBtn"'), true, 'Leaderboard header awards re-open button mounted');
  assert.equal(html.includes('id="awardsModal"'), true, 'Year-end awards modal mounted');
  assert.equal(html.includes('id="raffleSection"'), true, 'New Year raffle banner section mounted');
  assert.equal(html.includes('id="openRaffleBtn"'), true, 'Leaderboard header raffle button mounted');
  assert.equal(html.includes('id="raffleModal"'), true, 'New Year raffle modal mounted');
  assert.equal(html.includes('id="raffleSimPassphraseInput"'), true, 'Simulation passphrase input mounted');
  assert.equal(html.includes('id="adminTabRaffle"'), true, 'Admin console raffle tab mounted');
  assert.ok(html.indexOf('id="yearEndGalaSection"') > html.indexOf('id="quotaCarnivalSection"'), 'Year-end gala section sits after quota carnival');
  assert.ok(html.indexOf('id="raffleSection"') > html.indexOf('id="yearEndGalaSection"'), 'Raffle section sits after year-end gala section');
  assert.ok(html.indexOf('id="raffleSection"') < html.indexOf('class="board-section"'), 'Raffle section sits before leaderboard');
  assert.equal(
    css.includes('.member-drawer:not(.member-drawer-alltime) .model-bar-row')
      && css.includes('.member-drawer:not(.member-drawer-alltime) .model-bar-row .bar-track'),
    true,
    '2-column member drawer stacks model-bar-row onto 2 rows across all viewports to prevent 4px bar collapse'
  );
  assert.equal(
    js.includes("(box.dataset.avatarInitial || (nickname || '?').slice(0, 1).toUpperCase())"),
    true,
    'Avatar fetch error fallback renders 1-char initial rather than full nickname'
  );
  assert.equal(js.includes("emptyState = 'no-members'") || js.includes("emptyState === 'no-members'"), true, 'Explicit emptyState marker used for empty leaderboard');
  assert.equal(html.includes('id="quotaCarnivalSection"'), true, 'Quota carnival section mounted');
  assert.ok(html.indexOf('id="quotaCarnivalSection"') < html.indexOf('class="board-section"'), '额度狂欢 section sits directly above 用量排行榜');
  assert.equal(js.includes('额度狂欢') && js.includes('周额度') && js.includes('感谢韩圣开源 🙏🙏🙏') && js.includes('预估 ~') && js.includes('fetchQuotaCarnival'), true, '额度狂欢 UI renderer, weekly estimate, credit line and poller present');
  assert.equal(js.includes('/portal/api/quota-carnival/like') && js.includes('carnival-like-btn') && js.includes('carnival-like-my') && js.includes('carnival-like-global'), true, 'Carnival local + global like button present');
  assert.ok(js.includes('carnivalRankingToggle') && js.includes('用量排行 ▾') &&
    js.includes('showCarnivalRanking: false') && js.includes('formatCarnivalTokens'), 'Carnival ranking defaults to collapsed with M/B display');
  assert.ok(!js.includes('carnival-rank-name') && !js.includes('设备组'), 'No device labels in the ranking');
  assert.equal(js.includes('member-drawer-alltime'), true, 'All-time member drawer full-width model layout present in app.js');
  assert.equal(css.includes('.member-drawer-alltime'), true, 'All-time member drawer layout styles present in style.css');
  assert.equal(js.includes('avatarBlobMap'), true, 'Avatar Blob cache present to prevent no-store image reload thrash');
  assert.equal(js.includes("addEventListener('live'"), true, 'Incremental live SSE patch handler present');
  assert.equal(html.includes('id="quotaIntelSection"'), true, 'Quota intel section mounted');
  assert.equal(html.includes('id="quotaIntelToggleBtn"'), true, 'Quota intel toggle button placed in leaderboard header');
  assert.equal(html.includes('额度资讯 ▾'), true, 'Quota toggle button uses 额度资讯 label');
  assert.equal(js.includes('额度资讯 ▴'), true, 'Expanded quota toggle label uses 额度资讯');
  assert.equal(js.includes('fetchQuotaIntel'), true, 'Quota intel loader present in app.js');
  assert.equal(html.includes('把鼠标移过去'), false, 'Initial tutorial quote removed');
  assert.equal(castJs.includes('pointerenter'), false, 'Hover must not alter character state before click');
  assert.equal(castJs.includes('pointermove'), false, 'Mouse move must not alter character state before click');
  assert.equal(castJs.includes('HOUR_MS'), false, '1-hour timer removed');
  assert.equal(castJs.includes('setInterval'), false, 'No periodic state timer in cast.js');
  assert.equal(castJs.includes('Usage limit reached：本轮挨打额度已耗尽'), true, 'Claude new meme corpus present');
  assert.equal(castJs.includes('我是算力之耻'), true, 'Gemini new meme corpus present');
  assert.equal(html.includes('data-cast-variant="b"'), true, 'Cast defaults to Variant B');
  assert.equal(html.includes('claude-doze.webp'), true, 'Static HTML includes Variant B doze sprites');
  assert.equal(html.includes('claude-panic.webp'), true, 'Static HTML includes Variant B panic sprites');
  assert.equal(html.includes('tk-hit-marks'), false, 'Band-aid marks container removed');
  assert.equal(css.includes('tk-bandaid'), false, 'Band-aid styles removed');
  assert.equal(css.includes('tk-preview-bar'), false, 'Preview toolbar styles removed');
  assert.equal(castJs.includes('tk-bandaid'), false, 'Band-aid JS removed');
  assert.equal(castJs.includes('tk-preview-bar'), false, 'Preview toolbar JS removed');
  assert.equal(html.includes('href="https://dot.nosleeplu.com/tokens/"'), true, 'Quota reference link present');
  assert.equal(html.includes('额度参考 ↗'), true, 'Quota reference button label present');
  assert.ok(html.indexOf('id="quotaRefLink"') > html.indexOf('id="quotaIntelToggleBtn"'), 'Quota reference link sits after quota toggle button');
  assert.equal(html.includes('我的次数只存本机'), false, 'Privacy footer line removed');
  assert.equal(html.includes('tk-hit-privacy'), false, 'Privacy footer element removed');
  assert.equal(html.includes('data-count-endpoint="/portal/api/token-hits"'), true, 'Cast widget endpoint configured');
  assert.equal(js.includes('当前仅包含部分历史日期'), false, 'No noisy partial history footer hint');
  assert.equal(js.includes('vendor-pill'), false, 'No cluttered vendor pills in siteModelsCard');
  assert.equal(js.includes('model-exact-subrow'), false, 'No expandable model exact subrow');
  assert.equal(js.includes('过去 ${weeksCount} 周趋势'), true, 'Weekly multi-range chart title present');
  assert.equal(js.includes('过去 ${monthsCount} 个月趋势'), true, 'Monthly multi-range chart title present');
  assert.equal(js.includes('过去 ${daysCount} 天趋势'), true, 'Daily multi-range chart title present');
  assert.equal(js.includes("if (pKey === 'week') return '8w';") && js.includes("return '7d';"), true, 'Daily 7d & Weekly 8w defaults configured');
  assert.equal(js.includes("label: '8周'") && js.includes("label: '16周'") && js.includes("label: '32周'"), true, 'Weekly 8w/16w/32w tabs present');
  assert.equal(js.includes("label: '6月'") && js.includes("label: '12月'") && js.includes("label: '24月'"), true, 'Monthly 6m/12m/24m tabs present');
  assert.equal(js.includes('trend-range-tabs'), true, 'Trend range switcher present');

  // Verify every CSS font-size in px is >= 14px
  for (const m of css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)) {
    const px = Number(m[1]);
    assert.ok(px >= 14, `Found CSS font-size ${px}px < 14px floor`);
  }
  // Verify SVG text font-size in app.js is >= 14
  for (const m of js.matchAll(/['"]font-size['"]\s*,\s*['"](\d+)['"]/g)) {
    assert.ok(Number(m[1]) >= 14, `Found SVG font-size ${m[1]} < 14 floor`);
  }

  const h = await setupHarness();
  try {
    const rootRes = await httpReq({ port: h.port, path: '/' });
    assert.equal(rootRes.status, 200);
    assert.ok(rootRes.headers['content-security-policy'].includes("style-src 'self'"));
    assert.ok(rootRes.headers['content-security-policy'].includes("font-src 'self'"));
    assert.ok(rootRes.headers['content-security-policy'].includes("img-src 'self' blob:"));

    const favSvg = await httpReq({ port: h.port, path: '/favicon.svg' });
    const favPng = await httpReq({ port: h.port, path: '/favicon.png' });
    const favIco = await httpReq({ port: h.port, path: '/favicon.ico' });
    assert.equal(favSvg.status, 200);
    assert.ok(favSvg.headers['content-type'].includes('image/svg+xml'));
    assert.equal(favPng.status, 200);
    assert.ok(favPng.headers['content-type'].includes('image/png'));
    assert.equal(favIco.status, 200);
    assert.ok(favIco.headers['content-type'].includes('image/x-icon'));

    const castJsRes = await httpReq({ port: h.port, path: '/cast.js' });
    const hitsJsRes = await httpReq({ port: h.port, path: '/hits.js' });
    const castWebpRes = await httpReq({ port: h.port, path: '/cast-assets/gemini-idle.webp' });
    const hammerRes = await httpReq({ port: h.port, path: '/cast-assets/hammer-cursor.svg' });
    const hammerDownRes = await httpReq({ port: h.port, path: '/cast-assets/hammer-cursor-down.svg' });
    const geminiDozeRes = await httpReq({ port: h.port, path: '/cast-assets/gemini-doze.webp' });
    const geminiPanicRes = await httpReq({ port: h.port, path: '/cast-assets/gemini-panic.webp' });
    assert.equal(castJsRes.status, 200);
    assert.ok(castJsRes.headers['content-type'].includes('application/javascript'));
    assert.equal(hitsJsRes.status, 200);
    assert.ok(hitsJsRes.headers['content-type'].includes('application/javascript'));
    assert.equal(castWebpRes.status, 200);
    assert.equal(castWebpRes.headers['content-type'], 'image/webp');
    assert.equal(hammerRes.status, 200);
    assert.ok(hammerRes.headers['content-type'].includes('image/svg+xml'));
    assert.equal(hammerDownRes.status, 200);
    assert.ok(hammerDownRes.headers['content-type'].includes('image/svg+xml'));
    assert.equal(geminiDozeRes.status, 200);
    assert.equal(geminiDozeRes.headers['content-type'], 'image/webp');
    assert.equal(geminiPanicRes.status, 200);
    assert.equal(geminiPanicRes.headers['content-type'], 'image/webp');
    assert.equal((await httpReq({ port: h.port, path: '/cast-assets/../server.js' })).status, 404);
    assert.equal((await httpReq({ port: h.port, path: '/cast-assets/unknown.webp' })).status, 404);

    // Verify zero-usage device with historyAvailable:true & omitted history exposes empty history.daily array
    // 1) Owner Hub (including gzipped /api/devices response >= 1 KiB)
    const padHost = 'cage-vm-' + 'x'.repeat(1200);
    const ownerIngest = await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${OWNER_SECRET}` },
      body: JSON.stringify({
        deviceId: 'zero-usage-cage',
        hostname: padHost,
        historyAvailable: true,
        today: { totalTokens: 0, costUsd: 0 },
        month: { totalTokens: 0, costUsd: 0 },
        allTime: { totalTokens: 0, costUsd: 0 }
      })
    });
    assert.equal(ownerIngest.status, 200);
    const ownerDevsGz = await httpReq({
      port: h.port, path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'accept-encoding': 'gzip' }
    });
    assert.equal(ownerDevsGz.status, 200);
    const ownerDevsJson = ownerDevsGz.headers['content-encoding'] === 'gzip'
      ? JSON.parse(zlib.gunzipSync(ownerDevsGz.rawBuf).toString('utf8'))
      : ownerDevsGz.json;
    const cageDev = ownerDevsJson.devices.find((d) => d.deviceId === 'zero-usage-cage');
    assert.ok(cageDev, 'Owner zero-usage device present');
    assert.equal(cageDev.historyAvailable, true);
    assert.equal(Array.isArray(cageDev.history?.daily), true, 'Owner zero-usage device must expose history.daily array');

    // 2) Full-sync tenant Hub
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 2 });
    const fullReg = (await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'ZeroHistFull', inviteCode: inv.code, enableFullSync: true })
    })).json;
    const fullIngest = await httpReq({
      port: h.port, method: 'POST', path: '/api/ingest',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fullReg.key}` },
      body: JSON.stringify({
        deviceId: 'tenant-zero-cage',
        historyAvailable: true,
        today: { totalTokens: 0, costUsd: 0 },
        month: { totalTokens: 0, costUsd: 0 },
        allTime: { totalTokens: 0, costUsd: 0 }
      })
    });
    assert.equal(fullIngest.status, 200);
    const fullDevs = (await httpReq({
      port: h.port, path: '/api/devices',
      headers: { authorization: `Bearer ${fullReg.key}` }
    })).json;
    const tDev = fullDevs.devices.find((d) => d.deviceId === 'tenant-zero-cage');
    assert.ok(tDev);
    assert.equal(Array.isArray(tDev.history?.daily), true, 'Full tenant zero-usage device must expose history.daily array');
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 10: Global character tap counter (/portal/api/token-hits)
// =========================================================================
test('Suite 10: Global character tap counter GET/POST, idempotency, conflict, validation & rate limits', async () => {
  const h = await setupHarness();
  try {
    // 1. Initial GET -> { counts: { claude: 0, chatgpt: 0, gemini: 0 } }
    const initGet = await httpReq({ port: h.port, path: '/portal/api/token-hits' });
    assert.equal(initGet.status, 200);
    assert.deepEqual(initGet.json, { counts: { claude: 0, chatgpt: 0, gemini: 0 } });

    // 2. Origin & Sec-Fetch-Site gates
    const badGetOrigin = await httpReq({
      port: h.port, path: '/portal/api/token-hits',
      headers: { origin: 'https://evil.example' }
    });
    assert.equal(badGetOrigin.status, 403);
    assert.equal(badGetOrigin.json.error, 'origin');

    const hitId1 = '11111111-1111-4111-8111-111111111111';
    const noOriginPost = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'gemini', id: hitId1 })
    });
    assert.equal(noOriginPost.status, 403);
    assert.equal(noOriginPost.json.error, 'origin');

    const crossOriginPost = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'gemini', id: hitId1 })
    });
    assert.equal(crossOriginPost.status, 403);

    // 3. Valid same-origin POST increments count
    const okPost = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'gemini', id: hitId1 })
    });
    assert.equal(okPost.status, 200);
    assert.deepEqual(okPost.json, { counts: { claude: 0, chatgpt: 0, gemini: 1 } });

    // 4. Replaying same (character, id) is idempotent (count stays 1)
    const replayPost = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'gemini', id: hitId1 })
    });
    assert.equal(replayPost.status, 200);
    assert.deepEqual(replayPost.json, { counts: { claude: 0, chatgpt: 0, gemini: 1 } });

    // 5. Reusing same id for different character -> 409 id_conflict
    const conflictPost = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'claude', id: hitId1 })
    });
    assert.equal(conflictPost.status, 409);
    assert.equal(conflictPost.json.error, 'id_conflict');

    // 6. Malformed / oversized / duplicate-key / invalid UUID checks
    const dupKeys = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: '{"character":"claude","character":"gemini","id":"22222222-2222-4222-8222-222222222222"}'
    });
    assert.equal(dupKeys.status, 400);
    assert.equal(dupKeys.json.error, 'invalid_hit');

    const badUuid = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'claude', id: 'not-a-uuid' })
    });
    assert.equal(badUuid.status, 400);

    const badChar = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'bocchi', id: '22222222-2222-4222-8222-222222222222' })
    });
    assert.equal(badChar.status, 400);

    const emptyBody = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: ''
    });
    assert.equal(emptyBody.status, 400);

    const tooLarge = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/token-hits',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ character: 'claude', id: 'x'.repeat(200) })
    });
    assert.equal(tooLarge.status, 413);

    // 7. Rate limit enforcement directly on DB transaction
    const baseSec = Math.floor(Date.now() / 1000) + 120;
    const u2 = '22222222-2222-4222-8222-222222222222';
    const u3 = '33333333-3333-4333-8333-333333333333';
    const u4 = '44444444-4444-4444-8444-444444444444';
    h.portal.db.recordTapHit('claude', u2, { nowSec: baseSec, perCharacterMinute: 2 });
    h.portal.db.recordTapHit('claude', u3, { nowSec: baseSec, perCharacterMinute: 2 });
    assert.throws(
      () => h.portal.db.recordTapHit('claude', u4, { nowSec: baseSec, perCharacterMinute: 2 }),
      (err) => err.status === 429 && err.code === 'rate_limited' && err.retryAfter >= 1
    );
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 11: Sprite driver Variant A fallback vs Variant B extended poses
// =========================================================================
test('Suite 11: makeSpriteDriver random distinct states, non-repeating line deck & progressive stun delay', () => {
  const { makeSpriteDriver, computeReactionTiming, pickInitialStates, pickNextRestState, makeLineDeck, REST_STATES } = require('../public/cast.js');

  const init = pickInitialStates(() => 0.37);
  assert.equal(init.length, 3);
  assert.deepEqual([...init].sort(), [...REST_STATES].sort(), 'All 3 characters receive distinct initial states');
  assert.notEqual(pickNextRestState('doze', () => 0.1, true), 'doze', 'avoidSame transitions away from previous rest state');
  assert.deepEqual(
    [0.05, 0.5, 0.95].map((r) => pickNextRestState('doze', () => r, false)).sort(),
    [...REST_STATES].sort(),
    'Subsequent rest transitions sample across all 3 REST_STATES'
  );

  // Verify makeLineDeck covers all entries per round and never repeats immediately across reshuffle boundary
  const src = ['L1', 'L2', 'L3', 'L4'];
  let seed = 0;
  const deck = makeLineDeck(src, () => ((seed += 0.37) % 1));
  const round1 = [deck(), deck(), deck(), deck()];
  assert.deepEqual([...round1].sort(), src, 'Deck yields every line once per round');
  const firstOfRound2 = deck();
  assert.notEqual(firstOfRound2, round1[round1.length - 1], 'Reshuffle avoids immediate back-to-back repeat');

  assert.equal(computeReactionTiming(1, 1, false).counterAt, 1150, 'Hit 1 counterAt starts at 1150ms');
  assert.equal(computeReactionTiming(5, 2, false).counterAt, 2110, 'Hit 5 counterAt scales by +240ms/hit');
  assert.equal(computeReactionTiming(8, 3, false).counterAt, 2830, 'Hit 8 counterAt reaches 2830ms');
  assert.equal(computeReactionTiming(15, 3, false).counterAt, 3200, 'Hit 15 counterAt hits 3200ms hard cap');
  assert.equal(computeReactionTiming(50, 3, false).counterAt, 3200, 'Hit 50 counterAt stays capped at 3200ms');

  function makeFakeImg(state) {
    return {
      dataset: { castFrame: state },
      complete: true,
      naturalWidth: 512,
      addEventListener() {}
    };
  }

  function makeFakeStage(framesList) {
    const imgs = framesList.map(makeFakeImg);
    return {
      dataset: {},
      querySelectorAll() { return imgs; }
    };
  }

  function makeFakeTimers() {
    let nextId = 1;
    const queue = new Map();
    return {
      timers: {
        set(fn, ms) {
          const id = nextId++;
          queue.set(id, { fn, ms });
          return id;
        },
        clear(id) { queue.delete(id); }
      },
      flushByDelay(ms) {
        const hits = [];
        for (const [id, job] of queue.entries()) {
          if (job.ms === ms) {
            queue.delete(id);
            hits.push(job.fn);
          }
        }
        for (const fn of hits) fn();
      }
    };
  }

  // Variant A: explicit initialVariant 'a' falls back cleanly to idle/dizzy even if frames exist
  const basePoses = ['idle', 'watch', 'hit-left', 'hit-right', 'dizzy', 'counter'];
  const stageA = makeFakeStage(basePoses);
  const clkA = makeFakeTimers();
  const phasesA = [];
  const drvA = makeSpriteDriver(stageA, clkA.timers, { initialVariant: 'a', phase: (p) => phasesA.push(p) });

  assert.equal(stageA.dataset.frame, 'idle');
  drvA.doze(true);
  assert.equal(stageA.dataset.frame, 'idle', 'Variant A keeps idle frame during doze');

  const tA = drvA.play(false, 'left', 3, 8);
  assert.equal(tA.counterAt, 2830);
  assert.equal(stageA.dataset.frame, 'hit-left');
  clkA.flushByDelay(tA.dizzyAt);
  assert.equal(stageA.dataset.frame, 'dizzy', 'Variant A falls back panic -> dizzy');
  clkA.flushByDelay(tA.counterAt);
  assert.equal(stageA.dataset.frame, 'counter');
  clkA.flushByDelay(tA.idleAt);
  assert.equal(stageA.dataset.frame, 'idle');
  assert.deepEqual(phasesA, ['hit', 'panic', 'counter', 'idle']);

  // Variant B (default): renders native doze and capped panic poses
  const stageB = makeFakeStage([...basePoses, 'doze', 'panic']);
  const clkB = makeFakeTimers();
  const phasesB = [];
  const drvB = makeSpriteDriver(stageB, clkB.timers, { phase: (p) => phasesB.push(p) });

  drvB.doze(true);
  assert.equal(stageB.dataset.frame, 'doze', 'Variant B renders native doze frame by default');

  const tB = drvB.play(false, 'right', 3, 20);
  assert.equal(tB.counterAt, 3200, 'High combo caps counterattack delay at 3200ms');
  assert.equal(stageB.dataset.frame, 'hit-right');
  clkB.flushByDelay(tB.dizzyAt);
  assert.equal(stageB.dataset.frame, 'panic', 'Variant B renders native panic frame on tier 3');
  clkB.flushByDelay(tB.counterAt);
  assert.equal(stageB.dataset.frame, 'counter');
  clkB.flushByDelay(tB.idleAt);
  assert.equal(stageB.dataset.frame, 'idle');
  assert.deepEqual(phasesB, ['hit', 'panic', 'counter', 'idle']);

  // Resting pose preservation & post-counterattack afterCounter transition (including doze in Variant B)
  drvB.setRestPose('watch');
  assert.equal(stageB.dataset.frame, 'watch');
  const tW = drvB.play(false, 'left', 1, 1);
  clkB.flushByDelay(tW.dizzyAt);
  clkB.flushByDelay(tW.counterAt);
  clkB.flushByDelay(tW.idleAt);
  assert.equal(stageB.dataset.frame, 'watch', 'Returns to hourly watch rest state after reaction');

  const stageShift = makeFakeStage([...basePoses, 'doze', 'panic']);
  const clkShift = makeFakeTimers();
  let drvShift;
  drvShift = makeSpriteDriver(stageShift, clkShift.timers, {
    afterCounter() {
      drvShift.setRestPose('doze');
    }
  });
  drvShift.setRestPose('idle');
  const tShift = drvShift.play(false, 'left', 1, 1);
  clkShift.flushByDelay(tShift.dizzyAt);
  clkShift.flushByDelay(tShift.counterAt);
  clkShift.flushByDelay(tShift.idleAt);
  assert.equal(stageShift.dataset.frame, 'doze', 'afterCounter shifts directly to randomized doze rest pose');
});

test('Suite 12: QuotaIntelService polls gzipped JSON, honors 304 ETag, and falls back to disk cache on upstream failure', async () => {
  let mode = 'gzip200';
  let requestCount = 0;
  let lastIfNoneMatch = '';

  const samplePayload = {
    schemaVersion: 3,
    updatedAt: '2026-12-18T20:52:01+08:00',
    sourceDate: '2026-12-18',
    hasAlert: true,
    alerts: [
      {
        date: '12-18',
        direction: 'down',
        badge: '-45%',
        model: 'Codex · GPT-6.3 Astra',
        tier: 'Pro 200',
        before: '2.54B',
        after: '1.39B/周'
      },
      {
        date: '12-08',
        badge: '-54%',
        model: 'Antigravity · Carbon',
        tier: 'Ultra 20×',
        before: '2.2B',
        after: '1B/周'
      }
    ],
    cards: [
      {
        platform: 'Antigravity',
        refPlan: 'Ultra 20× 周上限',
        note: '5× / Pro 同倍率',
        bars: [
          { model: 'Carbon', multiplier: '1×', tone: 'hot', widthPct: 1, weekly: '1B' },
          { model: 'Neon', multiplier: '4×', tone: 'mid', widthPct: 50, weekly: '4.01B' },
          { model: 'Hydrogen', multiplier: '8×', tone: 'cool', widthPct: 120, weekly: '8.02B' }
        ]
      }
    ]
  };

  const mockServer = http.createServer((req, res) => {
    requestCount += 1;
    lastIfNoneMatch = String(req.headers['if-none-match'] || '');
    if (mode === 'err500') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('upstream error');
      return;
    }
    if (mode === 'notModified' && lastIfNoneMatch === '"intel-v3"') {
      res.writeHead(304, { etag: '"intel-v3"' });
      res.end();
      return;
    }
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(samplePayload), 'utf8'));
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'etag': '"intel-v3"'
    });
    res.end(gz);
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}/tokens/latest.json`;
  const h = await setupHarness({ quotaIntelUrl: mockUrl });

  try {
    // Wait briefly for initial non-blocking startup poll to settle
    let body = null;
    for (let i = 0; i < 30; i += 1) {
      const r = await httpReq({ port: h.port, path: '/portal/api/quota-intel' });
      assert.equal(r.status, 200);
      if (r.json && r.json.available) {
        body = r.json;
        break;
      }
      await new Promise((rWait) => setTimeout(rWait, 40));
    }
    assert.ok(body && body.available, 'Quota intel should become available after startup poll');
    assert.equal(body.data.alerts.length, 2);
    assert.equal(body.data.alerts[0].platform, 'openai');
    assert.equal(body.data.alerts[1].platform, 'google');
    assert.equal(body.data.cards[0].vendor, 'google');
    assert.equal(body.data.cards[0].bars[0].widthPct, 2, 'widthPct clamps below 2 to 2');
    assert.equal(body.data.cards[0].bars[2].widthPct, 100, 'widthPct clamps above 100 to 100');

    // 304 Not Modified preserves cached data and sends ETag
    mode = 'notModified';
    const r304 = await h.portal.quotaIntelService.refresh('test_304');
    assert.equal(r304.status, 304);
    assert.equal(lastIfNoneMatch, '"intel-v3"');
    assert.equal(h.portal.quotaIntelService.getPublicPayload().available, true);

    // 500 error keeps in-memory data intact AND persisted disk cache survives cold restart
    mode = 'err500';
    const r500 = await h.portal.quotaIntelService.refresh('test_500');
    assert.equal(r500.ok, false);
    assert.equal(h.portal.quotaIntelService.getPublicPayload().available, true);

    const coldService = new QuotaIntelService({ url: mockUrl, dataDir: h.portalDir, pollIntervalMs: 0 });
    assert.equal(coldService.getPublicPayload().available, true, 'Persisted disk cache should hydrate before network');
    const rColdErr = await coldService.refresh('cold_err');
    assert.equal(rColdErr.ok, false);
    assert.equal(coldService.getPublicPayload().data.alerts[0].model, 'Codex · GPT-6.3 Astra');
    coldService.close();
    assert.ok(requestCount >= 3);
  } finally {
    await h.teardown();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

// =========================================================================
// SUITE 13: v2.29 hot-path equivalence (fixedRanges, uploadDelta, byte accounting)
// =========================================================================
test('Suite 13: v2.29 hot-path fast paths preserve exact semantics and byte accounting', async () => {
  const { normalizePeriod, stripSessionTextFromPeriod, mergeSyncDeviceRecord, mergeDeviceRecord } = require('../vendored/src/shared/usage');
  const { admitFixedRangePage, encodeFixedRangeSnapshot } = require('../vendored/src/shared/fixedRangeSync');
  const { createFixedRangeUploads } = require('../vendored/src/shared/fixedRangeUploads');
  const { createUploadBaselines } = require('../vendored/src/shared/uploadDelta');
  const { createHub } = require('../vendored/src/hub/server');

  // 1. admitFixedRangePage matches legacy normalizePeriod(stripSessionTextFromPeriod(...)) bit-for-bit
  const rawRows = [
    ['2026-12-19', 'sessions', 'codex:sess-1', {
      client: 'codex', sessionId: 'sess-1', totalTokens: 12345, inputTokens: 10000, outputTokens: 2345,
      costUsd: 0.42, title: '  Secret   Title  ', preview: 'drop me', projectId: 'p1', projectLabel: 'Proj A',
      models: { 'gpt-5': 12345 }, modelCosts: { 'gpt-5': 0.42 }
    }],
    ['2026-12-19', 'projects', 'proj a', {
      label: 'Proj A', tokens: 12345, costUsd: 0.42, models: { 'gpt-5': 12345 }, clients: { codex: 12345 }
    }]
  ];
  for (const preserveSessionTitles of [false, true]) {
    const fast = admitFixedRangePage(rawRows, { preserveSessionTitles, projectsEnabled: true });
    assert.ok(fast && fast.length === 2);
    for (let i = 0; i < rawRows.length; i++) {
      const [name, kind, key, row] = rawRows[i];
      const legacyPeriod = normalizePeriod(stripSessionTextFromPeriod({ [kind]: { [key]: row } }, { preserveSessionTitles }), { projectsEnabled: true });
      const legacyRow = Object.entries(legacyPeriod[kind])[0][1];
      assert.deepEqual(fast[i], [name, kind, key, legacyRow]);
    }
  }
  assert.equal(admitFixedRangePage(rawRows, { preserveSessionTitles: false, projectsEnabled: false }), null, 'Rejects project row when projectsEnabled=false');
  const sessionOnlyNoProj = admitFixedRangePage([rawRows[0]], { preserveSessionTitles: false, projectsEnabled: false });
  assert.ok(sessionOnlyNoProj && sessionOnlyNoProj[0][3].projectId === '' && sessionOnlyNoProj[0][3].projectLabel === '' && sessionOnlyNoProj[0][3].title === '');

  // 2. Unchanged page reuse in createFixedRangeUploads reuses exact array ref and respects policy flips
  const uploads = createFixedRangeUploads();
  const baseDevice = {
    deviceId: 'dev-fr', updatedAt: '2026-12-19T03:00:00.000Z',
    periodWindows: { today: { key: '2026-12-19', endsAt: '2026-12-20T00:00:00.000Z' } },
    projectsEnabled: true,
    dailySessionPeriods: {
      '2026-12-19': {
        totalTokens: 12345, costUsd: 0.42,
        sessions: { 'codex:sess-1': rawRows[0][3] },
        projects: { 'proj a': rawRows[1][3] }
      }
    }
  };
  // Build 31 daily periods required by rangesMatchDeviceDay
  for (let d = 1; d <= 30; d++) {
    const dt = new Date(Date.parse('2026-12-19T00:00:00Z') - d * 86400000).toISOString().slice(0, 10);
    baseDevice.dailySessionPeriods[dt] = { totalTokens: 0, costUsd: 0, sessions: {}, projects: {} };
  }
  const encoded = encodeFixedRangeSnapshot(baseDevice, { maxPageBytes: 512 * 1024, preserveSessionTitles: false });
  const r1 = uploads.accept('dev-fr', {
    revision: 'aaaaaaaaaaaaaaaa', observedAt: baseDevice.updatedAt, page: 0,
    totalPages: encoded.pages.length, ranges: encoded.ranges, rows: encoded.pages[0]
  }, baseDevice, false, undefined);
  assert.equal(r1.status, 200);
  assert.equal(r1.complete, true);
  assert.ok(r1.snapshot);

  // Second revision with empty delta reuses exact page array ref
  const dev2 = { ...baseDevice, updatedAt: '2026-12-19T03:05:00.000Z' };
  const r2 = uploads.accept('dev-fr', {
    revision: 'bbbbbbbbbbbbbbbb', observedAt: dev2.updatedAt, page: 0,
    totalPages: encoded.pages.length, ranges: encoded.ranges,
    delta: { baseRevision: 'aaaaaaaaaaaaaaaa', basePage: 0, upsert: [], remove: [] }
  }, dev2, false, r1.snapshot);
  assert.equal(r2.status, 200);
  assert.equal(r2.complete, true);
  assert.strictEqual(r2.snapshot.pages[0], r1.snapshot.pages[0], 'Unchanged admitted page must reuse exact array ref');

  // If projectsEnabled flips to false on the device, cached page with projects MUST NOT be reused blindly
  const dev3 = { ...dev2, updatedAt: '2026-12-19T03:06:00.000Z', projectsEnabled: false };
  const r3 = uploads.accept('dev-fr', {
    revision: 'cccccccccccccccc', observedAt: dev3.updatedAt, page: 0,
    totalPages: encoded.pages.length, ranges: encoded.ranges,
    delta: { baseRevision: 'bbbbbbbbbbbbbbbb', basePage: 0, upsert: [], remove: [] }
  }, dev3, false, r2.snapshot);
  assert.equal(r3.status, 400, 'Policy flip projectsEnabled=false must reject page containing project rows');

  // 3. uploadBaselines copy-on-write immutability across deltas
  const baselines = createUploadBaselines();
  const basePayload = { deviceId: 'dev-u', periods: { today: { totalTokens: 100, sessions: { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 100 } } } } };
  const c1 = baselines.commit('dev-u', basePayload);
  assert.ok(c1 && c1.revision);
  const next1 = baselines.prepare({
    deviceId: 'dev-u', baseRevision: c1.revision,
    patch: [{ op: 'replace', path: '/periods/today/totalTokens', value: 250 }]
  });
  assert.equal(next1.periods.today.totalTokens, 250);
  assert.equal(basePayload.periods.today.totalTokens, 100, 'applyStatsPatch must not mutate cached baseline');

  // 4. mergeSyncDeviceRecord fast-path matches fresh merge
  const m1 = mergeSyncDeviceRecord(undefined, {
    deviceId: 'dev-m', updatedAt: '2026-12-19T03:00:00.000Z',
    periods: { today: { totalTokens: 100, sessions: { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 100, title: 'drop' } } } }
  }, { preserveSessionTitles: false });
  const inc2 = {
    deviceId: 'dev-m', updatedAt: '2026-12-19T03:01:00.000Z',
    periods: { today: { totalTokens: 200, sessions: { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 200 } } } }
  };
  const m2Fast = mergeSyncDeviceRecord(m1, inc2, { preserveSessionTitles: false });
  const m2Clone = mergeDeviceRecord(JSON.parse(JSON.stringify(m1)), inc2);
  assert.deepEqual({ ...m2Fast, receivedAt: 'X' }, { ...m2Clone, receivedAt: 'X' });

  // 5. serializedBytesOf with per-page fixedRanges caching matches actual file size byte-for-byte
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-v229-bytes-'));
  const dataFile = path.join(tmpDir, 'devices.json');
  let reportedBytes = 0;
  const hub = createHub({
    port: 0, host: '127.0.0.1', secret: 's', persistIntervalMs: 0, dataFile,
    maxSerializedBytes: 64 * 1024 * 1024,
    onPersistResult: (info) => { if (info.ok) reportedBytes = info.bytes; },
    logger: { log: () => {}, warn: () => {}, error: () => {} }
  });
  await hub.start();
  try {
    const port = hub.server.address().port;
    const ingRes = await httpReq({
      port, method: 'POST', path: '/api/ingest',
      headers: { authorization: 'Bearer s', 'content-type': 'application/json', 'x-token-monitor-fixed-ranges': '1' },
      body: JSON.stringify({
        deviceId: 'dev-fr', updatedAt: baseDevice.updatedAt,
        periodWindows: baseDevice.periodWindows, projectsEnabled: true,
        periods: { today: { totalTokens: 12345, costUsd: 0.42 }, month: { totalTokens: 12345, costUsd: 0.42 }, allTime: { totalTokens: 12345, costUsd: 0.42 } }
      })
    });
    assert.equal(ingRes.status, 200);
    const frRes = await httpReq({
      port, method: 'PUT', path: '/api/fixed-ranges?deviceId=dev-fr',
      headers: { authorization: 'Bearer s', 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: 'dddddddddddddddd', observedAt: baseDevice.updatedAt, page: 0,
        totalPages: encoded.pages.length, ranges: encoded.ranges, rows: encoded.pages[0]
      })
    });
    assert.equal(frRes.status, 200);
    const actualDiskBytes = fs.statSync(dataFile).size;
    assert.equal(reportedBytes, actualDiskBytes, 'Per-page cached serializedBytesOf must match actual devices.json byte size exactly');
  } finally {
    await hub.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// SUITE 14: Quota Carnival (/portal/api/quota-carnival & Sub2apiQuotaService)
// =========================================================================
test('Suite 14: Sub2apiQuotaService serves sanitized weekly quota & tokens, strips unknown fields, and handles missing/corrupt files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-v230-carnival-'));
  const quotaFile = path.join(tmpDir, 'sub2api-quota.json');
  const h = await setupHarness({ sub2apiQuotaFile: quotaFile });

  try {
    // 1. Missing file -> available: false, likes: 0
    const r0 = await httpReq({ port: h.port, path: '/portal/api/quota-carnival' });
    assert.equal(r0.status, 200);
    assert.deepEqual(r0.json, { ok: true, available: false, updatedAt: null, data: null, likes: 0 });

    // 2. Write payload (including extraneous secret/PII fields that must be stripped)
    fs.writeFileSync(quotaFile, JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-20T03:06:35Z',
      secretLeak: 'must_not_appear',
      ranking: [
        { group: 1, usedTokens: '10271039', label: 'must_not_appear', session: 'must_not_appear' },
        { group: 2, usedTokens: '20000000', ip: 'must_not_appear', client: 'must_not_appear' }
      ],
      items: [
        {
          label: 'Pro 200',
          usedTokens: '30271039',
          weeklyUsedPercent: 1,
          email: 'hidden@example.com',
          credentials: { token: 'secret' }
        }
      ]
    }), 'utf8');
    h.portal.sub2apiQuotaService.refreshIfNeeded(true);

    const r1 = await httpReq({ port: h.port, path: '/portal/api/quota-carnival' });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.available, true);
    assert.equal(r1.json.updatedAt, '2026-12-20T03:06:35Z');
    assert.equal(r1.json.data.usedTokens, '30271039');
    assert.equal(r1.json.data.weeklyUsedPercent, 1);
    assert.deepEqual(r1.json.data.items, [{ label: 'Pro 200', usedTokens: '30271039', weeklyUsedPercent: 1 }]);
    assert.deepEqual(r1.json.data.ranking, [
      { usedTokens: '20000000' },
      { usedTokens: '10271039' }
    ]);
    const rawResp = JSON.stringify(r1.json);
    assert.equal(rawResp.includes('hidden@example.com'), false, 'PII must be stripped');
    assert.equal(rawResp.includes('must_not_appear'), false, 'Unknown root fields must be stripped');

    // 3. Corrupt JSON keeps last valid snapshot in memory
    fs.writeFileSync(quotaFile, '{broken_json', 'utf8');
    const badRefresh = h.portal.sub2apiQuotaService.refreshIfNeeded(true);
    assert.equal(badRefresh.ok, false);
    assert.equal(badRefresh.available, true);
    const r2 = await httpReq({ port: h.port, path: '/portal/api/quota-carnival' });
    assert.equal(r2.json.available, true);
    assert.equal(r2.json.data.usedTokens, '30271039');
    assert.deepEqual(r2.json.data.ranking, r1.json.data.ranking);

    // 4. Removing file resets available to false while keeping persistent global likes
    fs.unlinkSync(quotaFile);
    h.portal.sub2apiQuotaService.refreshIfNeeded(true);

    const likeId1 = '11111111-1111-4111-8111-111111111111';
    const badOrigin = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/quota-carnival/like',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ id: likeId1 })
    });
    assert.equal(badOrigin.status, 403);

    const okLike = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/quota-carnival/like',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ id: likeId1 })
    });
    assert.equal(okLike.status, 200);
    assert.deepEqual(okLike.json, { ok: true, likes: 1 });

    // Idempotent replay of same UUID stays at 1
    const replayLike = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/quota-carnival/like',
      headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ id: likeId1 })
    });
    assert.equal(replayLike.status, 200);
    assert.deepEqual(replayLike.json, { ok: true, likes: 1 });

    // Malformed / duplicate key rejected with 400
    const badBody = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/quota-carnival/like',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: '{"id":"22222222-2222-4222-8222-222222222222","id":"33333333-3333-4333-8333-333333333333"}'
    });
    assert.equal(badBody.status, 400);

    const r3 = await httpReq({ port: h.port, path: '/portal/api/quota-carnival' });
    assert.equal(r3.json.available, false);
    assert.equal(r3.json.data, null);
    assert.equal(r3.json.likes, 1);

    // 5. Rate-limit enforcement on db.recordCarnivalLike
    const baseSec = Math.floor(Date.now() / 1000) + 120;
    h.portal.db.recordCarnivalLike('22222222-2222-4222-8222-222222222222', { nowSec: baseSec, perMinute: 2 });
    h.portal.db.recordCarnivalLike('33333333-3333-4333-8333-333333333333', { nowSec: baseSec, perMinute: 2 });
    assert.throws(
      () => h.portal.db.recordCarnivalLike('44444444-4444-4444-8444-444444444444', { nowSec: baseSec, perMinute: 2 }),
      (err) => err.status === 429 && err.code === 'rate_limited' && err.retryAfter >= 1
    );
    assert.equal(h.portal.db.getCarnivalLikes(), 3);
  } finally {
    await h.teardown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Suite 15: Carnival ranking is optional, bounded, anonymous and sorted with exact integers', () => {
  const base = { items: [{ label: 'Pro 200', usedTokens: '20000000000000000', weeklyUsedPercent: 25 }] };
  const clean = ranking => sanitizeSub2apiQuotaPayload({ ...base, ranking }).data;
  const original = sanitizeSub2apiQuotaPayload(base).data;
  assert.equal(Object.hasOwn(original, 'ranking'), false);
  assert.deepEqual(clean([]).ranking, []);
  assert.deepEqual(clean([
    { group: 3, usedTokens: '9007199254740992' },
    { group: 4, usedTokens: '9007199254740993' },
    { group: 7, usedTokens: '001' },
    { group: 0, usedTokens: '1' }
  ]).ranking, [
    { usedTokens: '9007199254740993' },
    { usedTokens: '9007199254740992' },
    { usedTokens: '1' },
    { usedTokens: '1' }
  ]);
  const valid = { group: 1, usedTokens: '1' };
  for (const invalid of [
    null, {}, [null], [valid, valid], [valid, { group: 2, usedTokens: base.items[0].usedTokens }],
    ...[-1, 101, 1.5, '1', null].map(group => [{ ...valid, group }]),
    ...['-1', '0', '1.5', '1e6', 'invalid', 100, null, ['1']].map(usedTokens => [{ ...valid, usedTokens }]),
    Array.from({ length: 102 }, (_, group) => ({ group, usedTokens: '1' }))
  ]) {
    assert.deepEqual(clean(invalid), original, 'Reject the full invalid ranking and retain account totals');
  }
});

// =========================================================================
// SUITE 16: v2.41 P0-1..P0-5 & P1-1..P1-2 invariants, ETag/304, SSE ?since=, 8 MiB full upload & SSE-pinned eviction
// =========================================================================
test('Suite 16: v2.41 Hub zero-mutation fast path, exact serializedBytesOf, ETag/304, SSE ?since=, 8 MiB full upload & Tier-2 SSE eviction', async () => {
  const { normalizeDeviceRecord, aggregateDevices } = require('../vendored/src/shared/usage');
  const { statsPatch } = require('../vendored/src/shared/hubDelta');
  const { createUploadBaselines } = require('../vendored/src/shared/uploadDelta');

  function deepFreeze(obj) {
    if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const k of Object.keys(obj)) deepFreeze(obj[k]);
    return obj;
  }

  // 1. [P0-1] aggregateDevices zero in-place mutation on deep-frozen canonical normalized records
  const rawDev = {
    deviceId: 'freeze-dev-1',
    hostname: 'FreezeHost',
    updatedAt: '2026-12-26T06:00:00.000Z',
    receivedAt: '2026-12-26T06:00:01.000Z',
    periodWindows: { today: { key: '2026-12-26' }, month: { key: '2026-12' } },
    periods: {
      today: {
        totalTokens: 1200,
        costUsd: 0.45,
        models: { 'claude-sonnet-4': 1200 },
        modelCosts: { 'claude-sonnet-4': 0.45 },
        sessions: {
          'sess-a': { client: 'claude', model: 'claude-sonnet-4', project: 'proj1', totalTokens: 1200, costUsd: 0.45, title: '' }
        }
      },
      month: { totalTokens: 1200, costUsd: 0.45, models: { 'claude-sonnet-4': 1200 }, modelCosts: { 'claude-sonnet-4': 0.45 } },
      allTime: { totalTokens: 5000, costUsd: 1.5, models: { 'claude-sonnet-4': 5000 }, modelCosts: { 'claude-sonnet-4': 1.5 } }
    },
    history: { daily: [{ date: '2026-12-26', totalTokens: 1200, costUsd: 0.45 }] }
  };
  const normFrozen = deepFreeze(normalizeDeviceRecord(rawDev));
  const evalNowMs = Date.parse('2026-12-26T06:00:10.000Z');
  const fastAgg = aggregateDevices([normFrozen], 180000, evalNowMs);
  const refAgg = aggregateDevices([JSON.parse(JSON.stringify(rawDev))], 180000, evalNowMs, {
    normalizeRecord: (r) => normalizeDeviceRecord(r)
  });
  assert.deepEqual({ ...fastAgg, updatedAt: '' }, { ...refAgg, updatedAt: '' }, 'Canonical fast path matches full normalize path 1:1 with 0 mutation');

  // 2. [P1-1 Hub] createUploadBaselines caps memory at <= 32 MiB even when maxUploadBytes = 8 MiB
  const baselines = createUploadBaselines({ maxUploadBytes: 8 * 1024 * 1024 });
  assert.equal(baselines.maxBytes, 32 * 1024 * 1024, 'Upload baselines hard-capped at 32 MiB');
  const committedRevs = [];
  for (let i = 0; i < 7; i += 1) {
    const c = baselines.commit(`dev-heavy-${i}`, {
      deviceId: `dev-heavy-${i}`,
      pad: 'x'.repeat(6 * 1024 * 1024)
    });
    committedRevs.push(c.revision);
  }
  // At most 5 x ~6 MiB entries fit inside 32 MiB; oldest entries dev-heavy-0 and dev-heavy-1 must be evicted
  assert.ok(baselines.getBytes() <= 32 * 1024 * 1024);
  assert.equal(baselines.getEntryCount(), 5);
  assert.throws(
    () => baselines.prepare({ deviceId: 'dev-heavy-0', baseRevision: committedRevs[0], patch: [] }),
    (err) => err.status === 409 && err.code === 'upload_baseline_mismatch'
  );
  assert.equal(
    baselines.prepare({ deviceId: 'dev-heavy-6', baseRevision: committedRevs[6], patch: [] }).deviceId,
    'dev-heavy-6'
  );

  let fakeNowMs = Date.now();
  const initCal = getShanghaiCalendarKeys(fakeNowMs);
  const prevDayIso = new Date(fakeNowMs - 86400000).toISOString();
  const prevDayKey = getShanghaiCalendarKeys(fakeNowMs - 86400000).todayKey;
  const h = await setupHarness({
    maxActiveFullHubs: 2,
    testHooks: { nowFn: () => fakeNowMs }
  });

  const openSseStream = (port, reqPath, headers = {}) => new Promise((resolve, reject) => {
    const chunks = [];
    const req = http.get({ hostname: '127.0.0.1', port, path: reqPath, headers }, (res) => {
      res.on('error', () => {});
      res.on('data', (c) => {
        chunks.push(c.toString('utf8'));
        resolve({
          req,
          res,
          getText: () => chunks.join(''),
          close: () => { try { req.destroy(); } catch (_) {} }
        });
      });
    });
    req.on('error', reject);
  });

  try {
    const ownerPort = h.ownerHub.server.address().port;

    // 3. [P0-3 Hub] GET /api/devices strong ETag ("<bootId>-<mutationGen>"), 401 gate, 304 hit, W/ rejection, mutation bump & bootId isolation
    const unauthDev = await httpReq({ port: ownerPort, path: '/api/devices', headers: { 'if-none-match': '*' } });
    assert.equal(unauthDev.status, 401, 'Auth check precedes If-None-Match');

    const devRes1 = await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}` }
    });
    assert.equal(devRes1.status, 200);
    const ownerEtag1 = devRes1.headers.etag;
    assert.match(ownerEtag1, /^"[0-9a-f-]+-\d+"$/, 'Strong quoted "<bootId>-<mutationGen>" ETag');

    const dev304Exact = await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': ownerEtag1 }
    });
    assert.equal(dev304Exact.status, 304);
    assert.equal(dev304Exact.rawBuf.length, 0);
    assert.equal(dev304Exact.headers.etag, ownerEtag1);

    const dev304List = await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': `"other-tag", ${ownerEtag1}` }
    });
    assert.equal(dev304List.status, 304);

    const devWeakMiss = await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': `W/${ownerEtag1}` }
    });
    assert.equal(devWeakMiss.status, 200, 'Hub strong ETag rejects weak W/ If-None-Match');

    // 4. [P0-1 & P0-2] Mixed v4 delta + legacy non-delta Hub SSE clients + exact serializedBytesOf across full + delta ingest
    const hubSseDelta = await openSseStream(ownerPort, '/api/stats/stream', {
      authorization: `Bearer ${OWNER_SECRET}`,
      'x-token-monitor-stream': '4'
    });
    const hubSseLegacy = await openSseStream(ownerPort, '/api/stats/stream?freshness=1', {
      authorization: `Bearer ${OWNER_SECRET}`
    });

    const bgSessions = {};
    for (let i = 0; i < 32; i += 1) {
      bgSessions[`s-bg-${String(i).padStart(2, '0')}`] = {
        client: 'claude',
        model: 'claude-sonnet-4',
        project: 'steady-workspace-baseline',
        totalTokens: 0,
        costUsd: 0
      };
    }

    const basePayload = {
      deviceId: 'owner-rig',
      updatedAt: new Date(fakeNowMs).toISOString(),
      periodWindows: { today: { key: initCal.todayKey }, month: { key: initCal.monthKey } },
      periods: {
        today: {
          totalTokens: 1000,
          costUsd: 0.5,
          models: { 'claude-sonnet-4': 1000 },
          modelCosts: { 'claude-sonnet-4': 0.5 },
          sessions: {
            ...bgSessions,
            's-old': { client: 'claude', model: 'claude-sonnet-4', totalTokens: 600, costUsd: 0.3 },
            's-hot': { client: 'claude', model: 'claude-sonnet-4', totalTokens: 400, costUsd: 0.2 }
          }
        },
        month: { totalTokens: 1000, costUsd: 0.5, models: { 'claude-sonnet-4': 1000 }, modelCosts: { 'claude-sonnet-4': 0.5 } },
        allTime: { totalTokens: 1000, costUsd: 0.5, models: { 'claude-sonnet-4': 1000 }, modelCosts: { 'claude-sonnet-4': 0.5 } }
      },
      history: {
        daily: [
          { date: prevDayKey, totalTokens: 500, costUsd: 0.25, updatedAt: prevDayIso },
          { date: initCal.todayKey, totalTokens: 1000, costUsd: 0.5 }
        ]
      }
    };

    const ingOwner1 = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: {
        authorization: `Bearer ${OWNER_SECRET}`,
        'content-type': 'application/json',
        'x-token-monitor-upload': '1'
      },
      body: JSON.stringify(basePayload)
    });
    assert.equal(ingOwner1.status, 200);
    assert.ok(ingOwner1.json?.upload?.revision, 'Owner /api/ingest returns upload baseline revision');
    // Allow Hub's 100ms broadcastTimer to flush basePayload so the SSE delta baseline is established
    await new Promise((r) => setTimeout(r, 140));
    const deltaStatsCountAfterBase = (hubSseDelta.getText().match(/event: stats\b/g) || []).length;
    assert.ok(deltaStatsCountAfterBase <= 1, 'v4 stream client receives at most 1 full stats frame on initial device seed');

    const nextPayload = JSON.parse(JSON.stringify(basePayload));
    nextPayload.updatedAt = new Date(fakeNowMs + 2000).toISOString();
    nextPayload.periods.today.totalTokens = 1600;
    nextPayload.periods.today.costUsd = 0.8;
    nextPayload.periods.today.models['claude-sonnet-4'] = 1600;
    nextPayload.periods.today.modelCosts['claude-sonnet-4'] = 0.8;
    nextPayload.periods.today.sessions['s-hot'].totalTokens = 1000;
    nextPayload.periods.today.sessions['s-hot'].costUsd = 0.5;
    nextPayload.periods.month.totalTokens = 1600;
    nextPayload.periods.month.costUsd = 0.8;
    nextPayload.periods.month.models['claude-sonnet-4'] = 1600;
    nextPayload.periods.month.modelCosts['claude-sonnet-4'] = 0.8;
    nextPayload.periods.allTime.totalTokens = 1600;
    nextPayload.periods.allTime.costUsd = 0.8;
    nextPayload.periods.allTime.models['claude-sonnet-4'] = 1600;
    nextPayload.periods.allTime.modelCosts['claude-sonnet-4'] = 0.8;
    nextPayload.history.daily[1].totalTokens = 1600;
    nextPayload.history.daily[1].costUsd = 0.8;

    const deltaPatch = statsPatch(basePayload, nextPayload);
    assert.ok(Array.isArray(deltaPatch) && deltaPatch.length > 0, 'statsPatch produces compact delta ops');
    const ingOwnerDelta = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest/delta',
      headers: {
        authorization: `Bearer ${OWNER_SECRET}`,
        'content-type': 'application/json',
        'x-token-monitor-upload': '1'
      },
      body: JSON.stringify({
        deviceId: 'owner-rig',
        baseRevision: ingOwner1.json.upload.revision,
        patch: deltaPatch
      })
    });
    assert.equal(ingOwnerDelta.status, 200);

    await new Promise((r) => setTimeout(r, 140));
    const deltaSseOut = hubSseDelta.getText();
    const legacySseOut = hubSseLegacy.getText();
    assert.equal(deltaSseOut.includes('event: delta'), true, 'v4 stream client with x-token-monitor-stream: 4 receives event: delta');
    assert.equal(
      (deltaSseOut.match(/event: stats\b/g) || []).length,
      deltaStatsCountAfterBase,
      'v4 stream client does NOT receive a second event: stats on delta update'
    );
    assert.ok(
      (legacySseOut.match(/event: stats\b/g) || []).length >= 2 && legacySseOut.includes('1600'),
      'Legacy non-delta client receives event: stats with updated 1600 tokens'
    );
    assert.equal(legacySseOut.includes('event: delta'), false, 'Legacy client never receives event: delta');
    hubSseDelta.close();
    hubSseLegacy.close();

    // Verify mutation bumped Owner Hub ETag
    const devAfterMut = await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': ownerEtag1 }
    });
    assert.equal(devAfterMut.status, 200);
    assert.notEqual(devAfterMut.headers.etag, ownerEtag1);

    const devAfterMutS0 = await httpReq({
      port: ownerPort,
      path: '/api/devices?sessions=0',
      headers: { authorization: `Bearer ${OWNER_SECRET}` }
    });
    assert.equal(devAfterMutS0.status, 200);
    assert.equal(devAfterMutS0.headers.etag, `${devAfterMut.headers.etag.slice(0, -1)}-s0"`, '?sessions=0 carries distinct -s0 ETag');
    assert.equal(devAfterMutS0.json.devices[0].periods.today.sessions, undefined, '?sessions=0 omits sessions object');
    assert.ok(Object.keys(devAfterMut.json.devices[0].periods.today.sessions || {}).length > 0, 'Full /api/devices retains sessions');

    // Cross-variant If-None-Match never produces a false 304
    assert.equal((await httpReq({
      port: ownerPort,
      path: '/api/devices',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': devAfterMutS0.headers.etag }
    })).status, 200, 'Full /api/devices does not 304 on -s0 ETag');
    assert.equal((await httpReq({
      port: ownerPort,
      path: '/api/devices?sessions=0',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'if-none-match': devAfterMut.headers.etag }
    })).status, 200, '/api/devices?sessions=0 does not 304 on full ETag');

    // 5. [P0-3, P0-5 & P1-2] Portal Owner 304 short-circuit, Leaderboard ETag/304, costUsdExact trim, SSE ?since= & static immutable cache
    await h.portal.snapshotEngine.scheduleRebuild('s16_after_owner_delta');
    const savedOwnerEtag = h.portal.snapshotEngine.ownerEtag;
    assert.equal(savedOwnerEtag, devAfterMutS0.headers.etag, 'SnapshotEngine recorded Owner Hub ?sessions=0 ETag');
    const prevOwnerGen = h.portal.snapshotEngine.ownerPublicDataGen;
    await h.portal.snapshotEngine.scheduleRebuild('owner_poll');
    assert.equal(h.portal.snapshotEngine.ownerPublicDataGen, prevOwnerGen, 'Owner 304 hit skips re-sanitizing & projection invalidation');

    // Static asset ?v=2.42 immutable cache vs unversioned vs index.html
    const cssImmutable = await httpReq({ port: h.port, path: '/style.css?v=2.42' });
    assert.equal(cssImmutable.status, 200);
    assert.equal(cssImmutable.headers['cache-control'], 'public, max-age=604800, immutable');
    const cssPlain = await httpReq({ port: h.port, path: '/style.css' });
    assert.equal(cssPlain.headers['cache-control'], 'public, max-age=300');
    const idxNoCache = await httpReq({ port: h.port, path: '/?v=2.42' });
    assert.equal(idxNoCache.headers['cache-control'], 'no-cache');

    // Concurrent gzip leaderboard requests share single-flight async compression
    const [lbGz1, lbGz2] = await Promise.all([
      httpReq({ port: h.port, path: '/portal/api/leaderboard', headers: { 'accept-encoding': 'gzip' } }),
      httpReq({ port: h.port, path: '/portal/api/leaderboard', headers: { 'accept-encoding': 'gzip' } })
    ]);
    assert.equal(lbGz1.status, 200);
    assert.equal(lbGz1.headers['content-encoding'], 'gzip');
    assert.equal(lbGz1.headers['cache-control'], 'private, no-cache, must-revalidate');
    const lbData = JSON.parse(zlib.gunzipSync(lbGz1.rawBuf).toString('utf8'));
    assert.match(lbData.liveHash, /^[0-9a-f]{16}$/);
    assert.equal(lbGz1.headers.etag, `"${lbData.liveHash}"`);
    assert.equal(lbGz2.headers.etag, `"${lbData.liveHash}"`);
    assert.equal(lbData.summary.periods.today.costUsdExact, '0.800000', 'Top-level summary costUsdExact preserved');
    assert.equal(lbData.summary.periods.today.models[0].costUsdExact, undefined, 'Model detail costUsdExact stripped');
    const ownerRow = lbData.members.find((m) => m.id === 'owner');
    assert.equal(ownerRow.periods.today.costUsdExact, '0.800000', 'Member top-level period costUsdExact preserved');
    assert.equal(ownerRow.periods.today.models[0].costUsdExact, undefined, 'Member model detail costUsdExact stripped');
    assert.equal(ownerRow.daily30[29].costUsdExact, undefined, 'Bucket costUsdExact stripped');

    // Leaderboard If-None-Match (both strong and weak W/) -> 304
    const lb304Strong = await httpReq({
      port: h.port,
      path: '/portal/api/leaderboard',
      headers: { 'if-none-match': `"${lbData.liveHash}"`, 'accept-encoding': 'gzip' }
    });
    assert.equal(lb304Strong.status, 304);
    assert.equal(lb304Strong.rawBuf.length, 0);
    const lb304Weak = await httpReq({
      port: h.port,
      path: '/portal/api/leaderboard',
      headers: { 'if-none-match': `W/"${lbData.liveHash}"` }
    });
    assert.equal(lb304Weak.status, 304);

    // Public SSE ?since=<liveHash>: match skips initial snapshot; heartbeat suppresses live; token change emits live; mismatch sends snapshot
    const pubSseMatch = await openSseStream(h.port, `/portal/api/leaderboard/stream?since=${lbData.liveHash}`);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(pubSseMatch.getText().includes('retry: 15000\n: connected\n\n'), 'Immediate retry + connected comment sent');
    assert.equal(pubSseMatch.getText().includes('event: snapshot'), false, 'Exact ?since= match skips duplicate initial snapshot');

    // Limits-only heartbeat updates receivedAt/lastSeenAt without changing tokens/online -> zero event: live
    fakeNowMs += 5000;
    const hbOwner = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-rig', limitsOnly: true, updatedAt: new Date(fakeNowMs).toISOString() })
    });
    assert.equal(hbOwner.status, 200);
    await h.portal.snapshotEngine.scheduleRebuild('s16_hb_only');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(pubSseMatch.getText().includes('event: live'), false, 'Heartbeat-only rebuild suppresses redundant event: live');

    // Advancing clock > 180s past real Date.now() decays onlineDevices (1 -> 0), invalidating projection cache!
    fakeNowMs = Date.now() + 200_000;
    const sameDayAfterDecay = getShanghaiCalendarKeys(fakeNowMs).todayKey === initCal.todayKey;
    await h.portal.snapshotEngine.scheduleRebuild('online_decay');
    await new Promise((r) => setTimeout(r, 60));
    if (sameDayAfterDecay) {
      assert.equal(pubSseMatch.getText().includes('event: live'), true, 'Online decay invalidates projection cache & emits event: live');
    } else {
      assert.equal(pubSseMatch.getText().includes('event: snapshot'), true, 'Online decay across midnight emits event: snapshot');
    }
    assert.equal(h.portal.snapshotEngine.publishedSnapshot.members.find((m) => m.id === 'owner').online, false);
    pubSseMatch.close();

    const pubSseMismatch = await openSseStream(h.port, '/portal/api/leaderboard/stream?since=0000000000000000');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(pubSseMismatch.getText().includes('event: snapshot'), true, 'Mismatched ?since= sends full snapshot');
    pubSseMismatch.close();

    // 6. [P1-1] 8 MiB full upload acceptance (>2 MiB succeeds on full, >2 MiB fails 413 on minimal) + Tier-2 SSE-pinned eviction
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 10 });

    const minReg = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'MinCapUser', inviteCode: inv.code, enableFullSync: false })
    });
    assert.equal(minReg.status, 201);

    const fullUsers = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: `FullCapU${i}`, inviteCode: inv.code, enableFullSync: true })
      });
      assert.equal(r.status, 201);
      fullUsers.push(r.json);
    }

    // Build a ~2.12 MiB valid ingest payload (>2 MiB minimal limit, <=8 MiB new full limit)
    const sessionsBig = {};
    for (let i = 0; i < 10300; i += 1) {
      sessionsBig[`session-long-identifier-${String(i).padStart(5, '0')}`] = {
        client: 'claude',
        model: 'claude-sonnet-4',
        project: 'workspace-alpha-extended',
        totalTokens: 10,
        costUsd: 0.0001,
        updatedAt: '2026-12-26T08:00:00.000Z'
      };
    }
    const payload24M = JSON.stringify({
      deviceId: 'big-full-dev',
      updatedAt: new Date(fakeNowMs).toISOString(),
      periodWindows: { today: { key: initCal.todayKey }, month: { key: initCal.monthKey } },
      periods: {
        today: { totalTokens: 103000, costUsd: 1.03, models: { 'claude-sonnet-4': 103000 }, modelCosts: { 'claude-sonnet-4': 1.03 }, sessions: sessionsBig },
        month: { totalTokens: 103000, costUsd: 1.03, models: { 'claude-sonnet-4': 103000 }, modelCosts: { 'claude-sonnet-4': 1.03 }, sessions: sessionsBig },
        allTime: { totalTokens: 103000, costUsd: 1.03, models: { 'claude-sonnet-4': 103000 }, modelCosts: { 'claude-sonnet-4': 1.03 } }
      }
    });
    assert.ok(Buffer.byteLength(payload24M) > 2 * 1024 * 1024, 'Payload exceeds 2 MiB');

    const minBigRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${minReg.json.key}`, 'content-type': 'application/json' },
      body: payload24M
    });
    assert.equal(minBigRes.status, 413, 'Minimal tenant strictly enforces 2 MiB upload cap');

    // Full tenant U1 ingests 2.4 MiB payload -> 200 OK (also sets U1.lastWriteAt > U0.lastWriteAt)
    const fullBigRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${fullUsers[1].key}`, 'content-type': 'application/json' },
      body: payload24M
    });
    assert.equal(fullBigRes.status, 200, 'Full tenant accepts >2 MiB (<=8 MiB) ingest payload');

    // Verify exact serializedBytesOf consistency on U1's Hub disk flush
    const u1Slot = h.portal.fullTenantManager.tenants.get(fullUsers[1].userId);
    const predictedBytes = u1Slot.hub.getSerializedBytes();
    u1Slot.hub.flushNow();
    const u1DiskBytes = fs.statSync(path.join(h.portal.config.dataDir, 'tenants', fullUsers[1].userId, 'devices.json')).size;
    assert.equal(predictedBytes, u1DiskBytes, 'Hub incremental serializedBytesOf matches flushed devices.json byte-for-byte');

    // Pin both maxActiveFullHubs=2 slots (U0 and U1) with open private SSE streams (/api/stats/stream)
    const privSse0 = await openSseStream(h.port, '/api/stats/stream', { authorization: `Bearer ${fullUsers[0].key}` });
    const privSse1 = await openSseStream(h.port, '/api/stats/stream', { authorization: `Bearer ${fullUsers[1].key}` });
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 2);

    // Admitting U2 must NOT deadlock with 503: Tier-2 evicts U0 (lastWriteAt=0 < U1.lastWriteAt), preserving U1!
    const u2Stats = await httpReq({
      port: h.port,
      path: '/api/stats',
      headers: { authorization: `Bearer ${fullUsers[2].key}` }
    });
    assert.equal(u2Stats.status, 200, 'U2 admitted by evicting oldest-write SSE-pinned tenant U0');
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 2);
    assert.equal(h.portal.fullTenantManager.tenants.get(fullUsers[0].userId).state, 'stopped');
    assert.equal(h.portal.fullTenantManager.tenants.get(fullUsers[1].userId).state, 'running');
    privSse0.close();
    privSse1.close();
    await new Promise((r) => setTimeout(r, 60));

    // 6b. [v2.42 Negative Boundary] Full tenant 8 MiB + 1 B (8,388,609 bytes) -> 413 payload_too_large & permit released
    const over8MPrefix = '{"deviceId":"over-8m-dev","hostname":"';
    const over8MSuffix = '","today":{"totalTokens":1}}';
    const over8MBody = over8MPrefix
      + 'a'.repeat(8 * 1024 * 1024 + 1 - Buffer.byteLength(over8MPrefix + over8MSuffix, 'utf8'))
      + over8MSuffix;
    assert.equal(Buffer.byteLength(over8MBody, 'utf8'), 8 * 1024 * 1024 + 1);
    const fullOver8MRes = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${fullUsers[1].key}`, 'content-type': 'application/json' },
      body: over8MBody
    });
    assert.equal(fullOver8MRes.status, 413, 'Full tenant strictly rejects 8 MiB + 1 B upload with 413');
    assert.equal(fullOver8MRes.json?.error, 'payload_too_large');
    assert.equal(h.portal.gateway.activeTenantUploads, 0, 'Upload concurrency permit cleanly released on 413');

    // 6c. [v2.42 Major-1 Regression] Mid-connect SSE client req.destroy() during acquireLease wait & pre-header upstream window
    const sseAbortReg = (await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'SseAbortFull', inviteCode: inv.code, enableFullSync: true })
    })).json;

    const fireAndAbortMidConnect = (authSecret, delayAfterConnectMs = 0) => new Promise((resolve) => {
      const req = http.get({
        hostname: '127.0.0.1',
        port: h.port,
        path: '/api/stats/stream',
        headers: { authorization: `Bearer ${authSecret}` }
      }, (res) => {
        res.destroy();
        resolve();
      });
      req.on('socket', (sock) => {
        sock.once('connect', () => {
          if (delayAfterConnectMs <= 0) {
            req.destroy();
          } else {
            setTimeout(() => req.destroy(), delayAfterConnectMs);
          }
        });
      });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
    });

    // Phase A: Abort 6 concurrent SSE connects while cold tenant Hub is in acquireLease startup/eviction wait
    await Promise.all(Array.from({ length: 6 }, (_, idx) => fireAndAbortMidConnect(sseAbortReg.key, idx % 3)));
    await new Promise((r) => setTimeout(r, 80));

    // Ensure sseAbortReg Hub is running so we can deterministically hold upstream /api/stats/stream before headers
    assert.equal((await httpReq({
      port: h.port,
      path: '/api/stats',
      headers: { authorization: `Bearer ${sseAbortReg.key}` }
    })).status, 200);
    const abortSlot = h.portal.fullTenantManager.tenants.get(sseAbortReg.userId);
    assert.equal(abortSlot.state, 'running');
    const getHubConns = (srv) => new Promise((res, rej) => srv.getConnections((e, c) => (e ? rej(e) : res(c))));
    const connsBeforeAborts = await getHubConns(abortSlot.hub.server);

    // Phase B: Deterministically hold upstream Hub /api/stats/stream response headers while client aborts mid-proxy
    const wrapDelayedSseServer = (srv, holdMs) => {
      const orig = srv.listeners('request')[0];
      srv.removeAllListeners('request');
      const wrapped = (uReq, uRes) => {
        if (uReq.url && uReq.url.startsWith('/api/stats/stream') && !uReq.headers['x-token-monitor-stream']) {
          setTimeout(() => {
            if (uReq.destroyed || uRes.destroyed || uRes.closed) return;
            orig(uReq, uRes);
          }, holdMs);
          return;
        }
        orig(uReq, uRes);
      };
      srv.on('request', wrapped);
      return () => {
        srv.removeAllListeners('request');
        srv.on('request', orig);
      };
    };

    const restoreTenantHubReq = wrapDelayedSseServer(abortSlot.hub.server, 45);
    const restoreOwnerHubReq = wrapDelayedSseServer(h.ownerHub.server, 45);
    try {
      for (let round = 0; round < 5; round += 1) {
        await Promise.all([
          fireAndAbortMidConnect(sseAbortReg.key, 10),
          fireAndAbortMidConnect(sseAbortReg.key, 44),
          fireAndAbortMidConnect(OWNER_SECRET, 10)
        ]);
      }
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      restoreTenantHubReq();
      restoreOwnerHubReq();
    }

    assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 0, 'Zero leaked activePrivateSseCount after repeated mid-connect aborts');
    assert.equal(abortSlot.activeSseLeases, 0, 'Zero leaked activeSseLeases on tenant slot');
    assert.equal(abortSlot.activeHttpLeases, 0, 'Zero leaked activeHttpLeases on tenant slot');
    assert.equal(abortSlot.sseSockets.size, 0, 'Zero dead sockets registered in tenant sseSockets');
    const freeAgentKey = `127.0.0.1:${abortSlot.port}:`;
    const freePooledConns = (h.portal.gateway.loopbackAgent.freeSockets[freeAgentKey] || []).length;
    const tenantHubConns = await getHubConns(abortSlot.hub.server);
    assert.equal(tenantHubConns, connsBeforeAborts, 'Zero extra loopback connections retained after 10 mid-connect SSE aborts');
    assert.equal(tenantHubConns - freePooledConns, 0, 'Zero non-pooled SSE loopback connections left on tenant Hub');

    // Subsequent normal v4 SSE connection succeeds with 200 and still enjoys pure-v4 event: delta fast path (0 orphan non-v4 sseClients!)
    const healthyPostAbortSse = await openSseStream(h.port, '/api/stats/stream', {
      authorization: `Bearer ${sseAbortReg.key}`,
      'x-token-monitor-stream': '4'
    });
    assert.equal(healthyPostAbortSse.res.statusCode, 200);
    assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 1);
    assert.equal(abortSlot.activeSseLeases, 1);
    const abortBaseIng = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: {
        authorization: `Bearer ${sseAbortReg.key}`,
        'content-type': 'application/json',
        'x-token-monitor-upload': '1'
      },
      body: JSON.stringify(basePayload)
    });
    assert.equal(abortBaseIng.status, 200);
    await new Promise((r) => setTimeout(r, 140));
    const abortDeltaIng = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest/delta',
      headers: {
        authorization: `Bearer ${sseAbortReg.key}`,
        'content-type': 'application/json',
        'x-token-monitor-upload': '1'
      },
      body: JSON.stringify({
        deviceId: 'owner-rig',
        baseRevision: abortBaseIng.json.upload.revision,
        patch: deltaPatch
      })
    });
    assert.equal(abortDeltaIng.status, 200);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(
      healthyPostAbortSse.getText().includes('event: delta'),
      true,
      'Pure-v4 fast path emits event: delta, proving 0 orphan non-v4 sseClients in upstream tenant Hub'
    );
    assert.equal(
      (healthyPostAbortSse.getText().match(/event: stats\b/g) || []).length <= 1,
      true,
      'Zero fallback to full stats frame on delta step'
    );
    healthyPostAbortSse.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 0);
    assert.equal(abortSlot.activeSseLeases, 0);

    // 6d. [v2.42 Major-2 Regression] Offline minimal (dataGen=1, 50,000 tokens) -> full (dataGen=1, 0 devices) zero cache collision
    const upgMinReg = (await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'UpgradeZeroHit', inviteCode: inv.code, enableFullSync: false })
    })).json;

    h.portal.minimalStore.nextDataGen = 1;
    const offlineTs = new Date(fakeNowMs - 600_000).toISOString();
    const curCalPreUpg = getShanghaiCalendarKeys(fakeNowMs);
    const min50kIng = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${upgMinReg.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'min-50k-rig',
        updatedAt: offlineTs,
        periodWindows: { today: { key: curCalPreUpg.todayKey }, month: { key: curCalPreUpg.monthKey } },
        periods: {
          today: { totalTokens: 50000, costUsd: 1.25, models: { 'claude-sonnet-4': 50000 }, modelCosts: { 'claude-sonnet-4': 1.25 } },
          month: { totalTokens: 50000, costUsd: 1.25, models: { 'claude-sonnet-4': 50000 }, modelCosts: { 'claude-sonnet-4': 1.25 } },
          allTime: { totalTokens: 50000, costUsd: 1.25, models: { 'claude-sonnet-4': 50000 }, modelCosts: { 'claude-sonnet-4': 1.25 } }
        }
      })
    });
    assert.equal(min50kIng.status, 200);
    const minGenSnap = h.portal.minimalStore.getPublicDevicesWithGen(upgMinReg.userId);
    assert.equal(minGenSnap.dataGen, 1, 'Offline minimal tenant seeded at exact dataGen=1');

    await h.portal.snapshotEngine.scheduleRebuild('s16_pre_upgrade_min50k');
    const lbBeforeUpg = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lbBeforeUpg.status, 200);
    const upgRowBefore = lbBeforeUpg.json.members.find((m) => m.id === upgMinReg.userId);
    assert.equal(upgRowBefore.online, false);
    assert.equal(upgRowBefore.periods.today.totalTokens, '50000');
    const etagBeforeUpg = lbBeforeUpg.headers.etag;
    const hashBeforeUpg = lbBeforeUpg.json.liveHash;

    // Force fullTenantManager nextPublicDataGen=1 right across upgrade so full mode also yields dataGen=1 with 0 devices!
    h.portal.fullTenantManager.nextPublicDataGen = 1;
    const upgPatchRes = await httpReq({
      port: h.port,
      method: 'PATCH',
      path: '/portal/api/me',
      headers: {
        authorization: `Bearer ${upgMinReg.key}`,
        origin: ORIGIN,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ enableFullSync: true, consentNoticeVersion: 'v11-2026-12' })
    });
    assert.equal(upgPatchRes.status, 200);
    assert.equal(upgPatchRes.json.user.syncMode, 'full');
    h.portal.fullTenantManager.coldPublicCache.delete(upgMinReg.userId);
    h.portal.fullTenantManager.nextPublicDataGen = 1;
    const fullGenSnap = h.portal.fullTenantManager.getPublicDevicesWithGen(upgMinReg.userId);
    assert.equal(fullGenSnap.dataGen, 1, 'Upgraded full tenant also gets exact dataGen=1 on empty devices');
    assert.equal(fullGenSnap.devices.length, 0);

    await h.portal.snapshotEngine.scheduleRebuild('s16_post_upgrade_full0');
    const lbAfterUpg = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lbAfterUpg.status, 200);
    const upgRowAfter = lbAfterUpg.json.members.find((m) => m.id === upgMinReg.userId);
    assert.equal(upgRowAfter.periods.today.totalTokens, '0', 'Upgraded full tenant immediately zeroes out without minimal cache collision');
    assert.equal(upgRowAfter.periods.allTime.totalTokens, '0');
    assert.notEqual(lbAfterUpg.headers.etag, etagBeforeUpg, 'Leaderboard ETag updates after minimal->full wipe');
    assert.notEqual(lbAfterUpg.json.liveHash, hashBeforeUpg, 'Leaderboard liveHash updates after minimal->full wipe');

    // 6e. [v2.42 Minor-2 Regression] getLatestSnapshotResponse({ needGzip: true }) atomic bundle consistency under concurrent rebuilds
    for (let k = 1; k <= 10; k += 1) {
      // Ensure current publishedBundle has gzip === null so getLatestSnapshotResponse enters async zlib.gzip
      assert.ok(h.portal.snapshotEngine.publishedBundle);
      h.portal.snapshotEngine.publishedBundle.gzip = null;
      h.portal.snapshotEngine.publishedGzip = null;

      // Kick off async gzip read & HTTP gzip leaderboard read while concurrently mutating + rebuilding (and bumping rev on k===5,10)
      const directRespP = h.portal.snapshotEngine.getLatestSnapshotResponse({ needGzip: true });
      const httpGzRespP = httpReq({ port: h.port, path: '/portal/api/leaderboard', headers: { 'accept-encoding': 'gzip' } });

      await h.portal.minimalStore.ingest(
        h.portal.db.getUserById(minReg.json.userId),
        JSON.stringify({
          deviceId: 'race-min-dev',
          updatedAt: new Date(fakeNowMs).toISOString(),
          periodWindows: { today: { key: curCalPreUpg.todayKey }, month: { key: curCalPreUpg.monthKey } },
          periods: {
            today: { totalTokens: k * 111, costUsd: 0.01 },
            month: { totalTokens: k * 111, costUsd: 0.01 },
            allTime: { totalTokens: k * 111, costUsd: 0.01 }
          }
        })
      );
      if (k === 5 || k === 10) {
        h.portal.snapshotEngine.bumpVisibilityRevision(`s16_atomic_race_${k}`);
      } else {
        await h.portal.snapshotEngine.scheduleRebuild(`s16_atomic_race_${k}`);
      }

      const [directResp, httpGzResp] = await Promise.all([directRespP, httpGzRespP]);
      assert.ok(directResp.snapshot && directResp.json && directResp.gzip);
      const directGunzipped = JSON.parse(zlib.gunzipSync(directResp.gzip).toString('utf8'));
      const directParsedJson = JSON.parse(directResp.json);
      assert.equal(
        directResp.snapshot.liveHash,
        directGunzipped.liveHash,
        `Round ${k}: snapshot.liveHash must 100% match gunzipped liveHash without cross-await tearing`
      );
      assert.equal(directResp.snapshot.liveHash, directParsedJson.liveHash);

      assert.equal(httpGzResp.status, 200);
      const httpGunzipped = JSON.parse(zlib.gunzipSync(httpGzResp.rawBuf).toString('utf8'));
      assert.equal(httpGzResp.headers.etag, `"${httpGunzipped.liveHash}"`, `Round ${k}: HTTP ETag matches gzipped body liveHash 1:1`);
    }

    // 7. [KeepAlive reusedSocket resilience] Same-port Owner Hub restart (new bootId, mutationGen=1) & mid-idle socket reset
    let restartedOwnerHub = null;
    try {
      const oldBootPrefix = h.portal.snapshotEngine.ownerEtag.split('-').slice(0, -1).join('-');
      await h.ownerHub.stop();

      const ownerDir2 = path.join(h.dir, 'owner-hub-restarted');
      fs.mkdirSync(ownerDir2, { recursive: true });
      restartedOwnerHub = createHub({
        port: ownerPort,
        host: '127.0.0.1',
        secret: OWNER_SECRET,
        persistIntervalMs: 0,
        dataFile: path.join(ownerDir2, 'devices.json'),
        logger: { log: () => {}, warn: () => {}, error: () => {} }
      });
      const trackedSockets = new Set();
      restartedOwnerHub.server.on('connection', (sock) => {
        trackedSockets.add(sock);
        sock.on('close', () => trackedSockets.delete(sock));
      });
      await restartedOwnerHub.start();

      // Immediate ingest after Owner Hub restart on same port (mutationGen=1, new bootId, 7777 tokens) -> 200 (never 502)
      fakeNowMs = Date.now();
      const curCal = getShanghaiCalendarKeys(fakeNowMs);
      const postRestartIngest = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/api/ingest',
        headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'owner-restarted-rig',
          updatedAt: new Date(fakeNowMs).toISOString(),
          periodWindows: { today: { key: curCal.todayKey }, month: { key: curCal.monthKey } },
          periods: {
            today: { totalTokens: 7777, costUsd: 0.77, models: { 'claude-sonnet-4': 7777 }, modelCosts: { 'claude-sonnet-4': 0.77 } },
            month: { totalTokens: 7777, costUsd: 0.77, models: { 'claude-sonnet-4': 7777 }, modelCosts: { 'claude-sonnet-4': 0.77 } },
            allTime: { totalTokens: 7777, costUsd: 0.77, models: { 'claude-sonnet-4': 7777 }, modelCosts: { 'claude-sonnet-4': 0.77 } }
          }
        })
      });
      assert.equal(postRestartIngest.status, 200, 'First POST /api/ingest after Owner Hub restart succeeds without 502');

      // Prime keep-alive sockets in both HubGateway.loopbackAgent (/api/devices) and SnapshotEngine.ownerAgent
      const devPrime = await httpReq({
        port: h.port,
        path: '/api/devices',
        headers: { authorization: `Bearer ${OWNER_SECRET}` }
      });
      assert.equal(devPrime.status, 200);
      await h.portal.snapshotEngine.scheduleRebuild('owner_poll');
      assert.equal(h.portal.snapshotEngine.ownerStatus, 'ok', 'ownerStatus remains ok across Owner Hub restart');
      const newBootPrefix = h.portal.snapshotEngine.ownerEtag.split('-').slice(0, -1).join('-');
      assert.notEqual(newBootPrefix, oldBootPrefix, 'New bootId recognized despite mutationGen=1');
      assert.equal(
        h.portal.snapshotEngine.publishedSnapshot.members.find((m) => m.id === 'owner').periods.today.totalTokens,
        '7777',
        'Leaderboard immediately reflects restarted Owner Hub data'
      );

      // Deterministically simulate 5000ms keepAliveTimeout race: arm all currently pooled idle server sockets to RST on next write!
      assert.ok(trackedSockets.size >= 2, 'Both loopbackAgent and ownerAgent hold pooled keep-alive sockets');
      for (const sock of Array.from(trackedSockets)) {
        sock.once('data', () => sock.destroy());
      }

      // 1) Gateway _proxyHttpRequest (POST /api/ingest) on dead reusedSocket -> transparent 1x retry -> 200 (never 502!)
      const raceIngest = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/api/ingest',
        headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'owner-restarted-rig',
          updatedAt: new Date(fakeNowMs + 1000).toISOString(),
          periodWindows: { today: { key: curCal.todayKey }, month: { key: curCal.monthKey } },
          periods: {
            today: { totalTokens: 8888, costUsd: 0.88, models: { 'claude-sonnet-4': 8888 }, modelCosts: { 'claude-sonnet-4': 0.88 } },
            month: { totalTokens: 8888, costUsd: 0.88, models: { 'claude-sonnet-4': 8888 }, modelCosts: { 'claude-sonnet-4': 0.88 } },
            allTime: { totalTokens: 8888, costUsd: 0.88, models: { 'claude-sonnet-4': 8888 }, modelCosts: { 'claude-sonnet-4': 0.88 } }
          }
        })
      });
      assert.equal(raceIngest.status, 200, 'HubGateway._proxyHttpRequest transparently retries dead reusedSocket without 502');

      // 2) SnapshotEngine._fetchOwnerDevicesInternal on dead reusedSocket -> transparent 1x retry -> ownerStatus === 'ok' (never 'degraded'!)
      await h.portal.snapshotEngine.scheduleRebuild('owner_poll');
      assert.equal(h.portal.snapshotEngine.ownerStatus, 'ok', 'SnapshotEngine transparently retries dead reusedSocket without false degraded');
      assert.equal(
        h.portal.snapshotEngine.publishedSnapshot.members.find((m) => m.id === 'owner').periods.today.totalTokens,
        '8888'
      );

      // 3) Re-prime and arm dead reusedSocket for HubGateway._proxyOwnerDevicesNormalized (GET /api/devices) -> 200 (never 502!)
      assert.equal((await httpReq({ port: h.port, path: '/api/devices', headers: { authorization: `Bearer ${OWNER_SECRET}` } })).status, 200);
      for (const sock of Array.from(trackedSockets)) {
        sock.once('data', () => sock.destroy());
      }
      const raceDevices = await httpReq({
        port: h.port,
        path: '/api/devices',
        headers: { authorization: `Bearer ${OWNER_SECRET}` }
      });
      assert.equal(raceDevices.status, 200, 'HubGateway._proxyOwnerDevicesNormalized transparently retries dead reusedSocket without 502');

      // 4) [v2.42 Major-2 Owner Hide->Re-show Degraded Regression]
      // Advance clock so Owner's 8888-token device is offline (onlineDevices === 0) and cached in memberProjectionCache
      fakeNowMs += 300_000;
      await h.portal.snapshotEngine.scheduleRebuild('s16_owner_offline_cached');
      assert.equal(
        h.portal.snapshotEngine.publishedSnapshot.members.find((m) => m.id === 'owner').periods.today.totalTokens,
        '8888'
      );

      // Start an in-flight owner_poll rebuild; mid-flight, Admin hides Owner -> re-shows Owner -> Owner Hub goes down!
      await h.portal.snapshotEngine.scheduleRebuild('owner_poll', {
        testHooks: {
          onAfterOwnerFetch: async () => {
            const hideRes = await httpReq({
              port: h.port,
              method: 'PATCH',
              path: '/portal/api/admin/owner',
              headers: {
                origin: ORIGIN,
                cookie: admin.cookie,
                'x-csrf-token': admin.csrf,
                'content-type': 'application/json'
              },
              body: JSON.stringify({ showOnLeaderboard: false })
            });
            assert.equal(hideRes.status, 200);

            const reshowRes = await httpReq({
              port: h.port,
              method: 'PATCH',
              path: '/portal/api/admin/owner',
              headers: {
                origin: ORIGIN,
                cookie: admin.cookie,
                'x-csrf-token': admin.csrf,
                'content-type': 'application/json'
              },
              body: JSON.stringify({ showOnLeaderboard: true })
            });
            assert.equal(reshowRes.status, 200);

            await restartedOwnerHub.stop();
            restartedOwnerHub = null;
          }
        }
      });
      while (h.portal.snapshotEngine.rebuilding) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(h.portal.snapshotEngine.ownerStatus, 'degraded', 'Owner Hub outage after re-show marks ownerStatus degraded');
      const lbDegradedOwner = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
      assert.equal(lbDegradedOwner.status, 200);
      const ownerAfterHideReshow = lbDegradedOwner.json.members.find((m) => m.id === 'owner');
      assert.ok(ownerAfterHideReshow);
      assert.equal(
        ownerAfterHideReshow.periods.today.totalTokens,
        '0',
        'Owner hide->re-show->degraded never resurrects stale pre-hide 8888 projection'
      );
      assert.equal(ownerAfterHideReshow.periods.allTime.totalTokens, '0');
    } finally {
      if (restartedOwnerHub) await restartedOwnerHub.stop();
    }
  } finally {
    await h.teardown();
  }
});

// =========================================================================
// SUITE 17: v2.43 pre-lease maxPrivateSse 503 gate, non-200 SSE guard, start/stop race & config clamping
// =========================================================================
test('Suite 17: v2.43 pre-lease maxPrivateSse 503 gate, non-200 SSE guard, start/stop race & config clamping', async () => {
  const { loadConfig } = require('../src/config');

  // 1. Numeric config clamping / fallback against malformed env or overrides
  const cfgCheck = loadConfig({
    ownerSecret: OWNER_SECRET,
    adminPassword: ADMIN_PASSWORD,
    port: 0,
    internalPort: 0,
    persistIntervalMs: 0,
    maxActiveFullHubs: 'abc',
    maxPrivateSse: -5,
    maxPublicSse: 1.5,
    maxFullUploadBytes: NaN,
    maxTenantUploadConcurrency: 0,
    adminSessionTtlMs: ''
  });
  assert.equal(cfgCheck.port, 0);
  assert.equal(cfgCheck.internalPort, 0);
  assert.equal(cfgCheck.persistIntervalMs, 0);
  assert.equal(cfgCheck.maxActiveFullHubs, 64);
  assert.equal(cfgCheck.maxPrivateSse, 48);
  assert.equal(cfgCheck.maxPublicSse, 100);
  assert.equal(cfgCheck.maxFullUploadBytes, 8 * 1024 * 1024);
  assert.equal(cfgCheck.maxTenantUploadConcurrency, 10);
  assert.equal(cfgCheck.adminSessionTtlMs, 8 * 60 * 60 * 1000);

  // 2. Numeric >24-digit usedTokens rejected consistently with string usedTokens in Sub2apiQuotaService
  assert.throws(
    () => sanitizeSub2apiQuotaPayload({ items: [{ label: 'Pro 200', usedTokens: 1e25, weeklyUsedPercent: 5 }] }),
    /sub2api_quota_empty_items/
  );
  const negNumSanitized = sanitizeSub2apiQuotaPayload({ items: [{ label: 'Pro 200', usedTokens: -10, weeklyUsedPercent: 5 }] });
  assert.equal(negNumSanitized.data.usedTokens, '0');

  // 3. Pre-lease maxPrivateSse=1 gate: 2nd private SSE returns 503 sse_capacity_reached BEFORE acquireLease (0 cold start, 0 eviction!)
  const h = await setupHarness({
    maxActiveFullHubs: 1,
    configOverrides: { maxPrivateSse: 1 }
  });
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 5 });

    const u1 = (await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'SseCapU1', inviteCode: inv.code, enableFullSync: true })
    })).json;
    const u2 = (await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nickname: 'SseCapU2', inviteCode: inv.code, enableFullSync: true })
    })).json;

    const sse1 = await new Promise((resolve, reject) => {
      const req = http.get({
        hostname: '127.0.0.1',
        port: h.port,
        path: '/api/stats/stream',
        headers: { authorization: `Bearer ${u1.key}` }
      }, (res) => {
        res.once('data', () => resolve({ req, res }));
      });
      req.on('error', reject);
    });
    assert.equal(sse1.res.statusCode, 200);
    assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 1);
    assert.equal(h.portal.fullTenantManager.tenants.get(u1.userId)?.state, 'running');

    // u2 connects while maxPrivateSse=1 AND maxActiveFullHubs=1 are both saturated:
    // MUST get clean 503 sse_capacity_reached + Retry-After: 15, MUST NOT evict u1, and MUST NOT start u2!
    const sse2Overflow = await httpReq({
      port: h.port,
      path: '/api/stats/stream',
      headers: { authorization: `Bearer ${u2.key}` }
    });
    assert.equal(sse2Overflow.status, 503);
    assert.equal(sse2Overflow.json?.error, 'sse_capacity_reached');
    assert.equal(sse2Overflow.headers['retry-after'], '15');
    assert.equal(h.portal.fullTenantManager.tenants.get(u1.userId)?.state, 'running', 'Active SSE tenant u1 was NOT evicted');
    assert.equal(h.portal.fullTenantManager.tenants.get(u2.userId), undefined, 'Overflow tenant u2 was NOT cold-started');
    assert.equal(h.portal.fullTenantManager.pendingPrivateSsePermits, 0);

    sse1.req.destroy();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 0);

    // 4. Non-200 upstream SSE response forwards JSON error cleanly without consuming SSE slot or hanging keep-alive
    const u1Slot = h.portal.fullTenantManager.tenants.get(u1.userId);
    const origListeners = u1Slot.hub.server.listeners('request');
    u1Slot.hub.server.removeAllListeners('request');
    u1Slot.hub.server.on('request', (uReq, uRes) => {
      if (uReq.url && uReq.url.startsWith('/api/stats/stream')) {
        uRes.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        uRes.end(JSON.stringify({ error: 'hub_stopping' }));
        return;
      }
      origListeners[0](uReq, uRes);
    });
    try {
      const non200Sse = await httpReq({
        port: h.port,
        path: '/api/stats/stream',
        headers: { authorization: `Bearer ${u1.key}` }
      });
      assert.equal(non200Sse.status, 503);
      assert.equal(non200Sse.json?.error, 'hub_stopping');
      assert.equal(h.portal.fullTenantManager.activePrivateSseCount, 0);
      assert.equal(h.portal.fullTenantManager.pendingPrivateSsePermits, 0);
    } finally {
      u1Slot.hub.server.removeAllListeners('request');
      for (const l of origListeners) u1Slot.hub.server.on('request', l);
    }

    // 5. Concurrent acquireLease + stopTenant during cold hub.start() grants 0 leases on draining Hub and leaks 0 slots
    await h.portal.fullTenantManager.stopTenant(u1.userId);
    const u2User = h.portal.db.getUserById(u2.userId);
    const pLeaseA = h.portal.fullTenantManager.acquireLease(u2User, { isSse: false, isWrite: false });
    const pLeaseB = h.portal.fullTenantManager.acquireLease(u2User, { isSse: false, isWrite: false });
    const pStop = h.portal.fullTenantManager.stopTenant(u2.userId);
    const [resA, resB, resStop] = await Promise.allSettled([pLeaseA, pLeaseB, pStop]);
    assert.equal(resStop.status, 'fulfilled');
    assert.equal(resA.status, 'rejected');
    assert.equal(resB.status, 'rejected');
    assert.equal(resA.reason?.status, 503);
    assert.equal(resB.reason?.status, 503);
    const u2SlotAfter = h.portal.fullTenantManager.tenants.get(u2.userId);
    assert.equal(u2SlotAfter.state, 'stopped');
    assert.equal(u2SlotAfter.hub, null);
    assert.equal(u2SlotAfter.activeLeases, 0);
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 0);
  } finally {
    await h.teardown();
  }
});

test('Suite 18: Hub v0.115.0–v0.117.0 parity — /api/devices?sessions=0, -s0 ETag, t3ParentThreadId, modelAliases, /api/system & lazy SSE frames', async () => {
  const h = await setupHarness();
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 4 });
    const reg = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ nickname: 'Kita115', inviteCode: inv.code, enableFullSync: true })
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.syncMode, 'full');
    const fullUser = reg.json;

    const cal = getShanghaiCalendarKeys(Date.now());
    // 1. Ingest Owner & full-tenant devices with sessions, augment/raven clients, and Antigravity oauth+cli limit rows
    for (const [token, devId] of [[OWNER_SECRET, 'owner-mac'], [fullUser.key, 'kita-mac']]) {
      const ing = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/api/ingest',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceId: devId,
          updatedAt: new Date().toISOString(),
          trackedClients: ['augment', 'raven', 'antigravity'],
          periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
          periods: {
            today: {
              totalTokens: 5000,
              costUsd: 1.25,
              clients: { 'Augment Code': 3000, raven: 2000 },
              models: { 'gemini-4-carbon': 5000 },
              modelCosts: { 'gemini-4-carbon': 1.25 },
              sessions: {
                'augment:s1': { client: 'Augment Code', sessionId: 's1', totalTokens: 3000, costUsd: 0.75 },
                'raven:s2': { client: 'raven', sessionId: 's2', totalTokens: 2000, costUsd: 0.5 }
              }
            },
            month: {
              totalTokens: 5000,
              costUsd: 1.25,
              models: { 'gemini-4-carbon': 5000 },
              modelCosts: { 'gemini-4-carbon': 1.25 },
              sessions: { 'augment:s1': { client: 'augment', sessionId: 's1', totalTokens: 5000, costUsd: 1.25 } }
            },
            allTime: {
              totalTokens: 5000,
              costUsd: 1.25,
              models: { 'gemini-4-carbon': 5000 },
              modelCosts: { 'gemini-4-carbon': 1.25 },
              sessions: { 'augment:s1': { client: 'augment', sessionId: 's1', totalTokens: 5000, costUsd: 1.25 } }
            }
          }
        })
      });
      assert.equal(ing.status, 200);
    }

    // 2. Verify /api/devices vs /api/devices?sessions=0 through HubGateway for both Owner and full tenant
    for (const token of [OWNER_SECRET, fullUser.key]) {
      const fullDev = await httpReq({
        port: h.port,
        path: '/api/devices',
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(fullDev.status, 200);
      assert.equal(fullDev.json.devices[0].periods.today.clients.augment, 3000, 'Augment Code normalized to augment');
      assert.ok(Object.keys(fullDev.json.devices[0].periods.today.sessions || {}).length >= 2);

      const slimDev = await httpReq({
        port: h.port,
        path: '/api/devices?sessions=0',
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(slimDev.status, 200);
      assert.equal(slimDev.json.devices[0].periods.today.totalTokens, 5000);
      assert.equal(slimDev.json.devices[0].periods.today.sessions, undefined, 'sessions stripped when sessions=0');
      assert.equal(slimDev.json.devices[0].periods.month.sessions, undefined);
      assert.equal(slimDev.json.devices[0].periods.allTime.sessions, undefined);
      assert.notEqual(slimDev.headers.etag, fullDev.headers.etag);

      // 304 hit on matching ?sessions=0 ETag and miss on full ETag
      const slim304 = await httpReq({
        port: h.port,
        path: '/api/devices?sessions=0',
        headers: { authorization: `Bearer ${token}`, 'if-none-match': slimDev.headers.etag }
      });
      assert.equal(slim304.status, 304);

      const crossNo304 = await httpReq({
        port: h.port,
        path: '/api/devices',
        headers: { authorization: `Bearer ${token}`, 'if-none-match': slimDev.headers.etag }
      });
      assert.equal(crossNo304.status, 200);
    }

    // 3. Leaderboard totals exact under SnapshotEngine ?sessions=0 Owner polling
    await h.portal.snapshotEngine.scheduleRebuild('s18_verify');
    const lb = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lb.status, 200);
    assert.equal(lb.json.summary.periods.today.totalTokens, '10000');

    // 4. [v2.45] Synced modelAliases projection across Owner + full tenant (today, week, month, allTime & trend charts)
    const ownerIngestClaude = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'owner-mac',
        updatedAt: new Date().toISOString(),
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 13600,
            costUsd: 2.5,
            models: { 'claude-opus-5': 10000, 'claude-fable-5': 3600 },
            modelCosts: { 'claude-opus-5': 1.8, 'claude-fable-5': 0.7 }
          },
          month: {
            totalTokens: 13600,
            costUsd: 2.5,
            models: { 'claude-opus-5': 10000, 'claude-fable-5': 3600 },
            modelCosts: { 'claude-opus-5': 1.8, 'claude-fable-5': 0.7 }
          },
          allTime: {
            totalTokens: 13600,
            costUsd: 2.5,
            models: { 'claude-opus-5': 10000, 'claude-fable-5': 3600 },
            modelCosts: { 'claude-opus-5': 1.8, 'claude-fable-5': 0.7 }
          }
        },
        history: {
          daily: [
            { date: cal.todayKey, totalTokens: 13600, costUsd: 2.5, perModel: { 'claude-opus-5': { totalTokens: 10000, costUsd: 1.8 }, 'claude-fable-5': { totalTokens: 3600, costUsd: 0.7 } } }
          ],
          monthly: [
            { month: cal.monthKey, totalTokens: 13600, costUsd: 2.5, perModel: { 'claude-opus-5': { totalTokens: 10000, costUsd: 1.8 }, 'claude-fable-5': { totalTokens: 3600, costUsd: 0.7 } } }
          ],
          summary: { activeDays: 1, activeDaysComplete: true }
        }
      })
    });
    assert.equal(ownerIngestClaude.status, 200);

    // Owner saves modelAliases (plus an unsafe PII target for gemini-4-carbon that must safely fall back!)
    const putOwnerAliases = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/sync/settings/modelAliases',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        value: {
          modelAliases: {
            'claude-opus-5': 'opus6.3',
            'claude-fable-5': 'opus6.3',
            'gemini-4-carbon': 'leak@secret.org'
          },
          modelAliasGrouping: 'off'
        }
      })
    });
    assert.equal(putOwnerAliases.status, 200);
    assert.ok(h.portal.snapshotEngine.ownerDirtyGen > h.portal.snapshotEngine.ownerFetchedGen, 'PUT modelAliases marks Owner dirty immediately');

    // Full tenant saves modelAliases (gemini-4-carbon -> carbon-4)
    const putTenantAliases = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/sync/settings/modelAliases',
      headers: { authorization: `Bearer ${fullUser.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        value: {
          modelAliases: { 'gemini-4-carbon': 'carbon-4' },
          modelAliasGrouping: 'off'
        }
      })
    });
    assert.equal(putTenantAliases.status, 200);

    await h.portal.snapshotEngine.scheduleRebuild('s18_aliases');
    const lbAliased = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lbAliased.status, 200);
    assert.equal(lbAliased.text.includes('leak@secret.org'), false, 'Unsafe alias target never leaks');

    const ownerMember = lbAliased.json.members.find((m) => m.id === 'owner');
    assert.deepEqual(
      ownerMember.periods.today.models.map((x) => [x.name, x.totalTokens, x.costMicroUsd]),
      [['opus6.3', '13600', '2500000']],
      'claude-opus-5 + claude-fable-5 merged tokens and micro-USD into opus6.3'
    );
    assert.equal(ownerMember.periods.week.models[0].name, 'opus6.3');
    assert.equal(ownerMember.periods.month.models[0].name, 'opus6.3');
    assert.equal(ownerMember.periods.allTime.models[0].name, 'opus6.3');
    assert.equal(ownerMember.daily30.at(-1).models[0].name, 'opus6.3');
    assert.equal(ownerMember.weekly32.at(-1).models[0].name, 'opus6.3');
    assert.equal(ownerMember.monthly24.at(-1).models[0].name, 'opus6.3');

    const kitaMember = lbAliased.json.members.find((m) => m.id === fullUser.userId);
    assert.equal(kitaMember.periods.today.models[0].name, 'carbon-4');

    // Evict full tenant Hub and verify cold SQLite tenant_public_cache retains carbon-4
    await h.portal.fullTenantManager.stopTenant(fullUser.userId);
    await h.portal.snapshotEngine.scheduleRebuild('s18_aliases_cold');
    const lbCold = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    assert.equal(lbCold.json.members.find((m) => m.id === fullUser.userId).periods.today.models[0].name, 'carbon-4');

    // 5. [v0.116.0] Verify t3ThreadId + t3ParentThreadId propagation, conflict discard & serializedBytesOf parity
    const t3Ingest1 = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${fullUser.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'kita-mac',
        updatedAt: new Date().toISOString(),
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 5000,
            costUsd: 1.25,
            models: { 'gemini-4-carbon': 5000 },
            modelCosts: { 'gemini-4-carbon': 1.25 },
            sessions: {
              'codex:sub1': {
                client: 'codex',
                sessionId: 'sub1',
                t3ThreadId: 'thread:child-1',
                t3ParentThreadId: 'thread:parent-a',
                totalTokens: 5000,
                costUsd: 1.25
              }
            }
          },
          month: { totalTokens: 5000, costUsd: 1.25, models: { 'gemini-4-carbon': 5000 }, modelCosts: { 'gemini-4-carbon': 1.25 } },
          allTime: { totalTokens: 5000, costUsd: 1.25, models: { 'gemini-4-carbon': 5000 }, modelCosts: { 'gemini-4-carbon': 1.25 } }
        }
      })
    });
    assert.equal(t3Ingest1.status, 200);

    const t3IngestConflict = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${fullUser.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'kita-win',
        updatedAt: new Date().toISOString(),
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 1000,
            costUsd: 0.25,
            models: { 'gemini-4-carbon': 1000 },
            modelCosts: { 'gemini-4-carbon': 0.25 },
            sessions: {
              'codex:sub1': {
                client: 'codex',
                sessionId: 'sub1',
                t3ThreadId: 'thread:child-1',
                t3ParentThreadId: 'thread:parent-b',
                totalTokens: 1000,
                costUsd: 0.25
              },
              'codex:sub2': {
                client: 'codex',
                sessionId: 'sub2',
                t3ThreadId: 'thread:child-2',
                t3ParentThreadId: 'thread:parent-a',
                totalTokens: 0,
                costUsd: 0
              }
            }
          },
          month: { totalTokens: 1000, costUsd: 0.25, models: { 'gemini-4-carbon': 1000 }, modelCosts: { 'gemini-4-carbon': 0.25 } },
          allTime: { totalTokens: 1000, costUsd: 0.25, models: { 'gemini-4-carbon': 1000 }, modelCosts: { 'gemini-4-carbon': 0.25 } }
        }
      })
    });
    assert.equal(t3IngestConflict.status, 200);

    const t3Stats = await httpReq({
      port: h.port,
      path: '/api/stats',
      headers: { authorization: `Bearer ${fullUser.key}` }
    });
    assert.equal(t3Stats.status, 200);
    assert.equal(t3Stats.json.periods.today.sessions['codex:sub1'].t3ThreadId, undefined, 'conflicting t3ParentThreadId discards both t3ThreadId and t3ParentThreadId');
    assert.equal(t3Stats.json.periods.today.sessions['codex:sub1'].t3ParentThreadId, undefined);
    assert.equal(t3Stats.json.periods.today.sessions['codex:sub2'].t3ThreadId, 'thread:child-2');
    assert.equal(t3Stats.json.periods.today.sessions['codex:sub2'].t3ParentThreadId, 'thread:parent-a');

    const kitaSlot = h.portal.fullTenantManager.tenants.get(fullUser.userId);
    const predictedKitaBytes = kitaSlot.hub.getSerializedBytes();
    kitaSlot.hub.flushNow();
    const diskKitaBytes = fs.statSync(path.join(h.portal.config.dataDir, 'tenants', fullUser.userId, 'devices.json')).size;
    assert.equal(predictedKitaBytes, diskKitaBytes, 'serializedBytesOf matches flushed devices.json byte-for-byte with t3ParentThreadId');

    // 6. [v0.117.0] /api/system gateway routing, minimal rejection, Owner/full isolation, bounds & maxDevices guard
    assert.equal(classifyRouteLabel('/api/system'), 'api_system');
    assert.equal((await httpReq({ port: h.port, path: '/api/system' })).status, 401);
    assert.equal((await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'anon', ram: 1, total: 2 })
    })).status, 401);

    const minReg = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/portal/api/register',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ nickname: 'Min117', inviteCode: inv.code, enableFullSync: false })
    });
    assert.equal(minReg.status, 201);
    const minGetSys = await httpReq({ port: h.port, path: '/api/system', headers: { authorization: `Bearer ${minReg.json.key}` } });
    assert.equal(minGetSys.status, 403);
    assert.equal(minGetSys.json.error, 'full_sync_required');
    const minPutSys = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${minReg.json.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'min-dev', cpu: 10, ram: 1, total: 2 })
    });
    assert.equal(minPutSys.status, 403);
    assert.equal(minPutSys.json.error, 'full_sync_required');

    const ownerPut1 = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-mac', cpu: 23.5, ram: 8000, total: 16000, gpu: 5 })
    });
    assert.equal(ownerPut1.status, 200);
    assert.equal(ownerPut1.json.ok, true);
    assert.equal(ownerPut1.json.watched, false);

    const ownerGet = await httpReq({ port: h.port, path: '/api/system', headers: { authorization: `Bearer ${OWNER_SECRET}` } });
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.json.devices.length, 1);
    assert.equal(ownerGet.json.devices[0].deviceId, 'owner-mac');
    assert.equal(ownerGet.json.devices[0].cpu, 23.5);

    const ownerPut2 = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-mac', cpu: 25, ram: 8100, total: 16000 })
    });
    assert.equal(ownerPut2.status, 200);
    assert.equal(ownerPut2.json.watched, true);

    const badRam = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-mac', cpu: 10, ram: 20000, total: 16000 })
    });
    assert.equal(badRam.status, 400);
    assert.equal(badRam.json.error, 'invalid_reading');

    const badCpu = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-mac', cpu: 101, ram: 1000, total: 16000 })
    });
    assert.equal(badCpu.status, 400);
    assert.equal(badCpu.json.error, 'invalid_reading');

    const tooBigSys = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'owner-mac', ram: 1, total: 2, pad: 'x'.repeat(4200) })
    });
    assert.equal(tooBigSys.status, 413);
    assert.equal(tooBigSys.json.error, 'payload_too_large');

    // Full tenant isolation + maxDevices check (fullUser currently has 2 devices: kita-mac, kita-win)
    await httpReq({
      port: h.port,
      method: 'PATCH',
      path: `/portal/api/admin/users/${fullUser.userId}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ maxDevices: 2 })
    });
    const fullGetEmpty = await httpReq({ port: h.port, path: '/api/system', headers: { authorization: `Bearer ${fullUser.key}` } });
    assert.equal(fullGetEmpty.status, 200);
    assert.deepEqual(fullGetEmpty.json.devices, []);

    const fullPutKnown = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${fullUser.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'kita-mac', cpu: 42, ram: 4000, total: 8000 })
    });
    assert.equal(fullPutKnown.status, 200);
    assert.equal(fullPutKnown.json.ok, true);

    const fullGetAfter = await httpReq({ port: h.port, path: '/api/system', headers: { authorization: `Bearer ${fullUser.key}` } });
    assert.equal(fullGetAfter.status, 200);
    assert.equal(fullGetAfter.json.devices.length, 1);
    assert.equal(fullGetAfter.json.devices[0].deviceId, 'kita-mac');
    assert.equal((await httpReq({ port: h.port, path: '/api/system', headers: { authorization: `Bearer ${OWNER_SECRET}` } })).json.devices.length, 1);

    const fullPutExtra = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/system',
      headers: { authorization: `Bearer ${fullUser.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'kita-extra-unregistered', cpu: 1, ram: 1, total: 2 })
    });
    assert.equal(fullPutExtra.status, 403);
    assert.equal(fullPutExtra.json.error, 'max_devices_exceeded');

    // 7. [v0.117.0] Lazy frames.stats deferral in prepareSseFanout (mixed delta/non-freshness fallback)
    const { prepareSseFanout, hubStatsContentKey } = require('../vendored/src/shared/hubProtocol');
    const padStr = 'p'.repeat(4000);
    const unchangedSession = { client: 'codex', sessionId: 's0', totalTokens: 50, title: padStr };
    const prevStats = {
      updatedAt: '2026-12-30T00:00:00.000Z',
      periods: { today: { totalTokens: 150, costUsd: 1, sessions: { 'codex:s0': unchangedSession, 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 100 } } } },
      devices: [{ deviceId: 'd1', updatedAt: '2026-12-30T00:00:00.000Z', periods: { today: { totalTokens: 150, sessions: {} } } }]
    };
    const nextStats = {
      updatedAt: '2026-12-30T00:01:00.000Z',
      periods: { today: { totalTokens: 151, costUsd: 1, sessions: { 'codex:s0': unchangedSession, 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 101 } } } },
      devices: [{ deviceId: 'd1', updatedAt: '2026-12-30T00:01:00.000Z', periods: { today: { totalTokens: 151, sessions: {} } } }]
    };
    const deferredFrames = prepareSseFanout({
      reason: 'ingest',
      stats: nextStats,
      at: '2026-12-30T00:01:00.000Z',
      lastContentKey: hubStatsContentKey(prevStats),
      hasFreshnessClients: false,
      hasLegacyClients: false,
      allowFreshness: true,
      hasDeltaClients: true,
      allClientsSyncedDelta: false,
      previousStats: prevStats,
      revision: 2
    });
    assert.equal(typeof Object.getOwnPropertyDescriptor(deferredFrames, 'stats')?.get, 'function', 'frames.stats must be lazy getter');
    assert.ok(deferredFrames.delta, 'smaller delta frame emitted without touching stats');
    assert.equal(deferredFrames._materializedStatsLength, 0, 'lazy frames.stats stays unmaterialized before access');
    const materializedLen = deferredFrames.stats.length;
    assert.ok(materializedLen > 0);
    assert.equal(deferredFrames._materializedStatsLength, materializedLen, '_materializedStatsLength reflects length after access');

    // 8. [v0.117.0] sameJsonValue + normalizeSessionTitle trimEnd() + addNormalizedSession serializedBytesOf parity
    const { sameJsonValue, statsPatch } = require('../vendored/src/shared/hubDelta');
    assert.equal(sameJsonValue({ a: 1, b: undefined, c: [1, 2] }, { c: [1, 2], a: 1 }), true);
    assert.equal(sameJsonValue({ a: 1, b: NaN }, { a: 1, b: null }), true);
    assert.equal(sameJsonValue({ a: 1 }, { a: 2 }), false);
    assert.equal(statsPatch(
      { periods: { today: { sessions: { 'codex:x': { a: 1, b: 2 } } } } },
      { periods: { today: { sessions: { 'codex:x': { b: 2, a: 1, c: undefined } } } } }
    ).length, 0);

    const trailingTitleRaw = `${'a'.repeat(159)}   tail`;
    const normIng = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'owner-mac',
        updatedAt: new Date().toISOString(),
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 500,
            costUsd: 0.1,
            models: { 'gemini-4-carbon': 500 },
            modelCosts: { 'gemini-4-carbon': 0.1 },
            sessions: {
              'codex:trimtest': {
                client: 'codex',
                sessionId: 'trimtest',
                title: trailingTitleRaw,
                totalTokens: 500,
                costUsd: 0.1
              }
            }
          },
          month: { totalTokens: 500, costUsd: 0.1, models: { 'gemini-4-carbon': 500 }, modelCosts: { 'gemini-4-carbon': 0.1 } },
          allTime: { totalTokens: 500, costUsd: 0.1, models: { 'gemini-4-carbon': 500 }, modelCosts: { 'gemini-4-carbon': 0.1 } }
        }
      })
    });
    assert.equal(normIng.status, 200);
    const { normalizePeriod } = require('../vendored/src/shared/usage');
    const normP = normalizePeriod({ sessions: { 'codex:trimtest': { client: 'codex', sessionId: 'trimtest', title: trailingTitleRaw, totalTokens: 500 } } });
    assert.equal(normP.sessions['codex:trimtest'].title, 'a'.repeat(159), 'normalizeSessionTitle trims trailing whitespace after truncation');
    const ownerPredicted = h.ownerHub.getSerializedBytes();
    h.ownerHub.flushNow();
    const ownerDisk = fs.statSync(path.join(path.dirname(h.portal.config.ownerDataFile), 'devices.json')).size;
    assert.equal(ownerPredicted, ownerDisk, 'Owner Hub serializedBytesOf matches devices.json byte-for-byte after v0.117.0 normalization');
  } finally {
    await h.teardown();
  }
});

// =========================================================================
test('Suite 19: v2.47 2026 & Dec 2026 awards gala rollover-proof engine, drawer chip & copy output', async () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  function createGalaHarness(initialSnapshot) {
    const byId = new Map();
    const listenersByTarget = new Map();
    let copiedText = '';
    const store = new Map();

    class MockClassList {
      constructor(el) { this.el = el; this._set = new Set(); }
      _syncFromString(cls) {
        this._set.clear();
        for (const tok of String(cls || '').split(/\s+/)) {
          if (tok) this._set.add(tok);
        }
      }
      _syncToEl() { this.el._className = Array.from(this._set).join(' '); }
      add(...cls) { for (const c of cls) if (c) this._set.add(c); this._syncToEl(); }
      remove(...cls) { for (const c of cls) this._set.delete(c); this._syncToEl(); }
      toggle(c, force) {
        const next = force === undefined ? !this._set.has(c) : Boolean(force);
        if (next) this._set.add(c); else this._set.delete(c);
        this._syncToEl();
        return next;
      }
      contains(c) { return this._set.has(c); }
    }

    function matchesSelector(el, sel) {
      if (!el || !sel) return false;
      if (sel.startsWith('#')) return el.id === sel.slice(1);
      const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
      if (attrMatch) return el.getAttribute(attrMatch[1]) === attrMatch[2];
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
      return false;
    }

    class MockElement {
      constructor(tag, id = '') {
        this.tagName = String(tag || 'div').toUpperCase();
        this.id = id;
        this._className = '';
        this.classList = new MockClassList(this);
        this.children = [];
        this.childNodes = this.children;
        this.parentNode = null;
        this.dataset = {};
        this.attributes = new Map();
        this.style = {};
        this.textContent = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.title = '';
        this.type = '';
        this.hidden = false;
        this.scrolled = false;
        if (id) byId.set(id, this);
      }
      get className() { return this._className; }
      set className(v) {
        this._className = String(v || '');
        this.classList._syncFromString(this._className);
      }
      get firstChild() { return this.children[0] || null; }
      get firstElementChild() { return this.children[0] || null; }
      appendChild(child) {
        if (child && typeof child === 'object') {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = this;
          this.children.push(child);
        } else if (child !== null && child !== undefined) {
          const txt = new MockElement('#text');
          txt.textContent = String(child);
          txt.parentNode = this;
          this.children.push(txt);
        }
        return child;
      }
      append(...nodes) { for (const n of nodes) this.appendChild(n); }
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      insertBefore(node, ref) {
        if (node.parentNode) node.parentNode.removeChild(node);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) {
          node.parentNode = this;
          this.children.splice(idx, 0, node);
        } else {
          this.appendChild(node);
        }
        return node;
      }
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => typeof c.contains === 'function' && c.contains(target));
      }
      setAttribute(k, v) {
        const s = String(v);
        this.attributes.set(k, s);
        if (k === 'id') { this.id = s; byId.set(s, this); }
        if (k === 'class') this.className = s;
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = s;
        }
      }
      getAttribute(k) {
        if (this.attributes.has(k)) return this.attributes.get(k);
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (this.dataset[camel] !== undefined) return this.dataset[camel];
        }
        return null;
      }
      removeAttribute(k) { this.attributes.delete(k); }
      addEventListener(type, fn) {
        let map = listenersByTarget.get(this);
        if (!map) { map = new Map(); listenersByTarget.set(this, map); }
        let list = map.get(type);
        if (!list) { list = []; map.set(type, list); }
        list.push(fn);
      }
      async dispatch(type, ev = {}) {
        const map = listenersByTarget.get(this);
        const list = map ? (map.get(type) || []) : [];
        const eventObj = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of list) await fn(eventObj);
      }
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (matchesSelector(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      scrollIntoView() { this.scrolled = true; }
      focus() {}
      click() { return this.dispatch('click'); }
    }

    function collectText(el) {
      let s = el.textContent || '';
      for (const c of el.children) s += ' ' + collectText(c);
      return s;
    }

    const docEl = new MockElement('html');
    const bodyEl = new MockElement('body');
    const ids = [
      'liveDot', 'liveLabel', 'kpiTotalTokens', 'kpiTotalCost', 'kpiMembers',
      'calendarNote', 'snapshotMeta', 'leaderboardList', 'siteModelsCard',
      'quotaCarnivalSection', 'quotaCarnivalCard', 'quotaIntelSection', 'quotaIntelCard',
      'quotaIntelToggleBtn', 'yearEndGalaSection', 'yearEndGalaBanner', 'openAwardsBtn',
      'awardsModal', 'galaKpiStrip', 'galaTabHeadline', 'galaTabRoster',
      'galaPanelHeadline', 'galaPanelRoster', 'copyGalaTextBtn', 'downloadGalaPosterBtn',
      'galaActionMsg', 'themeToggleBtn', 'openRegisterBtn', 'registerForm', 'regFullSync',
      'regNoticeBox', 'regError', 'regNickname', 'regInviteCode', 'registerSuccess',
      'issuedKeyText', 'copyIssuedKeyBtn', 'regAvatarInput', 'regUploadAvatarBtn',
      'regAvatarPreview', 'regAvatarStatus', 'guideServerOrigin', 'homeSiteLink',
      'openMeBtn', 'meModal', 'meAuthForm', 'meKeyInput', 'meAuthError', 'mePanel',
      'meProfileForm', 'meNicknameInput', 'meColorPalette', 'meShowCheck',
      'meFullSyncCheck', 'meUpgradeWarning', 'meSaveError', 'meSaveOk',
      'meAvatarPreview', 'meAvatarInput', 'meUploadAvatarBtn', 'meDeleteAvatarBtn',
      'meAvatarMsg', 'meRotateKeyBtn', 'meRotatedKeyBox', 'meRotatedKeyText',
      'meCopyRotatedKeyBtn', 'openAdminBtn', 'adminModal', 'adminLoginForm',
      'adminPasswordInput', 'adminLoginError', 'adminLogoutBtn', 'adminPanel',
      'createInviteForm', 'invCustomCodeInput', 'invNoteInput', 'invMaxUsesInput',
      'invUnlimitedCheck', 'invCreateError', 'newInviteBox', 'newInviteText',
      'copyNewInviteBtn', 'invitesList', 'adminUsersList', 'adminOwnerForm',
      'ownerNicknameInput', 'ownerColorPalette', 'ownerShowCheck', 'ownerSaveMsg',
      'ownerAvatarInput', 'ownerUploadAvatarBtn', 'ownerDeleteAvatarBtn',
      'ownerAvatarMsg', 'adminMetricsBox'
    ];
    for (const id of ids) {
      const e = new MockElement('div', id);
      if (['yearEndGalaSection', 'openAwardsBtn', 'awardsModal', 'galaPanelRoster', 'galaActionMsg'].includes(id)) {
        e.classList.add('is-hidden');
      }
      bodyEl.appendChild(e);
    }

    // Add interactive tab/close elements queried at startup
    const galaTabHeadline = byId.get('galaTabHeadline');
    galaTabHeadline.setAttribute('data-gala-tab', 'headline');
    const galaTabRoster = byId.get('galaTabRoster');
    galaTabRoster.setAttribute('data-gala-tab', 'roster');
    const closeAwardsBtn = new MockElement('button');
    closeAwardsBtn.setAttribute('data-close', 'awardsModal');
    byId.get('awardsModal').appendChild(closeAwardsBtn);

    const mockDocument = {
      documentElement: docEl,
      body: bodyEl,
      activeElement: null,
      hidden: false,
      createElement: (tag) => new MockElement(tag),
      createElementNS: (_ns, tag) => new MockElement(tag),
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
      querySelector: (sel) => bodyEl.querySelector(sel),
      addEventListener: (type, fn) => docEl.addEventListener(type, fn),
      execCommand: () => false
    };

    const mockLocalStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); }
    };

    class MockEventSource {
      constructor() { this.readyState = 1; }
      addEventListener() {}
      close() {}
    }

    let currentSnap = initialSnapshot;
    const context = {
      document: mockDocument,
      window: {
        location: { origin: 'https://token.example.com', hostname: 'token.example.com', protocol: 'https:', host: 'token.example.com' },
        addEventListener() {},
        removeEventListener() {},
        setInterval: () => 0,
        clearInterval() {},
        setTimeout: () => 0,
        clearTimeout() {},
        localStorage: mockLocalStorage
      },
      navigator: {
        clipboard: { writeText: async (txt) => { copiedText = txt; } }
      },
      localStorage: mockLocalStorage,
      EventSource: MockEventSource,
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
      fetch: async (url) => {
        if (String(url).includes('/portal/api/leaderboard')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => '' },
            text: async () => JSON.stringify(currentSnap),
            json: async () => currentSnap
          };
        }
        return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
      },
      setInterval: () => 0,
      clearInterval() {},
      setTimeout: () => 0,
      clearTimeout() {},
      Date, Math, BigInt, Number, String, Array, Object, Map, Set, JSON, Boolean, RegExp, Error, Promise
    };

    vm.runInNewContext(appJs, context);

    return {
      byId,
      store,
      collectText,
      getCopiedText: () => copiedText,
      setSnapshot: (s) => { currentSnap = s; },
      flush: () => new Promise((resolve) => setImmediate(resolve)),
      pressEscape: () => docEl.dispatch('keydown', { key: 'Escape' })
    };
  }

  function makeMember({ id, nickname, deviceCount = 1, monthly24, monthTokens, monthCost, allTokens, allCost, daily30 = [] }) {
    return {
      id,
      nickname,
      avatarColor: '#FF4D9D',
      avatarUrl: '',
      online: true,
      deviceCount,
      historyState: 'ok',
      periods: {
        today: { totalTokens: '1000', costMicroUsd: '1000', models: [] },
        week: { totalTokens: '2000', costMicroUsd: '2000', models: [] },
        month: { totalTokens: monthTokens, costMicroUsd: monthCost, models: [{ name: 'opus-6.3', totalTokens: monthTokens, costMicroUsd: monthCost }] },
        allTime: { totalTokens: allTokens, costMicroUsd: allCost, models: [{ name: 'opus-6.3', totalTokens: allTokens, costMicroUsd: allCost }] }
      },
      daily30,
      weekly32: [],
      monthly24
    };
  }

  // 1) Empty leaderboard keeps gala banner and open button hidden
  const emptyHarness = createGalaHarness({
    snapshotAt: '2026-12-31T10:00:00Z',
    calendarLabel: '北京时间',
    shanghaiToday: '2026-12-31',
    shanghaiMonth: '2026-12',
    ownerStatus: 'ok',
    summary: {
      onlineMembers: 0,
      memberCount: 0,
      periods: {
        today: { totalTokens: '0', costMicroUsd: '0', models: [] },
        week: { totalTokens: '0', costMicroUsd: '0', models: [] },
        month: { totalTokens: '0', costMicroUsd: '0', models: [] },
        allTime: { totalTokens: '0', costMicroUsd: '0', models: [] }
      }
    },
    members: []
  });
  await emptyHarness.flush();
  await emptyHarness.flush();
  assert.equal(emptyHarness.byId.get('yearEndGalaSection').classList.contains('is-hidden'), true, 'Empty board hides gala banner');
  assert.equal(emptyHarness.byId.get('openAwardsBtn').classList.contains('is-hidden'), true, 'Empty board hides open awards button');

  // 2) Live 2026-12-31 mode with curated IDs + 1 unknown member
  const members2026 = [
    makeMember({
      id: 'u_58ba9a979e7d08567e67',
      nickname: 'hhh',
      monthly24: [
        { month: '2026-11', totalTokens: '5000000000', costMicroUsd: '2500000000', models: [{ name: 'gpt-6.2-sol', totalTokens: '5000000000', costMicroUsd: '2500000000' }] },
        { month: '2026-12', totalTokens: '15000000000', costMicroUsd: '8000000000', models: [{ name: 'gpt-6.2-sol', totalTokens: '15000000000', costMicroUsd: '8000000000' }] }
      ],
      monthTokens: '16000000000', // live > monthly24 bucket on 2026-12-31
      monthCost: '8500000000',
      allTokens: '52000000000',
      allCost: '28000000000'
    }),
    makeMember({
      id: 'owner',
      nickname: 'nosleep',
      deviceCount: 5,
      monthly24: [
        { month: '2026-12', totalTokens: '8000000000', costMicroUsd: '16700000000', models: [{ name: 'opus-6.3', totalTokens: '8000000000', costMicroUsd: '16700000000' }] }
      ],
      monthTokens: '8000000000',
      monthCost: '16700000000',
      allTokens: '12000000000',
      allCost: '21000000000'
    }),
    makeMember({
      id: 'u_7f8354d9cc3ce56ecca3',
      nickname: '张哥',
      monthly24: [
        { month: '2026-12', totalTokens: '11000000000', costMicroUsd: '5500000000', models: [{ name: 'codex-1', totalTokens: '11000000000', costMicroUsd: '5500000000' }] }
      ],
      monthTokens: '11000000000',
      monthCost: '5500000000',
      allTokens: '29000000000',
      allCost: '14000000000'
    }),
    makeMember({
      id: 'u_2eb57ee7f21f225c27b2',
      nickname: 'owlish',
      monthly24: [
        { month: '2026-12', totalTokens: '1140000000', costMicroUsd: '334000000', models: [{ name: 'deepseek-v4.1-flash', totalTokens: '1140000000', costMicroUsd: '334000000' }] }
      ],
      monthTokens: '1140000000',
      monthCost: '334000000',
      allTokens: '1140000000',
      allCost: '334000000'
    }),
    makeMember({
      id: 'u_0f94149163544ee448dd',
      nickname: '阿姨洗铁路',
      monthly24: [
        { month: '2026-12', totalTokens: '120000000', costMicroUsd: '70000000', models: [{ name: 'gemini-4-neon', totalTokens: '120000000', costMicroUsd: '70000000' }] }
      ],
      monthTokens: '120000000',
      monthCost: '70000000',
      allTokens: '120000000',
      allCost: '70000000'
    }),
    makeMember({
      id: 'u_237c73421fae1e09e03a',
      nickname: 'Uranus',
      deviceCount: 2,
      monthly24: [
        { month: '2026-12', totalTokens: '324000000', costMicroUsd: '180000000', models: [{ name: 'gemini-4-neon', totalTokens: '324000000', costMicroUsd: '180000000' }] }
      ],
      monthTokens: '324000000',
      monthCost: '180000000',
      allTokens: '324000000',
      allCost: '180000000'
    }),
    makeMember({
      id: 'u_future_2027',
      nickname: 'FutureKid',
      deviceCount: 2,
      monthly24: [
        { month: '2026-12', totalTokens: '250000000', costMicroUsd: '90000000', models: [{ name: 'gpt-6.2-sol', totalTokens: '250000000', costMicroUsd: '90000000' }] }
      ],
      monthTokens: '250000000',
      monthCost: '90000000',
      allTokens: '250000000',
      allCost: '90000000'
    })
  ];

  const liveHarness = createGalaHarness({
    snapshotAt: '2026-12-31T15:00:00Z',
    calendarLabel: '北京时间',
    shanghaiToday: '2026-12-31',
    shanghaiMonth: '2026-12',
    ownerStatus: 'ok',
    summary: {
      onlineMembers: 7,
      memberCount: 7,
      periods: {
        today: { totalTokens: '7000', costMicroUsd: '7000', models: [] },
        week: { totalTokens: '14000', costMicroUsd: '14000', models: [] },
        month: { totalTokens: '36834000000', costMicroUsd: '31374000000', models: [] },
        allTime: { totalTokens: '94834000000', costMicroUsd: '63674000000', models: [] }
      }
    },
    members: members2026
  });
  await liveHarness.flush();
  await liveHarness.flush();

  assert.equal(liveHarness.byId.get('yearEndGalaSection').classList.contains('is-hidden'), false, 'Gala banner visible when members > 0');
  assert.equal(liveHarness.byId.get('openAwardsBtn').classList.contains('is-hidden'), false, 'Open awards button visible');
  const bannerTxt = liveHarness.collectText(liveHarness.byId.get('yearEndGalaBanner'));
  assert.ok(bannerTxt.includes('2026 收官盛典') && bannerTxt.includes('全年 94.83B'), `Live banner stats should show annual total 94.83B, got: ${bannerTxt}`);
  assert.equal(bannerTxt.includes('人全员授勋'), false, 'Banner omits 12-month and member-count tail suffix');

  // Verify inline award title tag next to member name on collapsed card & expand drawer
  const hhhCard = liveHarness.byId.get('leaderboardList').querySelector('[data-member-id="u_58ba9a979e7d08567e67"]');
  assert.ok(hhhCard, 'hhh member card rendered');
  const hhhInlineTag = hhhCard.querySelector('.member-award-tag');
  assert.ok(hhhInlineTag && !hhhInlineTag.classList.contains('is-hidden'), 'Inline award tag visible next to member name');
  assert.ok(liveHarness.collectText(hhhInlineTag).includes('2026 年度 & 12 月双冠霸主'), 'Inline award tag displays member title');
  const hhhRowBtn = hhhCard.querySelector('.member-row-btn');
  assert.ok(hhhRowBtn, 'Member row button rendered');
  await hhhRowBtn.click();
  const trophyChip = hhhCard.querySelector('.drawer-trophy-btn');
  assert.ok(trophyChip, 'Expanded drawer contains trophy chip');
  assert.ok(liveHarness.collectText(trophyChip).includes('2026 年度 & 12 月双冠霸主'), 'Drawer trophy chip shows curated title');
  await trophyChip.click();
  assert.equal(liveHarness.byId.get('awardsModal').classList.contains('is-hidden'), false, 'Awards modal opens from drawer chip');
  assert.equal(liveHarness.byId.get('galaPanelRoster').classList.contains('is-hidden'), false, 'Roster tab active');
  const highlighted = liveHarness.byId.get('galaPanelRoster').querySelector('[data-award-member-id="u_58ba9a979e7d08567e67"]');
  assert.ok(highlighted && highlighted.classList.contains('is-highlighted'), 'Member award card highlighted');

  const rosterTxt = liveHarness.collectText(liveHarness.byId.get('galaPanelRoster'));
  assert.ok(rosterTxt.includes('FutureKid') && rosterTxt.includes('多机协同先锋'), 'Dynamic fallback title assigned for unknown member');

  // Switch to headline tab and verify curated headline awards + copy text
  await liveHarness.byId.get('galaTabHeadline').click();
  const headlineTxt = liveHarness.collectText(liveHarness.byId.get('galaPanelHeadline'));
  assert.ok(headlineTxt.includes('2026 年度总霸主') && headlineTxt.includes('反内卷护肝模范') && headlineTxt.includes('周末 0.0%'), 'Curated headline trophies & baseline weekend stats rendered');
  await liveHarness.byId.get('copyGalaTextBtn').click();
  const copied = liveHarness.getCopiedText();
  assert.ok(copied.includes('TOKEN RANK · 2026 年终') && copied.includes('FutureKid') && copied.includes('阿姨洗铁路'), 'Copy announcement includes all members');

  // Escape closes modal
  await liveHarness.pressEscape();
  assert.equal(liveHarness.byId.get('awardsModal').classList.contains('is-hidden'), true, 'Escape closes awards modal');

  // Collapse banner hides banner but keeps openAwardsBtn visible
  const collapseBtn = liveHarness.byId.get('yearEndGalaBanner').children[1].children[2];
  await collapseBtn.click();
  assert.equal(liveHarness.store.get('token-rank:gala2026:collapsed'), '1', 'Collapsed state persisted');
  assert.equal(liveHarness.byId.get('yearEndGalaSection').classList.contains('is-hidden'), true, 'Banner collapsed');
  assert.equal(liveHarness.byId.get('openAwardsBtn').classList.contains('is-hidden'), false, 'Open button stays visible when banner collapsed');

  // 3) Post-rollover 2027-01-05 mode: periods.month reset to 0, daily30 has NO 2026-12 days, allTime includes 2027 usage
  const members2027 = [
    makeMember({
      id: 'u_58ba9a979e7d08567e67',
      nickname: 'hhh',
      monthly24: [
        { month: '2026-11', totalTokens: '5000000000', costMicroUsd: '2500000000', models: [] },
        { month: '2026-12', totalTokens: '15000000000', costMicroUsd: '8000000000', models: [] },
        { month: '2027-01', totalTokens: '9000000000', costMicroUsd: '4000000000', models: [] }
      ],
      monthTokens: '0',
      monthCost: '0',
      allTokens: '99000000000',
      allCost: '55000000000',
      daily30: [{ date: '2027-01-02', totalTokens: '500000000', costMicroUsd: '200000000' }]
    }),
    makeMember({
      id: 'owner',
      nickname: 'nosleep',
      deviceCount: 5,
      monthly24: [
        { month: '2026-12', totalTokens: '8000000000', costMicroUsd: '16700000000', models: [] }
      ],
      monthTokens: '0',
      monthCost: '0',
      allTokens: '18000000000',
      allCost: '30000000000',
      daily30: []
    }),
    makeMember({
      id: 'u_7f8354d9cc3ce56ecca3',
      nickname: '张哥',
      monthly24: [
        { month: '2026-12', totalTokens: '11000000000', costMicroUsd: '5500000000', models: [] }
      ],
      monthTokens: '0',
      monthCost: '0',
      allTokens: '15000000000',
      allCost: '7000000000',
      daily30: []
    }),
    makeMember({
      id: 'u_0f94149163544ee448dd',
      nickname: '阿姨洗铁路',
      monthly24: [
        { month: '2026-12', totalTokens: '120000000', costMicroUsd: '70000000', models: [] }
      ],
      monthTokens: '0',
      monthCost: '0',
      allTokens: '120000000',
      allCost: '70000000',
      daily30: []
    })
  ];
  const rolloverHarness = createGalaHarness({
    snapshotAt: '2027-01-05T02:00:00Z',
    calendarLabel: '北京时间',
    shanghaiToday: '2027-01-05',
    shanghaiMonth: '2027-01',
    ownerStatus: 'ok',
    summary: {
      onlineMembers: 4,
      memberCount: 4,
      periods: {
        today: { totalTokens: '0', costMicroUsd: '0', models: [] },
        week: { totalTokens: '0', costMicroUsd: '0', models: [] },
        month: { totalTokens: '0', costMicroUsd: '0', models: [] },
        allTime: { totalTokens: '132120000000', costMicroUsd: '92070000000', models: [] }
      }
    },
    members: members2027
  });
  await rolloverHarness.flush();
  await rolloverHarness.flush();

  const rBannerTxt = rolloverHarness.collectText(rolloverHarness.byId.get('yearEndGalaBanner'));
  assert.ok(rBannerTxt.includes('全年 39.12B'), `2026 annual total must exclude 2027-01 usage (expected 39.12B), got: ${rBannerTxt}`);
  assert.equal(rBannerTxt.includes('12月 34.12B'), false, 'Banner omits 12-month tail');

  await rolloverHarness.byId.get('openAwardsBtn').click();
  const rKpiTxt = rolloverHarness.collectText(rolloverHarness.byId.get('galaKpiStrip'));
  assert.ok(rKpiTxt.includes('34.12B'), `2026-12 total in modal KPI strip must NOT reset to 0 after rollover (expected 34.12B), got: ${rKpiTxt}`);
  const rHeadlineTxt = rolloverHarness.collectText(rolloverHarness.byId.get('galaPanelHeadline'));
  assert.ok(rHeadlineTxt.includes('12-27 单日 2.15B'), 'DEC_2026_DAILY_BASELINE preserves 12-27 burst after daily30 rolls past Dec');
  assert.ok(rHeadlineTxt.includes('单日最高 $8,771.43'), 'DEC_2026_DAILY_BASELINE preserves owner max daily cost after daily30 rolls past Dec');
  assert.ok(rHeadlineTxt.includes('阿姨洗铁路 周末 0.0%'), 'DEC_2026_DAILY_BASELINE preserves 0.0% weekend stat after daily30 rolls past Dec');

  // 4) Synthetic fallback mode (< 3 curated IDs)
  const synthHarness = createGalaHarness({
    snapshotAt: '2026-12-31T15:00:00Z',
    calendarLabel: '北京时间',
    shanghaiToday: '2026-12-31',
    shanghaiMonth: '2026-12',
    ownerStatus: 'ok',
    summary: {
      onlineMembers: 2,
      memberCount: 2,
      periods: {
        today: { totalTokens: '0', costMicroUsd: '0', models: [] },
        week: { totalTokens: '0', costMicroUsd: '0', models: [] },
        month: { totalTokens: '3000000000', costMicroUsd: '2000000000', models: [] },
        allTime: { totalTokens: '3000000000', costMicroUsd: '2000000000', models: [] }
      }
    },
    members: [
      makeMember({
        id: 'synth_a',
        nickname: 'Alpha',
        monthly24: [{ month: '2026-12', totalTokens: '2000000000', costMicroUsd: '500000000', models: [] }],
        monthTokens: '2000000000', monthCost: '500000000',
        allTokens: '2000000000', allCost: '500000000',
        daily30: [{ date: '2026-12-20', totalTokens: '900000000', costMicroUsd: '250000000' }]
      }),
      makeMember({
        id: 'synth_b',
        nickname: 'Beta',
        monthly24: [{ month: '2026-12', totalTokens: '1000000000', costMicroUsd: '1500000000', models: [] }],
        monthTokens: '1000000000', monthCost: '1500000000',
        allTokens: '1000000000', allCost: '1500000000',
        daily30: [{ date: '2026-12-21', totalTokens: '300000000', costMicroUsd: '400000000' }]
      })
    ]
  });
  await synthHarness.flush();
  await synthHarness.flush();
  await synthHarness.byId.get('openAwardsBtn').click();
  const sHeadlineTxt = synthHarness.collectText(synthHarness.byId.get('galaPanelHeadline'));
  assert.ok(sHeadlineTxt.includes('年度算力霸主') && sHeadlineTxt.includes('12 月钞能力氪金王') && sHeadlineTxt.includes('单日核爆纪录王'), `Synthetic fallback headline titles missing: ${sHeadlineTxt}`);
});

// =========================================================================
// SUITE 20: v2.49 New Year Raffle Arena (SHA256-MAX-V1 1/N equal odds, admin/public HTTP + SSE, frontend VM)
// =========================================================================
test('Suite 20: v2.49 deterministic 1/N raffle (including owner), admin CSRF/auth, SSE live broadcast & frontend arena VM', async () => {
  const vm = require('node:vm');
  const crypto = require('node:crypto');
  const {
    RAFFLE_ALGO_ID,
    RAFFLE_DOMAIN_PREFIX,
    sanitizeRafflePassphrase,
    classifyMemberDominantVendor,
    computeDeterministicRaffleDraw
  } = require('../src/raffle');
  const { classifyRouteLabel } = require('../src/server');

  assert.equal(classifyRouteLabel('/portal/api/raffle'), 'portal_raffle', 'Closed route label for /portal/api/raffle');
  assert.equal(classifyRouteLabel('/portal/api/admin/raffle/draw'), 'portal_admin', 'Admin raffle routes map to portal_admin');

  // 1) Pure deterministic engine: order-independent 1/N SHA-256 max & vendor classification (supports multi-thousand-char passphrases)
  assert.equal(sanitizeRafflePassphrase('  跨年\t暴富\n888  '), '跨年 暴富 888');
  const longSeed2500 = '跨年长口令2027🎉-'.repeat(250).trim();
  assert.equal(sanitizeRafflePassphrase(longSeed2500), longSeed2500, 'Multi-thousand-char passphrase accepted without truncation');
  assert.throws(() => computeDeterministicRaffleDraw({ members: [] }), { code: 'empty_raffle_pool' });

  const pool15 = [
    { id: 'owner', nickname: 'nosleep', avatarColor: '#FF4D9D', periods: { allTime: { models: [{ name: 'opus-6.3', totalTokens: '900' }] } } },
    ...Array.from({ length: 14 }, (_, idx) => ({
      id: `u_${String(idx + 1).padStart(2, '0')}`,
      nickname: `Player${idx + 1}`,
      avatarColor: '#FFD000',
      periods: {
        allTime: {
          models: [
            idx % 3 === 0
              ? { name: 'gpt-6.2-sol', totalTokens: '1000' }
              : idx % 3 === 1
                ? { name: 'gemini-4-neon', totalTokens: '1000' }
                : { name: 'claude-sonnet-4', totalTokens: '500' }
          ]
        }
      }
    }))
  ];
  assert.equal(classifyMemberDominantVendor(pool15[0]), 'anthropic');
  assert.equal(classifyMemberDominantVendor(pool15[1]), 'openai');
  assert.equal(classifyMemberDominantVendor(pool15[2]), 'google');
  assert.equal(
    classifyMemberDominantVendor({
      periods: {
        allTime: {
          models: [
            { name: 'deepseek-v4.1-flash', totalTokens: '660' },
            { name: 'gpt-6.3-astra', totalTokens: '290' }
          ]
        }
      }
    }),
    'other',
    'Majority DeepSeek user with minority GPT must classify as other, not openai'
  );

  const dForward = computeDeterministicRaffleDraw({
    members: pool15,
    passphrase: '跨年暴富888',
    round: 1,
    nowIso: '2026-12-31T16:00:00.000Z'
  });
  const dReversed = computeDeterministicRaffleDraw({
    members: [...pool15].reverse(),
    passphrase: '  跨年暴富888 ',
    round: 1,
    nowIso: '2026-12-31T16:00:00.000Z'
  });
  assert.deepEqual(dForward, dReversed, 'Draw outcome is 100% invariant to input member array order');
  assert.equal(dForward.poolSize, 15, 'All 15 members including owner participate equally');
  assert.equal(dForward.algorithm, RAFFLE_ALGO_ID);
  assert.equal(dForward.seedMode, 'passphrase');
  assert.equal(dForward.seedPublic, '跨年暴富888');
  assert.ok(dForward.rankings.some((r) => r.id === 'owner'), 'Owner is included in 1/15 rankings');

  // Independently verify SHA-256 max ranking
  const manualRanked = pool15.map((m) => ({
    id: m.id,
    hash: crypto.createHash('sha256').update(`${RAFFLE_DOMAIN_PREFIX}|跨年暴富888|${m.id}`, 'utf8').digest('hex')
  })).sort((a, b) => (a.hash < b.hash ? 1 : -1));
  assert.equal(dForward.winner.id, manualRanked[0].id);
  assert.equal(dForward.winner.scorePrefix, manualRanked[0].hash.slice(0, 8));
  assert.equal(dForward.runnerUp.id, manualRanked[1].id);

  // 2) Full HTTP + Admin Auth/CSRF + SQLite persistence + Live SSE broadcast
  const h = await setupHarness({ bootstrapOwnerVisible: true });
  let sseReq = null;
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 3 });
    for (const nick of ['AlphaGPT', 'BetaGemini']) {
      const reg = (await httpReq({
        port: h.port, method: 'POST', path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: nick, inviteCode: inv.code, enableFullSync: false })
      })).json;
      await httpReq({
        port: h.port, method: 'POST', path: '/api/ingest',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${reg.key}` },
        body: JSON.stringify({
          deviceId: `dev-${nick}`,
          today: { totalTokens: 1000, costUsd: 0.1, models: { [nick === 'AlphaGPT' ? 'gpt-5' : 'gemini-2.5-pro']: 1000 } },
          month: { totalTokens: 1000, costUsd: 0.1, models: { [nick === 'AlphaGPT' ? 'gpt-5' : 'gemini-2.5-pro']: 1000 } },
          allTime: { totalTokens: 1000, costUsd: 0.1, models: { [nick === 'AlphaGPT' ? 'gpt-5' : 'gemini-2.5-pro']: 1000 } }
        })
      });
    }
    h.portal.snapshotEngine.bumpVisibilityRevision('test_raffle_seed');
    await h.portal.snapshotEngine.getLatestSnapshot();

    const idleRes = await httpReq({ port: h.port, path: '/portal/api/raffle' });
    assert.equal(idleRes.status, 200);
    assert.deepEqual(idleRes.json, { ok: true, status: 'idle', round: 0, draw: null });

    // Unauthenticated & missing-CSRF rejections
    assert.equal((await httpReq({ port: h.port, method: 'POST', path: '/portal/api/admin/raffle/draw', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/admin/raffle/draw',
      headers: { cookie: admin.cookie, 'content-type': 'application/json' },
      body: '{}'
    })).status, 403);

    // Attach public SSE listener for `event: raffle`
    const raffleFrames = [];
    await new Promise((resolve, reject) => {
      let buf = '';
      sseReq = http.get({ hostname: '127.0.0.1', port: h.port, path: '/portal/api/leaderboard/stream' }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const blocks = buf.split('\n\n');
          buf = blocks.pop() || '';
          for (const b of blocks) {
            if (b.includes(': connected')) resolve();
            if (b.startsWith('event: raffle\n')) {
              const dataLine = b.split('\n').find((l) => l.startsWith('data: '));
              if (dataLine) raffleFrames.push(JSON.parse(dataLine.slice(6)));
            }
          }
        });
      });
      sseReq.on('error', reject);
    });

    // Official draw round 1 with group-chat passphrase
    const drawRes1 = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/admin/raffle/draw',
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase: '新年欧皇666' })
    });
    assert.equal(drawRes1.status, 200);
    assert.equal(drawRes1.json.status, 'drawn');
    assert.equal(drawRes1.json.round, 1);
    assert.equal(drawRes1.json.draw.poolSize, 3, 'Owner + 2 tenants all in pool');
    assert.equal(drawRes1.json.draw.seedMode, 'passphrase');
    assert.equal(drawRes1.json.draw.seedPublic, '新年欧皇666');

    // Mark prize choice -> gemini_pro
    const patchRes = await httpReq({
      port: h.port, method: 'PATCH', path: '/portal/api/admin/raffle',
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ prizeChoice: 'gemini_pro' })
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.draw.prizeChoice, 'gemini_pro');

    const pubDrawn = await httpReq({ port: h.port, path: '/portal/api/raffle' });
    assert.equal(pubDrawn.json.status, 'drawn');
    assert.equal(pubDrawn.json.draw.prizeChoice, 'gemini_pro');

    // Reset to idle and draw round 2 with empty passphrase -> cryptographic random seed
    const resetRes = await httpReq({
      port: h.port, method: 'DELETE', path: '/portal/api/admin/raffle',
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf }
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.status, 'idle');
    assert.equal(resetRes.json.round, 1, 'Monotonic round counter preserved across reset');

    const drawRes2 = await httpReq({
      port: h.port, method: 'POST', path: '/portal/api/admin/raffle/draw',
      headers: { origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase: '' })
    });
    assert.equal(drawRes2.status, 200);
    assert.equal(drawRes2.json.round, 2);
    assert.equal(drawRes2.json.draw.seedMode, 'random');
    assert.ok(drawRes2.json.draw.seedPublic.startsWith('RND-'));

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(raffleFrames.length >= 4, `Expected >=4 live SSE raffle frames, got ${raffleFrames.length}`);
    assert.equal(raffleFrames[0].draw.seedPublic, '新年欧皇666');
    assert.equal(raffleFrames[1].draw.prizeChoice, 'gemini_pro');
    assert.equal(raffleFrames[2].status, 'idle');
    assert.equal(raffleFrames[3].round, 2);
  } finally {
    if (sseReq) { try { sseReq.destroy(); } catch (_) {} }
    await h.teardown();
  }

  // 3) Frontend Raffle Arena VM test (reduced-motion instant reveal, simulation mode & live SSE official draw)
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const byId = new Map();
  const listenersByTarget = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...c) => c.forEach((x) => x && set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (c, f) => {
        if (f === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (f) set.add(c); else set.delete(c);
        return Boolean(f);
      },
      contains: (c) => set.has(c)
    };
  };
  class El {
    constructor(tag, id = '') {
      this.tagName = String(tag).toUpperCase();
      this._id = '';
      this.classList = makeClassList();
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.children = [];
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      if (id) this.id = id;
    }
    get id() { return this._id; }
    set id(v) {
      this._id = String(v || '');
      if (this._id) byId.set(this._id, this);
    }
    set className(v) {
      this.classList = makeClassList();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    }
    appendChild(c) { if (c) this.children.push(c); return c; }
    append(...n) { n.forEach((x) => { if (x && typeof x === 'object') this.appendChild(x); }); }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); }
    get firstChild() { return this.children[0] || null; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'id') { this.id = String(v); byId.set(this.id, this); } }
    getAttribute(k) { return this.attributes.get(k) || null; }
    removeAttribute(k) { this.attributes.delete(k); }
    addEventListener(t, fn) {
      if (!listenersByTarget.has(this)) listenersByTarget.set(this, new Map());
      const m = listenersByTarget.get(this);
      if (!m.has(t)) m.set(t, []);
      m.get(t).push(fn);
    }
    async dispatch(t, ev = {}) {
      const list = listenersByTarget.get(this)?.get(t) || [];
      for (const fn of list) await fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev });
    }
    click() { return this.dispatch('click'); }
    querySelectorAll() { return []; }
    querySelector() { return null; }
  }
  const collectTxt = (n) => (n.textContent || '') + ' ' + n.children.map(collectTxt).join(' ');
  const docEl = new El('html');
  const bodyEl = new El('body');
  for (const id of [
    'liveDot', 'liveLabel', 'kpiTotalTokens', 'kpiTotalCost', 'kpiMembers', 'calendarNote',
    'snapshotMeta', 'leaderboardList', 'siteModelsCard', 'quotaCarnivalSection', 'quotaCarnivalCard',
    'quotaIntelSection', 'quotaIntelCard', 'quotaIntelToggleBtn', 'yearEndGalaSection', 'yearEndGalaBanner',
    'openAwardsBtn', 'awardsModal', 'galaKpiStrip', 'galaTabHeadline', 'galaTabRoster', 'galaPanelHeadline',
    'galaPanelRoster', 'copyGalaTextBtn', 'downloadGalaPosterBtn', 'galaActionMsg', 'raffleSection',
    'raffleBanner', 'openRaffleBtn', 'raffleModal', 'raffleModeBadge', 'raffleVsStage', 'raffleSpriteGpt',
    'raffleSpotlightGemini', 'raffleSpriteGemini', 'raffleSpotlight', 'raffleSpotlightHead', 'raffleSpotlightBody', 'raffleFighterGrid',
    'raffleSimBar', 'raffleSimPassphraseInput', 'raffleControlBar', 'raffleResultCard', 'raffleActionMsg', 'themeToggleBtn', 'openRegisterBtn',
    'registerForm', 'regFullSync', 'regNoticeBox', 'regError', 'regNickname', 'regInviteCode',
    'registerSuccess', 'issuedKeyText', 'copyIssuedKeyBtn', 'regAvatarInput', 'regUploadAvatarBtn',
    'regAvatarPreview', 'regAvatarStatus', 'guideServerOrigin', 'homeSiteLink', 'openMeBtn', 'meModal',
    'meAuthForm', 'meKeyInput', 'meAuthError', 'mePanel', 'meProfileForm', 'meNicknameInput',
    'meColorPalette', 'meShowCheck', 'meFullSyncCheck', 'meUpgradeWarning', 'meSaveError', 'meSaveOk',
    'meAvatarPreview', 'meAvatarInput', 'meUploadAvatarBtn', 'meDeleteAvatarBtn', 'meAvatarMsg',
    'meRotateKeyBtn', 'meRotatedKeyBox', 'meRotatedKeyText', 'meCopyRotatedKeyBtn', 'openAdminBtn',
    'adminModal', 'adminLoginForm', 'adminPasswordInput', 'adminLoginError', 'adminLogoutBtn', 'adminPanel',
    'createInviteForm', 'invCustomCodeInput', 'invNoteInput', 'invMaxUsesInput', 'invUnlimitedCheck',
    'invCreateError', 'newInviteBox', 'newInviteText', 'copyNewInviteBtn', 'invitesList', 'adminUsersList',
    'adminOwnerForm', 'ownerNicknameInput', 'ownerColorPalette', 'ownerShowCheck', 'ownerSaveMsg',
    'ownerAvatarInput', 'ownerUploadAvatarBtn', 'ownerDeleteAvatarBtn', 'ownerAvatarMsg', 'adminMetricsBox',
    'adminTabRaffle', 'adminRaffleStatusBox', 'adminRaffleForm', 'adminRafflePassphraseInput',
    'adminRaffleDrawBtn', 'adminRaffleManageRow', 'adminRafflePickGptBtn', 'adminRafflePickGeminiBtn',
    'adminRaffleClearPrizeBtn', 'adminRaffleResetBtn', 'adminRaffleMsg'
  ]) {
    const e = new El('div', id);
    if (['raffleSection', 'openRaffleBtn', 'raffleModal', 'raffleResultCard'].includes(id)) e.classList.add('is-hidden');
    bodyEl.appendChild(e);
  }

  let sseListeners = {};
  let copied = '';
  const snapVm = {
    snapshotAt: '2026-12-31T15:00:00Z',
    calendarLabel: '北京时间',
    shanghaiToday: '2026-12-31',
    shanghaiMonth: '2026-12',
    ownerStatus: 'ok',
    summary: { onlineMembers: 2, memberCount: 2, periods: { today: { totalTokens: '0', costMicroUsd: '0', models: [] }, week: { totalTokens: '0', costMicroUsd: '0', models: [] }, month: { totalTokens: '0', costMicroUsd: '0', models: [] }, allTime: { totalTokens: '2000', costMicroUsd: '2000', models: [] } } },
    members: [
      { id: 'owner', nickname: 'nosleep', avatarColor: '#FF4D9D', avatarUrl: '', online: true, deviceCount: 1, historyState: 'ok', periods: { today: { totalTokens: '0', costMicroUsd: '0', models: [] }, week: { totalTokens: '0', costMicroUsd: '0', models: [] }, month: { totalTokens: '1000', costMicroUsd: '1000', models: [] }, allTime: { totalTokens: '1000', costMicroUsd: '1000', models: [{ name: 'opus-6.3', totalTokens: '1000' }] } }, daily30: [], weekly32: [], monthly24: [] },
      { id: 'u_7f8354d9cc3ce56ecca3', nickname: '张哥', avatarColor: '#FFD000', avatarUrl: '', online: true, deviceCount: 1, historyState: 'ok', periods: { today: { totalTokens: '0', costMicroUsd: '0', models: [] }, week: { totalTokens: '0', costMicroUsd: '0', models: [] }, month: { totalTokens: '1000', costMicroUsd: '1000', models: [] }, allTime: { totalTokens: '1000', costMicroUsd: '1000', models: [{ name: 'codex-1', totalTokens: '1000' }] } }, daily30: [], weekly32: [], monthly24: [] }
    ]
  };
  vm.runInNewContext(appJs, {
    document: {
      documentElement: docEl, body: bodyEl, activeElement: null, hidden: false,
      createElement: (t) => new El(t), createElementNS: (_ns, t) => new El(t),
      getElementById: (id) => byId.get(id) || null, querySelectorAll: () => [], querySelector: () => null,
      addEventListener: (t, fn) => docEl.addEventListener(t, fn), execCommand: () => false
    },
    window: {
      location: { origin: 'https://token.example.com', hostname: 'token.example.com', protocol: 'https:', host: 'token.example.com' },
      matchMedia: () => ({ matches: true }), // reduced motion -> instant reveal
      addEventListener() {}, removeEventListener() {}, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {}
    },
    navigator: { clipboard: { writeText: async (t) => { copied = t; } } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    EventSource: class { constructor() { this.readyState = 1; } addEventListener(t, fn) { sseListeners[t] = fn; } close() {} },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
    fetch: async (url) => {
      if (String(url).includes('/portal/api/leaderboard')) {
        return { ok: true, status: 200, headers: { get: () => '' }, text: async () => JSON.stringify(snapVm), json: async () => snapVm };
      }
      if (String(url).includes('/portal/api/raffle')) {
        return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ ok: true, status: 'idle', round: 0, draw: null }) };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    },
    setInterval: () => 0, clearInterval() {}, setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {},
    Date, Math, BigInt, Number, String, Array, Object, Map, Set, JSON, Boolean, RegExp, Error, Promise
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(byId.get('raffleSection').classList.contains('is-hidden'), false, 'Raffle banner visible');
  assert.ok(collectTxt(byId.get('raffleBanner')).includes('全员 2 人 · 每人 1/2 等概率拼手气'), 'Idle banner displays 1/N equal odds');

  // Open simulation arena & run blank-passphrase true-random simulation draw
  await byId.get('openRaffleBtn').click();
  assert.equal(byId.get('raffleModal').classList.contains('is-hidden'), false, 'Raffle modal opened');
  const simBtn = byId.get('raffleControlBar').children[0];
  await simBtn.click();
  assert.ok(collectTxt(byId.get('raffleResultCard')).includes('模拟演练 · 非正式开奖'), 'Simulation draw clearly labeled');

  // Run long multi-thousand-char passphrase simulation and assert 100% bit-for-bit parity with backend computeDeterministicRaffleDraw
  const simPhrase = '跨年大奖2027🎉-' + '群友刷屏长口令测试ABC'.repeat(160);
  const expectedSim = computeDeterministicRaffleDraw({
    members: snapVm.members,
    passphrase: simPhrase,
    round: 1,
    nowIso: '2026-12-31T16:00:00.000Z'
  });
  byId.get('raffleSimPassphraseInput').value = `  ${simPhrase}  `;
  await byId.get('raffleControlBar').children[0].click();
  const simResultTxt = collectTxt(byId.get('raffleResultCard'));
  assert.ok(simResultTxt.includes('模拟演练 · 非正式开奖'), 'Passphrase simulation keeps simulation badge');
  assert.ok(simResultTxt.includes(expectedSim.winner.nickname), `Passphrase simulation winner matches backend (${expectedSim.winner.nickname})`);
  assert.ok(simResultTxt.includes(expectedSim.winner.scorePrefix), `Passphrase simulation SHA-256 prefix matches backend (${expectedSim.winner.scorePrefix})`);
  assert.ok(simResultTxt.includes(expectedSim.runnerUp.scorePrefix), `Passphrase simulation runner-up SHA-256 prefix matches backend (${expectedSim.runnerUp.scorePrefix})`);

  // Push live official SSE draw -> auto-switches to official podium & updates banner
  const liveDraw = computeDeterministicRaffleDraw({
    members: snapVm.members,
    passphrase: '跨年大奖',
    round: 1,
    nowIso: '2026-12-31T16:00:00.000Z'
  });
  sseListeners.raffle({ data: JSON.stringify({ ok: true, status: 'drawn', round: 1, draw: liveDraw }) });
  assert.ok(collectTxt(byId.get('raffleBanner')).includes(`恭喜 ${liveDraw.winner.nickname} 斩获跨年大奖`), 'Banner switches to winner announcement on live SSE draw');
  assert.ok(collectTxt(byId.get('raffleResultCard')).includes('跨年大奖'), 'Official proof contains public passphrase seed');
  await byId.get('copyRaffleTextBtn').click();
  assert.ok(copied.includes('跨年算力欧皇喜报') && copied.includes(liveDraw.winner.nickname) && copied.includes('跨年大奖'), 'Copied raffle announcement contains winner and seed');
});

// =========================================================================
// SUITE 21: v2.54 GET /api/v1/usage/summary — exact per-model token components,
// unaliased owner models, cold full tenant cache, ETag/304, gzip, rate limit & closed logs
// =========================================================================
test('Suite 21: v2.54 GET /api/v1/usage/summary per-model components, unaliased models, cold cache & HTTP contract', async () => {
  const { parseGraphResult } = require('../vendored/src/shared/history');
  const h = await setupHarness();
  try {
    const admin = await h.adminLogin();
    const inv = await h.createInvite(admin, { maxUses: 10 });
    const cal = getShanghaiCalendarKeys(Date.now());
    const yKey = addDaysToDateKey(cal.todayKey, -1);
    const twoDaysAgoKey = addDaysToDateKey(cal.todayKey, -2);
    const oldOutOfRangeKey = addDaysToDateKey(cal.todayKey, -35);
    const nowIso = new Date().toISOString();

    const registerUser = async (nickname, enableFullSync) => {
      const reg = await httpReq({
        port: h.port,
        method: 'POST',
        path: '/portal/api/register',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname, inviteCode: inv.code, enableFullSync })
      });
      assert.equal(reg.status, 201, `register ${nickname}`);
      return reg.json;
    };

    // 1. Register AndrewLu (full), KelvinFree (full), 阿姨洗铁路 (minimal), HiddenGuy (hidden), Legacy0108 (legacy minimal)
    const andrew = await registerUser('AndrewLu', true);
    const kelvin = await registerUser('KelvinFree', true);
    const auntie = await registerUser('阿姨洗铁路', false);
    const hidden = await registerUser('HiddenGuy', false);
    const legacy = await registerUser('Legacy0108', false);

    // Hide HiddenGuy from leaderboard
    const hideRes = await httpReq({
      port: h.port,
      method: 'PATCH',
      path: `/portal/api/admin/users/${hidden.userId}`,
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      body: JSON.stringify({ showOnLeaderboard: false })
    });
    assert.equal(hideRes.status, 200);

    // Verify disjoint reasoning folding from vendored history helper for antigravity/codex
    const disjointBuilt = parseGraphResult({
      contributions: [{
        date: twoDaysAgoKey,
        clients: [
          {
            client: 'antigravity',
            modelId: 'gemini-4-carbon',
            tokens: { input: 1000, output: 200, reasoning: 300, cacheRead: 500, cacheWrite: 0 },
            cost: 0.5,
            tokenComponentsAvailable: true
          },
          {
            client: 'codex',
            modelId: 'gpt-6.3-astra',
            tokens: { input: 800, output: 150, reasoning: 250, cacheRead: 400, cacheWrite: 100 },
            cost: 0.4,
            tokenComponentsAvailable: true
          }
        ]
      }]
    });
    const builtDayRow = disjointBuilt.contributions.find((d) => d.date === twoDaysAgoKey);
    assert.ok(builtDayRow, 'vendored parseGraphResult produced twoDaysAgoKey');
    // antigravity gemini-4-carbon: input=1000, output=200+300=500, cacheRead=500, total=2000
    assert.equal(builtDayRow.perModel['gemini-4-carbon'].outputTokens, 500);
    // codex gpt-6.3-astra: input=800, output=150+250=400, cacheRead=400, cacheWrite=100, total=1700
    assert.equal(builtDayRow.perModel['gpt-6.3-astra'].outputTokens, 400);

    // AndrewLu (full): live periods.today AHEAD of history.daily[today], plus disjoint reasoning day in history
    const andrewIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${andrew.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'andrew-win',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 10000,
            costUsd: 1.5,
            capabilities: { tokenComponents: true },
            models: { 'claude-opus-5-5': 6000, 'deepseek-v4': 4000 },
            modelCosts: { 'claude-opus-5-5': 1.0, 'deepseek-v4': 0.5 },
            modelOutputs: { 'claude-opus-5-5': 1000, 'deepseek-v4': 500 },
            modelCacheReads: { 'claude-opus-5-5': 2000, 'deepseek-v4': 1000 },
            modelCacheWrites: { 'claude-opus-5-5': 500, 'deepseek-v4': 0 }
          },
          month: { totalTokens: 13700, costUsd: 2.4, models: { 'claude-opus-5-5': 6000, 'deepseek-v4': 4000, 'gemini-4-carbon': 2000, 'gpt-6.3-astra': 1700 } },
          allTime: { totalTokens: 63700, costUsd: 5.0, models: { 'claude-opus-5-5': 56000, 'deepseek-v4': 4000, 'gemini-4-carbon': 2000, 'gpt-6.3-astra': 1700 } }
        },
        history: {
          daily: [
            // Out of 30-day window (must be excluded)
            { date: oldOutOfRangeKey, totalTokens: 50000, costUsd: 2.6, tokenComponentsAvailable: true, perModel: { 'claude-opus-5-5': { tokens: 50000, outputTokens: 5000, cacheReadTokens: 10000, cacheWriteTokens: 0 } } },
            // Disjoint reasoning day
            builtDayRow,
            // Stale today in history (lower than live periods.today -> live periods.today must win!)
            { date: cal.todayKey, totalTokens: 1000, costUsd: 0.1, tokenComponentsAvailable: true, perModel: { 'claude-opus-5-5': { tokens: 1000, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 } } }
          ],
          summary: { activeDays: 3, activeDaysComplete: true }
        }
      })
    });
    assert.equal(andrewIngest.status, 200);

    // KelvinFree (full): yesterday + today
    const kelvinIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${kelvin.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'kelvin-mac',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 5000,
            costUsd: 0.8,
            capabilities: { tokenComponents: true },
            models: { 'gemini-4-carbon': 5000 },
            modelOutputs: { 'gemini-4-carbon': 800 },
            modelCacheReads: { 'gemini-4-carbon': 1200 },
            modelCacheWrites: { 'gemini-4-carbon': 300 }
          },
          month: { totalTokens: 8000, costUsd: 1.2, models: { 'gemini-4-carbon': 8000 } },
          allTime: { totalTokens: 8000, costUsd: 1.2, models: { 'gemini-4-carbon': 8000 } }
        },
        history: {
          daily: [
            {
              date: yKey,
              totalTokens: 3000,
              costUsd: 0.4,
              tokenComponentsAvailable: true,
              perModel: { 'gemini-4-carbon': { tokens: 3000, outputTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 100 } }
            }
          ],
          summary: { activeDays: 1, activeDaysComplete: true }
        }
      })
    });
    assert.equal(kelvinIngest.status, 200);

    // 阿姨洗铁路 (minimal with modern token components + history)
    const auntieIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${auntie.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'auntie-pc',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 4000,
            costUsd: 0.5,
            capabilities: { tokenComponents: true },
            models: { 'gpt-6.3-astra': 4000 },
            modelOutputs: { 'gpt-6.3-astra': 600 },
            modelCacheReads: { 'gpt-6.3-astra': 1000 },
            modelCacheWrites: { 'gpt-6.3-astra': 200 }
          },
          month: { totalTokens: 6000, costUsd: 0.7, models: { 'gpt-6.3-astra': 6000 } },
          allTime: { totalTokens: 6000, costUsd: 0.7, models: { 'gpt-6.3-astra': 6000 } }
        },
        history: {
          daily: [
            {
              date: yKey,
              totalTokens: 2000,
              costUsd: 0.2,
              tokenComponentsAvailable: true,
              perModel: { 'gpt-6.3-astra': { tokens: 2000, outputTokens: 300, cacheReadTokens: 500, cacheWriteTokens: 100 } }
            }
          ],
          summary: { activeDays: 1, activeDaysComplete: true }
        }
      })
    });
    assert.equal(auntieIngest.status, 200);

    // HiddenGuy (minimal, hidden)
    const hiddenIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${hidden.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'hidden-pc',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: { totalTokens: 99999, costUsd: 9.9, models: { 'claude-opus-5-5': 99999 } },
          month: { totalTokens: 99999, costUsd: 9.9, models: { 'claude-opus-5-5': 99999 } },
          allTime: { totalTokens: 99999, costUsd: 9.9, models: { 'claude-opus-5-5': 99999 } }
        }
      })
    });
    assert.equal(hiddenIngest.status, 200);

    // Legacy0108 (minimal, legacy daily row with NO component fields)
    const legacyIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${legacy.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'legacy-pc',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: { totalTokens: 0, costUsd: 0, models: {} },
          month: { totalTokens: 2500, costUsd: 0.3, models: { 'deepseek-v4': 2500 } },
          allTime: { totalTokens: 2500, costUsd: 0.3, models: { 'deepseek-v4': 2500 } }
        },
        history: {
          daily: [
            { date: yKey, totalTokens: 2500, costUsd: 0.3, perModel: { 'deepseek-v4': { tokens: 2500, cost: 0.3 } } }
          ],
          summary: { activeDays: 1, activeDaysComplete: true }
        }
      })
    });
    assert.equal(legacyIngest.status, 200);

    // Owner ingests two distinct Claude models + saves modelAliases collapsing BOTH into opus6.3
    const ownerIngest = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'owner-box',
        updatedAt: nowIso,
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 7000,
            costUsd: 1.0,
            capabilities: { tokenComponents: true },
            models: { 'claude-haiku-5-5': 3000, 'claude-opus-5': 4000 },
            modelCosts: { 'claude-haiku-5-5': 0.2, 'claude-opus-5': 0.8 },
            modelOutputs: { 'claude-haiku-5-5': 400, 'claude-opus-5': 600 },
            modelCacheReads: { 'claude-haiku-5-5': 1000, 'claude-opus-5': 1200 },
            modelCacheWrites: { 'claude-haiku-5-5': 100, 'claude-opus-5': 200 }
          },
          month: { totalTokens: 7000, costUsd: 1.0, models: { 'claude-haiku-5-5': 3000, 'claude-opus-5': 4000 } },
          allTime: { totalTokens: 7000, costUsd: 1.0, models: { 'claude-haiku-5-5': 3000, 'claude-opus-5': 4000 } }
        }
      })
    });
    assert.equal(ownerIngest.status, 200);

    const putOwnerAliases = await httpReq({
      port: h.port,
      method: 'PUT',
      path: '/api/sync/settings/modelAliases',
      headers: { authorization: `Bearer ${OWNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRevision: 0,
        value: {
          modelAliases: { 'claude-haiku-5-5': 'opus6.3', 'claude-opus-5': 'opus6.3' },
          modelAliasGrouping: 'off'
        }
      })
    });
    assert.equal(putOwnerAliases.status, 200);

    const ownerNick = h.portal.db.getOwnerSettings().nickname;
    await h.portal.snapshotEngine.scheduleRebuild('s21_initial');

    // Stop BOTH full tenant Hubs to verify zero cold Hub wakeup from tenant_public_cache
    await h.portal.fullTenantManager.stopTenant(andrew.userId);
    await h.portal.fullTenantManager.stopTenant(kelvin.userId);
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 0, 'all full tenant Hubs stopped');

    // Filtered query with mixed casing, whitespace trimming & Chinese UTF-8 username
    const qUsers = encodeURIComponent('AndrewLu,kelvinfree, 阿姨洗铁路 ');
    const sumRes = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?days=30&users=${qUsers}`
    });
    assert.equal(sumRes.status, 200);
    assert.equal(h.portal.fullTenantManager.getActiveHubCount(), 0, 'summary did NOT wake cold full tenant Hubs');
    assert.equal(sumRes.json.timezone, 'Asia/Shanghai');
    assert.match(sumRes.json.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
    assert.deepEqual(sumRes.json.range, {
      days: 30,
      start_date: addDaysToDateKey(cal.todayKey, -29),
      end_date: cal.todayKey
    });
    assert.deepEqual(sumRes.json.users.map((u) => u.username), ['AndrewLu', 'KelvinFree', '阿姨洗铁路']);

    // Verify per-model math invariants for every returned user
    for (const u of sumRes.json.users) {
      const mSum = u.models.reduce((acc, m) => acc + m.total_tokens, 0);
      assert.equal(mSum, u.total_tokens, `sum(models) === total_tokens for ${u.username}`);
      for (const m of u.models) {
        assert.equal(
          m.input_tokens + m.output_tokens + m.cache_read_tokens + m.cache_write_tokens + m.unclassified_tokens,
          m.total_tokens,
          `component sum invariant for ${u.username}/${m.model}`
        );
      }
    }

    // Exact AndrewLu breakdown (live periods.today beat stale history.daily[today], oldOutOfRangeKey excluded, disjoint reasoning folded)
    const andrewOut = sumRes.json.users[0];
    assert.equal(andrewOut.total_tokens, 13700);
    const byModel = new Map(andrewOut.models.map((m) => [m.model, m]));
    assert.deepEqual(byModel.get('claude-opus-5-5'), {
      model: 'claude-opus-5-5', provider: 'claude',
      input_tokens: 2500, output_tokens: 1000, cache_read_tokens: 2000, cache_write_tokens: 500, unclassified_tokens: 0, total_tokens: 6000
    });
    assert.deepEqual(byModel.get('deepseek-v4'), {
      model: 'deepseek-v4', provider: 'deepseek',
      input_tokens: 2500, output_tokens: 500, cache_read_tokens: 1000, cache_write_tokens: 0, unclassified_tokens: 0, total_tokens: 4000
    });
    assert.deepEqual(byModel.get('gemini-4-carbon'), {
      model: 'gemini-4-carbon', provider: 'gemini',
      input_tokens: 1000, output_tokens: 500, cache_read_tokens: 500, cache_write_tokens: 0, unclassified_tokens: 0, total_tokens: 2000
    });
    assert.deepEqual(byModel.get('gpt-6.3-astra'), {
      model: 'gpt-6.3-astra', provider: 'openai',
      input_tokens: 800, output_tokens: 400, cache_read_tokens: 400, cache_write_tokens: 100, unclassified_tokens: 0, total_tokens: 1700
    });

    // Exact KelvinFree (5000 today + 3000 yesterday)
    assert.deepEqual(sumRes.json.users[1].models, [{
      model: 'gemini-4-carbon', provider: 'gemini',
      input_tokens: 4100, output_tokens: 1300, cache_read_tokens: 2200, cache_write_tokens: 400, unclassified_tokens: 0, total_tokens: 8000
    }]);

    // Exact 阿姨洗铁路 (minimal store: 4000 today + 2000 yesterday)
    assert.deepEqual(sumRes.json.users[2].models, [{
      model: 'gpt-6.3-astra', provider: 'openai',
      input_tokens: 3300, output_tokens: 900, cache_read_tokens: 1500, cache_write_tokens: 300, unclassified_tokens: 0, total_tokens: 6000
    }]);

    // Owner returns UNALIASED claude-haiku-5-5 and claude-opus-5 while leaderboard keeps opus6.3
    const ownerSumRes = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?days=30&users=${encodeURIComponent(ownerNick)}`
    });
    assert.equal(ownerSumRes.status, 200);
    assert.deepEqual(
      ownerSumRes.json.users[0].models.map((m) => [m.model, m.provider, m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_tokens, m.total_tokens]),
      [
        ['claude-opus-5', 'claude', 2000, 600, 1200, 200, 4000],
        ['claude-haiku-5-5', 'claude', 1500, 400, 1000, 100, 3000]
      ]
    );
    const lbRes = await httpReq({ port: h.port, path: '/portal/api/leaderboard' });
    const lbOwner = lbRes.json.members.find((m) => m.id === 'owner');
    assert.deepEqual(lbOwner.periods.today.models.map((m) => m.name), ['opus6.3'], 'leaderboard keeps aliased opus6.3');
    assert.equal(Object.hasOwn(lbOwner, 'rawTodayComp'), false, 'leaderboard omits rawTodayComp');
    assert.equal(Object.hasOwn(lbOwner, 'compDays'), false, 'leaderboard omits compDays');

    // Omitting users returns all visible members sorted by total_tokens desc, excludes HiddenGuy, classifies Legacy0108 as unclassified
    const allRes = await httpReq({ port: h.port, path: '/api/v1/usage/summary?days=30' });
    assert.equal(allRes.status, 200);
    assert.deepEqual(allRes.json.users.map((u) => u.username), ['AndrewLu', 'KelvinFree', ownerNick, '阿姨洗铁路', 'Legacy0108']);
    const legacyOut = allRes.json.users.find((u) => u.username === 'Legacy0108');
    assert.deepEqual(legacyOut.models, [{
      model: 'deepseek-v4', provider: 'deepseek',
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, unclassified_tokens: 2500, total_tokens: 2500
    }]);

    // Explicit start_date & end_date query (yesterday only)
    const expRes = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?start_date=${yKey}&end_date=${yKey}&users=${encodeURIComponent('KelvinFree,阿姨洗铁路')}`
    });
    assert.equal(expRes.status, 200);
    assert.deepEqual(expRes.json.range, { days: 1, start_date: yKey, end_date: yKey });
    assert.deepEqual(expRes.json.users.map((u) => [u.username, u.total_tokens]), [['KelvinFree', 3000], ['阿姨洗铁路', 2000]]);

    // ETag / 304, gzip, HEAD
    const etag = sumRes.headers.etag;
    assert.ok(etag && etag.startsWith('"us1-'));
    const res304 = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?days=30&users=${qUsers}`,
      headers: { 'if-none-match': etag }
    });
    assert.equal(res304.status, 304);

    const gzRes = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?days=30&users=${qUsers}`,
      headers: { 'accept-encoding': 'gzip' }
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(gzRes.rawBuf).toString('utf8'), sumRes.text);

    const headRes = await httpReq({
      port: h.port,
      method: 'HEAD',
      path: `/api/v1/usage/summary?days=30&users=${qUsers}`
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.rawBuf.byteLength, 0);
    assert.equal(headRes.headers.etag, etag);

    // Immediate ETag invalidation & fresh data inside coalesce window right after ingest (without manual scheduleRebuild)
    const auntieUpdate = await httpReq({
      port: h.port,
      method: 'POST',
      path: '/api/ingest',
      headers: { authorization: `Bearer ${auntie.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'auntie-pc',
        updatedAt: new Date().toISOString(),
        periodWindows: { today: { key: cal.todayKey }, month: { key: cal.monthKey } },
        periods: {
          today: {
            totalTokens: 4500,
            costUsd: 0.6,
            capabilities: { tokenComponents: true },
            models: { 'gpt-6.3-astra': 4500 },
            modelOutputs: { 'gpt-6.3-astra': 700 },
            modelCacheReads: { 'gpt-6.3-astra': 1100 },
            modelCacheWrites: { 'gpt-6.3-astra': 200 }
          },
          month: { totalTokens: 6500, costUsd: 0.8, models: { 'gpt-6.3-astra': 6500 } },
          allTime: { totalTokens: 6500, costUsd: 0.8, models: { 'gpt-6.3-astra': 6500 } }
        }
      })
    });
    assert.equal(auntieUpdate.status, 200);
    const freshAfterIngest = await httpReq({
      port: h.port,
      path: `/api/v1/usage/summary?days=30&users=${qUsers}`,
      headers: { 'if-none-match': etag }
    });
    assert.equal(freshAfterIngest.status, 200, 'stale ETag must not return 304 inside coalesce window');
    assert.notEqual(freshAfterIngest.headers.etag, etag, 'ETag rotated immediately on member dataGen bump');
    assert.equal(freshAfterIngest.json.users[2].total_tokens, 6500, 'fresh total_tokens served immediately');

    // 400 validation errors & 405 method check
    for (const badPath of [
      '/api/v1/usage/summary?days=0',
      '/api/v1/usage/summary?days=91',
      '/api/v1/usage/summary?days=abc',
      `/api/v1/usage/summary?start_date=${yKey}`,
      `/api/v1/usage/summary?start_date=${cal.todayKey}&end_date=${yKey}`,
      `/api/v1/usage/summary?start_date=${yKey}&end_date=${cal.todayKey}&days=5`
    ]) {
      const bad = await httpReq({ port: h.port, path: badPath });
      assert.equal(bad.status, 400, `expected 400 for ${badPath}`);
    }
    const postRes = await httpReq({ port: h.port, method: 'POST', path: '/api/v1/usage/summary' });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.allow, 'GET, HEAD');

    // Route label & closed log privacy (no query string or nicknames leaked)
    assert.equal(classifyRouteLabel('/api/v1/usage/summary'), 'api_v1_usage_summary');
    const summaryLogs = h.logs.filter((line) => line.includes('api_v1_usage_summary'));
    assert.ok(summaryLogs.length > 0);
    for (const line of summaryLogs) {
      assert.equal(line.includes('AndrewLu'), false, 'nickname not leaked in logs');
      assert.equal(line.includes('阿姨洗铁路'), false, 'UTF-8 nickname not leaked in logs');
      assert.equal(line.includes('days='), false, 'query string not leaked in logs');
    }

    // 429 rate limit after 60 req/min from same IP
    let hit429 = false;
    for (let i = 0; i < 65; i += 1) {
      const r = await httpReq({ port: h.port, path: '/api/v1/usage/summary?days=1' });
      if (r.status === 429) {
        hit429 = true;
        assert.ok(Number(r.headers['retry-after']) >= 1);
        break;
      }
    }
    assert.equal(hit429, true, 'rate limiter returns 429 after 60 req/min');
  } finally {
    await h.teardown();
  }
});
