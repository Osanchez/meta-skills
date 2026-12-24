// workflows-lib.mjs — pure helpers for Kiro workflow recipes authored under .ai-shared/workflows/
// as <name>.workflow.json (or .workflow.yaml / .workflow.yml). Parsing, schema + limit validation,
// the inventory entry and the projection into a repo's .kiro/workflows/ all live here so
// validate.mjs, generate-workflows.mjs, check-generated.mjs and the meta-skills UI agree.
//
// Recipe schema (Kiro): root { name, description?, inputs?, modelId?, effortLevel?, steps[] } and
// a tree of nodes — step, sequence, repeat, parallel, watch. Limits: unique ids, at most 50 step
// nodes, nesting depth at most 8, and no interactive completion step inside a parallel.
import { readdir, readFile, writeFile, mkdir, rm, copyFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

import { REPO_ROOT, SUPPORT_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
export const WORKFLOWS_SRC = join(SUPPORT_ROOT, '.ai-shared/workflows');
export const WORKFLOW_INVENTORY_PATH = join(SUPPORT_ROOT, '.ai-shared/generated/workflow-inventory.json');
export const KIRO_WORKFLOWS_DIR = '.kiro/workflows';
export const WORKFLOW_PROVENANCE = '.ai-shared-source.json';

export const WORKFLOW_SUFFIXES = ['.workflow.json', '.workflow.yaml', '.workflow.yml'];
export const NODE_TYPES = ['step', 'sequence', 'repeat', 'parallel', 'watch'];
export const MAX_STEPS = 50;
export const MAX_DEPTH = 8;
const ON_MAX = new Set(['abort', 'continue', 'pause']);
const JOIN_POLICIES = new Set(['all', 'allSettled', 'any']);
const COMPLETION_SIGNALS = new Set(['success', 'need_input', 'error']);
const WATCH_HANDLERS = new Set(['github-pr', 'command']);
const ROOT_KEYS = new Set(['name', 'description', 'inputs', 'modelId', 'effortLevel', 'steps']);
const NODE_KEYS = {
  step: new Set(['type', 'id', 'agent', 'prompt', 'artifacts', 'captureOutput', 'completion', 'modelId', 'effortLevel']),
  sequence: new Set(['type', 'id', 'steps']),
  repeat: new Set(['type', 'id', 'steps', 'maxIterations', 'onMaxIterations', 'stopCondition', 'stopWhen']),
  parallel: new Set(['type', 'id', 'branches', 'joinPolicy']),
  watch: new Set(['type', 'id', 'handler', 'config', 'idleTimeoutSec']),
};

export function workflowStem(file) {
  const suffix = WORKFLOW_SUFFIXES.find(s => file.endsWith(s));
  return suffix ? file.slice(0, -suffix.length) : null;
}

// ─── YAML subset ────────────────────────────────────────────────────────────────────────────────
// This tooling carries no YAML dependency (see config.mjs). A recipe needs block mappings,
// sequences (including sequences of mappings), plain/quoted scalars, flow collections written as
// JSON, and block scalars (| and >) for prompts. Anything outside that throws with a line number
// rather than parsing to something the author did not write.

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q && s[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}

function scalar(raw, lineNo) {
  const v = raw.trim();
  if (v === '' || v === '~' || v === 'null') return null;
  // An anchor, alias or tag would otherwise read back as a literal string the author never wrote.
  if (/^[&*!]/.test(v)) throw new Error(`line ${lineNo}: anchors, aliases and tags are not supported (${v})`);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith('"')) {
    try { return JSON.parse(v); } catch { throw new Error(`line ${lineNo}: bad double-quoted string`); }
  }
  if (v.startsWith("'")) {
    if (!v.endsWith("'") || v.length < 2) throw new Error(`line ${lineNo}: unterminated single-quoted string`);
    return v.slice(1, -1).replace(/''/g, "'");
  }
  if (v.startsWith('{') || v.startsWith('[')) {
    try { return JSON.parse(v); } catch { throw new Error(`line ${lineNo}: flow collections must be written as JSON`); }
  }
  return v;
}

export function parseYamlSubset(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').map((raw, idx) => ({ raw, no: idx + 1 }));
  // A leading `---` is allowed; one after content starts a second document, which this does not read.
  let seenContent = false;
  for (const l of lines) {
    if (/^\s*---\s*$/.test(l.raw)) { if (seenContent) throw new Error(`line ${l.no}: multi-document streams are not supported`); }
    else if (stripComment(l.raw).trim() !== '') seenContent = true;
  }
  let i = 0;
  const indentOf = (s) => s.match(/^ */)[0].length;
  const meaningful = (l) => l && stripComment(l.raw).trim() !== '' && !/^\s*---\s*$/.test(l.raw);
  const skip = () => { while (i < lines.length && !meaningful(lines[i])) i++; };

  function blockScalar(style, parentIndent) {
    const body = [];
    let indent = null;
    while (i < lines.length) {
      const { raw } = lines[i];
      if (raw.trim() === '') { body.push(''); i++; continue; }
      const ind = indentOf(raw);
      if (ind <= parentIndent) break;
      if (indent === null) indent = ind;
      body.push(raw.slice(Math.min(ind, indent)));
      i++;
    }
    while (body.length && body[body.length - 1] === '') body.pop();
    const keep = style.endsWith('-') ? '' : '\n';
    if (style.startsWith('|')) return body.join('\n') + keep;
    return body.join('\n').replace(/([^\n])\n(?=[^\n])/g, '$1 ') + keep;
  }

  // value text after "key:" or "- " → value, consuming nested lines when it is empty or a block scalar
  function valueAfter(rest, ownIndent, lineNo) {
    if (/^[|>][+-]?$/.test(rest)) return blockScalar(rest, ownIndent);
    if (rest !== '') return scalar(rest, lineNo);
    skip();
    if (i >= lines.length) return null;
    const ind = indentOf(lines[i].raw);
    const isSeq = /^\s*-(\s|$)/.test(lines[i].raw);
    if (ind > ownIndent || (isSeq && ind === ownIndent)) return node(ind);
    return null;
  }

  function node(indent) {
    skip();
    const first = stripComment(lines[i].raw);
    return /^\s*-(\s|$)/.test(first) ? seq(indent) : map(indent);
  }

  function map(indent) {
    const obj = {};
    while (true) {
      skip();
      if (i >= lines.length) break;
      const { raw, no } = lines[i];
      const ind = indentOf(raw);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`line ${no}: unexpected indentation`);
      const line = stripComment(raw).trim();
      if (line.startsWith('- ')) break;
      const m = line.match(/^("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*)|)$/);
      if (!m) throw new Error(`line ${no}: expected "key: value"`);
      if (/^[?&!]/.test(m[1].trim())) throw new Error(`line ${no}: unsupported key syntax ${m[1].trim()}`);
      const key = scalar(m[1], no);
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new Error(`line ${no}: duplicate key '${key}'`);
      i++;
      obj[key] = valueAfter((m[2] ?? '').trim(), indent, no);
    }
    return obj;
  }

  function seq(indent) {
    const arr = [];
    while (true) {
      skip();
      if (i >= lines.length) break;
      const { raw, no } = lines[i];
      const ind = indentOf(raw);
      const line = stripComment(raw);
      if (ind < indent || !/^\s*-(\s|$)/.test(line)) break;
      if (ind > indent) throw new Error(`line ${no}: unexpected indentation`);
      const rest = line.trim().slice(1).trimStart();
      const itemIndent = ind + (line.slice(ind).length - line.slice(ind + 1).trimStart().length);
      if (rest !== '' && /^("[^"]*"|'[^']*'|[^:"'{[]+?):(\s|$)/.test(rest)) {
        // "- key: value" — a mapping whose first key sits on the dash line.
        lines[i] = { raw: ' '.repeat(itemIndent) + rest, no };
        arr.push(map(itemIndent));
      } else {
        i++;
        arr.push(valueAfter(rest, ind, no));
      }
    }
    return arr;
  }

  skip();
  if (i >= lines.length) return null;
  const out = node(indentOf(lines[i].raw));
  skip();
  if (i < lines.length) throw new Error(`line ${lines[i].no}: content after the document`);
  return out;
}

export function parseWorkflowText(text, file) {
  if (file.endsWith('.json')) return JSON.parse(text);
  return parseYamlSubset(text);
}

// ─── Validation ─────────────────────────────────────────────────────────────────────────────────

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

function isInteractive(completion) {
  if (completion === undefined || completion === null) return false;
  if (typeof completion === 'string') return completion === 'interactive';
  if (isObj(completion)) return completion.mode === 'interactive' || completion.interactive === true || completion.type === 'interactive';
  return false;
}

// Branches of a parallel: each is a node or a list of nodes.
const branchNodes = (b) => (Array.isArray(b) ? b : [b]);

function childContainers(n) {
  if (n.type === 'sequence' || n.type === 'repeat') return [Array.isArray(n.steps) ? n.steps : []];
  if (n.type === 'parallel') return (Array.isArray(n.branches) ? n.branches : []).map(branchNodes);
  return [];
}

const REF_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function stringsIn(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach(x => stringsIn(x, out));
  else if (isObj(v)) Object.values(v).forEach(x => stringsIn(x, out));
  return out;
}

/**
 * Validate a parsed recipe. `stem` is the file name minus its .workflow.* suffix, which must equal
 * the recipe's name ignoring case, so a lowercase file can carry a name like `PROJ-12345`.
 * Returns { errors, warnings, stats }.
 */
export function validateWorkflow(recipe, { stem } = {}) {
  const errors = [];
  const warnings = [];
  const stats = { stepCount: 0, nodeCounts: Object.fromEntries(NODE_TYPES.map(t => [t, 0])), agents: new Set(), maxDepth: 0 };

  if (!isObj(recipe)) return { errors: ['recipe must be an object'], warnings, stats };
  if (!isStr(recipe.name)) errors.push('name is required');
  else if (stem !== undefined && recipe.name.toLowerCase() !== stem.toLowerCase()) errors.push(`name '${recipe.name}' must equal the file stem '${stem}'`);
  if (recipe.description !== undefined && typeof recipe.description !== 'string') errors.push('description must be a string');
  if (recipe.inputs !== undefined) {
    if (!isObj(recipe.inputs)) errors.push('inputs must be a map of input name to type hint');
    else for (const [k, v] of Object.entries(recipe.inputs)) if (typeof v !== 'string') errors.push(`inputs.${k} must be a type hint string`);
  }
  for (const k of ['modelId', 'effortLevel']) if (recipe[k] !== undefined && typeof recipe[k] !== 'string') errors.push(`${k} must be a string`);
  for (const k of Object.keys(recipe)) if (!ROOT_KEYS.has(k)) warnings.push(`unknown root field '${k}'`);
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
    errors.push('steps must be a non-empty array');
    return { errors, warnings, stats };
  }

  const ids = new Map(); // id -> { order, type, repeats: [repeat ids enclosing it] }
  let order = 0;
  const refs = []; // { id, order, repeats, where, ctx }

  function walk(nodes, ctx) {
    nodes.forEach((n, idx) => {
      const where = isObj(n) && isStr(n.id) ? `node '${n.id}'` : `${ctx.path}[${idx}]`;
      if (!isObj(n)) { errors.push(`${where}: node must be an object`); return; }
      if (!NODE_TYPES.includes(n.type)) { errors.push(`${where}: type '${n.type}' is not one of ${NODE_TYPES.join(', ')}`); return; }
      stats.nodeCounts[n.type]++;
      const depth = ctx.depth + 1;
      stats.maxDepth = Math.max(stats.maxDepth, depth);
      if (depth > MAX_DEPTH) errors.push(`${where}: nesting depth ${depth} exceeds ${MAX_DEPTH}`);
      if (!isStr(n.id)) errors.push(`${where}: id is required`);
      else if (ids.has(n.id)) errors.push(`${where}: duplicate id`);
      else ids.set(n.id, { order: order++, type: n.type, repeats: ctx.repeats, branches: ctx.branches });
      for (const k of Object.keys(n)) if (!NODE_KEYS[n.type].has(k)) warnings.push(`${where}: unknown field '${k}' for ${n.type}`);

      const first = idx === 0;
      const noteRefs = (values, label) => {
        for (const s of stringsIn(values)) for (const m of s.matchAll(REF_RE)) {
          refs.push({ expr: m[1], order, repeats: ctx.repeats, branches: ctx.branches, where: `${where} ${label}`, first, inParallel: ctx.inParallel });
        }
      };

      switch (n.type) {
        case 'step':
          stats.stepCount++;
          if (!isStr(n.agent)) errors.push(`${where}: step needs an agent`);
          else stats.agents.add(n.agent);
          if (!isStr(n.prompt)) errors.push(`${where}: step needs a prompt`);
          if (n.captureOutput !== undefined && typeof n.captureOutput !== 'boolean') errors.push(`${where}: captureOutput must be a boolean`);
          for (const k of ['modelId', 'effortLevel']) if (n[k] !== undefined && typeof n[k] !== 'string') errors.push(`${where}: ${k} must be a string`);
          if (n.artifacts !== undefined && !Array.isArray(n.artifacts) && !isObj(n.artifacts)) errors.push(`${where}: artifacts must be a list or a map`);
          if (ctx.inParallel && isInteractive(n.completion)) errors.push(`${where}: an interactive completion step cannot sit inside a parallel`);
          noteRefs(n.prompt, 'prompt');
          break;
        case 'sequence':
          if (!Array.isArray(n.steps) || n.steps.length === 0) errors.push(`${where}: sequence needs non-empty steps`);
          break;
        case 'repeat':
          if (!Array.isArray(n.steps) || n.steps.length === 0) errors.push(`${where}: repeat needs non-empty steps`);
          if (!Number.isInteger(n.maxIterations) || n.maxIterations < 1) errors.push(`${where}: maxIterations must be a positive integer`);
          if (!ON_MAX.has(n.onMaxIterations)) errors.push(`${where}: onMaxIterations must be abort, continue or pause`);
          if (n.stopCondition !== undefined && n.stopWhen !== undefined) errors.push(`${where}: use stopCondition or stopWhen, not both`);
          if (n.stopCondition === undefined && n.stopWhen === undefined) warnings.push(`${where}: no stop condition, so it runs to the maxIterations cap`);
          if (n.stopWhen !== undefined && !isStr(n.stopWhen)) errors.push(`${where}: stopWhen must be a string expression`);
          if (n.stopCondition !== undefined) {
            const c = n.stopCondition;
            const kinds = isObj(c) ? ['containsText', 'completionSignal', 'fileCheck'].filter(k => c[k] !== undefined) : [];
            if (kinds.length !== 1) errors.push(`${where}: stopCondition needs exactly one of containsText, completionSignal, fileCheck`);
            else if (kinds[0] === 'containsText' && typeof c.containsText !== 'string') errors.push(`${where}: stopCondition.containsText must be a string`);
            else if (kinds[0] === 'completionSignal' && !COMPLETION_SIGNALS.has(c.completionSignal)) errors.push(`${where}: stopCondition.completionSignal must be success, need_input or error`);
            else if (kinds[0] === 'fileCheck' && !(isObj(c.fileCheck) && isStr(c.fileCheck.path) && isStr(c.fileCheck.jsonPath) && 'value' in c.fileCheck)) {
              errors.push(`${where}: stopCondition.fileCheck needs path, jsonPath and value`);
            }
          }
          break;
        case 'parallel':
          if (!Array.isArray(n.branches) || n.branches.length === 0) errors.push(`${where}: parallel needs non-empty branches`);
          if (!JOIN_POLICIES.has(n.joinPolicy)) errors.push(`${where}: joinPolicy must be all, allSettled or any`);
          break;
        case 'watch':
          if (!WATCH_HANDLERS.has(n.handler)) errors.push(`${where}: handler must be github-pr or command`);
          if (!isObj(n.config)) errors.push(`${where}: watch needs a config object`);
          else {
            if (n.handler === 'github-pr' && !isStr(n.config.prRef) && !isStr(n.config.url)) errors.push(`${where}: github-pr watch needs config.prRef or config.url`);
            if (n.handler === 'command' && !isStr(n.config.command)) errors.push(`${where}: command watch needs config.command`);
            if ('idleTimeoutSec' in n.config) errors.push(`${where}: idleTimeoutSec belongs on the node, not in config`);
          }
          if (n.idleTimeoutSec !== undefined && typeof n.idleTimeoutSec !== 'number') errors.push(`${where}: idleTimeoutSec must be a number`);
          noteRefs(n.config, 'config');
          break;
      }

      const repeats = n.type === 'repeat' && isStr(n.id) ? [...ctx.repeats, n.id] : ctx.repeats;
      // Each parallel branch is tagged `<parallel>#<index>`, so a reference can tell a node in a
      // sibling branch (running concurrently) from one that ran before the parallel started.
      const parallelKey = isStr(n.id) ? n.id : `${ctx.path}[${idx}]`;
      childContainers(n).forEach((children, b) => walk(children, {
        depth, repeats,
        branches: n.type === 'parallel' ? [...ctx.branches, `${parallelKey}#${b}`] : ctx.branches,
        inParallel: ctx.inParallel || n.type === 'parallel',
        branch: n.type === 'parallel',
        path: `${where}${n.type === 'parallel' ? `.branches[${b}]` : '.steps'}`,
      }));
      if (n.type === 'repeat' && isStr(n.stopWhen)) {
        for (const m of n.stopWhen.matchAll(REF_RE)) refs.push({ expr: m[1], order: Infinity, repeats, branches: ctx.branches, where: `${where} stopWhen`, first: false, inParallel: false });
      }
    });
  }
  walk(recipe.steps, { depth: 0, repeats: [], branches: [], inParallel: false, path: 'steps' });

  if (stats.stepCount > MAX_STEPS) errors.push(`${stats.stepCount} step nodes exceeds the limit of ${MAX_STEPS}`);

  // Output references: a producer must exist and run before its consumer. Inside a repeat a step
  // may read a sibling's output from the previous iteration, so a shared repeat ancestor allows a
  // forward reference.
  const inputs = isObj(recipe.inputs) ? new Set(Object.keys(recipe.inputs)) : new Set();
  for (const r of refs) {
    const expr = r.expr;
    if (expr === 'previous.output') {
      if (r.first) errors.push(`${r.where}: {{previous.output}} has no previous sibling`);
      else if (r.inParallel) errors.push(`${r.where}: {{previous.output}} cannot be used inside a parallel branch`);
      continue;
    }
    if (expr.startsWith('artifacts.')) continue;
    const m = expr.match(/^(?:steps\.)?([\w-]+)\.(output|terminal)$/);
    if (m) {
      const target = ids.get(m[1]);
      if (!target) { errors.push(`${r.where}: {{${expr}}} names no node`); continue; }
      if (target.type !== 'step' && target.type !== 'watch') { errors.push(`${r.where}: {{${expr}}} names a ${target.type}, which has no output`); continue; }
      const sharedRepeat = target.repeats.some(rep => r.repeats.includes(rep));
      const siblingBranch = target.branches.some(tb => {
        const [key] = tb.split('#');
        return r.branches.some(rb => rb.split('#')[0] === key && rb !== tb);
      });
      if (siblingBranch) errors.push(`${r.where}: {{${expr}}} reads a node in a sibling parallel branch, which runs concurrently`);
      else if (target.order >= r.order && !sharedRepeat) errors.push(`${r.where}: {{${expr}}} reads a node that has not run yet`);
      if (expr.startsWith('steps.')) warnings.push(`${r.where}: {{${expr}}} is the legacy form; prefer {{${m[1]}.${m[2]}}}`);
      continue;
    }
    if (/^[\w-]+$/.test(expr)) {
      if (!inputs.has(expr)) warnings.push(`${r.where}: {{${expr}}} is not a declared input and stays literal`);
      continue;
    }
    warnings.push(`${r.where}: {{${expr}}} is not a reference form Kiro resolves`);
  }

  return { errors, warnings, stats };
}

// ─── Discovery, inventory, projection ───────────────────────────────────────────────────────────

/**
 * The canonical recipe files. When two files share a stem the JSON one wins and the other is
 * reported as a conflict, matching Kiro's own precedence.
 */
export async function listWorkflowFiles(srcDir = WORKFLOWS_SRC) {
  if (!existsSync(srcDir)) return { files: [], conflicts: [] };
  const byStem = new Map();
  for (const e of await readdir(srcDir, { withFileTypes: true })) {
    if (!e.isFile()) continue;
    const stem = workflowStem(e.name);
    if (!stem) continue;
    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(e.name);
  }
  const files = [];
  const conflicts = [];
  for (const [stem, names] of [...byStem].sort(([a], [b]) => a.localeCompare(b))) {
    names.sort((a, b) => WORKFLOW_SUFFIXES.findIndex(s => a.endsWith(s)) - WORKFLOW_SUFFIXES.findIndex(s => b.endsWith(s)));
    files.push(names[0]);
    for (const loser of names.slice(1)) conflicts.push({ stem, kept: names[0], ignored: loser });
  }
  return { files, conflicts };
}

export async function loadWorkflow(srcDir, file) {
  const stem = workflowStem(file);
  let recipe;
  try { recipe = parseWorkflowText(await readFile(join(srcDir, file), 'utf8'), file); }
  catch (e) { return { file, stem, recipe: null, errors: [`could not parse: ${e.message}`], warnings: [], stats: null }; }
  return { file, stem, recipe, ...validateWorkflow(recipe, { stem }) };
}

export async function validateWorkflowDir(srcDir = WORKFLOWS_SRC) {
  const { files, conflicts } = await listWorkflowFiles(srcDir);
  const errors = [];
  const warnings = conflicts.map(c => `workflow ${c.stem}: ${c.ignored} ignored — ${c.kept} wins`);
  for (const file of files) {
    const r = await loadWorkflow(srcDir, file);
    errors.push(...r.errors.map(e => `workflow ${file}: ${e}`));
    warnings.push(...r.warnings.map(w => `workflow ${file}: ${w}`));
  }
  return { files, errors, warnings };
}

export async function buildWorkflowInventory(srcDir = WORKFLOWS_SRC, repoRoot = SUPPORT_ROOT) {
  const { files } = await listWorkflowFiles(srcDir);
  const workflows = [];
  for (const file of files) {
    const r = await loadWorkflow(srcDir, file);
    const rec = isObj(r.recipe) ? r.recipe : {};
    workflows.push({
      name: typeof rec.name === 'string' ? rec.name : r.stem,
      description: typeof rec.description === 'string' ? rec.description : null,
      file: join(srcDir, file).slice(repoRoot.length + 1).split('\\').join('/'),
      inputs: isObj(rec.inputs) ? rec.inputs : {},
      modelId: typeof rec.modelId === 'string' ? rec.modelId : null,
      stepCount: r.stats?.stepCount ?? 0,
      agents: r.stats ? [...r.stats.agents].sort() : [],
      nodeCounts: r.stats?.nodeCounts ?? Object.fromEntries(NODE_TYPES.map(t => [t, 0])),
      errors: r.errors,
    });
  }
  workflows.sort((a, b) => a.name.localeCompare(b.name));
  return { schemaVersion: 1, workflows };
}

export async function readProvenance(destDir) {
  try {
    const v = JSON.parse(await readFile(join(destDir, WORKFLOW_PROVENANCE), 'utf8'));
    return Array.isArray(v.files) ? v.files : [];
  } catch { return null; }
}

/**
 * Copy every canonical recipe into one repo's .kiro/workflows/, byte for byte, and record what
 * was copied in the provenance marker. Only files a previous projection recorded are ever
 * removed, and a recipe file the repo owns itself is never overwritten.
 * Returns { written, removed, skipped } as file names.
 */
export async function projectWorkflows(srcDir, repoRoot, { dryRun = false } = {}) {
  const destDir = join(repoRoot, KIRO_WORKFLOWS_DIR);
  const { files } = await listWorkflowFiles(srcDir);
  const owned = (await readProvenance(destDir)) || [];
  const written = [];
  const skipped = [];
  for (const f of files) {
    const dest = join(destDir, f);
    if (existsSync(dest) && !owned.includes(f)) { skipped.push(f); continue; }
    written.push(f);
    if (!dryRun) {
      await mkdir(destDir, { recursive: true });
      await copyFile(join(srcDir, f), dest);
    }
  }
  const removed = owned.filter(f => !written.includes(f) && !skipped.includes(f));
  if (!dryRun) {
    for (const f of removed) await rm(join(destDir, f), { force: true });
    if (written.length) {
      await writeFile(join(destDir, WORKFLOW_PROVENANCE), JSON.stringify({ source: '.ai-shared/workflows', files: [...written].sort() }, null, 2) + '\n');
    } else if (existsSync(join(destDir, WORKFLOW_PROVENANCE))) {
      await rm(join(destDir, WORKFLOW_PROVENANCE), { force: true });
    }
  }
  return { written, removed, skipped };
}

/** Compare one repo's projected recipes with the source. Returns problem strings. */
export async function verifyWorkflowProjection(srcDir, repoRoot, { requirePresent = false } = {}) {
  const destDir = join(repoRoot, KIRO_WORKFLOWS_DIR);
  const { files } = await listWorkflowFiles(srcDir);
  const owned = await readProvenance(destDir);
  const problems = [];
  if (owned === null) {
    if (requirePresent && files.length) problems.push(`missing ${KIRO_WORKFLOWS_DIR}/${WORKFLOW_PROVENANCE}`);
    return { ok: 0, expected: files.length, problems };
  }
  let ok = 0;
  for (const f of files) {
    const dest = join(destDir, f);
    if (!owned.includes(f)) { if (requirePresent) problems.push(`missing ${KIRO_WORKFLOWS_DIR}/${f}`); continue; }
    if (!existsSync(dest)) { problems.push(`missing ${KIRO_WORKFLOWS_DIR}/${f}`); continue; }
    const [a, b] = await Promise.all([readFile(join(srcDir, f)), readFile(dest)]);
    if (!a.equals(b)) { problems.push(`stale ${KIRO_WORKFLOWS_DIR}/${f}`); continue; }
    ok++;
  }
  for (const f of owned) if (!files.includes(f)) problems.push(`stale ${KIRO_WORKFLOWS_DIR}/${f} (no longer in .ai-shared/workflows)`);
  return { ok, expected: files.length, problems };
}

export const stableJson = (value) => JSON.stringify(value, null, 2) + '\n';
