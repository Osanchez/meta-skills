/**
 * embedder.mjs — local, zero-cost text embeddings for the session atlas.
 *
 * Deliberate constraints, set by the person who owns this install:
 *  - **A library, not a service.** `@huggingface/transformers` runs an ONNX model in-process.
 *    Nothing is sent anywhere: the only network access is the ONE-TIME model download from the
 *    Hugging Face hub into `state/models/`, after which it works fully offline. Because the text
 *    never leaves the machine, the egress guard is not needed on this path — it guards what is
 *    SENT, and nothing is.
 *  - **CPU only, lightweight, on demand.** all-MiniLM-L6-v2 quantised to q8 is ~23 MB and embeds a
 *    whole corpus of session summaries in seconds on CPU. The pipeline is loaded lazily on first
 *    use and this module costs nothing to import.
 *  - **Zero dollar cost.** No API, no billing. This is why the atlas can be rebuilt freely.
 *
 * Embeddings are cached in `state/embeddings.json` keyed on (model, dtype, text) content — the
 * same convention as the summary cache: a changed text re-embeds, an unchanged one is never
 * recomputed, and a cache entry can never be served for text it does not describe.
 *
 * Failure is reported, never papered over: if the model cannot load (first run while offline is
 * the realistic case), `embedTexts` throws a clear error and the caller reports
 * `embedder-unavailable`. A missing embedding must read as missing, not as a zero vector.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

export const EMBEDDINGS_CACHE_PATH = join(STATE_DIR, 'embeddings.json');
export const EMBED_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const EMBED_DTYPE = 'q8';
/** Model files download here once; gitignored via state/'s own .gitignore. */
export const MODEL_CACHE_DIR = join(STATE_DIR, 'models');

/** How many texts per pipeline call. The model is fine with more; this just bounds peak memory. */
const EMBED_BATCH = 16;

export function embeddingKey(text, { model = EMBED_MODEL, dtype = EMBED_DTYPE } = {}) {
  return createHash('sha256').update(`${model}\n${dtype}\n${text}`).digest('hex').slice(0, 16);
}

export function loadEmbeddingCache() {
  const data = readJson(EMBEDDINGS_CACHE_PATH, null);
  return data && typeof data === 'object' ? data : {};
}

export function saveEmbeddingCache(cache) {
  writeJsonAtomic(EMBEDDINGS_CACHE_PATH, cache);
  return cache;
}

let _pipeline = null;

/** The real model-backed embed function. Lazy: nothing loads until something actually embeds. */
async function defaultEmbedFn(texts) {
  if (!_pipeline) {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = MODEL_CACHE_DIR;
    _pipeline = await pipeline('feature-extraction', EMBED_MODEL, { dtype: EMBED_DTYPE });
  }
  const out = await _pipeline(texts, { pooling: 'mean', normalize: true });
  const [n, dims] = out.dims;
  const vectors = [];
  for (let i = 0; i < n; i++) {
    vectors.push(Array.from(out.data.slice(i * dims, (i + 1) * dims)));
  }
  return vectors;
}

/** For tests and callers that only want to know whether the model is usable here. */
export async function embedderAvailable() {
  try {
    await defaultEmbedFn(['ping']);
    return { available: true };
  } catch (err) {
    return { available: false, reason: err.message };
  }
}

/**
 * Embed texts, through the cache. Returns vectors in input order.
 *
 * @param texts    string[]
 * @param embedFn  optional injectable (texts) => Promise<number[][]> — tests use this so the suite
 *                 never downloads a model.
 */
export async function embedTexts(texts, { embedFn = defaultEmbedFn, cache = null } = {}) {
  const store = cache ?? loadEmbeddingCache();
  const missing = [];
  for (const t of texts) {
    if (!store[embeddingKey(t)]) missing.push(t);
  }
  // Dedupe: the same text twice is one embedding.
  const unique = [...new Set(missing)];
  for (let i = 0; i < unique.length; i += EMBED_BATCH) {
    const batch = unique.slice(i, i + EMBED_BATCH);
    let vectors;
    try {
      vectors = await embedFn(batch);
    } catch (err) {
      throw new Error(`embedder unavailable: ${err.message}. On the first run the model `
        + `downloads once from the Hugging Face hub into ${MODEL_CACHE_DIR}, so check network access`);
    }
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(`embedder returned ${vectors?.length ?? 'no'} vectors for ${batch.length} texts`);
    }
    for (let j = 0; j < batch.length; j++) {
      store[embeddingKey(batch[j])] = vectors[j];
    }
  }
  if (unique.length && cache === null) saveEmbeddingCache(store);
  return texts.map((t) => store[embeddingKey(t)]);
}
