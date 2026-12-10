import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { acquireLock, isLocked, LockHeldError } from '../lib/locks.mjs';
import { lockPath } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

test('acquireLock blocks a second acquire on the same job until released', (t) => {
  const job = `ms-test-lock-${randomHex(4)}`;
  t.after(() => rmSync(lockPath(job), { force: true }));

  assert.equal(isLocked(job), false);
  const lock = acquireLock(job);
  assert.equal(isLocked(job), true);

  assert.throws(() => acquireLock(job), LockHeldError);

  lock.release();
  assert.equal(isLocked(job), false);
  assert.doesNotThrow(() => acquireLock(job).release());
});

test('acquireLock reclaims a stale lock instead of blocking forever', (t) => {
  const job = `ms-test-stalelock-${randomHex(4)}`;
  t.after(() => rmSync(lockPath(job), { force: true }));

  writeFileSync(lockPath(job), JSON.stringify({ pid: 999999, acquiredAt: new Date(Date.now() - 3600_000).toISOString() }));
  assert.equal(isLocked(job), true);

  const lock = acquireLock(job, { staleMs: 60_000 }); // 1h-old lock is well past a 1-minute staleness window
  assert.ok(lock);
  lock.release();
});

test('acquireLock does NOT reclaim a lock that is merely recent', (t) => {
  const job = `ms-test-freshlock-${randomHex(4)}`;
  t.after(() => rmSync(lockPath(job), { force: true }));

  writeFileSync(lockPath(job), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
  assert.throws(() => acquireLock(job, { staleMs: 60_000 }), LockHeldError);
});
