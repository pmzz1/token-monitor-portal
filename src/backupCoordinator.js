'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { copyFileDurableSync, fsyncDirSync, writeFileAtomicSync, unlinkManyAndSyncDirSync } = require('./fsUtil');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeRmSync(targetPath) {
  try { fs.rmSync(targetPath, { recursive: true, force: true }); } catch (_) {}
}

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
}

class BackupCoordinator {
  constructor({
    db,
    dataDir,
    ownerDataFile = '',
    fetchOwnerSnapshot = null,
    retentionDays = 7,
    pendingWaitMs = 10000,
    maxRetries = 3
  }) {
    this.db = db;
    this.dataDir = path.resolve(dataDir);
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.ownerDataFile = ownerDataFile;
    this.fetchOwnerSnapshot = fetchOwnerSnapshot;
    this.retentionDays = retentionDays;
    this.pendingWaitMs = pendingWaitMs;
    this.maxRetries = maxRetries;
    this.backupRunning = false;
    this.activeStagingDir = null;
    fs.mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
  }

  cleanupAbandonedStagingDirs() {
    if (this.backupRunning) return 0;
    let cleaned = 0;
    if (!fs.existsSync(this.backupsDir)) return 0;
    for (const entry of fs.readdirSync(this.backupsDir)) {
      if (!entry.startsWith('.staging-')) continue;
      const full = path.join(this.backupsDir, entry);
      if (full === this.activeStagingDir) continue;
      safeRmSync(full);
      cleaned += 1;
    }
    if (cleaned > 0) fsyncDirSync(this.backupsDir);
    return cleaned;
  }

  _hasPendingTransitions() {
    const pending = this.db.listUsersBySyncModes(['downgrade_pending', 'upgrade_pending']);
    return pending.length > 0;
  }

  async _waitForPendingTransitions() {
    const deadline = Date.now() + this.pendingWaitMs;
    while (this._hasPendingTransitions()) {
      if (Date.now() >= deadline) {
        const err = new Error('pending_transition_timeout');
        err.status = 409;
        err.code = 'pending_transition_timeout';
        throw err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  _captureReferenceVector() {
    const r0 = this.db.getPolicyBackupRev();
    const users = this.db.listUsers({ includeDeleted: true });
    const owner = this.db.getOwnerSettings();
    const pending = users.filter((u) => u.syncMode === 'downgrade_pending' || u.syncMode === 'upgrade_pending');
    return { r0, users, owner, hasPending: pending.length > 0 };
  }

  _readStagedDbRevAndPending(stagedDbPath) {
    const ro = new DatabaseSync(stagedDbPath, { readOnly: true });
    try {
      const revRow = ro.prepare("SELECT value FROM meta WHERE key = 'policy_backup_rev'").get();
      const pendingRow = ro.prepare("SELECT COUNT(*) AS cnt FROM users WHERE sync_mode IN ('downgrade_pending','upgrade_pending')").get();
      const rStaged = revRow ? Number(revRow.value) : -1;
      const pendingCount = pendingRow ? Number(pendingRow.cnt) : 0;
      return { rStaged, pendingCount };
    } finally {
      ro.close();
    }
  }

  _pruneOldBackups() {
    const cutoffMs = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    const entries = fs.readdirSync(this.backupsDir)
      .filter((name) => name.startsWith('backup-'))
      .map((name) => {
        const full = path.join(this.backupsDir, name);
        const st = fs.statSync(full);
        return { name, full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    // Always keep at least the latest backup even if clock jumps, prune older than retentionDays.
    for (let i = 1; i < entries.length; i += 1) {
      if (entries[i].mtimeMs < cutoffMs) {
        safeRmSync(entries[i].full);
      }
    }
    fsyncDirSync(this.backupsDir);
  }

  /**
   * Executes single-flight atomic backup capture and publication.
   * `testHooks` (optional, for Test 5):
   * - `onAfterVacuumBeforeLock({ r0, stagedDbPath, stagingDir })`: async pause before acquiring `backupPublishGate`
   * - `onAfterValidationBeforeRename({ r0, rStaged, r1, stagingDir, publishedDir })`: async pause INSIDE `backupPublishGate` right before rename
   */
  async runBackup(testHooks = null) {
    if (this.backupRunning) {
      const err = new Error('backup_in_progress');
      err.status = 409;
      err.code = 'backup_in_progress';
      throw err;
    }

    this.backupRunning = true;
    try {
      // Clean any abandoned staging dirs from prior crashes while we own single-flight.
      for (const entry of fs.readdirSync(this.backupsDir)) {
        if (entry.startsWith('.staging-')) {
          safeRmSync(path.join(this.backupsDir, entry));
        }
      }

      for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
        await this._waitForPendingTransitions();

        const runId = `${formatBackupTimestamp()}-${crypto.randomBytes(4).toString('hex')}`;
        const stagingDir = path.join(this.backupsDir, `.staging-${runId}`);
        this.activeStagingDir = stagingDir;
        fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

        try {
          const { r0, users, owner, hasPending } = this._captureReferenceVector();
          if (hasPending) {
            safeRmSync(stagingDir);
            continue;
          }

          // 1. Consistent SQLite snapshot via VACUUM INTO
          const stagedDbPath = path.join(stagingDir, 'registry.db');
          this.db.vacuumInto(stagedDbPath);
          try { fs.chmodSync(stagedDbPath, 0o600); } catch (_) {}
          const dbBuf = fs.readFileSync(stagedDbPath);
          const filesManifest = {
            'registry.db': { sha256: sha256Buffer(dbBuf), bytes: dbBuf.byteLength }
          };

          // 2. Copy ONLY pinned files referenced by V0
          const tenantsOut = path.join(stagingDir, 'tenants');
          const avatarsOut = path.join(stagingDir, 'avatars');
          fs.mkdirSync(tenantsOut, { recursive: true, mode: 0o700 });
          fs.mkdirSync(avatarsOut, { recursive: true, mode: 0o700 });

          const referencedAvatars = new Set();
          if (owner.avatarId) referencedAvatars.add(owner.avatarId);

          for (const u of users) {
            if (u.status === 'deleted') continue;
            if (u.avatarId) referencedAvatars.add(u.avatarId);
            const tDir = path.join(this.dataDir, 'tenants', u.userId);
            const expectedFile = u.syncMode === 'full' ? 'devices.json' : 'minimal.json';
            const srcFile = path.join(tDir, expectedFile);
            if (fs.existsSync(srcFile)) {
              const rel = `tenants/${u.userId}/${expectedFile}`;
              const dstFile = path.join(stagingDir, rel);
              const buf = copyFileDurableSync(srcFile, dstFile, 0o600);
              filesManifest[rel] = { sha256: sha256Buffer(buf), bytes: buf.byteLength };
            }
          }

          for (const avatarId of referencedAvatars) {
            const srcAvatar = path.join(this.dataDir, 'avatars', `${avatarId}.png`);
            if (fs.existsSync(srcAvatar)) {
              const rel = `avatars/${avatarId}.png`;
              const dstAvatar = path.join(stagingDir, rel);
              const buf = copyFileDurableSync(srcAvatar, dstAvatar, 0o600);
              filesManifest[rel] = { sha256: sha256Buffer(buf), bytes: buf.byteLength };
            }
          }

          // 3. Optional Owner Hub devices.json snapshot
          if (this.ownerDataFile && fs.existsSync(this.ownerDataFile)) {
            const dstOwner = path.join(stagingDir, 'owner-devices.json');
            const buf = copyFileDurableSync(this.ownerDataFile, dstOwner, 0o600);
            filesManifest['owner-devices.json'] = { sha256: sha256Buffer(buf), bytes: buf.byteLength };
          } else if (typeof this.fetchOwnerSnapshot === 'function') {
            try {
              const ownerSnap = await this.fetchOwnerSnapshot();
              if (ownerSnap) {
                const dstOwner = path.join(stagingDir, 'owner-snapshot.json');
                const content = Buffer.from(JSON.stringify(ownerSnap), 'utf8');
                writeFileAtomicSync(dstOwner, content, { mode: 0o600 });
                filesManifest['owner-snapshot.json'] = { sha256: sha256Buffer(content), bytes: content.byteLength };
              }
            } catch (_) {
              // Non-fatal: portal backup still captures registry + tenants + avatars
            }
          }

          // 4. Read staged DB revision & confirm zero pending transitions in staged snapshot
          const { rStaged, pendingCount } = this._readStagedDbRevAndPending(stagedDbPath);

          const manifest = {
            schemaVersion: Number(this.db.getMeta('min_compatible_schema_version') || 2),
            capturedAt: new Date().toISOString(),
            policyBackupRevStart: r0,
            policyBackupRevStaged: rStaged,
            files: filesManifest
          };
          writeFileAtomicSync(path.join(stagingDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
          fsyncDirSync(stagingDir);

          if (testHooks && typeof testHooks.onAfterVacuumBeforeLock === 'function') {
            await testHooks.onAfterVacuumBeforeLock({ r0, rStaged, stagedDbPath, stagingDir, attempt });
          }

          // 5. Atomic three-way check + rename publication INSIDE backupPublishGate
          const publishedDir = path.join(this.backupsDir, `backup-${runId}-r${r0}`);
          const pubResult = await this.db.runWithBackupGate(async () => {
            const r1 = this.db.getPolicyBackupRev();
            if (pendingCount > 0 || r0 !== rStaged || rStaged !== r1) {
              return { published: false, r0, rStaged, r1, pendingCount };
            }
            if (testHooks && typeof testHooks.onAfterValidationBeforeRename === 'function') {
              await testHooks.onAfterValidationBeforeRename({ r0, rStaged, r1, stagingDir, publishedDir, attempt });
            }
            fs.renameSync(stagingDir, publishedDir);
            fsyncDirSync(this.backupsDir);
            return { published: true, r0, rStaged, r1, publishedDir };
          });

          this.activeStagingDir = null;
          if (pubResult.published) {
            this._pruneOldBackups();
            return {
              ok: true,
              attempt,
              policyBackupRev: pubResult.r1,
              backupDir: path.basename(pubResult.publishedDir),
              fileCount: Object.keys(filesManifest).length
            };
          }

          // Mismatch: discard entire staging tree and retry whole capture.
          safeRmSync(stagingDir);
        } catch (err) {
          this.activeStagingDir = null;
          safeRmSync(stagingDir);
          throw err;
        }
      }

      const conflictErr = new Error('backup_contention_exhausted');
      conflictErr.status = 409;
      conflictErr.code = 'backup_contention_exhausted';
      throw conflictErr;
    } finally {
      this.activeStagingDir = null;
      this.backupRunning = false;
    }
  }
}

/**
 * Mandatory M1/C3 offline/pre-ingress restore reconciliation.
 * Runs BEFORE constructing any Hub or rebuilding any tenant_public_cache.
 *
 * `authoritativeLog`: null (unknown post-backup state -> fail-closed across all dimensions)
 * or `{ revocations: [...], deletedUsers: [...], downgradedToMinimal: [...], hiddenUsers: [...], ownerVisible: boolean|null, disabledInvites: [...], activeAvatarByUser: Map }`
 */
async function reconcileRestoredData({
  dataDir,
  db,
  scrubFullToMinimalFn,
  rebuildMinimalCacheFn,
  authoritativeLog = null
}) {
  const absDir = path.resolve(dataDir);
  const tenantsRoot = path.join(absDir, 'tenants');
  const avatarsRoot = path.join(absDir, 'avatars');
  fs.mkdirSync(tenantsRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(avatarsRoot, { recursive: true, mode: 0o700 });

  // 1. Always invalidate all historical admin sessions immediately.
  db.clearAllAdminSessions();

  const allUsers = db.listUsers({ includeDeleted: true });
  const now = new Date().toISOString();

  if (!authoritativeLog) {
    // Fail-closed default when post-backup authoritative records are unavailable:
    // - Disable all uncertain active users
    // - Hide all uncertain users AND Owner (makes public avatars 404)
    // - Deactivate all invites
    // - Treat unproven `full` consent as unproven -> transition to `downgrade_pending` and scrub!
    await db.runPolicyMutation(() => {
      db.db.prepare("UPDATE invites SET active = 0 WHERE active = 1").run();
      db.db.prepare("UPDATE owner_settings SET show_on_leaderboard = 0, policy_generation = policy_generation + 1, updated_at = ? WHERE id = 1").run(now);
      for (const u of allUsers) {
        if (u.status === 'deleted') continue;
        const nextMode = u.syncMode === 'full' ? 'downgrade_pending' : u.syncMode;
        db.db.prepare(`
          UPDATE users
          SET status = 'disabled', show_on_leaderboard = 0, sync_mode = ?,
              policy_generation = policy_generation + 1, updated_at = ?
          WHERE user_id = ?
        `).run(nextMode, now, u.userId);
      }
      db.db.prepare('DELETE FROM tenant_public_cache').run();
      if (typeof db.bumpAllPublicCacheRevs === 'function') db.bumpAllPublicCacheRevs();
    });
  } else {
    // Replay authoritative post-backup changes first.
    await db.runPolicyMutation(() => {
      for (const invId of (authoritativeLog.disabledInvites || [])) {
        db.db.prepare('UPDATE invites SET active = 0 WHERE invite_id = ?').run(invId);
      }
      if (authoritativeLog.ownerVisible === false || authoritativeLog.ownerVisible === null) {
        db.db.prepare("UPDATE owner_settings SET show_on_leaderboard = 0, policy_generation = policy_generation + 1, updated_at = ? WHERE id = 1").run(now);
      }
      for (const uid of (authoritativeLog.revokedUsers || [])) {
        db.db.prepare("UPDATE users SET status = 'disabled', policy_generation = policy_generation + 1, updated_at = ? WHERE user_id = ? AND status != 'deleted'").run(now, uid);
      }
      for (const uid of (authoritativeLog.hiddenUsers || [])) {
        db.db.prepare("UPDATE users SET show_on_leaderboard = 0, policy_generation = policy_generation + 1, updated_at = ? WHERE user_id = ?").run(now, uid);
      }
      for (const uid of (authoritativeLog.downgradedToMinimal || [])) {
        db.db.prepare("UPDATE users SET sync_mode = 'minimal', policy_generation = policy_generation + 1, updated_at = ? WHERE user_id = ? AND status != 'deleted'").run(now, uid);
      }
      for (const uid of (authoritativeLog.deletedUsers || [])) {
        const tNick = `__deleted_${uid}`;
        db.db.prepare(`
          UPDATE users
          SET status = 'deleted', show_on_leaderboard = 0, avatar_id = NULL,
              nickname = ?, nickname_norm = ?, key_prefix = 'revoked',
              policy_generation = policy_generation + 1, updated_at = ?
          WHERE user_id = ?
        `).run(tNick, tNick, now, uid);
      }
      if (authoritativeLog.replacedAvatars) {
        for (const [uid, expectedAvatarId] of Object.entries(authoritativeLog.replacedAvatars)) {
          db.db.prepare('UPDATE users SET avatar_id = ?, policy_generation = policy_generation + 1, updated_at = ? WHERE user_id = ?')
            .run(expectedAvatarId || null, now, uid);
        }
      }
      db.db.prepare('DELETE FROM tenant_public_cache').run();
      if (typeof db.bumpAllPublicCacheRevs === 'function') db.bumpAllPublicCacheRevs();
    });
  }

  // 2. Scrub any `downgrade_pending` users and finish `upgrade_pending` users BEFORE building caches.
  const refreshedUsers = db.listUsers({ includeDeleted: true });
  const knownUserIds = new Set(refreshedUsers.map((u) => u.userId));
  const referencedAvatars = new Set();
  const owner = db.getOwnerSettings();
  if (owner.avatarId) referencedAvatars.add(owner.avatarId);

  for (const u of refreshedUsers) {
    const tDir = path.join(tenantsRoot, u.userId);

    if (u.status === 'deleted') {
      // Confirmed deleted user -> remove entire tenant directory and sync parent.
      if (fs.existsSync(tDir)) {
        safeRmSync(tDir);
      }
      db.deleteTenantPublicCache(u.userId);
      continue;
    }

    if (u.avatarId) referencedAvatars.add(u.avatarId);

    if (u.syncMode === 'downgrade_pending') {
      if (typeof scrubFullToMinimalFn === 'function') {
        await scrubFullToMinimalFn(u);
      }
      continue;
    }

    if (u.syncMode === 'upgrade_pending') {
      if (fs.existsSync(tDir)) {
        const staleMinimal = [path.join(tDir, 'minimal.json')];
        for (const name of fs.readdirSync(tDir)) {
          if (name.startsWith('minimal.json.tmp')) staleMinimal.push(path.join(tDir, name));
        }
        unlinkManyAndSyncDirSync(staleMinimal, tDir);
      }
      await db.finishUpgradeToFull(u.userId, u.policyGeneration);
      continue;
    }

    if (u.syncMode === 'minimal') {
      // Confirmed minimal user: PRESERVE valid minimal.json and remove ONLY stale full-mode files!
      // If minimal.json is absent while stale devices.json exists (e.g. post-backup downgrade replayed),
      // scrub devices.json into minimal.json first before removing devices.json.
      if (fs.existsSync(tDir)) {
        const minFile = path.join(tDir, 'minimal.json');
        const fullFile = path.join(tDir, 'devices.json');
        if (!fs.existsSync(minFile) && fs.existsSync(fullFile) && typeof scrubFullToMinimalFn === 'function') {
          await scrubFullToMinimalFn(u, { skipFinishDb: true });
        }
        const staleFull = [];
        for (const name of fs.readdirSync(tDir)) {
          if (name === 'devices.json' || name.startsWith('devices.json.tmp')) {
            staleFull.push(path.join(tDir, name));
          }
        }
        if (staleFull.length > 0) {
          unlinkManyAndSyncDirSync(staleFull, tDir);
        }
      }
      if (typeof rebuildMinimalCacheFn === 'function') {
        rebuildMinimalCacheFn(u);
      }
    }
  }

  // 3. Remove orphan tenant directories with no matching user row.
  for (const entry of fs.readdirSync(tenantsRoot)) {
    if (!knownUserIds.has(entry)) {
      safeRmSync(path.join(tenantsRoot, entry));
    }
  }
  fsyncDirSync(tenantsRoot);

  // 4. Remove unreferenced avatar files.
  const orphanAvatars = [];
  for (const file of fs.readdirSync(avatarsRoot)) {
    const m = file.match(/^([a-f0-9]{32})\.png$/);
    if (!m || !referencedAvatars.has(m[1])) {
      orphanAvatars.push(path.join(avatarsRoot, file));
    }
  }
  if (orphanAvatars.length > 0) {
    unlinkManyAndSyncDirSync(orphanAvatars, avatarsRoot);
  }
}

module.exports = {
  BackupCoordinator,
  reconcileRestoredData
};
