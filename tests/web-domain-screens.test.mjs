/**
 * web-domain-screens.test.mjs — what the Skills, Review and Install screens show for a library with a
 * folder per domain: the folder, what a skill needs, whose work it credits, and an approval without
 * an agent test. The components are bundled with the frontend's own esbuild and rendered to markup.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';
import { WAIVER_REASON_MAX, buildWaiver } from '../lib/approval.mjs';
import { parseRequires, requiresText, parseCredits } from '../tooling/skill-requires.mjs';

const APP = join(APP_ROOT, 'web/app');
const skip = existsSync(join(APP, 'node_modules')) ? false : 'frontend node_modules absent';

let ui = null;
before(async () => {
  if (skip) return;
  const require = createRequire(join(APP, 'package.json'));
  const out = await require('esbuild').build({
    stdin: {
      contents: `
        export * from './components/SkillFacts.jsx';
        export * from './components/Placement.jsx';
        export { InstallModal, unavailableReasons, updateLines } from './components/InstallDialog.jsx';
        export { skillColumns, HubSkills, SourceStat, UpdateWarnings, updateText } from './views/Skills.jsx';
        export { deliveryProblem, canRetryDelivery } from './views/Review.jsx';
        export { api } from './api.js';
        export { MemoryRouter } from 'react-router-dom';
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server';`,
      resolveDir: join(APP, 'src'),
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
    // A dialog is drawn into document.body, which does not exist here: draw it in place.
    plugins: [{
      name: 'portal-in-place',
      setup(b) {
        b.onResolve({ filter: /^react-dom$/ }, ({ importer }) => (importer.startsWith(join(APP, 'src')) ? { path: 'portal', namespace: 'stub' } : undefined));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const createPortal = (node) => node;' }));
      },
    }],
  });
  const mod = { exports: {} };
  globalThis.document ??= { body: null };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  ui = mod.exports;
});

const html = (component, props) => ui.renderToStaticMarkup(ui.createElement(ui.MemoryRouter, null, ui.createElement(component, props)));
const text = (markup) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
/** The opening tag of the button with this label. */
const button = (markup, label) => [...markup.matchAll(/(<button[^>]*>)(.*?)<\/button>/gs)].find(([, , inner]) => text(inner) === label)?.[1];
const disabled = (tag) => { assert.ok(tag, 'no such control'); return / disabled=""/.test(tag); };

const skillMd = (meta) => `---\nname: x\ndescription: "Use when testing."\nmetadata:\n${meta}\n---\n\n# X\n`;
const NEEDS = skillMd('  requires-env: "SOUND_API_KEY; EXTRA_API_KEY (optional)"\n  requires-services: "Sound Service (optional, paid)"\n  requires-mcp: "engine-mcp"\n  requires-tools: "ffmpeg"');
const requiresOf = (content) => { const r = parseRequires(content); return { ...r, text: requiresText(r) }; };
const CREDITED = skillMd('  credits: "Sam Rivera, notebook (MIT), https://github.com/example/notebook"');

test('Needs lists every declaration, and never reads "nothing declared" as "needs nothing"', { skip }, () => {
  const shown = text(html(ui.Needs, { requires: requiresOf(NEEDS), notes: ['OTHER_API_KEY: not declared'] }));
  for (const line of requiresOf(NEEDS).text) assert.ok(shown.includes(line), line);
  assert.match(shown, /OTHER_API_KEY: not declared/);
  assert.match(text(html(ui.Needs, { requires: requiresOf(skillMd('  a: "b"')) })), /None declared The skill does not say/);
  assert.deepEqual(ui.needsPills(requiresOf(NEEDS)).map(([l]) => l), ['needs key', 'optional paid service', 'MCP']);
  assert.match(text(html(ui.NeedsPills, { requires: requiresOf(skillMd('  requires-env: "KEY=abc"')) })), /can't be read/);
});

test('a draft\'s needs read the same as the server words them', { skip }, () => {
  for (const content of [NEEDS, CREDITED, skillMd('  requires-tools: "ffmpeg; blender (optional)"')]) {
    assert.deepEqual(ui.draftRequires(content).text, requiresOf(content).text);
    assert.equal(ui.draftRequires(content).declared, requiresOf(content).declared);
  }
  const bad = skillMd('  requires-env: "KEY=abc"');
  const shown = ui.draftRequires(bad, parseRequires(bad).errors);
  assert.doesNotMatch(JSON.stringify(shown), /KEY=abc/, 'a refused value is never shown');
  assert.match(shown.text[0], /could not be read/);
});

test('the skills table: a domain column only with domains, clash and "Not agent-tested" by the name', { skip }, () => {
  const ids = (domains) => ui.skillColumns({ installs: null, observedSessions: 0, domains }).map((c) => c.id);
  assert.ok(ids(true).includes('domain'));
  assert.ok(!ids(false).includes('domain'));
  const cols = Object.fromEntries(ui.skillColumns({ installs: null, domains: true }).map((c) => [c.id, c]));
  assert.equal(cols.domain.filter, 'values');
  const twin = { name: 'twin', domain: 'general', clash: ['general', 'games'], notAgentTested: true };
  assert.deepEqual(cols.domain.filterValues(twin), ['general', 'games'], 'found under both of its folders');
  const name = html(() => cols.name.render(twin), {});
  assert.match(text(name), /twin name clash Not agent-tested/);
  assert.match(name, /href="\/assets\/skills\/twin"/);
  assert.equal(text(html(() => cols.name.render({ name: 'plain', clash: null, notAgentTested: false }), {})), 'plain');
});

test('credited work is the source, with its link', { skip }, () => {
  const { credits } = parseCredits(CREDITED);
  const shown = html(ui.SourceStat, { d: { source: { kind: 'credited', label: 'x' }, credits } });
  assert.match(shown, /<a[^>]*href="https:\/\/github\.com\/example\/notebook"[^>]*>Sam Rivera, notebook, MIT<\/a>/);
  assert.match(text(html(ui.SourceStat, { d: { source: { kind: 'manual', label: 'Manually authored' }, credits: [] } })), /Manually authored/);
});

test('hub skills can be installed and nothing else', { skip }, () => {
  const shown = html(ui.HubSkills, { skills: [{ name: 'write-probe', description: 'Writes a probe.', requires: requiresOf(NEEDS) }] });
  assert.match(text(shown), /Hub skills.*write-probe Writes a probe\. needs key/);
  assert.equal(shown.match(/<button/g).length, 1);
  assert.doesNotMatch(shown, /<a /);
  assert.equal(html(ui.HubSkills, { skills: [] }), '');
});

test('an update from GitHub shows its warnings and claims no sync that did not run', { skip }, () => {
  assert.match(text(html(ui.UpdateWarnings, { warnings: ['a/b states no licence'] })), /a\/b states no licence/);
  assert.equal(ui.updateText({ updated: true, sync: { code: 0, tail: 'no sync step: this library has no scripts/ai/cli.mjs' } }), 'Updated in the library.');
  assert.match(ui.updateText({ updated: true, sync: { code: 1, tail: 'boom' } }), /failed:\nboom/);
  assert.equal(ui.updateText({ updated: false }), 'Already up to date.');
});

const ROW = '| Games | [Tune](games/skills/tune/SKILL.md) | When | What |';
const placement = (over = {}) => ({ domain: 'games', domains: ['general', 'games'], selectable: true, isNew: true, path: 'games/skills/tune', catalogRow: ROW, catalogRowEdited: false, catalogNote: null, errors: [], ...over });
const card = (over, props = {}) => html(ui.PlacementCard, { id: 'c1', placement: placement(over), editable: true, ...props });

test('placement: a new draft picks its domain and edits its row; a revision stays where it is', { skip }, () => {
  const open = card({ domain: null, path: null, catalogRow: null, errors: ['Choose the domain folder this skill goes in.'] });
  assert.match(open, /<select/);
  assert.match(text(open), /New domain….*Choose the domain folder this skill goes in\./);
  assert.ok(disabled(button(open, 'Set domain')));

  const placed = card();
  assert.ok(placed.includes(`value="${ROW}"`), 'the row is one editable line');
  assert.ok(disabled(button(placed, 'Save row')), 'nothing to save yet');
  assert.equal(button(placed, 'Use the default row'), undefined);
  assert.ok(button(card({ catalogRowEdited: true }), 'Use the default row'));
  assert.match(card({ domain: 'brand-new' }), /<option value="brand-new" selected="">/);

  const fixed = card({ selectable: false, isNew: false, catalogRow: null });
  assert.doesNotMatch(fixed, /<select|<input/);
  assert.match(text(fixed), /Stays in games\/skills\/tune\//);
  assert.doesNotMatch(card({}, { editable: false }), /<select|<input/, 'an approved draft can not be moved');
});

test('placement shows what the library rules found, and that a warning does not block', { skip }, () => {
  const shown = text(card({}, {
    check: { pass: false, detail: 'This library would refuse the draft: SKILL.md links to x.md.' },
    row: { warnings: [{ label: 'SKILL.md names your repo "example-app"', why: 'check that it may be public' }] },
  }));
  assert.match(shown, /would refuse the draft: SKILL\.md links to x\.md\./);
  assert.match(shown, /do not block approval: SKILL\.md names your repo "example-app": check that it may be public/);
});

test('approving without an agent test says so plainly and needs a reason the server accepts', { skip }, () => {
  const shown = html(ui.WaiverModal, { skillName: 'tune', opensPr: false, onClose() {}, onApprove() {} });
  assert.match(shown, /role="dialog"/);
  assert.match(text(shown), /No agent has tried this skill\./);
  assert.ok(disabled(button(shown, 'Approve without an agent test')), 'no reason yet');
  assert.equal(ui.WAIVER_REASON_MAX, WAIVER_REASON_MAX);
  for (const reason of ['', '   ', 'x', ' ok ', 'x'.repeat(500), 'x'.repeat(501)]) {
    assert.equal(ui.waiverReasonOk(reason), !buildWaiver(reason).error, JSON.stringify(reason.slice(0, 5)));
  }
});

test('the waiver and the placement are sent as the routes read them', { skip }, async (t) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => { sent.push([opts.method, url, opts.body]); return { ok: true, json: async () => ({}) }; });
  await ui.api.approve('c1', 'hash');
  await ui.api.approveWithoutAgentTest('c1', 'why', 'hash');
  await ui.api.setPlacement('c1', { catalogRow: null });
  assert.deepEqual(sent, [
    ['POST', '/api/candidates/c1/approve', '{"reviewHash":"hash"}'],
    ['POST', '/api/candidates/c1/approve', '{"withoutAgentTest":true,"reason":"why","reviewHash":"hash"}'],
    ['PATCH', '/api/candidates/c1/placement', '{"catalogRow":null}'],
  ]);
});

test('Review offers the waiver only when the server says so, and holds Approve while a change is unsaved', () => {
  const src = readFileSync(join(APP, 'src/views/Review.jsx'), 'utf8');
  assert.match(src, /const waivable = \(a\?\.checks \?\? \[\]\)\.some\(\(k\) => k\.waivable\);/);
  assert.match(src, /\{waivable \? \(\s*<button[^>]*disabled=\{busy \|\| unsaved \|\| reading\}/);
  assert.match(src, /disabled=\{busy \|\| unsaved \|\| reading \|\| !a\?\.canApprove\}/);
});

test('an approval is about the draft on screen: its hash is sent, and a 409 loads the draft again', () => {
  const src = readFileSync(join(APP, 'src/views/Review.jsx'), 'utf8');
  assert.match(src, /api\.approve\(c\.id, data\.reviewHash\)/);
  assert.match(src, /api\.approveWithoutAgentTest\(c\.id, reason, data\.reviewHash\)/);
  assert.match(src, /if \(e\.status === 409\) \{ reloadOne\(\); reload\?\.\(\); \}/);
  assert.match(src, /<WorkspaceTab candidate=\{c\} version=\{data\.reviewHash\} onReading=\{setReading\}/);
  assert.match(src, /api\.candidateFiles\(candidate\.id\), \[candidate\.id, version\]/, 'the files are read again when the hash changes');
});

test('a delivery that failed after approval is named, and can be tried again only without a commit', { skip }, () => {
  assert.match(ui.deliveryProblem({ branchError: 'no fetch' }), /^Approved, but .*no fetch/);
  assert.equal(ui.deliveryProblem({ branchError: null, prError: null }), null);
  const approved = { status: 'approved', delivery: null };
  assert.equal(ui.canRetryDelivery(approved, placement()), true);
  assert.equal(ui.canRetryDelivery(approved, null), false, 'not in an ai-shared library');
  assert.equal(ui.canRetryDelivery({ ...approved, delivery: { commitSha: 'a' } }, placement()), false);
  assert.equal(ui.canRetryDelivery({ status: 'awaiting_review' }, placement()), false);
});

const target = (id, over = {}) => ({ id, scope: 'user', harness: id, label: id, path: `/h/${id}`, supported: true, state: 'absent', unavailable: false, ...over });
const dialog = (targets) => html(ui.InstallModal, { kind: 'skill', name: 'tune', onClose() {}, status: { targets, repos: [], unavailableRepos: [], requires: requiresOf(NEEDS) } });
const box = (markup, i) => [...markup.matchAll(/<input type="checkbox"[^>]*>/g)][i][0];

test('install dialog: needs above the buttons, and a target the hub can not reach is off with its reason', { skip }, () => {
  const reason = 'the hub runs in a container';
  const shown = dialog([target('kiro', { unavailable: true, reason }), target('codex', { unavailable: true, reason }), target('cursor')]);
  assert.ok(shown.indexOf('data-testid="needs"') < shown.indexOf('Install selected'));
  assert.ok(disabled(box(shown, 0)));
  assert.ok(!disabled(box(shown, 2)));
  assert.match(text(shown), /Not available for kiro, codex: the hub runs in a container\./);
  assert.equal(text(shown).split(reason).length, 2, 'one reason is said once');
  assert.ok(!disabled(button(shown, 'Install to all harnesses')));
  assert.ok(disabled(button(dialog([target('kiro', { unavailable: true, reason })]), 'Install to all harnesses')));
});

test('an update that skipped a copy says why; another skill\'s failure is not blamed on this one', { skip }, () => {
  const r = {
    changes: [{ kind: 'skill', name: 'tune', target: 'kiro', action: 'skipped', why: 'installed from another library' }],
    errors: [{ kind: 'skill', name: 'other', target: 'kiro', error: 'boom' }],
  };
  assert.deepEqual(ui.updateLines(r, 'skill', 'tune'), { ok: true, lines: ['– kiro: not updated (installed from another library)'] });
  assert.deepEqual(ui.updateLines(r, 'skill', 'other'), { ok: false, lines: ['✗ kiro: boom'] });
  assert.deepEqual(ui.updateLines(r, 'skill', 'third').lines, ['Nothing to update.']);
  const other = dialog([target('kiro', { state: 'outdated', otherLibrary: true })]);
  assert.match(text(other), /from another library/);
  assert.ok(!disabled(button(other, 'Install to all harnesses')), 'it can be made to follow this library');
});
