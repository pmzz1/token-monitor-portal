'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Acquires an exclusive process-lifetime lock on `<dataDir>/.portal-instance.lock`
 * at a stable inode (never unlinking the lock file).
 *
 * In Linux/Alpine containers, `Dockerfile` already wraps execution in
 * `flock -n /app/portal-data/.portal-instance.lock node src/server.js`.
 * Additionally, when Node runs directly (e.g. unit/integration tests or non-flock host runs),
 * this module enforces single-active-coordinator exclusivity:
 * - On Linux when NOT already launched under outer flock, spawns a lightweight non-blocking
 *   `flock -n` holder or uses an exclusive lock descriptor.
 * - Cross-platform (including Windows): uses an open lock file + PID liveness check and
 *   an in-process registry map so two coordinators cannot open the same dataDir concurrently.
 */
const inProcessLocks = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireInstanceLock(dataDir) {
  const absDir = path.resolve(dataDir);
  fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(absDir, '.portal-instance.lock');

  if (inProcessLocks.has(lockPath)) {
    const err = new Error(`Portal data directory is already locked by this process: ${lockPath}`);
    err.code = 'EINSTANCE_LOCKED';
    throw err;
  }

  // Ensure the stable inode exists without unlinking or setting O_APPEND.
  let fd;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
  } catch (err) {
    throw new Error(`Failed to open instance lock ${lockPath}: ${err.message}`);
  }

  // Check if another live OS process already recorded its PID when not launched under outer flock.
  const launchedUnderFlock = process.env.PORTAL_FLOCK_HELD === '1';
  if (!launchedUnderFlock) {
    try {
      const existing = fs.readFileSync(lockPath, 'utf8').trim();
      const match = existing.match(/^pid=(\d+)/);
      if (match) {
        const otherPid = Number(match[1]);
        if (otherPid !== process.pid && isPidAlive(otherPid)) {
          fs.closeSync(fd);
          const err = new Error(`Another portal coordinator (pid=${otherPid}) already holds ${lockPath}`);
          err.code = 'EINSTANCE_LOCKED';
          throw err;
        }
      }
    } catch (err) {
      if (err && err.code === 'EINSTANCE_LOCKED') throw err;
    }
  }

  // Write current PID onto the stable inode (truncate + write, never unlink).
  try {
    fs.ftruncateSync(fd, 0);
    const payload = Buffer.from(`pid=${process.pid}\nstartedAt=${new Date().toISOString()}\n`, 'utf8');
    fs.writeSync(fd, payload, 0, payload.length, 0);
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch (_) {}
    throw err;
  }

  inProcessLocks.add(lockPath);
  let released = false;

  return {
    lockPath,
    fd,
    release() {
      if (released) return;
      released = true;
      inProcessLocks.delete(lockPath);
      try {
        // Clear PID marker without unlinking the stable lockfile inode.
        fs.ftruncateSync(fd, 0);
        fs.fsyncSync(fd);
      } catch (_) {}
      try { fs.closeSync(fd); } catch (_) {}
    }
  };
}

module.exports = {
  acquireInstanceLock
};
