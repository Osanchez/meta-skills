/**
 * session-context.test.mjs — ground-truth title/description resolution, network-free.
 *
 * These pin the parsing and safety guarantees that don't need a live Jira/gh: which ticket a
 * session resolves to (and that the PROJ-00000 placeholder is NOT one), how the Jira summary line
 * and PR body are parsed, and that both are run through redaction before they are returned.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  firstTicket,
  fetchTicketTitle,
  fetchPrContext,
  fetchSessionContext,
} from '../lib/session-context.mjs';

const bash = (command) => ({ tool_input: { command } });
const session = (cmds) => ({ steps: cmds.map(bash) });

test('firstTicket extracts a real ticket from commands', () => {
  assert.equal(firstTicket(session(['git commit -m "PROJ-10003: validate name"'])), 'PROJ-10003');
});

test('firstTicket skips the PROJ-00000 placeholder and finds the real ticket after it', () => {
  // Every metaskills commit carries PROJ-00000; a real ticket may appear later in the session.
  const s = session(['git commit -m "PROJ-00000: wip"', 'jira_tool.py get PROJ-10003']);
  assert.equal(firstTicket(s), 'PROJ-10003');
});

test('firstTicket returns null when only the placeholder is present', () => {
  assert.equal(firstTicket(session(['git commit -m "PROJ-00000: metaskills"', 'gh pr view'])), null);
});

test('firstTicket returns null when there is no ticket at all', () => {
  assert.equal(firstTicket(session(['ls -la', 'npm test'])), null);
});

test('firstTicket finds a ticket in the session prompt (Kiro), not just commands', () => {
  // Kiro stores the user prompt; a session whose commands never echo the ticket still resolves it.
  const s = { prompt: 'You are working in web-app on branch PROJ-10003.', steps: [bash('ls')] };
  assert.equal(firstTicket(s), 'PROJ-10003');
});

test('fetchTicketTitle parses the summary from the jira_tool.py get output line', () => {
  const execJira = () => '  PROJ-10003: [INVENTORY] Validate the export file name\n  Status: In Progress\n';
  assert.equal(
    fetchTicketTitle('PROJ-10003', { execJira }),
    '[INVENTORY] Validate the export file name',
  );
});

test('fetchTicketTitle returns null when jira lookup throws (no creds / 404)', () => {
  const execJira = () => { throw new Error('404'); };
  assert.equal(fetchTicketTitle('PROJ-99999', { execJira }), null);
});

test('fetchPrContext returns the first cross-repo PR hit, body length-capped', () => {
  const body = 'x'.repeat(5000);
  let args = null;
  const execGithub = (a) => { args = a; return JSON.stringify([
    { number: 14487, title: 'Validate name', body, repository: 'example-org/web-app', html_url: 'https://github.test/pr/14487' },
  ]); };
  const pr = fetchPrContext(session(['work on PROJ-10003']), { execGithub });
  // github_tool.py's org-wide search, JSON only — never the gh CLI.
  assert.deepEqual(args, ['search', 'PROJ-10003', '--limit', '1', '--json']);
  assert.equal(pr.url, 'https://github.test/pr/14487');
  assert.equal(pr.number, '14487');
  assert.equal(pr.repo, 'example-org/web-app');
  assert.equal(pr.body.length, 2000);
});

test('fetchPrContext returns null when there is no real ticket to search', () => {
  const execGithub = () => { throw new Error('should not be called'); };
  assert.equal(fetchPrContext(session(['git commit -m "PROJ-00000: x"']), { execGithub }), null);
});

test('fetchSessionContext combines ticket title + PR body and redacts both', () => {
  const execJira = () => '  PROJ-10003: Fix the AKIAIOSFODNN7EXAMPLE thing\n';
  const execGithub = () => JSON.stringify([
    { number: 14487, title: 't', body: 'password=hunter2 in the diff', repository: 'r/x', html_url: 'u' },
  ]);
  const ctx = fetchSessionContext(session(['PROJ-10003']), { execJira, execGithub });
  assert.equal(ctx.ticket, 'PROJ-10003');
  assert.equal(ctx.prNumber, '14487');
  assert.equal(ctx.resolved, true);
  // A pasted secret in either field must be scrubbed before it is stored/displayed.
  assert.ok(!ctx.title.includes('AKIAIOSFODNN7EXAMPLE'), 'title secret not redacted');
  assert.ok(!ctx.description.includes('hunter2'), 'description secret not redacted');
});

test('fetchSessionContext resolves to all-null for a ticketless session without touching the network', () => {
  const execJira = () => { throw new Error('should not be called'); };
  const execGithub = () => { throw new Error('should not be called'); };
  const ctx = fetchSessionContext(session(['ls']), { execJira, execGithub });
  assert.deepEqual(
    { ticket: ctx.ticket, prNumber: ctx.prNumber, title: ctx.title, description: ctx.description, resolved: ctx.resolved },
    { ticket: null, prNumber: null, title: null, description: null, resolved: true },
  );
});
