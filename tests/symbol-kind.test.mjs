import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadKinds, classifyEdit, declarationIn, langOf, classifyCorpus, proposeKinds,
  windowSymbolKinds, BOILERPLATE_SHARE, MIN_CANDIDATE_SUPPORT,
} from '../lib/symbol-kind.mjs';

const kinds = loadKinds();

// ─── the classifier ─────────────────────────────────────────────────────────────────────────────

test('a declaration yields its name AND its base types where the snippet shows them', () => {
  assert.deepEqual(declarationIn('class RATest(AppTests):\n    pass'),
    { name: 'RATest', form: 'class', parents: ['AppTests'] });
  assert.deepEqual(declarationIn('export class Boom extends TypeError {}').parents, ['TypeError']);
  assert.deepEqual(declarationIn('def store_password(a, b):').name, 'store_password');
  assert.equal(declarationIn('x = 1'), null, 'no declaration is null, never a guess');
});

test('a dotted base type is reduced to its final segment', () => {
  assert.deepEqual(declarationIn('class Order(models.Model):').parents, ['Model']);
});

test('the kinds that the corpus actually validated', () => {
  assert.equal(classifyEdit({ path: '/r/tests/test_ra.py', body: 'class RATest(AppTests):\n  pass' }, kinds).id, 'test-case');
  assert.equal(classifyEdit({ path: '/r/a/migrations/0042_x.py', body: 'class Migration(migrations.Migration):' }, kinds).id, 'django-migration');
  assert.equal(classifyEdit({ path: '/r/lib/x.test.mjs', body: "test('does a thing', () => {})" }, kinds).id, 'test-case-js');
  assert.equal(classifyEdit({ path: '/r/lib/e.mjs', body: 'export class Boom extends Error {}' }, kinds).id, 'error-type');
});

/** `null` is a real answer. A classifier that guesses is worse than one that reports a gap. */
test('an edit matching nothing is UNCLASSIFIED, never guessed', () => {
  assert.equal(classifyEdit({ path: '/r/lib/util.mjs', body: 'const x = 1;' }, kinds), null);
  assert.equal(classifyEdit({}, kinds), null);
});

test('language is derived from the extension, and an unknown one is `other`, not a crash', () => {
  assert.equal(langOf('/a/b.py'), 'python');
  assert.equal(langOf('/a/b.mjs'), 'javascript');
  assert.equal(langOf('/a/b.zzz'), 'other');
  assert.equal(langOf(null), 'other');
});

// ─── the growth machinery, which is the point ──────────────────────────────────────────────────

/**
 * The residue is the horizontal backlog. A classifier silently answering "unknown" for most of its
 * input looks identical to a complete one — the exact shape of the silent no-ops this pipeline keeps
 * finding in itself — so `classifyCorpus` must report every gap, bucketed.
 */
test('classifyCorpus reports what it could NOT classify, bucketed by language', () => {
  const session = {
    steps: [
      { tool_name: 'Write', tool_input: { file_path: '/r/tests/test_a.py', content: 'class A(AppTests):\n  pass' } },
      { tool_name: 'Edit', tool_input: { file_path: '/r/main.rb', new_string: 'def whatever; end' } },
    ],
  };
  const motif = { motifId: 'm#1', sessionId: 's1', startStep: 0, endStep: 1 };
  const r = classifyCorpus([motif], new Map([['s1', session]]), kinds);

  assert.equal(r.total, 2);
  assert.equal(r.classified, 1);
  assert.equal(r.unclassified.length, 1);
  assert.equal(r.unclassified[0].lang, 'ruby', 'the gap names its language, so it is a work item');
  const ruby = r.byLang.find((l) => l.lang === 'ruby');
  assert.equal(ruby.coverage, 0, 'a language at 0% must be visible as 0%, not hidden in an average');
});

/**
 * More coverage is not automatically better. `devtools-tooling` sat on 38% of windows and made the
 * `area` facet ANTI-predictive; a kind doing the same must be flagged where it is read.
 */
test('a kind matching most of the corpus is flagged as BOILERPLATE', () => {
  const steps = Array.from({ length: 10 }, (_, i) => ({
    tool_name: 'Write', tool_input: { file_path: `/r/doc${i}.md`, content: '# x' },
  }));
  const r = classifyCorpus(
    [{ motifId: 'm#1', sessionId: 's1', startStep: 0, endStep: 9 }],
    new Map([['s1', { steps }]]), kinds,
  );
  const docs = r.kinds.find((k) => k.id === 'docs');
  assert.equal(docs.boilerplate, true, `${docs.share} exceeds ${BOILERPLATE_SHARE} and must say so`);
});

test('a kind matching exactly one edit is flagged as a SINGLETON — the name problem renamed', () => {
  const r = classifyCorpus(
    [{ motifId: 'm#1', sessionId: 's1', startStep: 0, endStep: 0 }],
    new Map([['s1', { steps: [{ tool_name: 'Write', tool_input: { file_path: '/r/A.vue', content: '<template/>' } }] }]]),
    kinds,
  );
  assert.equal(r.kinds.find((k) => k.id === 'vue-component').singleton, true);
});

/**
 * The vertical backlog. Support is DISTINCT SESSIONS, never edits — fifty edits in one afternoon is
 * one observation, the same rule clusters are held to.
 */
test('proposeKinds counts SESSIONS, so one busy afternoon cannot invent a kind', () => {
  const oneSession = Array.from({ length: 20 }, (_, i) => ({
    sessionId: 's1', motifId: 'm#1', lang: 'python', path: `/r/api/x${i}.py`,
    decl: { name: `Thing${i}Serializer`, form: 'class', parents: ['Serializer'] },
  }));
  assert.deepEqual(proposeKinds(oneSession), [], '20 edits in ONE session proposes nothing');

  const spread = ['s1', 's2', 's3'].map((sessionId, i) => ({
    sessionId, motifId: `m${i}#1`, lang: 'python', path: '/r/api/x.py',
    decl: { name: 'ThingSerializer', form: 'class', parents: ['Serializer'] },
  }));
  const proposed = proposeKinds(spread);
  assert.ok(proposed.some((p) => p.key === 'parent:Serializer'),
    `three distinct sessions must surface it: ${proposed.map((p) => p.key).join(', ')}`);
  assert.ok(proposed.every((p) => p.sessions >= MIN_CANDIDATE_SUPPORT));
});

test('candidates carry WHY and an example, so a proposal is reviewable without re-deriving it', () => {
  const rows = ['s1', 's2', 's3'].map((sessionId) => ({
    sessionId, motifId: 'm#1', lang: 'go', path: '/r/cmd/pilot/runner.go',
    decl: { name: 'RunPlaybook', form: 'function', parents: [] },
  }));
  const [top] = proposeKinds(rows);
  assert.ok(top.why, 'a candidate explains itself');
  assert.ok(top.examples.length, 'and shows what it saw');
  assert.deepEqual(top.langs, ['go']);
});

// ─── the facet shape, if it ever earns its place ───────────────────────────────────────────────

test('a window reports its DISTINCT kinds, sorted and deduplicated', () => {
  const steps = [
    { tool_name: 'Write', tool_input: { file_path: '/r/tests/test_a.py', content: 'class A(AppTests):\n  pass' } },
    { tool_name: 'Write', tool_input: { file_path: '/r/tests/test_b.py', content: 'class B(AppTests):\n  pass' } },
    { tool_name: 'Write', tool_input: { file_path: '/r/README.md', content: '# hi' } },
  ];
  const got = windowSymbolKinds({ startStep: 0, endStep: 2 }, { steps }, kinds);
  assert.deepEqual(got, ['docs', 'test-case'], 'two test edits are ONE kind');
});

test('a window that edited nothing has no kinds, and that is not an error', () => {
  assert.deepEqual(windowSymbolKinds({ startStep: 0, endStep: 0 }, { steps: [] }, kinds), []);
});
