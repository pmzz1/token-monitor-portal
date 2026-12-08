'use strict';

const fs = require('node:fs');
const path = require('node:path');

let tmpSeq = 0;

class CorruptStoreError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'CorruptStoreError';
    this.code = 'corrupt_store';
    if (cause) this.cause = cause;
  }
}

function readJsonStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, value: null, raw: null };
    }
    throw new CorruptStoreError(`Failed to read ${path.basename(filePath)}: ${err.code || err.message}`, err);
  }
  if (!raw || !raw.trim()) {
    throw new CorruptStoreError(`Empty JSON store: ${path.basename(filePath)}`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CorruptStoreError(`Root JSON value must be an object: ${path.basename(filePath)}`);
    }
    return { exists: true, value: parsed, raw };
  } catch (err) {
    if (err instanceof CorruptStoreError) throw err;
    throw new CorruptStoreError(`Malformed JSON in ${path.basename(filePath)}: ${err.message}`, err);
  }
}

function fsyncDirSync(dirPath, faultHooks) {
  if (faultHooks && typeof faultHooks.onBeforeDirFsync === 'function') {
    faultHooks.onBeforeDirFsync(dirPath);
  }
  if (faultHooks && typeof faultHooks.recordDirFsync === 'function') {
    faultHooks.recordDirFsync(dirPath);
  }
  let fd;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // Windows does not support fsync on directory handles (EPERM/EISDIR/EINVAL).
    if (!(process.platform === 'win32' && err && ['EPERM', 'EISDIR', 'EINVAL', 'EBADF'].includes(err.code))) {
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  if (faultHooks && typeof faultHooks.onAfterDirFsync === 'function') {
    faultHooks.onAfterDirFsync(dirPath);
  }
}

function writeFileAtomicSync(filePath, content, { mode = 0o600, faultHooks = null } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  tmpSeq = (tmpSeq + 1) % 1_000_000_000;
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpSeq}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode);
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) throw new Error('short_write');
      offset += written;
    }
    fs.fsyncSync(fd);
    if (faultHooks && typeof faultHooks.recordFileFsync === 'function') {
      faultHooks.recordFileFsync(tmpPath, filePath);
    }
    fs.closeSync(fd);
    fd = undefined;
    if (faultHooks && typeof faultHooks.onAfterFileFsync === 'function') {
      faultHooks.onAfterFileFsync(tmpPath, filePath);
    }
    if (faultHooks && typeof faultHooks.onBeforeRename === 'function') {
      faultHooks.onBeforeRename(tmpPath, filePath);
    }
    fs.renameSync(tmpPath, filePath);
    if (faultHooks && typeof faultHooks.recordRename === 'function') {
      faultHooks.recordRename(tmpPath, filePath);
    }
    if (faultHooks && typeof faultHooks.onAfterRename === 'function') {
      faultHooks.onAfterRename(filePath);
    }
    fsyncDirSync(dir, faultHooks);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
  return buf.byteLength;
}

function unlinkManyAndSyncDirSync(filePaths, dirPath, { faultHooks = null } = {}) {
  let removed = 0;
  for (const target of filePaths) {
    try {
      fs.unlinkSync(target);
      removed += 1;
      if (faultHooks && typeof faultHooks.recordUnlink === 'function') {
        faultHooks.recordUnlink(target);
      }
      if (faultHooks && typeof faultHooks.onAfterUnlink === 'function') {
        faultHooks.onAfterUnlink(target);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
  if (fs.existsSync(dirPath)) {
    fsyncDirSync(dirPath, faultHooks);
  }
  return removed;
}

function copyFileDurableSync(srcPath, dstPath, mode = 0o600) {
  const dir = path.dirname(dstPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const buf = fs.readFileSync(srcPath);
  let fd;
  try {
    fd = fs.openSync(dstPath, 'w', mode);
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) throw new Error('short_write');
      offset += written;
    }
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  return buf;
}

module.exports = {
  CorruptStoreError,
  readJsonStrict,
  fsyncDirSync,
  writeFileAtomicSync,
  unlinkManyAndSyncDirSync,
  copyFileDurableSync
};
