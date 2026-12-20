'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function defaultIsAlive(ownerPid) {
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return true;
  }
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireFileLock(lockPath, busyMessage = '另一个窗口正在保存配置，请稍后重试。', {
  pid = process.pid,
  now = () => Date.now(),
  isAlive = defaultIsAlive,
  legacyStaleMs = 15_000,
  staleMs = 60_000,
  retries = 4,
  retryDelayMs = 15,
} = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const nonce = randomUUID();
  let waitsLeft = Math.max(0, retries);
  for (let attempt = 0; attempt < 2 + Math.max(0, retries); attempt++) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stat;
      try {
        stat = fs.lstatSync(lockPath);
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
        throw new Error(busyMessage);
      }
      let saved;
      try {
        saved = fs.readFileSync(lockPath, 'utf8');
      } catch (readError) {
        if (readError?.code === 'ENOENT') continue;
        throw readError;
      }
      const ageMs = Math.max(0, now() - stat.mtimeMs);
      let shouldUnlink = false;
      if (!saved.trim()) {
        shouldUnlink = ageMs >= legacyStaleMs;
      } else {
        let owner;
        try {
          owner = JSON.parse(saved);
        } catch {
          shouldUnlink = ageMs >= legacyStaleMs;
        }
        if (owner && owner.format === 1 && Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.nonce === 'string') {
          const alive = isAlive(owner.pid);
          if (!alive) shouldUnlink = true;
          else if (Number.isFinite(owner.createdAt) && now() - owner.createdAt >= staleMs) shouldUnlink = true;
        } else if (owner !== undefined) {
          shouldUnlink = ageMs >= legacyStaleMs;
        }
      }
      if (!shouldUnlink) {
        if (waitsLeft > 0) {
          waitsLeft -= 1;
          sleepSync(retryDelayMs);
          continue;
        }
        throw new Error(busyMessage);
      }
      try {
        if (fs.readFileSync(lockPath, 'utf8') === saved) fs.unlinkSync(lockPath);
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError;
      }
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ format: 1, pid, nonce, createdAt: now() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (owner?.nonce === nonce) fs.unlinkSync(lockPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    };
  }
  throw new Error(busyMessage);
}

module.exports = { acquireFileLock, defaultIsAlive };
