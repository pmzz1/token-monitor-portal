'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const APP_SCHEMA_VERSION = 2;
const MAX_DEVICES_HARD_CAP = 10;
const CURRENT_CONSENT_NOTICE_VERSION = 'v11-2026-12';
const TAP_CHARACTERS = Object.freeze(['claude', 'chatgpt', 'gemini']);
const TAP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const APPROVED_AVATAR_COLORS = Object.freeze([
  '#FF4D9D', // Hitori Pink
  '#FFD000', // Nijika Yellow
  '#1E5EFF', // Ryo Blue
  '#FF2E3B', // Kita Red
  '#00D2FF', // Cyan Cube
  '#111115'  // Zine Ink
]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function randomHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateUserKey() {
  return `tm_u_${crypto.randomBytes(24).toString('base64url')}`;
}

function generateInviteCode() {
  return `tm_inv_${crypto.randomBytes(16).toString('base64url')}`;
}

function createAsyncMutex() {
  let tail = Promise.resolve();
  return function runExclusive(fn) {
    const run = tail.then(() => fn());
    tail = run.catch(() => {});
    return run;
  };
}

class PortalDatabase {
  constructor(dataDir, { ownerDefaultNickname = 'nosleep', bootstrapOwnerVisible = false } = {}) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.dataDir, 'tenants'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.dataDir, 'avatars'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.dataDir, 'backups'), { recursive: true, mode: 0o700 });

    this.dbPath = path.join(this.dataDir, 'registry.db');
    this.db = new DatabaseSync(this.dbPath);
    this.runWithBackupGate = createAsyncMutex();
    this.closed = false;
    this._publicCacheGlobalRev = 1;
    this._publicCacheUserRev = new Map();

    this._initSchema(ownerDefaultNickname, bootstrapOwnerVisible);

    // Periodically truncate WAL so registry.db-wal stays compact under sustained writes.
    this.walCheckpointTimer = setInterval(() => {
      this.checkpointWal();
    }, 10 * 60 * 1000);
    this.walCheckpointTimer.unref();
  }

  _initSchema(ownerDefaultNickname, bootstrapOwnerVisible) {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 2000;');
    this.db.exec('PRAGMA synchronous = FULL;');
    this.db.exec('PRAGMA journal_size_limit = 2097152;');
    this.db.exec('PRAGMA foreign_keys = ON;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,
        nickname_norm TEXT NOT NULL UNIQUE,
        avatar_color TEXT NOT NULL,
        avatar_id TEXT,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        device_salt TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','disabled','deleted')),
        show_on_leaderboard INTEGER NOT NULL DEFAULT 0 CHECK(show_on_leaderboard IN (0,1)),
        sync_mode TEXT NOT NULL DEFAULT 'minimal' CHECK(sync_mode IN ('minimal','full','downgrade_pending','upgrade_pending')),
        policy_generation INTEGER NOT NULL DEFAULT 1,
        max_devices INTEGER NOT NULL DEFAULT 5 CHECK(max_devices BETWEEN 1 AND 10),
        invite_id TEXT,
        consent_notice_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        invite_id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        code_prefix TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        max_uses INTEGER NOT NULL DEFAULT 1 CHECK(max_uses >= 0),
        used_count INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
        expires_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        nickname TEXT NOT NULL,
        avatar_color TEXT NOT NULL,
        avatar_id TEXT,
        show_on_leaderboard INTEGER NOT NULL DEFAULT 0 CHECK(show_on_leaderboard IN (0,1)),
        policy_generation INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        session_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS consent_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        notice_version TEXT NOT NULL,
        accepted_public_listing INTEGER NOT NULL CHECK(accepted_public_listing IN (0,1)),
        accepted_full_sync INTEGER NOT NULL CHECK(accepted_full_sync IN (0,1)),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tenant_public_cache (
        user_id TEXT PRIMARY KEY,
        sanitized_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tap_totals (
        character TEXT PRIMARY KEY CHECK(character IN ('claude','chatgpt','gemini')),
        n INTEGER NOT NULL DEFAULT 0 CHECK(n >= 0)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS tap_events (
        id TEXT PRIMARY KEY,
        character TEXT NOT NULL CHECK(character IN ('claude','chatgpt','gemini'))
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS tap_budgets (
        scope TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        n INTEGER NOT NULL CHECK(n >= 0)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS carnival_like_totals (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        n INTEGER NOT NULL DEFAULT 0 CHECK(n >= 0)
      );

      CREATE TABLE IF NOT EXISTS carnival_like_events (
        id TEXT PRIMARY KEY
      ) WITHOUT ROWID;
    `);

    const seedTap = this.db.prepare('INSERT OR IGNORE INTO tap_totals(character, n) VALUES (?, 0)');
    for (const ch of TAP_CHARACTERS) {
      seedTap.run(ch);
    }
    this.db.prepare('INSERT OR IGNORE INTO carnival_like_totals(id, n) VALUES (1, 0)').run();

    // Enforce minimum compatible schema version gate.
    const minRow = this.db.prepare("SELECT value FROM meta WHERE key = 'min_compatible_schema_version'").get();
    if (minRow) {
      const required = Number(minRow.value);
      if (!Number.isFinite(required) || APP_SCHEMA_VERSION < required) {
        this.db.close();
        const err = new Error(`Incompatible portal binary: app schema ${APP_SCHEMA_VERSION} < DB minimum ${minRow.value}`);
        err.code = 'EINCOMPATIBLE_SCHEMA';
        throw err;
      }
    } else {
      this.db.prepare("INSERT INTO meta(key, value) VALUES ('min_compatible_schema_version', ?)").run(String(APP_SCHEMA_VERSION));
    }

    const revRow = this.db.prepare("SELECT value FROM meta WHERE key = 'policy_backup_rev'").get();
    if (!revRow) {
      this.db.prepare("INSERT INTO meta(key, value) VALUES ('policy_backup_rev', '1')").run();
    }

    const ownerRow = this.db.prepare('SELECT id FROM owner_settings WHERE id = 1').get();
    if (!ownerRow) {
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO owner_settings (id, nickname, avatar_color, avatar_id, show_on_leaderboard, policy_generation, updated_at)
        VALUES (1, ?, ?, NULL, ?, 1, ?)
      `).run(ownerDefaultNickname || 'nosleep', '#FF4D9D', bootstrapOwnerVisible ? 1 : 0, now);
    }
  }

  _inTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch (_) {}
      throw err;
    }
  }

  _bumpPolicyBackupRev() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'policy_backup_rev'").get();
    const next = (row ? Number(row.value) : 0) + 1;
    this.db.prepare("INSERT INTO meta(key, value) VALUES ('policy_backup_rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(next));
    return next;
  }

  getPolicyBackupRev() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'policy_backup_rev'").get();
    return row ? Number(row.value) : 1;
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  // Runs a backup-relevant policy mutation under the single `backupPublishGate` mutex
  // and atomically increments `meta.policy_backup_rev`.
  async runPolicyMutation(fn) {
    return this.runWithBackupGate(() => this._inTransaction(() => {
      const result = fn();
      const rev = this._bumpPolicyBackupRev();
      return { result, policyBackupRev: rev };
    }));
  }

  // --- Invites ---
  async createInvite({ note = '', maxUses = 1, expiresAt = null, customCode = null } = {}) {
    const code = customCode ? String(customCode).trim() : generateInviteCode();
    if (code.length < 4 || code.length > 128 || /[\r\n\t\0]/.test(code)) {
      throw Object.assign(new Error('invalid_invite_code'), { status: 400, code: 'invalid_invite_code' });
    }
    if (!Number.isInteger(maxUses) || maxUses < 0 || maxUses > 10000) {
      throw Object.assign(new Error('invalid_max_uses'), { status: 400, code: 'invalid_max_uses' });
    }
    const inviteId = `inv_${randomHex(8)}`;
    const codeHash = sha256Hex(code);
    const codePrefix = code.slice(0, 12);
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      try {
        this.db.prepare(`
          INSERT INTO invites (invite_id, code_hash, code_prefix, note, max_uses, used_count, active, expires_at, created_at)
          VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)
        `).run(inviteId, codeHash, codePrefix, String(note || '').slice(0, 120), maxUses, expiresAt || null, now);
      } catch (err) {
        if (err && /UNIQUE/i.test(String(err.message))) {
          throw Object.assign(new Error('invite_code_exists'), { status: 409, code: 'invite_code_exists' });
        }
        throw err;
      }
      return { inviteId, code, codePrefix, note: String(note || '').slice(0, 120), maxUses, usedCount: 0, active: true, expiresAt: expiresAt || null, createdAt: now };
    });
    return result;
  }

  listInvites() {
    return this.db.prepare(`
      SELECT invite_id, code_prefix, note, max_uses, used_count, active, expires_at, created_at
      FROM invites ORDER BY created_at DESC
    `).all().map((r) => ({
      inviteId: r.invite_id,
      codePrefix: r.code_prefix,
      note: r.note,
      maxUses: r.max_uses,
      usedCount: r.used_count,
      active: r.active === 1,
      expiresAt: r.expires_at,
      createdAt: r.created_at
    }));
  }

  async updateInvite(inviteId, { active, note, maxUses } = {}) {
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM invites WHERE invite_id = ?').get(inviteId);
      if (!existing) throw Object.assign(new Error('invite_not_found'), { status: 404, code: 'invite_not_found' });
      const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;
      const nextNote = note !== undefined ? String(note).slice(0, 120) : existing.note;
      const nextMaxUses = maxUses !== undefined ? Number(maxUses) : existing.max_uses;
      if (!Number.isInteger(nextMaxUses) || nextMaxUses < 0 || nextMaxUses > 10000) {
        throw Object.assign(new Error('invalid_max_uses'), { status: 400, code: 'invalid_max_uses' });
      }
      this.db.prepare('UPDATE invites SET active = ?, note = ?, max_uses = ? WHERE invite_id = ?')
        .run(nextActive, nextNote, nextMaxUses, inviteId);
      return {
        inviteId,
        codePrefix: existing.code_prefix,
        note: nextNote,
        maxUses: nextMaxUses,
        usedCount: existing.used_count,
        active: nextActive === 1,
        expiresAt: existing.expires_at,
        createdAt: existing.created_at
      };
    });
    return result;
  }

  async deleteInvite(inviteId) {
    const { result } = await this.runPolicyMutation(() => {
      const del = this.db.prepare('DELETE FROM invites WHERE invite_id = ?').run(inviteId);
      if (del.changes !== 1) {
        throw Object.assign(new Error('invite_not_found'), { status: 404, code: 'invite_not_found' });
      }
      return { inviteId, deleted: true };
    });
    return result;
  }

  // --- Registration & Users ---
  async registerUser({
    nickname,
    nicknameNorm,
    inviteCode,
    avatarColor,
    showOnLeaderboard = true,
    enableFullSync = false,
    consentNoticeVersion = CURRENT_CONSENT_NOTICE_VERSION,
    maxDevices = 5
  }) {
    const codeHash = sha256Hex(String(inviteCode || '').trim());
    const userId = `u_${randomHex(10)}`;
    const plainKey = generateUserKey();
    const keyHash = sha256Hex(plainKey);
    const keyPrefix = plainKey.slice(0, 12);
    const deviceSalt = randomHex(16);
    const syncMode = enableFullSync ? 'full' : 'minimal';
    const showInt = showOnLeaderboard ? 1 : 0;
    const now = new Date().toISOString();
    const color = APPROVED_AVATAR_COLORS.includes(avatarColor)
      ? avatarColor
      : APPROVED_AVATAR_COLORS[crypto.randomInt(0, 4)];

    const { result } = await this.runPolicyMutation(() => {
      const invite = this.db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(codeHash);
      if (!invite || invite.active !== 1) {
        throw Object.assign(new Error('invalid_invite'), { status: 403, code: 'invalid_invite' });
      }
      if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) {
        throw Object.assign(new Error('invite_expired'), { status: 403, code: 'invite_expired' });
      }
      const consume = this.db.prepare(`
        UPDATE invites
        SET used_count = used_count + 1
        WHERE invite_id = ? AND active = 1 AND (max_uses = 0 OR used_count < max_uses)
      `).run(invite.invite_id);
      if (consume.changes !== 1) {
        throw Object.assign(new Error('invite_exhausted'), { status: 403, code: 'invite_exhausted' });
      }

      try {
        this.db.prepare(`
          INSERT INTO users (
            user_id, nickname, nickname_norm, avatar_color, avatar_id,
            key_hash, key_prefix, device_salt, status, show_on_leaderboard,
            sync_mode, policy_generation, max_devices, invite_id,
            consent_notice_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'active', ?, ?, 1, ?, ?, ?, ?, ?)
        `).run(
          userId, nickname, nicknameNorm, color,
          keyHash, keyPrefix, deviceSalt, showInt,
          syncMode, Math.min(MAX_DEVICES_HARD_CAP, Math.max(1, maxDevices)),
          invite.invite_id, consentNoticeVersion, now, now
        );
      } catch (err) {
        if (err && /UNIQUE/i.test(String(err.message))) {
          throw Object.assign(new Error('nickname_taken'), { status: 409, code: 'nickname_taken' });
        }
        throw err;
      }

      this.db.prepare(`
        INSERT INTO consent_events (
          user_id, event_type, notice_version, accepted_public_listing, accepted_full_sync, actor, created_at
        ) VALUES (?, 'register', ?, ?, ?, 'member', ?)
      `).run(userId, consentNoticeVersion, showInt, enableFullSync ? 1 : 0, now);

      return {
        userId,
        nickname,
        avatarColor: color,
        avatarId: null,
        key: plainKey,
        keyPrefix,
        status: 'active',
        showOnLeaderboard: showInt === 1,
        syncMode,
        policyGeneration: 1,
        maxDevices: Math.min(MAX_DEVICES_HARD_CAP, Math.max(1, maxDevices)),
        createdAt: now
      };
    });
    return result;
  }

  _mapUserRow(r) {
    if (!r) return null;
    return {
      userId: r.user_id,
      nickname: r.nickname,
      nicknameNorm: r.nickname_norm,
      avatarColor: r.avatar_color,
      avatarId: r.avatar_id || null,
      keyHash: r.key_hash,
      keyPrefix: r.key_prefix,
      deviceSalt: r.device_salt,
      status: r.status,
      showOnLeaderboard: r.show_on_leaderboard === 1,
      syncMode: r.sync_mode,
      policyGeneration: r.policy_generation,
      maxDevices: r.max_devices,
      inviteId: r.invite_id,
      consentNoticeVersion: r.consent_notice_version,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  getUserByKeyHash(keyHash) {
    const r = this.db.prepare('SELECT * FROM users WHERE key_hash = ?').get(keyHash);
    return this._mapUserRow(r);
  }

  getUserById(userId) {
    const r = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
    return this._mapUserRow(r);
  }

  listUsers({ includeDeleted = false } = {}) {
    const rows = includeDeleted
      ? this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all()
      : this.db.prepare("SELECT * FROM users WHERE status != 'deleted' ORDER BY created_at ASC").all();
    return rows.map((r) => this._mapUserRow(r));
  }

  listUsersBySyncModes(modes) {
    if (!modes.length) return [];
    const placeholders = modes.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM users WHERE sync_mode IN (${placeholders})`).all(...modes);
    return rows.map((r) => this._mapUserRow(r));
  }

  async updateUserProfile(userId, { nickname, nicknameNorm, avatarColor, showOnLeaderboard, status, maxDevices, actor = 'member' }) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
      if (!existing || existing.status === 'deleted') {
        throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      }
      const nextNick = nickname !== undefined ? nickname : existing.nickname;
      const nextNorm = nicknameNorm !== undefined ? nicknameNorm : existing.nickname_norm;
      const nextColor = avatarColor !== undefined ? avatarColor : existing.avatar_color;
      const nextShow = showOnLeaderboard !== undefined ? (showOnLeaderboard ? 1 : 0) : existing.show_on_leaderboard;
      const nextStatus = status !== undefined ? status : existing.status;
      const nextMaxDev = maxDevices !== undefined ? Number(maxDevices) : existing.max_devices;
      if (!Number.isInteger(nextMaxDev) || nextMaxDev < 1 || nextMaxDev > MAX_DEVICES_HARD_CAP) {
        throw Object.assign(new Error('invalid_max_devices'), { status: 400, code: 'invalid_max_devices' });
      }
      const bumpGen = (nextStatus !== existing.status || nextShow !== existing.show_on_leaderboard) ? 1 : 0;
      try {
        this.db.prepare(`
          UPDATE users
          SET nickname = ?, nickname_norm = ?, avatar_color = ?, show_on_leaderboard = ?,
              status = ?, max_devices = ?, policy_generation = policy_generation + ?, updated_at = ?
          WHERE user_id = ?
        `).run(nextNick, nextNorm, nextColor, nextShow, nextStatus, nextMaxDev, bumpGen, now, userId);
      } catch (err) {
        if (err && /UNIQUE/i.test(String(err.message))) {
          throw Object.assign(new Error('nickname_taken'), { status: 409, code: 'nickname_taken' });
        }
        throw err;
      }
      if (nextShow !== existing.show_on_leaderboard) {
        this.db.prepare(`
          INSERT INTO consent_events (
            user_id, event_type, notice_version, accepted_public_listing, accepted_full_sync, actor, created_at
          ) VALUES (?, 'visibility_change', ?, ?, ?, ?, ?)
        `).run(userId, existing.consent_notice_version, nextShow, existing.sync_mode === 'full' ? 1 : 0, actor, now);
      }
      return this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
    });
    return result;
  }

  async rotateUserKey(userId) {
    const plainKey = generateUserKey();
    const keyHash = sha256Hex(plainKey);
    const keyPrefix = plainKey.slice(0, 12);
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare("SELECT * FROM users WHERE user_id = ? AND status != 'deleted'").get(userId);
      if (!existing) throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      this.db.prepare(`
        UPDATE users
        SET key_hash = ?, key_prefix = ?, policy_generation = policy_generation + 1, updated_at = ?
        WHERE user_id = ?
      `).run(keyHash, keyPrefix, now, userId);
      const updated = this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
      return { user: updated, key: plainKey, oldKeyHash: existing.key_hash };
    });
    return result;
  }

  async markUserDeletedTombstone(userId) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
      if (!existing) throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      const oldAvatarId = existing.avatar_id || null;
      const oldKeyHash = existing.key_hash;
      // Release nickname for future registrations while retaining tombstone user_id
      const tombstoneNick = `__deleted_${userId}`;
      this.db.prepare(`
        UPDATE users
        SET status = 'deleted', show_on_leaderboard = 0, avatar_id = NULL,
            nickname = ?, nickname_norm = ?,
            key_hash = ?, key_prefix = 'revoked',
            policy_generation = policy_generation + 1, updated_at = ?
        WHERE user_id = ?
      `).run(tombstoneNick, tombstoneNick, sha256Hex(`deleted:${userId}:${randomHex(16)}`), now, userId);
      this.db.prepare('DELETE FROM tenant_public_cache WHERE user_id = ?').run(userId);
      this._bumpPublicCacheUserRev(userId);
      return { userId, oldAvatarId, oldKeyHash };
    });
    return result;
  }

  // --- Mode transitions (C2 & Upgrade durability) ---
  async beginDowngradeToMinimal(userId, { actor = 'member' } = {}) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare("SELECT * FROM users WHERE user_id = ? AND status != 'deleted'").get(userId);
      if (!existing) throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      if (existing.sync_mode === 'minimal') {
        return { alreadyMinimal: true, user: this._mapUserRow(existing) };
      }
      if (existing.sync_mode === 'upgrade_pending') {
        throw Object.assign(new Error('transition_in_progress'), { status: 409, code: 'transition_in_progress' });
      }
      const nextGen = existing.policy_generation + 1;
      this.db.prepare(`
        UPDATE users
        SET sync_mode = 'downgrade_pending', policy_generation = ?, updated_at = ?
        WHERE user_id = ?
      `).run(nextGen, now, userId);
      this.db.prepare(`
        INSERT INTO consent_events (
          user_id, event_type, notice_version, accepted_public_listing, accepted_full_sync, actor, created_at
        ) VALUES (?, 'downgrade_minimal', ?, ?, 0, ?, ?)
      `).run(userId, existing.consent_notice_version, existing.show_on_leaderboard, actor, now);
      return {
        alreadyMinimal: false,
        downgradeGeneration: nextGen,
        user: this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId))
      };
    });
    return result;
  }

  async finishDowngradeToMinimal(userId, expectedGen) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
      if (!existing || existing.sync_mode !== 'downgrade_pending' || existing.policy_generation !== expectedGen) {
        throw Object.assign(new Error('downgrade_generation_mismatch'), { status: 409, code: 'downgrade_generation_mismatch' });
      }
      const nextGen = existing.policy_generation + 1;
      this.db.prepare(`
        UPDATE users
        SET sync_mode = 'minimal', policy_generation = ?, updated_at = ?
        WHERE user_id = ?
      `).run(nextGen, now, userId);
      return this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
    });
    return result;
  }

  async beginUpgradeToFull(userId, { consentNoticeVersion = CURRENT_CONSENT_NOTICE_VERSION } = {}) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare("SELECT * FROM users WHERE user_id = ? AND status = 'active'").get(userId);
      if (!existing) throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      if (existing.sync_mode === 'full') {
        return { alreadyFull: true, user: this._mapUserRow(existing) };
      }
      if (existing.sync_mode !== 'minimal') {
        throw Object.assign(new Error('transition_in_progress'), { status: 409, code: 'transition_in_progress' });
      }
      const nextGen = existing.policy_generation + 1;
      this.db.prepare(`
        UPDATE users
        SET sync_mode = 'upgrade_pending', policy_generation = ?, consent_notice_version = ?, updated_at = ?
        WHERE user_id = ?
      `).run(nextGen, consentNoticeVersion, now, userId);
      this.db.prepare(`
        INSERT INTO consent_events (
          user_id, event_type, notice_version, accepted_public_listing, accepted_full_sync, actor, created_at
        ) VALUES (?, 'enable_full_sync', ?, ?, 1, 'member', ?)
      `).run(userId, consentNoticeVersion, existing.show_on_leaderboard, now);
      return {
        alreadyFull: false,
        upgradeGeneration: nextGen,
        user: this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId))
      };
    });
    return result;
  }

  async finishUpgradeToFull(userId, expectedGen) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
      if (!existing || existing.sync_mode !== 'upgrade_pending' || existing.policy_generation !== expectedGen) {
        throw Object.assign(new Error('upgrade_generation_mismatch'), { status: 409, code: 'upgrade_generation_mismatch' });
      }
      const nextGen = existing.policy_generation + 1;
      this.db.prepare(`
        UPDATE users
        SET sync_mode = 'full', policy_generation = ?, updated_at = ?
        WHERE user_id = ?
      `).run(nextGen, now, userId);
      return this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
    });
    return result;
  }

  // --- Avatars (Conditional inside backupPublishGate) ---
  async commitUserAvatarConditional(userId, { expectedKeyHash, expectedGeneration, newAvatarId }) {
    const now = new Date().toISOString();
    return this.runWithBackupGate(() => this._inTransaction(() => {
      const existing = this.db.prepare('SELECT avatar_id, status, key_hash, policy_generation FROM users WHERE user_id = ?').get(userId);
      const upd = this.db.prepare(`
        UPDATE users
        SET avatar_id = ?, policy_generation = policy_generation + 1, updated_at = ?
        WHERE user_id = ? AND status = 'active' AND key_hash = ? AND policy_generation = ?
      `).run(newAvatarId, now, userId, expectedKeyHash, expectedGeneration);
      if (upd.changes !== 1) {
        return { committed: false, oldAvatarId: null, user: null };
      }
      const rev = this._bumpPolicyBackupRev();
      const user = this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
      return { committed: true, oldAvatarId: existing ? (existing.avatar_id || null) : null, user, policyBackupRev: rev };
    }));
  }

  async deleteUserAvatar(userId) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare("SELECT * FROM users WHERE user_id = ? AND status != 'deleted'").get(userId);
      if (!existing) throw Object.assign(new Error('user_not_found'), { status: 404, code: 'user_not_found' });
      const oldAvatarId = existing.avatar_id || null;
      // ALWAYS increment policy_generation even if avatar_id was already NULL (cancels in-flight first upload)
      this.db.prepare(`
        UPDATE users
        SET avatar_id = NULL, policy_generation = policy_generation + 1, updated_at = ?
        WHERE user_id = ?
      `).run(now, userId);
      const user = this._mapUserRow(this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId));
      return { oldAvatarId, user };
    });
    return result;
  }

  // --- Owner settings & avatar ---
  getOwnerSettings() {
    const r = this.db.prepare('SELECT * FROM owner_settings WHERE id = 1').get();
    return {
      nickname: r.nickname,
      avatarColor: r.avatar_color,
      avatarId: r.avatar_id || null,
      showOnLeaderboard: r.show_on_leaderboard === 1,
      policyGeneration: r.policy_generation,
      updatedAt: r.updated_at
    };
  }

  async updateOwnerSettings({ nickname, avatarColor, showOnLeaderboard }) {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT * FROM owner_settings WHERE id = 1').get();
      const nextNick = nickname !== undefined ? nickname : existing.nickname;
      const nextColor = avatarColor !== undefined ? avatarColor : existing.avatar_color;
      const nextShow = showOnLeaderboard !== undefined ? (showOnLeaderboard ? 1 : 0) : existing.show_on_leaderboard;
      this.db.prepare(`
        UPDATE owner_settings
        SET nickname = ?, avatar_color = ?, show_on_leaderboard = ?, policy_generation = policy_generation + 1, updated_at = ?
        WHERE id = 1
      `).run(nextNick, nextColor, nextShow, now);
      return this.getOwnerSettings();
    });
    return result;
  }

  async commitOwnerAvatarConditional({ expectedGeneration, newAvatarId }) {
    const now = new Date().toISOString();
    return this.runWithBackupGate(() => this._inTransaction(() => {
      const existing = this.db.prepare('SELECT avatar_id, policy_generation FROM owner_settings WHERE id = 1').get();
      const upd = this.db.prepare(`
        UPDATE owner_settings
        SET avatar_id = ?, policy_generation = policy_generation + 1, updated_at = ?
        WHERE id = 1 AND policy_generation = ?
      `).run(newAvatarId, now, expectedGeneration);
      if (upd.changes !== 1) {
        return { committed: false, oldAvatarId: null, owner: null };
      }
      const rev = this._bumpPolicyBackupRev();
      return { committed: true, oldAvatarId: existing ? (existing.avatar_id || null) : null, owner: this.getOwnerSettings(), policyBackupRev: rev };
    }));
  }

  async deleteOwnerAvatar() {
    const now = new Date().toISOString();
    const { result } = await this.runPolicyMutation(() => {
      const existing = this.db.prepare('SELECT avatar_id FROM owner_settings WHERE id = 1').get();
      const oldAvatarId = existing ? (existing.avatar_id || null) : null;
      this.db.prepare(`
        UPDATE owner_settings
        SET avatar_id = NULL, policy_generation = policy_generation + 1, updated_at = ?
        WHERE id = 1
      `).run(now);
      return { oldAvatarId, owner: this.getOwnerSettings() };
    });
    return result;
  }

  // --- Admin sessions ---
  createAdminSession(ttlMs) {
    const sid = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const expiresAt = now + ttlMs;
    this.db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
    this.db.prepare(`
      INSERT INTO admin_sessions (session_hash, csrf_token, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sha256Hex(sid), csrfToken, expiresAt, now);
    return { sid, csrfToken, expiresAt };
  }

  getAdminSession(sid) {
    if (!sid || typeof sid !== 'string') return null;
    const row = this.db.prepare('SELECT session_hash, csrf_token, expires_at FROM admin_sessions WHERE session_hash = ?').get(sha256Hex(sid));
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.db.prepare('DELETE FROM admin_sessions WHERE session_hash = ?').run(row.session_hash);
      return null;
    }
    return { csrfToken: row.csrf_token, expiresAt: row.expires_at };
  }

  deleteAdminSession(sid) {
    if (!sid) return;
    this.db.prepare('DELETE FROM admin_sessions WHERE session_hash = ?').run(sha256Hex(sid));
  }

  clearAllAdminSessions() {
    this.db.prepare('DELETE FROM admin_sessions').run();
  }

  // --- Consent events ---
  listConsentEvents(userId) {
    return this.db.prepare('SELECT * FROM consent_events WHERE user_id = ? ORDER BY event_id ASC').all(userId);
  }

  // --- Tenant public cache ---
  _bumpPublicCacheUserRev(userId) {
    this._publicCacheUserRev.set(userId, (this._publicCacheUserRev.get(userId) || 0) + 1);
  }

  bumpAllPublicCacheRevs() {
    this._publicCacheGlobalRev += 1;
    this._publicCacheUserRev.clear();
  }

  getPublicCacheToken(userId) {
    return `${this._publicCacheGlobalRev}:${this._publicCacheUserRev.get(userId) || 0}`;
  }

  setTenantPublicCacheJson(userId, serializedJson) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tenant_public_cache (user_id, sanitized_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET sanitized_json = excluded.sanitized_json, updated_at = excluded.updated_at
    `).run(userId, serializedJson, now);
    this._bumpPublicCacheUserRev(userId);
  }

  setTenantPublicCache(userId, sanitizedObj) {
    this.setTenantPublicCacheJson(userId, JSON.stringify(sanitizedObj));
  }

  deleteTenantPublicCache(userId) {
    this.db.prepare('DELETE FROM tenant_public_cache WHERE user_id = ?').run(userId);
    this._bumpPublicCacheUserRev(userId);
  }

  getTenantPublicCache(userId) {
    const r = this.db.prepare('SELECT sanitized_json, updated_at FROM tenant_public_cache WHERE user_id = ?').get(userId);
    if (!r) return null;
    try { return JSON.parse(r.sanitized_json); } catch (_) { return null; }
  }

  listAllTenantPublicCaches() {
    const rows = this.db.prepare('SELECT user_id, sanitized_json, updated_at FROM tenant_public_cache').all();
    const map = new Map();
    for (const r of rows) {
      try { map.set(r.user_id, JSON.parse(r.sanitized_json)); } catch (_) {}
    }
    return map;
  }

  // --- Global character tap counters (does not bump policy_backup_rev) ---
  getTapCounts() {
    const rows = this.db.prepare('SELECT character, n FROM tap_totals').all();
    const map = { claude: 0, chatgpt: 0, gemini: 0 };
    for (const r of rows) {
      if (Object.hasOwn(map, r.character)) {
        map[r.character] = Number(r.n || 0);
      }
    }
    return map;
  }

  recordTapHit(character, hitId, {
    nowSec = Math.floor(Date.now() / 1000),
    perCharacterMinute = 300,
    perSiteMinute = 600,
    perSiteHour = 10000,
    maxEvents = 2_000_000
  } = {}) {
    if (typeof character !== 'string' || !TAP_CHARACTERS.includes(character)
      || typeof hitId !== 'string' || !TAP_UUID_RE.test(hitId)) {
      throw Object.assign(new Error('invalid_hit'), { status: 400, code: 'invalid_hit' });
    }
    return this._inTransaction(() => {
      const existing = this.db.prepare('SELECT character FROM tap_events WHERE id = ?').get(hitId);
      if (existing) {
        if (existing.character !== character) {
          throw Object.assign(new Error('id_conflict'), { status: 409, code: 'id_conflict' });
        }
        return this.getTapCounts();
      }
      const counts = this.getTapCounts();
      if (counts.claude + counts.chatgpt + counts.gemini >= maxEvents) {
        throw Object.assign(new Error('counter_capacity'), { status: 503, code: 'counter_capacity' });
      }
      const charge = (scope, windowSec, limit) => {
        let epoch = Math.floor(nowSec / windowSec);
        const prev = this.db.prepare('SELECT epoch, n FROM tap_budgets WHERE scope = ?').get(scope);
        let n = 0;
        if (prev && prev.epoch >= epoch) {
          epoch = prev.epoch;
          n = prev.n;
        }
        if (n >= limit) {
          const retryAfter = Math.max(1, (epoch + 1) * windowSec - nowSec);
          throw Object.assign(new Error('rate_limited'), { status: 429, code: 'rate_limited', retryAfter });
        }
        this.db.prepare(`
          INSERT INTO tap_budgets(scope, epoch, n) VALUES (?, ?, ?)
          ON CONFLICT(scope) DO UPDATE SET epoch = excluded.epoch, n = excluded.n
        `).run(scope, epoch, n + 1);
      };
      charge(`minute:${character}`, 60, perCharacterMinute);
      charge('minute:site', 60, perSiteMinute);
      charge('hour:site', 3600, perSiteHour);

      this.db.prepare('INSERT INTO tap_events(id, character) VALUES (?, ?)').run(hitId, character);
      this.db.prepare('UPDATE tap_totals SET n = n + 1 WHERE character = ?').run(character);
      counts[character] += 1;
      return counts;
    });
  }

  // --- Quota Carnival global like counter (does not bump policy_backup_rev) ---
  getCarnivalLikes() {
    const row = this.db.prepare('SELECT n FROM carnival_like_totals WHERE id = 1').get();
    return Number(row?.n || 0);
  }

  recordCarnivalLike(likeId, {
    nowSec = Math.floor(Date.now() / 1000),
    perMinute = 300,
    perHour = 10000,
    maxEvents = 2_000_000
  } = {}) {
    if (typeof likeId !== 'string' || !TAP_UUID_RE.test(likeId)) {
      throw Object.assign(new Error('invalid_like'), { status: 400, code: 'invalid_like' });
    }
    return this._inTransaction(() => {
      const existing = this.db.prepare('SELECT id FROM carnival_like_events WHERE id = ?').get(likeId);
      if (existing) {
        return this.getCarnivalLikes();
      }
      const current = this.getCarnivalLikes();
      if (current >= maxEvents) {
        throw Object.assign(new Error('counter_capacity'), { status: 503, code: 'counter_capacity' });
      }
      const charge = (scope, windowSec, limit) => {
        let epoch = Math.floor(nowSec / windowSec);
        const prev = this.db.prepare('SELECT epoch, n FROM tap_budgets WHERE scope = ?').get(scope);
        let n = 0;
        if (prev && prev.epoch >= epoch) {
          epoch = prev.epoch;
          n = prev.n;
        }
        if (n >= limit) {
          const retryAfter = Math.max(1, (epoch + 1) * windowSec - nowSec);
          throw Object.assign(new Error('rate_limited'), { status: 429, code: 'rate_limited', retryAfter });
        }
        this.db.prepare(`
          INSERT INTO tap_budgets(scope, epoch, n) VALUES (?, ?, ?)
          ON CONFLICT(scope) DO UPDATE SET epoch = excluded.epoch, n = excluded.n
        `).run(scope, epoch, n + 1);
      };
      charge('minute:carnival_like', 60, perMinute);
      charge('hour:carnival_like', 3600, perHour);

      this.db.prepare('INSERT INTO carnival_like_events(id) VALUES (?)').run(likeId);
      this.db.prepare('UPDATE carnival_like_totals SET n = n + 1 WHERE id = 1').run();
      return current + 1;
    });
  }

  // --- Raffle state (meta table key 'raffle_state_v1') ---
  getRaffleState() {
    const raw = this.getMeta('raffle_state_v1');
    if (!raw) return { status: 'idle', round: 0, draw: null };
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return { status: 'idle', round: 0, draw: null };
      }
      const isDrawn = parsed.status === 'drawn' && parsed.draw && typeof parsed.draw === 'object';
      return {
        status: isDrawn ? 'drawn' : 'idle',
        round: Number.isInteger(parsed.round) && parsed.round >= 0 ? parsed.round : 0,
        draw: isDrawn ? parsed.draw : null
      };
    } catch (_) {
      return { status: 'idle', round: 0, draw: null };
    }
  }

  async saveRaffleDraw(drawOrBuilder) {
    const { result } = await this.runPolicyMutation(() => {
      const cur = this.getRaffleState();
      const nextRound = (cur.round || 0) + 1;
      const drawObj = typeof drawOrBuilder === 'function'
        ? drawOrBuilder(nextRound)
        : drawOrBuilder;
      const payload = {
        status: 'drawn',
        round: drawObj.round,
        draw: drawObj
      };
      this.db.prepare(
        "INSERT INTO meta(key, value) VALUES ('raffle_state_v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(JSON.stringify(payload));
      return this.getRaffleState();
    });
    return result;
  }

  async updateRafflePrizeChoice(prizeChoice) {
    if (prizeChoice !== null && prizeChoice !== 'chatgpt_plus' && prizeChoice !== 'gemini_pro') {
      throw Object.assign(new Error('invalid_prize_choice'), { status: 400, code: 'invalid_prize_choice' });
    }
    const { result } = await this.runPolicyMutation(() => {
      const cur = this.getRaffleState();
      if (cur.status !== 'drawn' || !cur.draw) {
        throw Object.assign(new Error('raffle_not_drawn'), { status: 409, code: 'raffle_not_drawn' });
      }
      cur.draw.prizeChoice = prizeChoice;
      this.db.prepare(
        "INSERT INTO meta(key, value) VALUES ('raffle_state_v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(JSON.stringify(cur));
      return this.getRaffleState();
    });
    return result;
  }

  async resetRaffleState() {
    const { result } = await this.runPolicyMutation(() => {
      const cur = this.getRaffleState();
      const payload = {
        status: 'idle',
        round: cur.round,
        draw: null
      };
      this.db.prepare(
        "INSERT INTO meta(key, value) VALUES ('raffle_state_v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(JSON.stringify(payload));
      return this.getRaffleState();
    });
    return result;
  }

  // --- Backup helper ---
  vacuumInto(destPath) {
    const escaped = String(destPath).replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
  }

  checkpointWal() {
    if (this.closed) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (_) {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    this.db.close();
  }
}

module.exports = {
  APP_SCHEMA_VERSION,
  MAX_DEVICES_HARD_CAP,
  CURRENT_CONSENT_NOTICE_VERSION,
  APPROVED_AVATAR_COLORS,
  TAP_CHARACTERS,
  sha256Hex,
  randomHex,
  PortalDatabase
};
