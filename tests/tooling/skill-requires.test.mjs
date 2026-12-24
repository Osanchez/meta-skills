/**
 * skill-requires.test.mjs — a dependency or credit that was written must be read or reported.
 *
 * The frontmatter parser drops several YAML shapes without a word. A dropped `requires-env` would
 * show as "None declared", so each of those shapes is asserted here to be an error instead.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRequires, undeclared, requiresText, parseCredits } from '../../tooling/skill-requires.mjs';

const skill = (front, body = 'body') => `---\nname: demo-skill\n${front}\n---\n${body}\n`;
const meta = (key, value) => skill(`metadata:\n  ${key}: "${value}"`);
const PLACEMENT = /put it under metadata:, indented two spaces, as one double-quoted line/;

const BLOCK = [
  '  requires-env: "ELEVENLABS_API_KEY; MESHY_API_KEY (optional)"',
  '  requires-services: "ElevenLabs (paid); Meshy (paid, optional)"',
  '  requires-mcp: "unity-mcp"',
  '  requires-tools: "ffmpeg; blender (optional)"',
].join('\n');
const SKILLPORT = '  skillport:\n    category: demo\n    repos:\n      - demo-repo';
const PARSED = {
  env: [{ name: 'ELEVENLABS_API_KEY', optional: false }, { name: 'MESHY_API_KEY', optional: true }],
  services: [{ name: 'ElevenLabs', optional: false, paid: true }, { name: 'Meshy', optional: true, paid: true }],
  mcp: [{ name: 'unity-mcp', optional: false }],
  tools: [{ name: 'ffmpeg', optional: false }, { name: 'blender', optional: true }],
  errors: [],
  declared: true,
};

test('the four keys are read before and after skillport:, and with CRLF line ends', () => {
  const before = skill(`metadata:\n${BLOCK}\n${SKILLPORT}`);
  assert.deepEqual(parseRequires(before), PARSED);
  assert.deepEqual(parseRequires(skill(`metadata:\n${SKILLPORT}\n${BLOCK}`)), PARSED);
  assert.deepEqual(parseRequires(before.replaceAll('\n', '\r\n')), PARSED);
});

const MISREAD = {
  'children indented four spaces': 'metadata:\n    requires-env: "A_KEY"',
  'a list of objects': 'metadata:\n  requires-env:\n    - name: A_KEY\n      paid: true',
  'a dotted key': 'metadata:\n  metaskills.env: "A_KEY"',
  'a trailing comment': 'metadata:\n  requires-env: "A_KEY" # needed',
  'a folded string': 'metadata:\n  requires-env: >-\n    A_KEY',
  'a top-level key': 'requires-env: "A_KEY"',
  'an unquoted value': 'metadata:\n  requires-env: A_KEY',
  'a single-quoted value': "metadata:\n  requires-env: 'A_KEY'",
  'a key nested under another': 'metadata:\n  skillport:\n    requires-env: "A_KEY"',
  'a flow mapping': 'metadata: { requires-env: "A_KEY" }',
  'a metadata block replaced by a later one': 'metadata:\n  requires-env: "A_KEY"\nmetadata:\n  author: demo',
};
for (const [what, front] of Object.entries(MISREAD)) {
  test(`${what} is an error, not a silent "none declared"`, () => {
    const req = parseRequires(skill(front));
    assert.equal(req.declared, true);
    assert.equal(req.errors.length, 1, JSON.stringify(req.errors));
    assert.match(req.errors[0], PLACEMENT);
    assert.deepEqual(req.env, []);
  });
}

test('an unknown requires- key and a repeated key are errors', () => {
  assert.match(parseRequires(meta('requires-envs', 'A_KEY')).errors[0], /not a known key/);
  const twice = parseRequires(skill('metadata:\n  requires-env: "A_KEY"\n  requires-env: "B_KEY"'));
  assert.match(twice.errors.join(), /more than once/);
  assert.deepEqual(twice.env, []);
});

test('no keys means nothing declared; prose and the body do not count as keys', () => {
  const none = { env: [], services: [], mcp: [], tools: [], errors: [], declared: false };
  assert.deepEqual(parseRequires(skill(`metadata:\n${SKILLPORT}`)), none);
  assert.deepEqual(parseRequires('no frontmatter'), none);
  assert.deepEqual(parseRequires(skill('description: |\n  requires-env: explained here', 'requires-env: "A_KEY"')), none);
});

const NAMES = {
  'requires-env': { good: ['AB', 'A1_B', `A${'B'.repeat(63)}`], bad: ['A', 'a_key', '1A', '_A', 'A-B', `A${'B'.repeat(64)}`] },
  'requires-mcp': { good: ['a', 'unity-mcp', 'a.b_c', '1a', 'a'.repeat(64)], bad: ['-a', '.a', 'a b', 'a/b', 'a'.repeat(65)] },
  'requires-tools': { good: ['a', 'ffmpeg', 'python3.12', 'true', 'a'.repeat(64)], bad: ['-a', '_a', 'a b', './a', 'a'.repeat(65)] },
  'requires-services': { good: ['A', 'Weights & Biases', 'a.b+c_d-e', 'a'.repeat(64)], bad: ['&a', '-a', 'a/b', 'a:b', 'a'.repeat(65)] },
};
for (const [key, { good, bad }] of Object.entries(NAMES)) {
  test(`${key} accepts and refuses names by its rule`, () => {
    const kind = key.replace('requires-', '');
    for (const name of good) {
      const req = parseRequires(meta(key, name));
      assert.deepEqual([req.errors, req[kind].map((i) => i.name)], [[], [name]]);
    }
    for (const name of bad) {
      const req = parseRequires(meta(key, name));
      assert.equal(req.errors.length, 1, name);
      assert.deepEqual(req[kind], [], name);
    }
  });
}

test('KEY=value is refused in every key, and the value is never repeated in the error', () => {
  for (const key of Object.keys(NAMES)) {
    const req = parseRequires(meta(key, 'DEMO_API_KEY=abc123'));
    assert.equal(req.errors.length, 1, key);
    assert.doesNotMatch(JSON.stringify(req), /abc123/);
  }
});

test('paid belongs to services only; unknown and empty flags are refused', () => {
  for (const key of ['requires-env', 'requires-mcp', 'requires-tools']) {
    assert.match(parseRequires(meta(key, 'DEMO (paid)')).errors[0], /only allowed in requires-services/);
  }
  assert.match(parseRequires(meta('requires-services', 'Demo (free)')).errors[0], /unknown flag/);
  assert.match(parseRequires(meta('requires-services', 'Demo ()')).errors[0], /unknown flag/);
});

test('at most 12 items, none empty, none repeated', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `tool${i}`).join('; ');
  assert.deepEqual(parseRequires(meta('requires-tools', list(12))).errors, []);
  assert.match(parseRequires(meta('requires-tools', list(13))).errors[0], /limit is 12/);
  assert.match(parseRequires(meta('requires-tools', '')).errors[0], /empty/);
  assert.match(parseRequires(meta('requires-tools', 'a; ')).errors[0], /item 2 is empty/);
  assert.match(parseRequires(meta('requires-tools', 'a; a (optional)')).errors[0], /repeats/);
});

test('undeclared lists key names and MCP servers in the skill or its scripts', () => {
  const body = 'Set DEMO_API_KEY, call mcp__demo_server__run and mcp__other__go. MY_API_KEY_FILE is not a key.';
  const scripts = ['env.DEMO_TOKEN', '$DEMO_SECRET ${AWS_SECRET_ACCESS_KEY} $DEMO_TOKEN'];
  assert.deepEqual(undeclared(skill('description: x', body), scripts), {
    env: ['AWS_SECRET_ACCESS_KEY', 'DEMO_API_KEY', 'DEMO_SECRET', 'DEMO_TOKEN'],
    mcp: ['demo_server', 'other'],
  });
  const front = 'metadata:\n  requires-env: "DEMO_API_KEY; DEMO_TOKEN (optional)"\n  requires-mcp: "demo.server"';
  assert.deepEqual(undeclared(skill(front, body), 'DEMO_TOKEN'), { env: [], mcp: ['other'] });
  assert.deepEqual(undeclared(skill('description: x')), { env: [], mcp: [] });
});

test('requiresText gives one line per need, and tells nothing declared from unreadable', () => {
  assert.deepEqual(requiresText(PARSED), [
    'Environment variable: ELEVENLABS_API_KEY',
    'Environment variable: MESHY_API_KEY (optional)',
    'Service: ElevenLabs (paid)',
    'Service: Meshy (paid, optional)',
    'MCP server: unity-mcp',
    'Command: ffmpeg',
    'Command: blender (optional)',
  ]);
  assert.deepEqual(requiresText(parseRequires(skill('description: x'))), ['None declared']);
  assert.deepEqual(requiresText(parseRequires(skill('requires-env: "A_KEY"'))), ['Some declarations could not be read']);
});

test('credits are read, several at a time, with commas and brackets in the project', () => {
  const value = 'Ada Example, demo-kit (MIT), https://example.com/kit; '
    + 'Bo Example, Tools, Tips (v2) (no licence stated), https://example.com/a,b';
  assert.deepEqual(parseCredits(meta('credits', value)), {
    credits: [
      { author: 'Ada Example', project: 'demo-kit', licence: 'MIT', url: 'https://example.com/kit' },
      { author: 'Bo Example', project: 'Tools, Tips (v2)', licence: 'no licence stated', url: 'https://example.com/a,b' },
    ],
    errors: [],
    declared: true,
  });
});

test('a credit without an author, project, licence or https URL is refused', () => {
  const cases = [
    [', kit (MIT), https://example.com', /no author/],
    ['Ada, (MIT), https://example.com', /no project/],
    ['Ada, kit (), https://example.com', /no licence/],
    ['Ada, kit, https://example.com', /must read/],
    ['Ada, kit (MIT)', /must read/],
    ['kit (MIT), https://example.com', /must read/],
    ['Ada, kit (MIT), http://example.com', /https URL/],
    ['Ada, kit (MIT), javascript:alert(1)', /must read|https URL/],
    ['Ada, kit (MIT), https://', /https URL/],
    ['Ada, kit (MIT), https://user:pw@example.com', /https URL/],
    ['', /empty/],
  ];
  for (const [value, error] of cases) {
    const got = parseCredits(meta('credits', value));
    assert.equal(got.errors.length, 1, value);
    assert.match(got.errors[0], error);
    assert.deepEqual(got.credits, [], value);
  }
});

test('credits follow the same one-quoted-line rule, and none written means not declared', () => {
  const value = 'Ada, kit (MIT), https://example.com';
  for (const front of [
    `credits: "${value}"`,
    `metadata:\n    credits: "${value}"`,
    `metadata:\n  credits: ${value}`,
    `metadata:\n  credits: "${value}" # source`,
    `metadata:\n  credits: >-\n    ${value}`,
    `metadata:\n  credits:\n    - "${value}"`,
  ]) {
    const got = parseCredits(skill(front));
    assert.equal(got.declared, true, front);
    assert.match(got.errors.join(), PLACEMENT, front);
    assert.deepEqual(got.credits, [], front);
  }
  assert.deepEqual(parseCredits(skill(`metadata:\n${BLOCK}`)), { credits: [], errors: [], declared: false });
});
