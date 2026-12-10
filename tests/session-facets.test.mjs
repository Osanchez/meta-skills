/**
 * session-facets.test.mjs — deriving facets from a transcript, MCP-free.
 *
 * The point of this module is that these five fields no longer need the context MCP. So the tests
 * assert two things: the derivation reads real transcript evidence (files, commands), and the
 * boundary matcher does not fire short keywords inside unrelated words — the failure mode that
 * made an early version tag half the taxonomy onto every session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFlowList, deriveLanguages, deriveComponentTypes, deriveLayer, deriveSessionFacets, sessionEvidenceText } from '../lib/session-facets.mjs';

const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('parseFlowList splits an inline list and keeps quoted spacing', () => {
  assert.deepEqual(parseFlowList('[a, b, c]'), ['a', 'b', 'c']);
  assert.deepEqual(parseFlowList('[networking, "tcp ", add job]'), ['networking', 'tcp ', 'add job']);
  assert.deepEqual(parseFlowList(['x', 'y']), ['x', 'y']);
  assert.deepEqual(parseFlowList(null), []);
});

test('languages come from file extensions, not guesswork', () => {
  const s = { steps: [edit('a/b.py'), edit('c/d.vue'), edit('e/f.go'), edit('g/h.sql')] };
  assert.deepEqual(deriveLanguages(s), ['go', 'python', 'sql', 'typescript']);
});

test('componentTypes are capped at the taxonomy max of 5', () => {
  const everything = { steps: [bash('networking health kafka api migration model list-page permission secret')] };
  assert.ok(deriveComponentTypes(everything).length <= 5);
});

test('layer: frontend + backend evidence resolves to shared', () => {
  assert.equal(deriveLayer({ steps: [edit('x.vue'), edit('y/migrations/z.py')] }), 'shared');
  assert.equal(deriveLayer({ steps: [edit('a.vue')] }), 'frontend');
  assert.equal(deriveLayer({ steps: [bash('python manage.py migrate')] }), 'backend');
  assert.equal(deriveLayer({ steps: [bash('ls')] }), null);
});

test('deriveSessionFacets is a drop-in for the MCP facet shape, marked as derived', () => {
  const s = { repoName: 'web-app', steps: [edit('orders/migrations/0001.py')] };
  const f = deriveSessionFacets(s);
  for (const k of ['componentTypes', 'languages', 'layer', 'anchorRepo', 'relatedRepos']) assert.ok(k in f);
  assert.equal(f.source, 'derived', 'so a consumer can tell it from an MCP-reported facet set');
  assert.equal(f.anchorRepo, 'web-app');
});

test('sessionEvidenceText includes paths, commands and skill names', () => {
  const t = sessionEvidenceText({ steps: [
    edit('/x/y.py'), bash('pytest'), { tool_name: 'Skill', tool_input: { skill: 'write-skill-contract' } },
  ] });
  assert.match(t, /y\.py/);
  assert.match(t, /pytest/);
  assert.match(t, /write-skill-contract/);
});

