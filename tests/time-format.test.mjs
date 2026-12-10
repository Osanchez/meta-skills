/**
 * time-format.test.mjs — how the hub shows a stored (UTC) time.
 *
 * Every time is stored in UTC and shown as a real timestamp in the display zone: the
 * web.displayTimeZone setting when set, else the viewer's own zone. The parts that must not drift:
 * the stored instant never changes, only its rendering, and a bad value never renders as a number.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTimestamp, formatDate, formatUtc, displayTimeZone, browserTimeZone } from '../web/app/src/time.js';
import { patchConfigOverride, ConfigWriteError, getConfig, resetConfigCache, describeSettings } from '../lib/config.mjs';
import { CONFIG_OVERRIDE_PATH } from '../lib/paths.mjs';
import { rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const AT = '2026-10-30T22:24:59.758Z';

test('a UTC time is shown in the requested zone, same instant', () => {
  assert.equal(formatTimestamp(AT, { zone: 'UTC' }), '2026-10-30 22:24 UTC');
  assert.equal(formatTimestamp(AT, { zone: 'America/Chicago' }), '2026-10-30 17:24 CDT');
  assert.equal(formatTimestamp(AT, { zone: 'Asia/Kolkata' }), '2026-10-31 03:54 GMT+5:30');
});

test('the date is the calendar day in the display zone, not in UTC', () => {
  assert.equal(formatDate(AT, { zone: 'America/Chicago' }), '2026-10-30');
  assert.equal(formatDate(AT, { zone: 'Asia/Kolkata' }), '2026-10-31');
});

test('24-hour clock, no relative wording', () => {
  const ts = formatTimestamp('2026-01-05T01:02:00Z', { zone: 'UTC' });
  assert.equal(ts, '2026-01-05 01:02 UTC');
  assert.doesNotMatch(ts, /ago|AM|PM/);
});

test('missing or unreadable times use the fallback, never "Invalid Date"', () => {
  assert.equal(formatTimestamp(null), '');
  assert.equal(formatTimestamp(null, { fallback: 'never' }), 'never');
  assert.equal(formatTimestamp('not-a-date', { fallback: '—' }), '—');
  assert.equal(formatDate(undefined), '');
  assert.equal(formatUtc('nope'), '');
});

test('the UTC form is the stored value, for tooltips', () => {
  assert.equal(formatUtc(AT), '2026-10-30 22:24:59 UTC');
});

test('with nothing configured, times show in the viewer\'s own zone', () => {
  assert.equal(displayTimeZone(), browserTimeZone());
});

test('the time zone setting: blank means local, real zones are accepted, made-up ones refused', (t) => {
  const backup = existsSync(CONFIG_OVERRIDE_PATH) ? readFileSync(CONFIG_OVERRIDE_PATH, 'utf8') : null;
  t.after(() => {
    if (backup == null) rmSync(CONFIG_OVERRIDE_PATH, { force: true }); else writeFileSync(CONFIG_OVERRIDE_PATH, backup);
    resetConfigCache();
  });
  assert.equal(getConfig().web.displayTimeZone, '', 'the default is the viewer\'s own zone');
  assert.equal(describeSettings()['web.displayTimeZone'].type, 'string');

  patchConfigOverride({ 'web.displayTimeZone': 'America/Chicago' });
  assert.equal(getConfig().web.displayTimeZone, 'America/Chicago');
  patchConfigOverride({ 'web.displayTimeZone': '' });
  assert.equal(getConfig().web.displayTimeZone, '');

  assert.throws(() => patchConfigOverride({ 'web.displayTimeZone': 'Mars/Olympus_Mons' }), ConfigWriteError);
  assert.throws(() => patchConfigOverride({ 'web.displayTimeZone': 'CDT; rm -rf /' }), ConfigWriteError);
});
