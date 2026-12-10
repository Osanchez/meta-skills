/**
 * mutation-similarity.mjs — ADVISORY third instrument: mutation-phase TF-IDF cosine.
 *
 * Scores two procedure windows by what they CHANGED AND EXECUTED — write-domain tokens, script
 * invocations, test runners, container execs — and deliberately ignores what they read. Measured
 * on the 60-pair label set (2026-08-27, proxy-dominated, no holdout split): the discovery phase
 * (grep/sed/Read targets) scored AUC 0.449 — BELOW chance, because what a window investigates is
 * its SUBJECT, and subject anti-correlates with procedure identity — while the mutation phase
 * alone scored 0.756 against 0.649 for the shipped facet blend. Requiring overlap in both phases
 * (geometric mean / min / gating) scored 0.50–0.57: multiplying signal by anti-signal.
 *
 * ADVISORY means exactly that: nothing gates on this score. It is reported beside the shipped
 * similarity and the identity rule in `ms:calibrate:motifs` so every labelling round re-scores
 * it; whether it earns a place in the blend is a decision for human labels, not for this file.
 * It is not in FACET_FINGERPRINT for the same reason — no label claims to evaluate it yet.
 *
 * Ingredient for ingredient this reads what the identity rule already reads (runners, write
 * areas, external surfaces); the delta is CONTINUOUS scoring with per-corpus IDF weighting where
 * the identity rule is discrete clauses.
 */

/** Lifecycle plumbing: running these says nothing about which procedure this is. */
const STOP = new Set(['cd', 'ls', 'cat', 'echo', 'sleep', 'head', 'tail', 'wc', 'clear', 'true', 'false',
  'mkdir', 'chmod', 'pwd', 'which', 'source', 'export', 'set', 'date', 'xargs', 'sort', 'uniq', 'tee',
  'cut', 'awk', 'tr', 'basename', 'dirname', 'printf', 'test']);

/**
 * Prose leakage guards. The splitter below cuts compound commands on unquoted-or-not separators,
 * so words from echo'd prose, quoted inline code and grep output-alternations ("passed|failed")
 * reach the extractor looking like binaries. Measured: adding these three families moved the
 * label-set AUC 0.734 -> 0.756, and before them `exec:the` sat in the top-10 discriminators.
 */
const NL_STOP = new Set('the a an and or but if then else elif fi do done for while in is are was were be been being to of with from into onto this that these those it its as at by on not no yes we you they he she i me my our your their all any some each every which what when where how why can could will would shall should must may might has have had having get got make made one two three four five six seven eight nine ten'.split(' '));
const CODE_KW = new Set('import from class def return print lambda pass raise try except finally with as global nonlocal assert yield const let var function async await new typeof instanceof void delete case switch break continue'.split(' '));
const OUTPUT_VOCAB = new Set('passed failed error errors ok pass fail warning warnings traceback exit result results returns successful flagged found missing expected actual'.split(' '));
const isProse = (w) => {
  const x = String(w).toLowerCase();
  return NL_STOP.has(x) || CODE_KW.has(x) || OUTPUT_VOCAB.has(x);
};

/** Path segments that name structure, not architecture — dropped before a domain token forms. */
const GENERIC_SEG = new Set(['src', 'components', 'component', 'home', 'tmp', 'usr', 'app', 
  'lib', 'libs', 'utils', 'scripts', 'main', 'appmain']);

const SCRIPT = /\.(py|mjs|js|sh)$/;
const norm = (t) => String(t)
  .replace(/\b[0-9a-f]{7,40}\b/gi, '<HASH>')
  .replace(/\b\d+(\.\d+)+\b/g, '<VER>')
  .replace(/\b\d+\b/g, '<NUM>');

/**
 * A path collapsed to its architectural target: `.../frontend/src/components/Table/TableStore.js`
 * -> `dom:frontend:Table`. Slight path variations must not break a match on the same layer.
 */
export function domainOf(path) {
  if (!path) return null;
  const segs = String(path)
    .replace(/^~\//, '').replace(/^\/home\/[^/]+\//, '').replace(/^\/usr\/src\/app\//, 'web-app/')
    .split('/').filter((s) => s && !s.startsWith('-'));
  if (!segs.length) return null;
  const file = /\.\w+$/.test(segs[segs.length - 1]) ? segs.pop() : null;
  const meaningful = segs.filter((s) => !GENERIC_SEG.has(s.toLowerCase()) && !/^[A-Z_]+=/.test(s));
  const layer = meaningful[1] || meaningful[0] || null;
  if (!layer) return null;
  const component = meaningful[meaningful.length - 1] !== layer
    ? meaningful[meaningful.length - 1]
    : (file ? file.replace(/\.\w+$/, '') : null);
  return component && component !== layer ? `dom:${layer}:${component}` : `dom:${layer}`;
}

const GIT_READ = new Set(['log', 'show', 'diff', 'status', 'branch', 'check-ignore', 'ls-files', 'blame']);
const READ_BINS = new Set(['grep', 'rg', 'sed', 'find', 'ls', 'cat', 'head', 'tail']);

function segmentTokens(seg, out) {
  let toks = String(seg).trim().split(/\s+/).filter(Boolean);
  while (toks.length && /^[A-Z_][A-Z0-9_]*=/.test(toks[0])) toks.shift();
  if (!toks.length) return;
  const bin = toks[0].split('/').pop();
  // inline code payloads are code content, not commands
  const cIdx = toks.findIndex((t) => t === '-c' || t === '-e');
  if (cIdx > 0) toks = toks.slice(0, cIdx + 1);
  if (READ_BINS.has(bin)) return;                                   // discovery phase: excluded
  if (bin === 'git' && toks[1]) {
    if (!GIT_READ.has(toks[1])) out.push(`git-${toks[1].replace(/^-+/, '')}`);
    return;
  }
  if (bin === 'podman' || bin === 'docker') {
    if (toks[1] === 'exec' || toks[1] === 'run') {
      const rest = toks.slice(2).filter((t) => !t.startsWith('-'));
      let inner = rest[1] ? rest[1].split('/').pop() : (rest[0] || '');
      if (inner === 'bash' || inner === 'sh') {
        const m = String(seg).match(/(?:bash|sh)\s+-l?c\s+["']([^"']+)/);
        if (m) { segmentTokens(m[1], out); return; }
      }
      if (!READ_BINS.has(inner) && inner && !isProse(inner)) out.push(`exec:${norm(inner)}`);
      return;
    }
    if (!['ps', 'images', 'logs', 'inspect'].includes(toks[1])) out.push(`podman-${toks[1] || ''}`);
    return;
  }
  if (/^(python|node)(\d|\.)*$/.test(bin)) {
    if (toks[1] === '-m') { out.push(`run:${toks[2] || ''}`); return; }
    if (toks[1] === '-c' || toks[1] === '-e' || toks[1] === '-') return;
    const script = toks.slice(1).find((t) => SCRIPT.test(t));
    if (script) {
      const sub = toks[toks.indexOf(script) + 1];
      out.push(`script:${script.split('/').pop()}${sub && /^[a-z][a-z0-9-]*$/.test(sub) ? `:${sub}` : ''}`);
    }
    return;
  }
  if (bin === 'npm' && toks[1] === 'run') {
    const target = toks.slice(2).find((t) => !t.startsWith('-'));
    if (target) out.push(`run:${target.split('/').pop()}`);
    return;
  }
  if (bin === 'npx' && toks[1]) { out.push(`run:${toks[1]}`); return; }
  if (SCRIPT.test(toks[0]) || toks[0].startsWith('./')) { out.push(`script:${toks[0].split('/').pop()}`); return; }
  if (!STOP.has(bin) && !isProse(bin) && /^[a-z][a-z0-9_+-]*$/i.test(bin)) out.push(`exec:${bin}`);
}

/** Mutation/execution tokens for one window's steps. Read/Grep/Glob contribute NOTHING here. */
export function mutationFeatures(steps) {
  const out = [];
  for (const st of steps || []) {
    if (st.tool_name === 'Write' || st.tool_name === 'Edit') {
      const d = domainOf(st.tool_input?.file_path);
      if (d) out.push(`mut:${d}`);
      // Layer and repo, ADDITIVE to the specific domain token — cross-stack and cross-repo
      // patterns become visible without losing the module name.
      const layer = layerOf(st.tool_input?.file_path);
      if (layer) out.push(layer);
      const repo = repoOf(st.tool_input?.file_path);
      if (repo) out.push(repo);
    } else if (st.tool_name === 'Bash') {
      let cmd = String(st.tool_input?.command || '');
      const hd = cmd.indexOf('<<');
      if (hd >= 0) cmd = cmd.slice(0, hd);                          // heredoc bodies are content
      for (const s of cmd.split(/&&|\|\||[;|\n]/)) segmentTokens(s, out);
    }
  }
  return out;
}

/**
 * TF-IDF vectors for a set of windows, IDF from THIS corpus. log-TF so a patch-verify loop run
 * eight times is one habit, not eight votes.
 */
export function buildMutationVectors(windows, { tokenFilter } = {}) {
  const feats = new Map();
  for (const { motifId, steps } of windows) {
    const f = new Map();
    for (const t of mutationFeatures(steps)) {
      if (tokenFilter && !tokenFilter(t)) continue;
      f.set(t, (f.get(t) || 0) + 1);
    }
    feats.set(motifId, f);
  }
  const df = new Map();
  for (const f of feats.values()) for (const k of f.keys()) df.set(k, (df.get(k) || 0) + 1);
  const n = feats.size;
  const vectors = new Map();
  for (const [id, f] of feats) {
    const v = new Map();
    for (const [k, c] of f) v.set(k, Math.log(1 + c) * Math.log(n / (1 + (df.get(k) || 0))));
    vectors.set(id, v);
  }
  return { vectors, df, n };
}

export function mutationCosine(a, b) {
  if (!a || !b) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (const x of a.values()) na += x * x;
  for (const x of b.values()) nb += x * x;
  for (const [k, x] of a) if (b.has(k)) dot += x * b.get(k);
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// ---------------------------------------------------------------------------
// Step-2 additions: coherence diagnostic, layer grammar, order prerequisites.
// ---------------------------------------------------------------------------

import { TEST_RUNNERS } from './intents.mjs';

/**
 * Cosine over ONLY the tokens both vectors share — a PATTERN-COHERENCE DIAGNOSTIC, never a
 * similarity score. Masking to the intersection inflates cosine for EVERY pair, unrelated ones
 * included, by construction: the disagreeing evidence is exactly what gets masked away. The
 * steering doc records this mechanism as a measured failure once already (COVERAGE_FLOOR:
 * renormalizing onto surviving facets let content-free windows outscore real ones). Use it only
 * on windows ALREADY matched by other means, to ask "how consistent is the shared core?", and
 * never present it on the same scale as `mutationCosine`.
 */
export function maskedCosine(a, b) {
  if (!a || !b) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (const [k, x] of a) {
    if (!b.has(k)) continue;
    const y = b.get(k);
    dot += x * y; na += x * x; nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Dynamic layer extraction — deduced from path keywords and extensions, no per-module table.
 * The static table broke down at multi-repo scale; these rules generalise it. Precedence is
 * deliberate: test > infra > data-model > controller > frontend > backend-logic, so a test for
 * a model is layer:test and a .js file under a frontend tree is frontend, not backend-logic.
 * Harness trees still yield NOTHING — measured 2026-08-27, `layer:test` minted from
 * `.ai-shared/tests` walked self-work straight around the miner's mut:dom self-filter.
 * Unknown stays null: a guessed layer manufactures cross-stack agreement.
 */
const HARNESS_TREE = /(^|\/)(\.ai-shared|bench|scripts|\.claude|\.kiro|\.cursor|\.github)(\/|$)/;
const FRONTEND_PATH = /\b(frontend|ui|www|webapp)\b/i;
const FRONTEND_EXT = new Set(['vue', 'tsx', 'jsx', 'html', 'css', 'scss']);
const LOGIC_EXT = new Set(['py', 'go', 'ts', 'js', 'mjs', 'java']);
export function layerOf(path) {
  const p = String(path || '');
  if (HARNESS_TREE.test(p)) return null;
  const file = p.split('/').pop() || '';
  const ext = (file.match(/\.(\w+)$/) || [])[1] || '';
  if (/\b(tests?|specs?)\b/i.test(p) || /_(test|spec)\.\w+$/i.test(file) || /^test_.+\.\w+$/i.test(file)) return 'layer:test';
  if (/\b(docker|compose|kubernetes|helm|ci-cd)\b/i.test(p) || /^(Dockerfile|Makefile)/.test(file)) return 'layer:infra';
  if (/\b(models?|schemas?|db)\b/i.test(p) || /^models?\.\w+$/i.test(file)) return 'layer:data-model';
  if (/\b(views?|apis?|controllers?|routes?|handlers?)\b/i.test(p) || /^views?\.\w+$/i.test(file)) return 'layer:controller';
  if (FRONTEND_EXT.has(ext) || FRONTEND_PATH.test(p)) return 'layer:frontend';
  if (LOGIC_EXT.has(ext)) return 'layer:backend-logic';
  return null;
}

/**
 * The repository a path belongs to, as `repo:<name>` — the first path segment once the
 * machine-specific prefix is stripped, with the util container's mount mapped back to
 * web-app. Null for harness trees, bare filenames, and system directories: a repo token
 * invented from /tmp would be agreement about nothing.
 */
const NOT_A_REPO = new Set(['tmp', 'usr', 'opt', 'var', 'etc', 'home', 'root']);
export function repoOf(path) {
  const p = String(path || '');
  if (HARNESS_TREE.test(p)) return null;
  const stripped = p.replace(/^~\//, '').replace(/^\/home\/[^/]+\//, '').replace(/^\/usr\/src\/app\//, 'web-app/');
  if (!stripped.includes('/')) return null;
  const first = stripped.split('/').filter(Boolean)[0];
  if (!first || first.startsWith('.') || NOT_A_REPO.has(first)) return null;
  return `repo:${first}`;
}

/**
 * Discrete order check: did this window's first mutation happen before its first verification
 * run? NON-PUNITIVE by design — full sequence alignment measured at chance (LCS 0.534) because
 * procedures loop, so order is verified as a single prerequisite, never scored. Consumers
 * record the flag; nothing drops a window over it.
 */
const VERIFY_CMD = new RegExp(`(^|[\\s/])(?:${TEST_RUNNERS}|go test|npm run ms:selftest|npm run ai:selftest)(\\s|$)`);
export function orderPrerequisites(steps) {
  let firstMutationStep = null;
  let firstVerifyStep = null;
  (steps || []).forEach((st, i) => {
    if (firstMutationStep === null && (st.tool_name === 'Write' || st.tool_name === 'Edit') && st.tool_input?.file_path) {
      firstMutationStep = i;
    }
    if (firstVerifyStep === null && st.tool_name === 'Bash' && VERIFY_CMD.test(String(st.tool_input?.command || ''))) {
      firstVerifyStep = i;
    }
  });
  return {
    // A window with no verify run, or no mutation, has nothing to order — vacuously ok=false
    // only when a verify PRECEDES the first mutation; absence is reported, not judged.
    ok: firstMutationStep !== null && firstVerifyStep !== null ? firstMutationStep < firstVerifyStep : null,
    firstMutationStep,
    firstVerifyStep,
  };
}
