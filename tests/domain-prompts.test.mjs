/** The drafting, revision, auto-fix and chat prompts in a library that keeps skills by domain. */
import { DOMAIN_LIBRARY, writeFiles } from './helpers/domain-library.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const { AI_SHARED_DIR, LIVE_SKILLS_DIR } = await import('../lib/paths.mjs');
writeFiles(AI_SHARED_DIR, {
  'context/repos.yaml': 'repos:\n  secret-billing-repo:\n    path: x\n',
  'guides/creating-skills.md': 'One file at `.ai-shared/skills/<name>/tests/<name>.test.md`. Then edit .ai-shared/skills/my-skill/SKILL.md.\n',
});
writeFiles(LIVE_SKILLS_DIR, {
  'write-brief/eval-contract.md': 'PRIVATE CONTRACT BRIEF',
  'write-brief/tests/one.example.md': 'PRIVATE TEST BRIEF',
  'trace-frames/eval-contract.md': 'PRIVATE CONTRACT FRAMES',
});

const {
  buildAuthorMessages, buildBriefMessages, buildReviseMessages, buildRetryMessages, REVISE_MODES,
  loadCreatingSkillsGuideExcerpt, skillHomeText,
} = await import('../lib/prompt.mjs');
const { enrichRows, fixBrief, REMEDIATION } = await import('../lib/remediation.mjs');
const { buildAutofixMessages } = await import('../lib/autofix.mjs');
const { buildChatMessages } = await import('../lib/skill-chat.mjs');
const { buildExploreTask } = await import('../lib/explore.mjs');
const { authorCandidate, withLiveEvals } = await import('../lib/author.mjs');
const { createCandidate } = await import('../lib/candidates.mjs');
const { parseRequires, parseCredits } = await import('../tooling/skill-requires.mjs');

const cluster = { clusterId: 'c1', occurrences: 3, repoName: 'example-app' };
const guideExcerpt = loadCreatingSkillsGuideExcerpt();
const failedRows = enrichRows(['schema', 'contract', 'forbidden-strings'].map((id) => ({ id, label: id, pass: false })));
const textOf = (messages) => messages.map((m) => m.content).join('\n');

const PROMPTS = {
  author: textOf(buildAuthorMessages({ skillName: 'new-skill', cluster, sessions: [], guideExcerpt })),
  brief: textOf(buildBriefMessages({ skillName: 'new-skill', brief: { purpose: 'x' }, guideExcerpt })),
  autofix: textOf(buildAutofixMessages({ skillName: 'new-skill', content: 'BODY', failedRows, guideExcerpt })),
  chat: textOf(buildChatMessages({ candidate: { id: 'cand-x', skillName: 'new-skill' }, message: 'hi', guideExcerpt })),
  ...Object.fromEntries(REVISE_MODES.map((mode) => [mode, textOf(buildReviseMessages({
    skillName: 'write-brief', cluster, sessions: [], liveSkillContent: 'LIVE', mode,
  }))])),
};

for (const [name, text] of Object.entries(PROMPTS)) {
  test(`domain library: the ${name} prompt asks for what the library's own rules check`, () => {
    assert.doesNotMatch(text, /\.ai-shared\/(?:skills|context|guides)/);
    assert.match(text, /`description:` is ONE line in double quotes, at most 1024 characters/);
    assert.match(text, /worked example under an `## Example` heading/);
    for (const key of ['requires-env', 'requires-services', 'requires-mcp', 'requires-tools', 'credits']) {
      assert.ok(text.includes(`\`${key}\``), `${name} must explain ${key}`);
    }
    assert.match(text, /when the skill adapts someone else's work, credit it; never guess an author/);
    assert.equal(text.split('## What this library requires').length, 2, 'the rules are given once');
    assert.equal(text.split('## What the skill needs').length, 2, 'the declarations are given once');
    assert.ok(!text.includes('secret-billing-repo'), 'a registered repo key is a private name');
    assert.ok(!text.includes(DOMAIN_LIBRARY) && !text.includes(AI_SHARED_DIR), 'no machine path');
    assert.doesNotMatch(text, /\{\{[A-Z_]+\}\}/);
  });
}

test('domain library: new drafts get the domain template, whose filled form declares cleanly', () => {
  for (const text of [PROMPTS.author, PROMPTS.brief]) {
    const template = text.match(/```yaml\n(---\nname:[\s\S]*?\n---)\n```/)[1];
    assert.match(template, /^description: ".*"$/m);
    assert.doesNotMatch(template, /description: \||createdFrom|createdBy|^license:/m);
    assert.match(template, /repos:\n\s+- all\n/);
    const filled = template
      .replace('<KEY_NAME; OTHER_KEY (optional)>', 'MESHY_API_KEY; OTHER_KEY (optional)')
      .replace('<Service (paid); Other Service (optional)>', 'Meshy (paid); Other Service (optional)')
      .replace('<server-name>', 'unity-mcp').replace('<command; other-command (optional)>', 'ffmpeg; blender (optional)')
      .replace('<author>, <project> (<licence>), <https url>', 'A. Writer, Kit (MIT), https://example.test/kit');
    const req = parseRequires(filled);
    assert.deepEqual(req.errors, []);
    assert.deepEqual([req.env.length, req.services[0].paid, req.mcp[0].name, req.tools[1].optional], [2, true, 'unity-mcp', true]);
    assert.deepEqual(parseCredits(filled).errors, []);
    assert.equal(parseCredits(filled).credits.length, 1);
    assert.ok(parseRequires(template).errors.length && parseCredits(template).errors.length, 'an unfilled placeholder is refused');
  }
});

test('skillHomeText names the real folder of a live skill and leaves the domain of a new one open', () => {
  assert.equal(skillHomeText(), '<domain>/skills/');
  assert.equal(skillHomeText('trace-frames'), 'game-development/skills/trace-frames/');
  assert.equal(skillHomeText('new-skill'), '<domain>/skills/new-skill/');
});

test('domain library: the guide excerpt gives test paths inside the package', () => {
  assert.equal(guideExcerpt, 'One file at `tests/<name>.test.md`. Then edit <domain>/skills/my-skill/SKILL.md.\n');
});

test('domain library: check wording, retry feedback and the fix brief name no .ai-shared folder', () => {
  const retry = textOf(buildRetryMessages([], '', { rows: failedRows }));
  const brief = fixBrief({ skillName: 'trace-frames', rows: failedRows });
  for (const text of [retry, brief, JSON.stringify(REMEDIATION)]) assert.doesNotMatch(text, /\.ai-shared|ai:sync/);
  assert.match(brief, /canonical source is game-development\/skills\/trace-frames\/\./);
});

test('domain library: exploring and revising read the live skill from its domain folder', async () => {
  const task = buildExploreTask({ candidate: { skillName: 'trace-frames', clusterKind: 'heal' }, repos: [] });
  assert.match(task, /# Trace Frames/);

  const firstUserMessage = async (candidate) => {
    let seen = null;
    await authorCandidate(candidate.id, {
      config: { authoring: { maxAttempts: 1, maxCallsPerCandidate: 1, explore: { enabled: false } } },
      sessions: [],
      chatCompletion: async ({ messages }) => {
        seen ??= messages;
        return { choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: '---\nname: x\n---\n' }], rationale: 'r' }) } }] };
      },
      runGates: async () => ({ overallPass: true, structureScore: 90, passingScore: 85, rows: [] }),
      pushCandidateBranch: async () => ({ pushed: false }),
    });
    return seen[1].content;
  };
  assert.match(await firstUserMessage(createCandidate({ skillName: 'write-brief', clusterId: 'h1', clusterKind: 'heal' })), /# Write Brief/);
  const merged = await firstUserMessage(createCandidate({
    skillName: 'write-brief', clusterId: 'consolidate::write-brief', clusterKind: 'consolidate', absorbs: ['trace-frames'],
  }));
  assert.match(merged, /# Trace Frames/);
  assert.match(merged, /PRIVATE CONTRACT FRAMES/);
});

test('domain library: a revision carries the evals forward from the private folder', () => {
  const files = withLiveEvals([{ path: 'SKILL.md', content: 'x' }], 'write-brief');
  assert.deepEqual(files.slice(1), [
    { path: 'eval-contract.md', content: 'PRIVATE CONTRACT BRIEF' },
    { path: 'tests/one.example.md', content: 'PRIVATE TEST BRIEF' },
  ]);
});

// The layout is fixed at import, so the other layout needs its own process.
test('an .ai-shared library gets the declarations and nothing else of this', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const script = `
    const p = await import('./lib/prompt.mjs');
    const { buildAutofixMessages } = await import('./lib/autofix.mjs');
    const { buildChatMessages } = await import('./lib/skill-chat.mjs');
    const { fixBrief } = await import('./lib/remediation.mjs');
    const cluster = { clusterId: 'c1', occurrences: 3, repoName: 'example-app' };
    const text = (m) => m.map((x) => x.content).join('\\n');
    console.log(JSON.stringify({
      declarations: p.declarationsSection(), home: [p.skillHomeText(), p.skillHomeText('a-skill')],
      drafting: {
        author: text(p.buildAuthorMessages({ skillName: 'new-skill', cluster, sessions: [] })),
        brief: text(p.buildBriefMessages({ skillName: 'new-skill', brief: { purpose: 'x' } })),
        revise: text(p.buildReviseMessages({ skillName: 'new-skill', cluster, sessions: [], liveSkillContent: 'LIVE' })),
      },
      editing: {
        autofix: text(buildAutofixMessages({ skillName: 'new-skill', content: 'C', failedRows: [] })),
        chat: text(buildChatMessages({ candidate: { id: 'cand-x', skillName: 'new-skill' }, message: 'hi' })),
      },
      fix: fixBrief({ skillName: 'new-skill' }),
    }));`;
  const out = JSON.parse(execFileSync(process.execPath, [
    '--import', './tests/setup-isolated-state.mjs', '--input-type=module', '-e', script,
  ], { cwd: root, encoding: 'utf8' }));

  assert.deepEqual(out.home, ['.ai-shared/skills/', '.ai-shared/skills/a-skill/']);
  for (const [name, text] of Object.entries(out.drafting)) {
    assert.equal(text.split(out.declarations).length, 2, `${name} carries the declarations once`);
  }
  for (const [name, text] of Object.entries({ ...out.drafting, ...out.editing, fix: out.fix })) {
    assert.doesNotMatch(text, /<domain>|What this library requires|private support folder/, name);
  }
  for (const text of Object.values(out.editing)) {
    assert.match(text, /the canonical source is \.ai-shared\/skills\/\./);
    assert.doesNotMatch(text, /requires-env/);
  }
  assert.match(out.drafting.author, /description: \|\n/);
  assert.match(out.drafting.author, /license: Apache-2\.0/);
  assert.match(out.drafting.author, /canonical locations \(\.ai-shared\/skills\/\), use/);
  assert.match(out.fix, /under \.ai-shared\/skills\/ only\. .* because `npm run ai:sync` generates those\./);
});
