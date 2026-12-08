'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { writeFileAtomicSync, unlinkManyAndSyncDirSync } = require('./fsUtil');

const MAX_AVATAR_BYTES = 262_144; // 256 KiB
const MAX_QUEUE_WAITERS = 4;
const BODY_READ_TIMEOUT_MS = 5000;
const WORKER_DEADLINE_MS = 3000;
const AVATAR_ID_RE = /^[a-f0-9]{32}$/;

class AvatarService {
  constructor({ db, dataDir, onVisibilityChanged = null }) {
    this.db = db;
    this.dataDir = path.resolve(dataDir);
    this.avatarsDir = path.join(this.dataDir, 'avatars');
    this.onVisibilityChanged = onVisibilityChanged;
    fs.mkdirSync(this.avatarsDir, { recursive: true, mode: 0o700 });

    // Revision-checked in-memory visibility gate map (zero SQLite scan on public GET/HEAD)
    // avatarId -> { ownerType: 'user'|'owner', userId, active, visible, revision }
    this.avatarGateMap = new Map();
    this.gateRevision = 0;

    // Pre-buffer read-and-worker permit pool: 1 active + up to 4 queued waiters
    this.activePermits = 0;
    this.maxPermits = 1 + MAX_QUEUE_WAITERS;
    this.workerBusy = false;
    this.workerQueue = [];
    this.worker = null;
    this.workerJobSeq = 0;
    this.currentJob = null;
    this.closed = false;

    // Active staged avatar files (skipped by orphan GC while write+commit is in flight)
    this.stagedPaths = new Set();

    this.syncGateMapFromDb();
  }

  /**
   * Synchronously rebuilds/updates `avatarGateMap` in the same event-loop tick as DB commit
   * (zero intervening `await` gap!).
   */
  syncGateMapFromDb() {
    this.gateRevision += 1;
    const rev = this.gateRevision;
    this.avatarGateMap.clear();

    const owner = this.db.getOwnerSettings();
    if (owner && owner.avatarId) {
      this.avatarGateMap.set(owner.avatarId, {
        ownerType: 'owner',
        userId: 'owner',
        active: true,
        visible: Boolean(owner.showOnLeaderboard),
        revision: rev
      });
    }

    const users = this.db.listUsers({ includeDeleted: false });
    for (const u of users) {
      if (!u.avatarId) continue;
      this.avatarGateMap.set(u.avatarId, {
        ownerType: 'user',
        userId: u.userId,
        active: u.status === 'active',
        visible: u.status === 'active' && Boolean(u.showOnLeaderboard),
        revision: rev
      });
    }
    return rev;
  }

  isPublicAvatarAuthorized(avatarId) {
    if (typeof avatarId !== 'string' || !AVATAR_ID_RE.test(avatarId)) return null;
    const entry = this.avatarGateMap.get(avatarId);
    if (!entry || !entry.active || !entry.visible) return null;
    return entry;
  }

  _ensureWorker() {
    if (this.closed) throw new Error('avatar_service_closed');
    if (this.worker) return this.worker;
    const w = new Worker(path.join(__dirname, 'avatarWorker.js'));
    w.on('message', (msg) => {
      if (!this.currentJob || this.currentJob.id !== msg.id) return;
      const job = this.currentJob;
      this.currentJob = null;
      this.workerBusy = false;
      clearTimeout(job.timer);
      if (msg.ok) {
        job.resolve({ png: Buffer.from(msg.png), width: msg.width, height: msg.height });
      } else {
        job.reject(Object.assign(new Error(msg.error || 'png_invalid'), { status: msg.error === 'png_too_large' || msg.error === 'png_output_too_large' ? 413 : 400, code: msg.error || 'png_invalid' }));
      }
      this._pumpWorkerQueue();
    });
    w.on('error', (err) => {
      if (this.worker === w) this.worker = null;
      if (this.currentJob) {
        const job = this.currentJob;
        this.currentJob = null;
        this.workerBusy = false;
        clearTimeout(job.timer);
        job.reject(Object.assign(new Error('avatar_worker_error'), { status: 500, code: 'avatar_worker_error', cause: err }));
      }
      this._pumpWorkerQueue();
    });
    w.on('exit', () => {
      if (this.worker === w) this.worker = null;
      if (this.currentJob) {
        const job = this.currentJob;
        this.currentJob = null;
        this.workerBusy = false;
        clearTimeout(job.timer);
        job.reject(Object.assign(new Error('avatar_worker_exited'), { status: 503, code: 'avatar_worker_exited' }));
      }
      if (!this.closed) this._pumpWorkerQueue();
    });
    this.worker = w;
    return w;
  }

  _pumpWorkerQueue() {
    if (this.closed || this.workerBusy || this.workerQueue.length === 0) return;
    const nextJob = this.workerQueue.shift();
    if (nextJob.cancelled) {
      this._pumpWorkerQueue();
      return;
    }
    this.workerBusy = true;
    this.currentJob = nextJob;
    try {
      const w = this._ensureWorker();
      w.postMessage({ id: nextJob.id, buffer: nextJob.buffer });
    } catch (err) {
      this.currentJob = null;
      this.workerBusy = false;
      clearTimeout(nextJob.timer);
      nextJob.reject(err);
      this._pumpWorkerQueue();
    }
  }

  /**
   * Acquires pre-buffer read-and-worker permit (max 1 active + 4 queued).
   * Must be released immediately upon worker completion or cancellation.
   */
  acquireReadWorkerPermit() {
    if (this.closed || this.activePermits >= this.maxPermits) {
      return null;
    }
    this.activePermits += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activePermits = Math.max(0, this.activePermits - 1);
      }
    };
  }

  /**
   * Processes raw PNG buffer in bounded worker_threads pool.
   * `deadlineMs` (default 3000ms) covers BOTH queue wait AND worker execution!
   * On timeout/cancellation, terminates and respawns the worker so capacity is immediately reclaimed.
   */
  processPngInWorker(rawBuf, { deadlineMs = WORKER_DEADLINE_MS, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        return reject(Object.assign(new Error('avatar_service_closed'), { status: 503, code: 'avatar_service_closed' }));
      }
      if (this.workerQueue.length >= MAX_QUEUE_WAITERS && this.workerBusy) {
        return reject(Object.assign(new Error('avatar_queue_full'), { status: 503, code: 'avatar_queue_full' }));
      }
      const id = ++this.workerJobSeq;
      const job = {
        id,
        buffer: rawBuf,
        cancelled: false,
        resolve,
        reject,
        timer: null
      };

      const cancelJob = (code, status) => {
        if (job.cancelled) return;
        job.cancelled = true;
        clearTimeout(job.timer);
        const qIdx = this.workerQueue.indexOf(job);
        if (qIdx !== -1) {
          this.workerQueue.splice(qIdx, 1);
        }
        if (this.currentJob === job) {
          this.currentJob = null;
          this.workerBusy = false;
          // Terminate & clear worker so CPU/slot capacity is reclaimed immediately!
          const staleWorker = this.worker;
          this.worker = null;
          if (staleWorker) {
            staleWorker.terminate().catch(() => {});
          }
          this._pumpWorkerQueue();
        }
        reject(Object.assign(new Error(code), { status, code }));
      };

      job.timer = setTimeout(() => cancelJob('avatar_processing_timeout', 503), deadlineMs);
      job.timer.unref();

      if (signal) {
        if (signal.aborted) {
          return cancelJob('avatar_upload_aborted', 499);
        }
        signal.addEventListener('abort', () => cancelJob('avatar_upload_aborted', 499), { once: true });
      }

      this.workerQueue.push(job);
      this._pumpWorkerQueue();
    });
  }

  /**
   * Full authenticated user avatar upload flow:
   * 1. Pre-buffer permit acquired by caller (with 5s body read timeout), passed in here and released immediately after worker finishes/cancels!
   * 2. Durable file write -> fsync -> rename -> fsync(avatarsDir).
   * 3. Conditional SQLite UPDATE inside `backupPublishGate` asserting status/key_hash/policy_generation.
   * 4. Synchronous same-tick `syncGateMapFromDb()`.
   * 5. On conflict (`changes === 0`), clean up unreferenced `<new_id>.png` and return 409/401.
   */
  async commitCanonicalUserAvatar({
    userId,
    expectedKeyHash,
    expectedGeneration,
    rawPngBuffer,
    permit,
    workerDeadlineMs = WORKER_DEADLINE_MS,
    testHooks = null
  }) {
    let canonical;
    try {
      canonical = await this.processPngInWorker(rawPngBuffer, { deadlineMs: workerDeadlineMs });
    } finally {
      // Release read-and-worker permit immediately upon worker completion or cancellation!
      if (permit) permit.release();
    }

    // Disk write & fsync run OUTSIDE any per-subject lock so admin DELETE / key rotation
    // can immediately bump policy_generation in SQLite and cancel this in-flight upload!
    const pre = this.db.getUserById(userId);
    if (!pre || pre.status !== 'active' || pre.keyHash !== expectedKeyHash || pre.policyGeneration !== expectedGeneration) {
      throw Object.assign(new Error('avatar_authorization_stale'), { status: 409, code: 'avatar_authorization_stale' });
    }

    const newAvatarId = crypto.randomBytes(16).toString('hex');
    const newPath = path.join(this.avatarsDir, `${newAvatarId}.png`);
    this.stagedPaths.add(newPath);

    try {
      writeFileAtomicSync(newPath, canonical.png, { mode: 0o600 });

      if (testHooks && typeof testHooks.onAfterDurableBeforeCommit === 'function') {
        await testHooks.onAfterDurableBeforeCommit({ userId, newAvatarId, newPath });
      }

      const commitRes = await this.db.commitUserAvatarConditional(userId, {
        expectedKeyHash,
        expectedGeneration,
        newAvatarId
      });

      if (!commitRes.committed) {
        // Stale authorization (e.g. key rotation or admin delete happened during write/fsync):
        // Leave DB & avatarGateMap untouched and unlink the unreferenced file!
        unlinkManyAndSyncDirSync([newPath], this.avatarsDir);
        throw Object.assign(new Error('avatar_authorization_stale'), { status: 409, code: 'avatar_authorization_stale' });
      }

      // Zero-gap synchronous update in same event-loop tick right after DB commit!
      this.syncGateMapFromDb();
      if (typeof this.onVisibilityChanged === 'function') {
        this.onVisibilityChanged('avatar_update');
      }

      if (commitRes.oldAvatarId && commitRes.oldAvatarId !== newAvatarId) {
        const oldPath = path.join(this.avatarsDir, `${commitRes.oldAvatarId}.png`);
        unlinkManyAndSyncDirSync([oldPath], this.avatarsDir);
      }

      return { avatarId: newAvatarId, width: canonical.width, height: canonical.height, user: commitRes.user };
    } catch (err) {
      if (err && err.code !== 'avatar_authorization_stale') {
        try { unlinkManyAndSyncDirSync([newPath], this.avatarsDir); } catch (_) {}
      }
      throw err;
    } finally {
      this.stagedPaths.delete(newPath);
    }
  }

  async commitCanonicalOwnerAvatar({ expectedGeneration, rawPngBuffer, permit, workerDeadlineMs = WORKER_DEADLINE_MS, testHooks = null }) {
    let canonical;
    try {
      canonical = await this.processPngInWorker(rawPngBuffer, { deadlineMs: workerDeadlineMs });
    } finally {
      if (permit) permit.release();
    }

    const newAvatarId = crypto.randomBytes(16).toString('hex');
    const newPath = path.join(this.avatarsDir, `${newAvatarId}.png`);
    this.stagedPaths.add(newPath);
    try {
      writeFileAtomicSync(newPath, canonical.png, { mode: 0o600 });
      if (testHooks && typeof testHooks.onAfterDurableBeforeCommit === 'function') {
        await testHooks.onAfterDurableBeforeCommit({ owner: true, newAvatarId, newPath });
      }
      const commitRes = await this.db.commitOwnerAvatarConditional({ expectedGeneration, newAvatarId });
      if (!commitRes.committed) {
        unlinkManyAndSyncDirSync([newPath], this.avatarsDir);
        throw Object.assign(new Error('avatar_authorization_stale'), { status: 409, code: 'avatar_authorization_stale' });
      }
      this.syncGateMapFromDb();
      if (typeof this.onVisibilityChanged === 'function') {
        this.onVisibilityChanged('owner_avatar_update');
      }
      if (commitRes.oldAvatarId && commitRes.oldAvatarId !== newAvatarId) {
        unlinkManyAndSyncDirSync([path.join(this.avatarsDir, `${commitRes.oldAvatarId}.png`)], this.avatarsDir);
      }
      return { avatarId: newAvatarId, width: canonical.width, height: canonical.height, owner: commitRes.owner };
    } catch (err) {
      if (err && err.code !== 'avatar_authorization_stale') {
        try { unlinkManyAndSyncDirSync([newPath], this.avatarsDir); } catch (_) {}
      }
      throw err;
    } finally {
      this.stagedPaths.delete(newPath);
    }
  }

  async deleteUserAvatar(userId) {
    const res = await this.db.deleteUserAvatar(userId);
    this.syncGateMapFromDb();
    if (typeof this.onVisibilityChanged === 'function') {
      this.onVisibilityChanged('avatar_delete');
    }
    if (res.oldAvatarId) {
      unlinkManyAndSyncDirSync([path.join(this.avatarsDir, `${res.oldAvatarId}.png`)], this.avatarsDir);
    }
    return res;
  }

  async deleteOwnerAvatar() {
    const res = await this.db.deleteOwnerAvatar();
    this.syncGateMapFromDb();
    if (typeof this.onVisibilityChanged === 'function') {
      this.onVisibilityChanged('owner_avatar_delete');
    }
    if (res.oldAvatarId) {
      unlinkManyAndSyncDirSync([path.join(this.avatarsDir, `${res.oldAvatarId}.png`)], this.avatarsDir);
    }
    return res;
  }

  /**
   * Public visibility-gated avatar read with post-read / pre-writeHead recheck.
   */
  async readPublicAvatarBuffer(avatarId, { testHooks = null } = {}) {
    const firstCheck = this.isPublicAvatarAuthorized(avatarId);
    if (!firstCheck) return null;

    const filePath = path.join(this.avatarsDir, `${avatarId}.png`);
    let buf;
    try {
      buf = await fsp.readFile(filePath);
    } catch (_) {
      return null;
    }

    if (testHooks && typeof testHooks.onAfterReadBeforeWriteHead === 'function') {
      await testHooks.onAfterReadBeforeWriteHead({ avatarId, initialRev: firstCheck.revision });
    }

    // Re-check visibility gate IMMEDIATELY before committing response headers!
    const secondCheck = this.isPublicAvatarAuthorized(avatarId);
    if (!secondCheck) return null;

    return buf;
  }

  async readOwnAvatarBuffer(avatarId) {
    if (!avatarId || !AVATAR_ID_RE.test(avatarId)) return null;
    try {
      return await fsp.readFile(path.join(this.avatarsDir, `${avatarId}.png`));
    } catch (_) {
      return null;
    }
  }

  cleanupOrphanAvatars() {
    if (!fs.existsSync(this.avatarsDir)) return 0;
    const referenced = new Set();
    const owner = this.db.getOwnerSettings();
    if (owner.avatarId) referenced.add(`${owner.avatarId}.png`);
    for (const u of this.db.listUsers({ includeDeleted: false })) {
      if (u.avatarId) referenced.add(`${u.avatarId}.png`);
    }
    const stale = [];
    for (const file of fs.readdirSync(this.avatarsDir)) {
      const full = path.join(this.avatarsDir, file);
      if (this.stagedPaths.has(full)) continue;
      if (file.includes('.tmp.')) continue; // skip active atomic tmp
      if (!referenced.has(file)) stale.push(full);
    }
    if (stale.length > 0) {
      unlinkManyAndSyncDirSync(stale, this.avatarsDir);
    }
    return stale.length;
  }

  getMetrics() {
    return {
      activePermits: this.activePermits,
      workerBusy: this.workerBusy,
      workerQueueLength: this.workerQueue.length,
      gatedAvatarsCount: this.avatarGateMap.size
    };
  }

  async close() {
    this.closed = true;
    for (const job of this.workerQueue.splice(0)) {
      clearTimeout(job.timer);
      job.reject(Object.assign(new Error('avatar_service_closed'), { status: 503, code: 'avatar_service_closed' }));
    }
    if (this.currentJob) {
      clearTimeout(this.currentJob.timer);
      this.currentJob.reject(Object.assign(new Error('avatar_service_closed'), { status: 503, code: 'avatar_service_closed' }));
      this.currentJob = null;
    }
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      await w.terminate().catch(() => {});
    }
  }
}

module.exports = {
  MAX_AVATAR_BYTES,
  BODY_READ_TIMEOUT_MS,
  WORKER_DEADLINE_MS,
  AVATAR_ID_RE,
  AvatarService
};
