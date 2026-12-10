/**
 * search-query.test.mjs — the hub's one search language (web/app/src/search.js).
 *
 * Every search box uses it, so the grammar is pinned here: bare words, phrases, fields, aliases,
 * either-of lists, none/any, numbers, negation, and an unknown field that falls back to text
 * rather than emptying the list.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, searchItems, schemaOf } from '../web/app/src/search.js';

const SKILLS = [
  { name: 'report-view', description: 'Create REPORT views', tags: ['report', 'sql-view'], repos: ['web-app'], score: 25, installed: ['claude-code'], owner: 'alex' },
  { name: 'humanizer', description: 'Rewrite AI-sounding text', tags: ['writing'], repos: [], score: 15, installed: ['claude-code', 'kiro'], owner: 'Sam Rivera' },
  { name: 'bump-shared-lib', description: 'Bump the shared-lib version', tags: ['release'], repos: ['shared-lib', 'web-app'], score: 80, installed: [], owner: 'alex' },
];
const SCHEMA = schemaOf([
  ['name', (s) => s.name, 'name'],
  ['desc', (s) => s.description, 'description', { aliases: ['description'] }],
  ['tag', (s) => s.tags, 'tags'],
  ['repo', (s) => s.repos, 'repos', { aliases: ['supports'] }],
  ['owner', (s) => s.owner, 'owner'],
  ['installed', (s) => s.installed, 'where installed', { text: false }],
  ['score', (s) => s.score, 'score', { numeric: true }],
]);
const names = (q) => searchItems(SKILLS, q, SCHEMA).items.map((s) => s.name);

test('tokenize keeps fields, phrases and negation apart', () => {
  assert.deepEqual(tokenize('report -tag:"sql view" owner:alex'), [
    { neg: false, field: null, value: 'report' },
    { neg: true, field: 'tag', value: 'sql view' },
    { neg: false, field: 'owner', value: 'alex' },
  ]);
});

test('an empty query matches everything and reports inactive', () => {
  const r = searchItems(SKILLS, '   ', SCHEMA);
  assert.equal(r.active, false);
  assert.equal(r.items.length, 3);
});

test('a bare word searches every text field, in any case', () => {
  assert.deepEqual(names('REPORT'), ['report-view']);
  assert.deepEqual(names('shared'), ['bump-shared-lib']);
  assert.deepEqual(names('web-app'), ['report-view', 'bump-shared-lib'], 'repos are text');
});

test('field:value, aliases, and a,b as either-of', () => {
  assert.deepEqual(names('repo:web-app'), ['report-view', 'bump-shared-lib']);
  assert.deepEqual(names('supports:shared-lib'), ['bump-shared-lib']);
  assert.deepEqual(names('tag:writing,release'), ['humanizer', 'bump-shared-lib']);
  assert.deepEqual(names('owner:"sam rivera"'), ['humanizer']);
});

test('none / any test for an empty field', () => {
  assert.deepEqual(names('repo:none'), ['humanizer']);
  assert.deepEqual(names('installed:none'), ['bump-shared-lib']);
  assert.deepEqual(names('installed:any'), ['report-view', 'humanizer']);
});

test('numeric fields take comparisons and ranges', () => {
  assert.deepEqual(names('score:>=70'), ['bump-shared-lib']);
  assert.deepEqual(names('score:<20'), ['humanizer']);
  assert.deepEqual(names('score:15..25'), ['report-view', 'humanizer']);
  assert.deepEqual(names('score:25'), ['report-view']);
  const bad = searchItems(SKILLS, 'score:high', SCHEMA);
  assert.match(bad.warnings[0], /expects a number/);
});

test('negation excludes, and every clause must hold', () => {
  assert.deepEqual(names('-repo:web-app'), ['humanizer']);
  assert.deepEqual(names('repo:web-app -installed:none'), ['report-view']);
  assert.deepEqual(names('owner:alex tag:report'), ['report-view']);
});

test('installed is a field but not bare text, so a word does not match where a skill is installed', () => {
  assert.deepEqual(names('kiro'), []);
  assert.deepEqual(names('installed:kiro'), ['humanizer']);
});

test('an unknown field is reported and searched as text rather than emptying the list', () => {
  const r = searchItems(SKILLS, 'colour:report', SCHEMA);
  assert.match(r.warnings[0], /"colour:" is not a field/);
  assert.equal(r.items.length, 0, 'searched as the literal text "colour:report"');
  assert.deepEqual(names('http://x'), [], 'a URL-like word does not throw');
});

test('a field with no value yet (still typing) is ignored', () => {
  assert.equal(searchItems(SKILLS, 'owner:', SCHEMA).items.length, 3);
});
