/**
 * log.test.mjs — the application log.
 *
 * Three properties carry real risk and so are tested hardest: it must not leak credentials, it must
 * not grow without bound, and it must never throw into the caller it was describing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { APP_LOG_PATH, log, logger, scrub, configureLogging, LEVELS } from '../lib/log.mjs';

const quiet = (over = {}) => configureLogging({ logging: { console: false, ...over } });

function readLog() {
  if (!existsSync(APP_LOG_PATH)) return [];
  return readFileSync(APP_LOG_PATH, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function reset() {
  rmSync(APP_LOG_PATH, { force: true });
  for (let i = 1; i <= 5; i++) rmSync(`${APP_LOG_PATH}.${i}`, { force: true });
}

test('an event is written as one JSON line with ts, level and event', (t) => {
  reset(); quiet(); t.after(reset);
  logger.info('server.started', { port: 8095 });
  const [row] = readLog();
  assert.equal(row.level, 'info');
  assert.equal(row.event, 'server.started');
  assert.equal(row.port, 8095);
  assert.match(row.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test('credentials are masked before they reach disk', (t) => {
  reset(); quiet(); t.after(reset);
  const token = `ghp_${'a'.repeat(36)}`;
  // Not under a key called "token": the realistic leak is a secret embedded in a URL or an error
  // message, which a key-by-key scrubber would walk straight past.
  logger.error('http.error', { error: new Error(`fetch failed for https://api/x?access_token=${token}`) });
  const raw = readFileSync(APP_LOG_PATH, 'utf8');
  assert.ok(!raw.includes(token), 'the raw token must not appear anywhere in the file');
  assert.match(raw, /\[REDACTED:github-token\]/);
});

test('scrub survives values that cannot be serialised, without leaking the original', () => {
  const cycle = {}; cycle.self = cycle;
  assert.deepEqual(scrub(cycle), { unserializable: true });
  assert.deepEqual(scrub({ big: 1n }), { unserializable: true });
});

test('an Error logs its message and stack, not an empty object', (t) => {
  reset(); quiet(); t.after(reset);
  logger.error('job.failed', { job: 'cluster', error: new Error('boom') });
  const [row] = readLog();
  assert.equal(row.error.error, 'boom');
  assert.match(row.error.stack, /boom/);
});

test('the level threshold suppresses quieter events', (t) => {
  reset(); quiet({ level: 'warn' }); t.after(() => { reset(); quiet(); });
  logger.debug('a', {});
  logger.info('b', {});
  logger.warn('c', {});
  logger.error('d', {});
  assert.deepEqual(readLog().map((r) => r.event), ['c', 'd']);
});

test('the log rotates at maxBytes and keeps a bounded number of files', (t) => {
  reset(); quiet({ maxBytes: 400, keep: 2 }); t.after(() => { reset(); quiet(); });
  // Enough events to roll over several times. Without a bound this is the failure that fills a
  // developer's disk, which would be an outage caused by the tool meant to observe one.
  for (let i = 0; i < 60; i++) logger.info('spam', { i, pad: 'x'.repeat(50) });
  assert.ok(existsSync(`${APP_LOG_PATH}.1`), 'rotated at least once');
  assert.ok(existsSync(`${APP_LOG_PATH}.2`), 'and twice');
  assert.equal(existsSync(`${APP_LOG_PATH}.3`), false, 'keep=2 is a hard ceiling, not a starting point');
});

test('logging never throws into the caller, whatever it is handed', (t) => {
  reset(); quiet(); t.after(reset);
  assert.doesNotThrow(() => logger.info('weird', { fn: () => {}, sym: Symbol('s'), un: undefined }));
  assert.doesNotThrow(() => log('not-a-level', 'x', {}));
  assert.doesNotThrow(() => logger.info('nodetail'));
  assert.doesNotThrow(() => logger.error('primitive', 'just a string'));
});

test('an unknown level is dropped rather than written at some default severity', (t) => {
  reset(); quiet(); t.after(reset);
  log('catastrophe', 'made.up', { a: 1 });
  assert.deepEqual(readLog(), [], 'an unrecognised level is not silently promoted to info');
});

test('METASKILLS_LOG_LEVEL overrides the configured level', (t) => {
  const prev = process.env.METASKILLS_LOG_LEVEL;
  process.env.METASKILLS_LOG_LEVEL = 'error';
  t.after(() => { if (prev === undefined) delete process.env.METASKILLS_LOG_LEVEL; else process.env.METASKILLS_LOG_LEVEL = prev; quiet(); });
  const s = configureLogging({ logging: { level: 'debug', console: false } });
  assert.equal(s.level, 'error');
});

test('the level ladder is ordered, so a threshold comparison means what it looks like', () => {
  assert.ok(LEVELS.debug < LEVELS.info);
  assert.ok(LEVELS.info < LEVELS.warn);
  assert.ok(LEVELS.warn < LEVELS.error);
  assert.ok(LEVELS.error < LEVELS.silent);
});

test('a corrupt existing log file does not stop new events being written', (t) => {
  reset(); quiet(); t.after(reset);
  writeFileSync(APP_LOG_PATH, 'not json at all\n');
  assert.doesNotThrow(() => logger.info('after.corruption', { ok: true }));
  const raw = readFileSync(APP_LOG_PATH, 'utf8');
  assert.match(raw, /after\.corruption/, 'appends past the garbage rather than refusing to log');
});
