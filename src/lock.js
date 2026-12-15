// Single-instance guard for the daemon: a lock file holding the owner's PID and a timestamp
// the owner refreshes every cycle. A lock that stops being refreshed is treated as abandoned,
// so a crashed daemon whose PID was reused by another program can never block a restart.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LOCK_STALE_MS = 10 * 60_000;

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0); // signal 0 only tests for existence
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function readLock(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { pid, updatedAt } = JSON.parse(text);
    return Number.isInteger(pid) && pid > 0 && Number.isFinite(updatedAt) ? { pid, updatedAt } : null;
  } catch {
    return null; // unreadable lock: treat as absent
  }
}

async function writeLock(path, pid, now) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ pid, updatedAt: now }), 'utf8');
}

/** Creates the lock only if there is none: of two watchers starting at once, exactly one succeeds. */
async function createLock(path, pid, now) {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, JSON.stringify({ pid, updatedAt: now }), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

/** @returns {Promise<{ acquired: boolean, ownerPid: number }>} */
export async function acquireLock(path, { pid = process.pid, now = Date.now(), isAlive = isProcessAlive } = {}) {
  if (await createLock(path, pid, now)) return { acquired: true, ownerPid: pid };
  const lock = await readLock(path);
  const heldByOther = lock !== null && lock.pid !== pid && isAlive(lock.pid) && now - lock.updatedAt < LOCK_STALE_MS;
  if (heldByOther) return { acquired: false, ownerPid: lock.pid };
  await writeLock(path, pid, now);
  return { acquired: true, ownerPid: pid };
}

/**
 * Called by the owner every cycle. Returns false when another process has taken the lock
 * over (this process stalled for longer than LOCK_STALE_MS), in which case the caller must stop.
 */
export async function refreshLock(path, { pid = process.pid, now = Date.now() } = {}) {
  const lock = await readLock(path);
  if (lock !== null && lock.pid !== pid) return false;
  await writeLock(path, pid, now);
  return true;
}
