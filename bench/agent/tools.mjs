/**
 * tools.mjs — the seven agent tools (spec 3c). Names match what the evaluators read
 * (commandsFromSteps keys on `Bash`, skillCallsFromSteps on `Skill` and `Read`).
 *
 * The same definitions, descriptions and caps are used for every provider and condition.
 * Every input is validated against the tool's strict schema BEFORE anything runs, whatever the
 * provider promised (streamed client-tool input is not validated by every API).
 *
 * File tools are confined by resolveWithin() to: the worktree (rw), extra repos (rw) and the
 * skills dir (ro). Symlinks are resolved too, so a link inside the worktree cannot lead out.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveWithin } from '../../lib/safe-path.mjs';
import { APP_ROOT, STATE_DIR } from '../../lib/paths.mjs';
import { isDeniedPath, redactText } from '../../lib/redact.mjs';
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, createSandbox } from './sandbox.mjs';

export const CAPS = { readLines: 2000, glob: 500, grep: 200, bashBytes: 30 * 1024, lineChars: 2000, grepFileBytes: 1024 * 1024, walkFiles: 50_000 };
const SKIP_DIRS = new Set(['.git', 'node_modules']);

/** Minimal JSON-Schema check (type, enum, required, properties, additionalProperties:false, bounds). Reason or null. */
export function validateInput(value, schema, path = 'input') {
  if (!schema || typeof schema !== 'object') return null;
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) return `${path} must be ${types.join('|')}, got ${t}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} below minimum ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} above maximum ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} shorter than ${schema.minLength}`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} longer than ${schema.maxLength}`;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) return `${path}.${k} is required`;
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const r = validateInput(v, props[k], `${path}.${k}`);
        if (r) return r;
      } else if (schema.additionalProperties === false) return `${path}.${k} is not an allowed property`;
    }
  }
  return null;
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const obj = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

/**
 * Bounds the schemas no longer declare (strict tools reject minimum/maximum/minLength, so they are
 * enforced here, before a handler runs). Numbers above `max` are clamped; numbers below `min` and
 * empty required strings are refused with a clear error.
 */
export const INPUT_BOUNDS = {
  Bash: { nonEmpty: ['command'], numbers: { timeout_ms: { min: 1, max: MAX_TIMEOUT_MS } } },
  Read: { nonEmpty: ['file_path'], numbers: { offset: { min: 1 }, limit: { min: 1, max: CAPS.readLines } } },
  Glob: { nonEmpty: ['pattern'] },
  Grep: { nonEmpty: ['pattern'] },
  Write: { nonEmpty: ['file_path'] },
  Edit: { nonEmpty: ['file_path', 'old_string'] },
  Skill: { nonEmpty: ['skill'] },
};

/** Apply INPUT_BOUNDS. @returns {{input}|{error}} */
export function enforceBounds(name, input) {
  const b = INPUT_BOUNDS[name];
  if (!b) return { input };
  const out = { ...input };
  for (const k of b.nonEmpty ?? []) if (typeof out[k] === 'string' && out[k].length === 0) return { error: `${k} must not be empty` };
  for (const [k, { min, max }] of Object.entries(b.numbers ?? {})) {
    if (out[k] === undefined) continue;
    if (min !== undefined && out[k] < min) return { error: `${k} must be at least ${min}, got ${out[k]}` };
    if (max !== undefined && out[k] > max) out[k] = max;
  }
  return { input: out };
}

/** The tool definitions, in a fixed order. Provider-neutral: {name, description, inputSchema}. */
export const TOOL_DEFINITIONS = [
  {
    name: 'Bash',
    description: `Run a shell command in the working directory. Output (stdout and stderr combined) is capped at ${CAPS.bashBytes / 1024} KB, keeping the start and the end. The exit code is reported. Default timeout ${DEFAULT_TIMEOUT_MS / 1000} s, maximum ${MAX_TIMEOUT_MS / 1000} s.`,
    inputSchema: obj({ command: str('The command to run.'), timeout_ms: int('Timeout in milliseconds.') }, ['command']),
  },
  {
    name: 'Read',
    description: `Read a text file with line numbers. Returns at most ${CAPS.readLines} lines; use offset (1-based first line) and limit to page.`,
    inputSchema: obj({ file_path: str('Path to the file.'), offset: int('1-based line to start at.'), limit: int('Maximum lines to return.') }, ['file_path']),
  },
  {
    name: 'Glob',
    description: `List files matching a glob pattern (supports **, *, ?, {a,b}). At most ${CAPS.glob} paths.`,
    inputSchema: obj({ pattern: str('Glob pattern, relative to path.'), path: str('Directory to search. Defaults to the working directory.') }, ['pattern']),
  },
  {
    name: 'Grep',
    description: `Search file contents with a JavaScript regular expression. Returns file:line:text for at most ${CAPS.grep} matches.`,
    inputSchema: obj({ pattern: str('Regular expression.'), path: str('File or directory to search. Defaults to the working directory.'), glob: str('Only search files matching this glob.') }, ['pattern']),
  },
  {
    name: 'Write',
    description: 'Create or overwrite a file with the given content. Parent directories are created.',
    inputSchema: obj({ file_path: str('Path to the file.'), content: str('Full file content.') }, ['file_path', 'content']),
  },
  {
    name: 'Edit',
    description: 'Replace an exact string in a file. old_string must match exactly once unless replace_all is true.',
    inputSchema: obj({ file_path: str('Path to the file.'), old_string: str('Exact text to replace.'), new_string: str('Replacement text.'), replace_all: { type: 'boolean', description: 'Replace every occurrence.' } }, ['file_path', 'old_string', 'new_string']),
  },
  {
    name: 'Skill',
    description: 'Load a skill by name from the available skills list. Returns its SKILL.md and the list of its files (readable with Read).',
    inputSchema: obj({ skill: str('Skill name.') }, ['skill']),
  },
];

/** Glob -> RegExp over '/'-separated relative paths. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end > i) { re += `(?:${glob.slice(i + 1, end).split(',').map((s) => globToRegExp(s).source.slice(1, -1)).join('|')})`; i = end; } else re += '\\{';
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function* walk(dir, base = dir, budget = { n: CAPS.walkFiles }, hidden = null) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    if (budget.n <= 0) return;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (hidden && hidden(full)) continue;
      yield* walk(full, base, budget, hidden);
    } else if (e.isFile()) {
      if (hidden && hidden(full)) continue;
      budget.n--;
      yield { full, rel: relative(base, full).split(sep).join('/') };
    }
  }
}

/** Tools exposed in read-only mode (spec U2). GitLog is added by U6 through `extraTools`. */
export const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'];

/** Built-in deny globs for read-only mode. A glob without '/' matches any path segment. */
export const READ_ONLY_DENY_GLOBS = [
  '.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '.npmrc', '.netrc', '.pypirc',
  '*.p12', '*.pfx', 'credentials*', 'secrets.*', '.git/**', '**/.git/**',
];

/** Default readOnly result transform: redact secret-looking strings with the lib/redact.mjs rules. */
export const redactToolResult = (text) => redactText(text).text;

const ok = (content) => ({ content, isError: false });
const fail = (content) => ({ content, isError: true });

/** True when `p` (after resolving symlinks on its deepest existing ancestor) is inside `root`. */
function realInside(root, p) {
  let rootReal;
  try { rootReal = realpathSync(root); } catch { return false; }
  let cur = p;
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
  let real;
  try { real = realpathSync(cur); } catch { return false; }
  return real === rootReal || real.startsWith(rootReal + sep);
}

function safeReal(p) {
  try { return realpathSync(p); } catch { return null; }
}
const under = (base, p) => p === base || p.startsWith(base + sep);

/**
 * @param {object} o
 * @param {string} o.worktree        cwd and primary rw root (read-only mode: default search base; optional, defaults to roRoots[0])
 * @param {boolean} [o.readOnly]     expose only Read/Glob/Grep (+ extraTools); no rw roots; Write/Edit/Bash/Skill refused
 * @param {string[]} [o.roRoots]     read-only mode: the read-only roots (several repos)
 * @param {string[]} [o.deny]        read-only mode: extra deny globs, on top of READ_ONLY_DENY_GLOBS and sensitive-paths.yaml
 * @param {string[]} [o.appDirs]     read-only mode: subtrees carved out of the roots (default: app root, state dir, app .env)
 * @param {(text:string, ctx:{name:string,isError:boolean})=>string} [o.transformResult]
 *        applied to every result's content before it leaves execute(); read-only default redacts secrets
 * @param {{definition:object, handler:Function}[]} [o.extraTools] read-only mode hook for U6 (GitLog)
 * @param {string[]} [o.addDirs]     extra repos (rw)
 * @param {string} [o.skillsDir]     skills dir (ro)
 * @param {object} [o.sandbox]       a createSandbox() result (default: one built from o.config / process.env)
 */
export function createTools({
  worktree, addDirs = [], skillsDir = null, sandbox = null, config = {}, parentEnv = process.env, home,
  readOnly = false, roRoots = [], deny = [], appDirs, transformResult, extraTools = [],
} = {}) {
  if (readOnly) {
    if (!roRoots.length) throw new Error('Read-only mode needs at least one roRoots entry.');
    worktree = worktree ?? roRoots[0];
  }
  if (!worktree) throw new Error('createTools needs a worktree.');
  const sb = readOnly ? null : (sandbox ?? createSandbox({ config, parentEnv, home, cwd: worktree }));
  const rwRoots = readOnly ? [] : [resolve(worktree), ...addDirs.map((d) => resolve(d))];
  const skillRoots = !readOnly && skillsDir ? [resolve(skillsDir)] : [];
  const readRoots = readOnly ? roRoots.map((d) => resolve(d)) : null;
  const exposed = readOnly ? [...READ_ONLY_TOOLS, ...extraTools.map((t) => t.definition.name)] : null;
  const definitions = readOnly
    ? [...TOOL_DEFINITIONS.filter((t) => READ_ONLY_TOOLS.includes(t.name)), ...extraTools.map((t) => t.definition)]
    : TOOL_DEFINITIONS;
  const schemas = new Map(definitions.map((t) => [t.name, t.inputSchema]));
  const transform = transformResult ?? (readOnly ? redactToolResult : null);

  // Read-only deny and carve-out machinery.
  const denyRes = readOnly ? [...READ_ONLY_DENY_GLOBS, ...deny].map((g) => ({ g, re: globToRegExp(g), bare: !g.includes('/') })) : [];
  const carve = readOnly
    ? (appDirs ?? [APP_ROOT, STATE_DIR, join(APP_ROOT, '.env')]).flatMap((d) => [resolve(d), safeReal(d)]).filter(Boolean)
    : [];
  const rootsReal = readOnly ? readRoots.map((r) => safeReal(r)).filter(Boolean) : [];
  /** Why `p` (absolute) is hidden in read-only mode, or null. Checks the lexical and the real path. */
  function hiddenReason(p) {
    if (!readOnly) return null;
    const real = safeReal(p);
    for (const cand of real && real !== p ? [p, real] : [p]) {
      const norm = cand.split(sep).join('/');
      if (isDeniedPath(norm)) return 'denied by sensitive-paths';
      for (const root of [...readRoots, ...rootsReal]) {
        if (!under(root, cand)) continue;
        const rel = relative(root, cand).split(sep).join('/');
        for (const { re, bare } of denyRes) {
          if (bare ? rel.split('/').some((seg) => re.test(seg)) : (re.test(rel) || re.test(`${rel}/`))) return 'denied by deny list';
        }
      }
      if (carve.some((c) => under(c, cand))) return 'inside the application directory';
    }
    return null;
  }

  /** Resolve a tool path to an absolute path inside an allowed root, or {error}. */
  function locate(p, { write = false } = {}) {
    const roots = readOnly ? readRoots : write ? rwRoots : [...rwRoots, ...skillRoots];
    const candidates = [];
    if (isAbsolute(p)) {
      for (const root of roots) {
        const rel = relative(root, resolve(p));
        if (rel === '') candidates.push([root, root]);
        else if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
          const t = resolveWithin(root, rel);
          if (t) candidates.push([root, t]);
        }
      }
    } else {
      const base = readOnly ? (roots.find((r) => under(r, resolve(worktree))) ?? roots[0]) : rwRoots[0];
      const t = resolveWithin(readOnly ? resolve(worktree) : base, p);
      if (t) candidates.push([base, t]);
      // A relative path may also name a file in the skills dir through the worktree-relative `skills/` form.
    }
    for (const [root, t] of candidates) {
      if (!realInside(root, t)) continue;
      const why = hiddenReason(t);
      if (why) return { error: `Path "${p}" is not readable (${why}).` };
      return { path: t };
    }
    return { error: `Path "${p}" is outside the allowed roots${write ? ' (writable: worktree and extra repos only)' : ''}.` };
  }

  const defaultRoot = readOnly ? resolve(worktree) : rwRoots[0];

  function searchBase(p) {
    if (p === undefined) return { path: defaultRoot };
    return locate(p);
  }

  const hiddenFn = readOnly ? (p) => hiddenReason(p) !== null : null;

  const handlers = {
    async Bash({ command, timeout_ms }) {
      const r = await sb.run(command, { cwd: worktree, timeoutMs: timeout_ms ?? DEFAULT_TIMEOUT_MS, outputCap: CAPS.bashBytes });
      const tail = r.timedOut ? `\n[timed out after ${timeout_ms ?? DEFAULT_TIMEOUT_MS} ms; process group killed]` : `\n[exit code: ${r.exitCode}]`;
      const text = r.output + tail;
      return r.timedOut || r.exitCode !== 0 ? fail(text) : ok(text);
    },

    async Read({ file_path, offset = 1, limit = CAPS.readLines }) {
      const loc = locate(file_path);
      if (loc.error) return fail(loc.error);
      let st;
      try { st = statSync(loc.path); } catch { return fail(`No such file: ${file_path}`); }
      if (!st.isFile()) return fail(`Not a file: ${file_path}`);
      const lines = readFileSync(loc.path, 'utf8').split('\n');
      const n = Math.min(limit, CAPS.readLines);
      const slice = lines.slice(offset - 1, offset - 1 + n);
      const body = slice.map((l, i) => `${String(offset + i).padStart(6)}\t${l.length > CAPS.lineChars ? `${l.slice(0, CAPS.lineChars)}...` : l}`).join('\n');
      const more = offset - 1 + n < lines.length ? `\n[truncated: showing lines ${offset}-${offset + slice.length - 1} of ${lines.length}; use offset to continue]` : '';
      return ok(body + more);
    },

    async Glob({ pattern, path }) {
      const base = searchBase(path);
      if (base.error) return fail(base.error);
      const re = globToRegExp(pattern);
      const out = [];
      let more = false;
      for (const f of walk(base.path, base.path, undefined, hiddenFn)) {
        if (!re.test(f.rel)) continue;
        if (out.length >= CAPS.glob) { more = true; break; }
        out.push(f.full);
      }
      if (!out.length) return ok('No files matched.');
      return ok(out.join('\n') + (more ? `\n[truncated at ${CAPS.glob} entries]` : ''));
    },

    async Grep({ pattern, path, glob }) {
      const base = searchBase(path);
      if (base.error) return fail(base.error);
      let re;
      try { re = new RegExp(pattern); } catch (e) { return fail(`Invalid regular expression: ${e.message}`); }
      const globRe = glob ? globToRegExp(glob) : null;
      const out = [];
      let more = false;
      let files;
      try { files = statSync(base.path).isFile() ? [{ full: base.path, rel: base.path.split(sep).pop() }] : walk(base.path, base.path, undefined, hiddenFn); } catch { return fail(`No such path: ${path}`); }
      outer: for (const f of files) {
        if (globRe && !globRe.test(f.rel)) continue;
        let buf;
        try { if (statSync(f.full).size > CAPS.grepFileBytes) continue; buf = readFileSync(f.full); } catch { continue; }
        if (buf.includes(0)) continue;
        const lines = buf.toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          if (out.length >= CAPS.grep) { more = true; break outer; }
          out.push(`${f.full}:${i + 1}:${lines[i].slice(0, 500)}`);
        }
      }
      if (!out.length) return ok('No matches.');
      return ok(out.join('\n') + (more ? `\n[truncated at ${CAPS.grep} matches]` : ''));
    },

    async Write({ file_path, content }) {
      const loc = locate(file_path, { write: true });
      if (loc.error) return fail(loc.error);
      mkdirSync(dirname(loc.path), { recursive: true });
      writeFileSync(loc.path, content);
      return ok(`Wrote ${Buffer.byteLength(content)} bytes to ${file_path}.`);
    },

    async Edit({ file_path, old_string, new_string, replace_all = false }) {
      const loc = locate(file_path, { write: true });
      if (loc.error) return fail(loc.error);
      let text;
      try { text = readFileSync(loc.path, 'utf8'); } catch { return fail(`No such file: ${file_path}`); }
      if (old_string === new_string) return fail('old_string and new_string are identical.');
      const count = text.split(old_string).length - 1;
      if (count === 0) return fail('old_string was not found in the file (exact match required).');
      if (count > 1 && !replace_all) return fail(`old_string matches ${count} places; add context to make it unique or set replace_all.`);
      writeFileSync(loc.path, replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string));
      return ok(`Edited ${file_path} (${replace_all ? count : 1} replacement${(replace_all ? count : 1) === 1 ? '' : 's'}).`);
    },

    async Skill({ skill }) {
      const name = String(skill).replace(/^.*:/, '');
      const installed = skillsDir && existsSync(skillsDir)
        ? readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()
        : [];
      if (!installed.length) return fail('No skills are installed.');
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || !installed.includes(name)) return fail(`Unknown skill "${skill}". Available: ${installed.join(', ')}`);
      const dir = join(skillsDir, name);
      const md = join(dir, 'SKILL.md');
      if (!existsSync(md)) return fail(`Skill "${name}" has no SKILL.md.`);
      const files = [...walk(dir)].map((f) => f.full);
      return ok(`${readFileSync(md, 'utf8')}\n\n[Skill files, readable with Read]\n${files.join('\n')}`);
    },
  };

  async function runOne(call) {
    const name = call?.name;
    const extra = readOnly ? extraTools.find((t) => t.definition.name === name) : null;
    if (readOnly && !exposed.includes(name)) return fail(`Tool "${name}" is not available in read-only mode.`);
    if (!extra && !Object.hasOwn(handlers, name)) return fail(`Unknown tool "${name}".`);
    const input = call.input ?? {};
    const reason = validateInput(input, schemas.get(name));
    if (reason) return fail(`Invalid input: ${reason}`);
    const bounded = enforceBounds(name, input);
    if (bounded.error) return fail(`Invalid input: ${bounded.error}`);
    try { return await (extra ? extra.handler(bounded.input) : handlers[name](bounded.input)); } catch (e) { return fail(`Tool error: ${e?.message ?? e}`); }
  }

  return {
    definitions,
    sandbox: sb,
    readOnly,
    /** Validate then run one call. Never throws. @returns {{content:string, isError:boolean}} */
    async execute(call) {
      const name = call?.name;
      const res = await runOne(call);
      if (!transform) return res;
      try { return { ...res, content: transform(res.content, { name, isError: res.isError }) }; } catch { return fail('Tool result withheld: transformResult failed.'); }
    },
  };
}
