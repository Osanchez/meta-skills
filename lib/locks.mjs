/**
 * locks.mjs — per-job lockfile so two runs of the SAME job never overlap, and a killed run's
 * lock is reclaimed rather than blocking that job forever. Uses `wx` (exclusive create) for
 * the actual acquire, which is atomic at the filesystem level — no read-then-write race.
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { lockPath } from './paths.mjs';

const STALE_MS = 10 * 60 * 1000; // a lock older than this is presumed abandoned (crashed process)

export class LockHeldError extends Error {
  constructor(job, info) {
    super(`job "${job}" is already locked (pid ${info.pid}, acquired ${info.acquiredAt})`);
    this.name = 'LockHeldError';
    this.job = job;
    this.info = info;
  }
}

function writeLockFile(path) {
  writeFileSync(path, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), { flag: 'wx' });
}

/** Acquire the lock for `job` or throw LockHeldError. Returns { release() }. */
export function acquireLock(job, { staleMs = STALE_MS } = {}) {
  const path = lockPath(job);
  mkdirSync(dirname(path), { recursive: true });

  try {
    writeLockFile(path);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const info = JSON.parse(readFileSync(path, 'utf8'));
    const age = Date.now() - new Date(info.acquiredAt).getTime();
    if (age < staleMs) throw new LockHeldError(job, info);
    // Stale — reclaim: remove and retry the exclusive create once.
    unlinkSync(path);
    writeLockFile(path);
  }

  return {
    release: () => { try { unlinkSync(path); } catch { /* already gone */ } },
  };
}

export function isLocked(job) {
  return existsSync(lockPath(job));
}
