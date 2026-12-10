/**
 * embedder.test.mjs — the embedding cache, with the model stubbed out.
 *
 * The suite must never download a model or touch the network: `embedFn` is injectable for exactly
 * this reason, and what these tests verify is the contract around it — cache hits are free, cache
 * keys are content, and a broken embedder is an ERROR, never a silent zero vector.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embedTexts, embeddingKey, loadEmbeddingCache } from '../lib/embedder.mjs';

/** Deterministic fake: a tiny vector derived from the text, plus a call counter. */
function fakeEmbedder() {
  const calls = [];
  return {
    calls,
    embedFn: async (texts) => {
      calls.push(texts);
      return texts.map((t) => [t.length, t.charCodeAt(0) || 0, 1]);
    },
  };
}

test('embeds through the cache: second call for the same text costs nothing', async () => {
  const fake = fakeEmbedder();
  const first = await embedTexts(['alpha work', 'beta work'], { embedFn: fake.embedFn });
  assert.equal(first.length, 2);
  assert.equal(fake.calls.flat().length, 2);

  const again = await embedTexts(['alpha work', 'beta work'], { embedFn: fake.embedFn });
  assert.deepEqual(again, first);
  assert.equal(fake.calls.flat().length, 2, 'a cached text must never be re-embedded');
});

test('duplicate texts in one call are embedded once', async () => {
  const fake = fakeEmbedder();
  const out = await embedTexts(['same line', 'same line', 'same line'], { embedFn: fake.embedFn });
  assert.equal(fake.calls.flat().length, 1);
  assert.deepEqual(out[0], out[1]);
  assert.deepEqual(out[1], out[2]);
});

test('cache keys are content: different text, different key; same text, same key', () => {
  assert.equal(embeddingKey('a task line'), embeddingKey('a task line'));
  assert.notEqual(embeddingKey('a task line'), embeddingKey('another task line'));
});

test('a failing embedder throws a clear error instead of inventing vectors', async () => {
  await assert.rejects(
    embedTexts(['never embedded before ' + Math.random()], {
      embedFn: async () => { throw new Error('no such model'); },
    }),
    /embedder unavailable/,
  );
});

test('a length-mismatched response is refused, not zipped', async () => {
  await assert.rejects(
    embedTexts(['x '.repeat(3) + Math.random()], { embedFn: async () => [] }),
    /returned no vectors|returned 0 vectors/,
  );
});

test('the cache is persisted to state', async () => {
  const fake = fakeEmbedder();
  const text = `persisted ${Date.now()}`;
  await embedTexts([text], { embedFn: fake.embedFn });
  const cache = loadEmbeddingCache();
  assert.ok(cache[embeddingKey(text)], 'the vector should be on disk under its content key');
});
