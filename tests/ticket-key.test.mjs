import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ticketKeyRe, PLACEHOLDER_TICKET_RE } from '../lib/ticket-key.mjs';

test('any Jira-shaped key is a ticket; common technical names are not', () => {
  const found = (s) => s.match(ticketKeyRe('g')) || [];
  assert.deepEqual(found('fix PROJ-1234 and OPS-42, see PROJ-10001'), ['PROJ-1234', 'OPS-42', 'PROJ-10001']);
  assert.deepEqual(found('UTF-8 SHA-256 ISO-8601 TLS-13 RFC-6838 CVE-2024'), []);
  assert.deepEqual(found('tier-3 step-1'), [], 'lowercase words and single digits are not keys');
});

test('an all-zero number is a placeholder', () => {
  assert.ok(PLACEHOLDER_TICKET_RE.test('PROJ-00000'));
  assert.ok(!PLACEHOLDER_TICKET_RE.test('PROJ-10000'));
});
