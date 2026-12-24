/**
 * library-rules.mjs — what a domain library's public repo accepts, and where a draft goes in it.
 *
 * Three things, all about the same repo:
 *   checkLibraryRules  the rules a skill must meet there. One function, used twice: as a gate row on
 *                      the staged draft, and as a hard check on the exact files about to be committed.
 *   the README row     a domain library's README lists its skills in a table; a new skill gets one row.
 *   placementOf        the folder and README row a candidate will be delivered to, and what is in the way.
 *
 * The rules mirror the tests such a repo runs on itself (one name per skill, a one-line description,
 * links that travel with the folder), plus what must never become public.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname, sep, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { runGit } from './git-run.mjs';
import { LIBRARY_ROOT, LIBRARY_LAYOUT, LIVE_SKILLS_DIR, DOMAIN_RE, domainSkills } from './roots.mjs';
import { listSkills, skillDir, builtinSkillDir } from './skill-locator.mjs';
import { FORBIDDEN_STRINGS_PATH, stagingSkillDir } from './paths.mjs';
import { verifyNoCredentials } from './redact.mjs';
import { isExcludedFromPackage } from '../tooling/skill-package.mjs';
import { readForbiddenStrings, scanForForbidden } from '../tooling/validate.mjs';
import { configuredRepoNames } from '../tooling/repo-path.mjs';
import { readAddedRepos } from '../tooling/repo-settings.mjs';

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const DESCRIPTION_RE = /^description: .{1,1024}$/m;

const FILE_NAME_RE = /^(?!\.)[A-Za-z0-9._-]+$/;
const FILE_MAX_BYTES = 1024 * 1024;

// The rules that match a key by its vendor's own shape, or a place that only ever holds a credential. The
// broader ones (`password: x`) also match ordinary documentation, so they are reported as a warning
// instead of stopping the delivery.
export const KEY_SHAPES = new Set([
  'private-key-block', 'jwt', 'aws-access-key-id', 'github-token', 'slack-token', 'google-api-key', 'stripe-key', 'sk-api-key', 'npm-token',
  'vendor-token-other', 'url-embedded-credentials', 'bearer-token',
]);

const PRIVATE_TEXT = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'a private key' },
  { pattern: /\.ai-shared\//, label: 'a .ai-shared/ path, which this library does not have' },
];

// A home folder on any system, also below a mount point. Web addresses are taken out first, because a
// site may have a /home/ page. The second form is the same path the way agents name their session folders.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>"'`)]+/gi;
const HOME_PATH = /\/(?:Users|home)\/[^/\s<>"'`)]+|\b[A-Za-z]:\\+Users\\+[^\\\s<>"'`)]+/;
const HOME_FOLDER_NAME = /(?<![\w-])-(?:Users|home)-[A-Za-z0-9]+/;
const namesHome = (text) => HOME_PATH.test(text.replace(WEB_ADDRESS, ' ')) || HOME_FOLDER_NAME.test(text);

// Not `git@host`, not `icon@2x.png`, and not the addresses that are reserved for examples.
const EMAIL = /(?<![\w.+-])(?!git@)[\w.+-]+@(?!\dx\.)(?!(?:[\w-]+\.)*example\.(?:com|org|net)\b)(?:[\w-]+\.)+(?!(?:test|example|invalid)\b)[A-Za-z]{2,}\b/;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isInside = (dir, path) => { const rel = relative(dir, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)); };

/** Every distributed file of a package, as { rel, abs, symlink }. Evals are left out, unless `all`. */
export function packageFiles(dir, { all = false } = {}) {
  const out = [];
  const walk = (d, prefix) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (!all && isExcludedFromPackage(rel)) continue;
      if (e.isDirectory()) walk(join(d, e.name), rel);
      else out.push({ rel, abs: join(d, e.name), symlink: e.isSymbolicLink() });
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/**
 * The sha256 of every published file, as { path: hash }, or with `all` of every file, evals too. Unlike
 * `packageHash` it leaves nothing out: it answers "are these exactly the files that were looked at".
 */
export function fileHashes(dir, { all = false } = {}) {
  return Object.fromEntries(packageFiles(dir, { all }).map(({ rel, abs, symlink }) => [rel, sha256(symlink ? `link ${readlinkSync(abs)}` : readFileSync(abs))]));
}

/** One hash of everything in a staged draft. A gate result carries it, to show which files it is about. */
export const stagedHash = (dir) => sha256(JSON.stringify(fileHashes(dir, { all: true })));

const IN_HASH = (rel) => !isExcludedFromPackage(rel) && !/(?:^|\/)\.DS_Store$/.test(rel);
const blobId = (content) => createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex');

/** `entries` is [path, git blob id][]. */
function hashEntries(entries) {
  const h = createHash('sha256');
  for (const [rel, id] of entries.sort(([a], [b]) => (a < b ? -1 : 1))) h.update(`${rel}\0${id}\n`);
  return `sha256:${h.digest('hex')}`;
}

/**
 * A fingerprint of a skill's package on disk: the path and content of every file git tracks or would
 * add. Ignored files are left out, so a cache folder does not make two equal copies differ. It is built
 * from git's own blob ids, so it equals `basePackageHash` of the same content in a commit.
 */
export function packageHash(dir) {
  const files = packageFiles(dir).filter((f) => IN_HASH(f.rel));
  const links = files.filter((f) => f.symlink).map((f) => [f.rel, blobId(readlinkSync(f.abs))]);
  const plain = files.filter((f) => !f.symlink);
  const run = (args) => runGit(args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const known = new Set(run(['ls-files', '-co', '--exclude-standard', '-z', '--', '.']).split('\0'));
    const kept = plain.filter((f) => known.has(f.rel)).map((f) => f.rel);
    const ids = kept.length ? run(['hash-object', '--', ...kept]).trim().split('\n') : [];
    return hashEntries([...kept.map((rel, i) => [rel, ids[i]]), ...links.filter(([rel]) => known.has(rel))]);
  } catch { // not a git checkout: every file counts
    return hashEntries([...plain.map((f) => [f.rel, blobId(readFileSync(f.abs))]), ...links]);
  }
}

const libraryGit = (args) => runGit(args, { cwd: LIBRARY_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/**
 * The commit a delivery starts from, as `{ sha }` or `{ error }`: what origin had at the last fetch,
 * never the local HEAD, because commits the owner has not pushed yet would become public with the
 * branch. A library with no remote at all has nothing to publish to, so HEAD it is. Never fetches.
 */
export function libraryBase() {
  const commitOf = (ref) => { try { return libraryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) || null; } catch { return null; } };
  let remotes = [];
  try { remotes = libraryGit(['remote']).split('\n').filter(Boolean); } catch { return { error: 'the library is not a git repo' }; }
  if (remotes.length && !remotes.includes('origin')) return { error: `the library's remote is called ${remotes.join(', ')}. Rename the one to publish to: git remote rename ${remotes[0]} origin` };
  const refs = remotes.includes('origin') ? ['HEAD', 'main', 'master'].map((r) => `refs/remotes/origin/${r}`) : ['HEAD'];
  const sha = refs.map(commitOf).find(Boolean);
  if (sha) return { sha };
  return { error: remotes.includes('origin') ? 'the library does not know what is on origin. Run git fetch in it, then try again' : 'the library has no commit yet' };
}

/** `packageHash` of a skill's folder in a commit, or null when the commit has no such skill. */
function basePackageHash(sha, relDir) {
  const entries = libraryGit(['ls-tree', '-r', '-z', `${sha}:${relDir}`]).split('\0').filter(Boolean)
    .map((line) => { const [meta, rel] = line.split('\t'); return [rel, meta.split(' ')[2]]; });
  return hashEntries(entries.filter(([rel]) => IN_HASH(rel)));
}

export const CHANGED_DRAFT = 'This skill has changed on GitHub since the draft was made. Pull the library and draft again.';
export const CHANGED_ARCHIVE = 'This skill has changed on GitHub. Pull the library and try again.';
export const notOnOrigin = (name) => `"${name}" is in your copy of the library but not on origin yet. Push it first`;

/**
 * Is `hash` the version of the skill a change was made from? That is the copy hashed when the draft was
 * created, or the library folder as it is now when there is no such hash (an archive proposal, an older
 * draft). Without this, a draft from an old copy would undo what was merged since, and one from
 * uncommitted edits would publish them.
 */
export const isMadeFrom = (hash, name, madeFrom) => hash === (madeFrom?.[name] ?? packageHash(skillDir(name, LIVE_SKILLS_DIR)));

/** Why a draft that changes or replaces live skills is out of date, or null. The check delivery repeats. */
export function outOfDateError(candidate) {
  if (LIBRARY_LAYOUT !== 'domain') return null;
  const skills = listSkills(LIVE_SKILLS_DIR);
  const changes = [candidate.skillName, ...(candidate.absorbs ?? [])].map((n) => skills.find((s) => s.name === n)).filter(Boolean);
  if (!changes.length) return null; // a new skill; a missing one is the placement check's to report
  const { sha, error } = libraryBase();
  if (error) return error;
  for (const { name, domain } of changes) {
    let hash;
    try { hash = basePackageHash(sha, `${domain}/skills/${name}`); } catch { return notOnOrigin(name); }
    if (!isMadeFrom(hash, name, candidate.livePackages)) return CHANGED_DRAFT;
  }
  return null;
}

// "Bearer authentication" and `Bearer YOUR_API_KEY` are how documentation talks about a token.
const BEARER_PROSE = /\b[Bb]earer\s+(?:[A-Za-z]{8,20}|[A-Z][A-Z0-9_]+)[.]?(?![A-Za-z0-9\-_.=+/~])/g;

const secretShapes = (text) => {
  const found = new Set(verifyNoCredentials(text).findings);
  if (found.has('bearer-token') && !verifyNoCredentials(text.replace(BEARER_PROSE, '')).findings.includes('bearer-token')) found.delete('bearer-token');
  return [...found];
};

/** What must not be published, found in one piece of text. */
function publicTextErrors(text) {
  const found = PRIVATE_TEXT.filter(({ pattern }) => pattern.test(text)).map(({ label }) => label);
  if (namesHome(text)) found.push('a path into someone\'s home folder');
  found.push(...secretShapes(text).filter((id) => KEY_SHAPES.has(id)).map((id) => `something shaped like a secret (${id})`));
  for (const { string } of scanForForbidden(text, readForbiddenStrings(FORBIDDEN_STRINGS_PATH).strings)) found.push(`the forbidden string "${string}"`);
  return [...new Set(found)];
}

/** Link targets that are paths, decoded: `](references/x.md#part)` gives `references/x.md`. */
export function localLinks(text) {
  const out = [];
  for (const [, href] of text.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const path = href.replace(/[?#].*$/s, '');
    if (!path) continue;
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch { /* not encoded: use it as written */ }
    out.push({ href, path: decoded });
  }
  return out;
}

function linkResolves(page, path, dir) {
  if (isAbsolute(path)) return false;
  const target = resolve(dirname(page), path);
  if (!isInside(resolve(dir), target) || !existsSync(target)) return false;
  return isInside(realpathSync(dir), realpathSync(target));
}

/** A frontmatter value that is complete on its own line, holds no nested structure and has no comment after it. */
function isPlainValue(value) {
  const v = value.trim();
  if (v.startsWith('"')) return /^"(?:[^"\\]|\\.)*"$/.test(v);
  if (v.startsWith("'")) return /^'(?:[^']|'')*'$/.test(v);
  if (v.startsWith('[')) return /^\[[^[\]{}#]*\]$/.test(v);
  return !/^[{&*!?%@`#]|\s#/.test(v);
}

/**
 * The frontmatter as [{ indent, key, value } | { indent, item }], or the first line that is in a form this
 * reader does not know. YAML can write one key in many ways (flow maps, quoted keys, anchors, values over
 * several lines), and a key that is not seen can not be refused, so every other form is refused instead.
 * Comments too: they are published, and no one sees them in a rendered page.
 */
function readFrontmatter(meta) {
  const out = [];
  let block = null; // the indent of a key whose value is a | or > block
  for (const line of meta.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    if (block !== null && indent > block) continue;
    block = null;
    const item = line.match(/^ *- +(.*)$/)?.[1];
    if (item !== undefined) {
      if (!isPlainValue(item) || /^(?:[|>]|- )/.test(item) || /^(?:"[^"]*"|'[^']*'|[^\s"'][^:]*)\s*:(?:\s|$)/.test(item)) return { bad: line.trim() };
      out.push({ indent, item });
      continue;
    }
    const m = line.match(/^ *([A-Za-z0-9_.-]+):(?: +(.*))?$/);
    if (!m || !isPlainValue(m[2] ?? '')) return { bad: line.trim() };
    if (/^[|>][-+\d]*\s*$/.test(m[2] ?? '')) block = indent;
    out.push({ indent, key: m[1], value: m[2] ?? '' });
  }
  return { entries: out };
}

/** The values of the `repos:` key at `at`: inline, or the list under it. `null` when it is something else. */
function repoValues(entries, at) {
  const { indent, value } = entries[at];
  const values = value.replace(/^\[|\]$/g, '').split(',');
  for (const next of entries.slice(at + 1)) {
    if (next.item === undefined) {
      if (next.indent > indent) return null;
      break;
    }
    values.push(next.item);
  }
  return values.map((v) => v.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);
}

function metadataErrors(meta) {
  const { entries, bad } = readFrontmatter(meta);
  if (bad) return [`the frontmatter line \`${bad}\` is in a form that can not be checked. Write each key on its own line, unquoted, with its value or a plain list under it, and no comments`];
  const errors = [];
  if (entries.some((e) => /^created(?:From|By)$/i.test(e.key ?? ''))) errors.push('`createdFrom` and `createdBy` are the hub\'s own notes; remove them');
  const repos = entries.flatMap((e, i) => (e.key?.toLowerCase() === 'repos' ? [repoValues(entries, i)] : []));
  if (repos.some((r) => !r?.length || r.some((v) => v !== 'all'))) errors.push('`metadata.skillport.repos` names a repo; in this library it can only be `all`');
  return errors;
}

const DOCUMENTED_KEYS = new Set([
  'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools',
  ...['requires-env', 'requires-services', 'requires-mcp', 'requires-tools', 'credits', 'skillport'].map((k) => `metadata.${k}`),
  ...['repos', 'category', 'tags', 'alwaysApply', 'qualityLevel', 'lastReviewed'].map((k) => `metadata.skillport.${k}`),
]);

/** Keys the guide does not describe, by their full path. Each is published, so a person should know what it says. */
function unknownKeys(content) {
  const { entries = [] } = readFrontmatter(content.split('---')[1] ?? '');
  const parents = [];
  const out = [];
  for (const { indent, key } of entries) {
    if (key === undefined) continue;
    while (parents.length && parents.at(-1).indent >= indent) parents.pop();
    const path = [...parents.map((p) => p.key), key].join('.');
    if (!DOCUMENTED_KEYS.has(path)) out.push(path);
    parents.push({ indent, key });
  }
  return out;
}

function frontmatterErrors(content, name) {
  const errors = [];
  const [opening, meta, ...rest] = content.split('---');
  if (opening !== '' || meta === undefined || !rest.length) return ['SKILL.md has no frontmatter block at its very start'];
  const block = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  if (block === undefined || block.includes('---')) errors.push('the frontmatter contains "---", which ends it early');
  const lines = meta.split(/\r?\n/);
  if (!NAME_RE.test(name) || name.length > NAME_MAX) errors.push(`the name "${name}" must be lower-case words joined by single hyphens, at most ${NAME_MAX} characters`);
  if (!lines.includes(`name: ${name}`)) errors.push(`the frontmatter needs the exact line \`name: ${name}\`, without quotes`);
  const description = lines.find((l) => l.startsWith('description:')) ?? '';
  if (!DESCRIPTION_RE.test(description) || /^description:\s*[|>][-+\d]*\s*$/.test(description)) {
    errors.push('`description:` must be one line of 1 to 1024 characters, not a `|` or `>` block');
  }
  if (!rest.join('---').toLowerCase().includes('example')) errors.push('the body has no example');
  errors.push(...metadataErrors(meta));
  return errors;
}

function repoKeys() {
  const keys = [];
  try { keys.push(...configuredRepoNames()); } catch { /* no registry */ }
  try { keys.push(...readAddedRepos().map((r) => r.key)); } catch { /* none added */ }
  return [...new Set(keys)].filter((k) => k && k.length >= 4);
}

/**
 * Check the package in `dir` against the library's rules. With `repoRoot` (the worktree about to be
 * committed) the rules about the whole repo apply too. Warnings never block.
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkLibraryRules({ dir, name, domain = null, repoRoot = null }) {
  const errors = [];
  const warnings = [];
  const skillMd = join(dir, 'SKILL.md');
  if (!existsSync(skillMd)) return { errors: ['there is no SKILL.md'], warnings };
  const content = readFileSync(skillMd, 'utf8');
  errors.push(...frontmatterErrors(content, name));
  warnings.push(...unknownKeys(content).map((key) => `the frontmatter key \`${key}\` is not one the guide describes`));

  const { unread } = readForbiddenStrings(FORBIDDEN_STRINGS_PATH);
  if (unread.length) errors.push(`the hub's list of forbidden strings can not be read at \`${unread[0]}\`. Write one "- text" per line under strings:`);

  const keys = repoKeys();
  for (const { rel, abs, symlink } of packageFiles(dir)) {
    if (symlink) { errors.push(`${rel} is a symlink`); continue; }
    if (rel.split('/').some((part, i, all) => !FILE_NAME_RE.test(part) && !(part === '.env.example' && i === all.length - 1))) {
      errors.push(`the file name ${JSON.stringify(rel)} may only have letters, digits, ".", "_" and "-", and may not start with a dot (.env.example may)`);
    }
    if (statSync(abs).size > FILE_MAX_BYTES) { errors.push(`${rel} is larger than 1 MB`); continue; }
    const raw = readFileSync(abs, 'utf8');
    // Without its NUL bytes: a file that has one may still be read as text, and UTF-16 has one per letter.
    const text = raw.replaceAll('\u0000', '');
    for (const label of publicTextErrors(`${rel}\n${text}`)) errors.push(`${rel} contains ${label}`);
    if (text !== raw && !rel.endsWith('.md')) continue; // binary: the rest is about prose
    const loose = secretShapes(text).filter((id) => !KEY_SHAPES.has(id));
    if (loose.length) warnings.push(`${rel} may contain a credential value (${loose.join(', ')})`);
    const email = text.match(EMAIL)?.[0];
    if (email) warnings.push(`${rel} has an e-mail address (${email})`);
    for (const key of keys) {
      if (new RegExp(`(?<![A-Za-z0-9_])${escapeRe(key)}(?![A-Za-z0-9_])`, 'i').test(text)) warnings.push(`${rel} names your repo "${key}"`);
    }
    if (rel.endsWith('.md')) {
      for (const { href, path } of localLinks(text)) {
        if (!linkResolves(abs, path, dir)) errors.push(`${rel} links to ${href}, which is not in the skill's folder`);
      }
    }
    if (rel === 'agents/openai.yaml' && !text.includes(`$${name}`)) errors.push(`${rel} does not mention $${name}`);
  }

  if (repoRoot) {
    const path = `${domain}/skills/${name}/SKILL.md`;
    const readme = readText(join(repoRoot, 'README.md'));
    // A README that lists no skills at all has no such rule to break.
    if (catalogRows(readme).length && !readme.includes(path)) errors.push(`README.md does not name ${path}`);
    const homes = domainSkills(repoRoot).filter((s) => s.name === name).map((s) => s.domain);
    if (homes.length > 1) errors.push(`"${name}" is in more than one domain: ${homes.join(' and ')}`);
  }
  return { errors, warnings: [...new Set(warnings)] };
}

// ── The README row ─────────────────────────────────────────────────────────────────────────────

const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const ROW_LINK = /\]\((?:\.\/)?([a-z0-9][a-z0-9-]*)\/skills\/([^/()\s]+)\/SKILL\.md\)/;

/** The cells of a table row. `\|` is a pipe inside a cell. */
const cellsOf = (row) => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());

/** README table rows that link to a skill, as [{ line, table, domain, name, cells }]. Code blocks are skipped. */
export function catalogRows(readme) {
  const out = [];
  let fence = false;
  let table = 0;
  readme.split('\n').forEach((text, line) => {
    if (/^\s*(?:```|~~~)/.test(text)) { fence = !fence; return; }
    if (fence || !/^\s*\|/.test(text)) { table = line + 1; return; }
    const m = text.match(ROW_LINK);
    if (m) out.push({ line, table, domain: m[1], name: m[2], cells: cellsOf(text) });
  });
  return out;
}

/**
 * The row a new one goes after: the last of its domain, else the last. Looked for in the table that lists
 * the most skills, because a README may link a few of them from another table too.
 */
function rowBefore(readme, domain) {
  const rows = catalogRows(readme);
  const size = (table) => new Set(rows.filter((r) => r.table === table).map((r) => `${r.domain}/${r.name}`)).size;
  const main = rows.reduce((best, r) => (best === null || size(r.table) > size(best) ? r.table : best), null);
  const inMain = rows.filter((r) => r.table === main);
  return inMain.findLast((r) => r.domain === domain) ?? inMain.at(-1) ?? null;
}

const titleCase = (slug) => slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
const cellText = (s) => {
  const t = s.replace(/\s+/g, ' ').trim().replace(/[.;,]$/, '').replace(/(?<!\\)\|/g, '\\|');
  return t && t[0].toUpperCase() + t.slice(1);
};

/** The description as one line of plain text, from any of the YAML forms a skill uses. */
export function descriptionOf(content) {
  const lines = (String(content).match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '').split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith('description:'));
  return at < 0 ? '' : scalarText(lines, at).text;
}

/** A top-level scalar and the indented lines that continue it. `end` is the line after it. */
function scalarText(lines, at) {
  let end = at + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end] === '')) end += 1;
  const first = lines[at].replace(/^[^:]*:/, '').trim();
  const more = lines.slice(at + 1, end).map((l) => l.trim());
  const isBlock = /^[|>][-+\d]*(?:\s+#.*)?$/.test(first);
  let text = (isBlock ? more : [first, ...more]).join(' ').replace(/\s+/g, ' ').trim();
  if (!isBlock) {
    const double = text.match(/^"((?:[^"\\]|\\.)*)"/);
    const single = text.match(/^'((?:[^']|'')*)'/);
    if (double) text = double[1].replace(/\\(.)/g, (_, c) => (c === 'n' || c === 't' ? ' ' : c));
    else if (single) text = single[1].replaceAll("''", "'");
    else text = text.replace(/\s#.*$/, '');
  }
  return { text: text.replace(/\s+/g, ' ').trim(), end };
}

/** The row a new skill gets when nobody edits it, or null when the README has no table of skills. */
export function defaultCatalogRow(readme, { name, domain, description }) {
  const before = rowBefore(readme, domain);
  if (!before) return null;
  const sibling = before.domain === domain ? before : null;
  const shape = before.cells;
  const link = shape.findIndex((c) => ROW_LINK.test(c));
  const sentences = description.split(/(?<=[.!?])\s+/).filter(Boolean);
  const when = sentences.map((s) => s.match(/\buse when\s+(.+)$/i)?.[1]).find(Boolean) ?? sentences[0] ?? '';
  const what = sentences.find((s) => !/\buse when\b/i.test(s)) ?? sentences[0] ?? '';
  const cells = shape.map(() => '');
  if (link > 0) cells[0] = sibling ? sibling.cells[0] : titleCase(domain);
  cells[link] = `[${titleCase(name)}](${domain}/skills/${name}/SKILL.md)`;
  if (link + 1 < cells.length) cells[link + 1] = cellText(when);
  if (link + 2 < cells.length) cells[link + 2] = cellText(what);
  return `| ${cells.join(' | ')} |`;
}

/** What is wrong with a README row for this skill. Empty when it can be added. */
export function catalogRowErrors(row, readme, { name, domain }) {
  if (typeof row !== 'string' || /[\r\n]/.test(row)) return ['the README row must be one line'];
  if (!/^\s*\|.*(?<!\\)\|\s*$/.test(row)) return ['the README row must start and end with "|"'];
  const errors = [];
  const cells = cellsOf(row);
  const columns = rowBefore(readme, domain)?.cells.length;
  if (columns && cells.length !== columns) errors.push(`the README row has ${cells.length} cells; the table has ${columns} columns`);
  if (cells.some((c) => !c)) errors.push('the README row has an empty cell');
  const path = `${domain}/skills/${name}/SKILL.md`;
  const links = localLinks(row);
  if (links.length !== 1 || links[0].path.replace(/^\.\//, '') !== path) errors.push(`the README row must link to ${path}, and to no other file`);
  for (const label of publicTextErrors(row)) errors.push(`the README row contains ${label}`);
  return errors;
}

/** The README with the row added after the last one of its domain, else after the last skill row. */
export function addCatalogRow(readme, row, domain) {
  const after = rowBefore(readme, domain)?.line;
  if (after === undefined) return readme;
  const lines = readme.split('\n');
  // The table may be the end of a file that has no final newline.
  if (after === lines.length - 1) return `${readme}\n${row.trim()}`;
  lines.splice(after + 1, 0, `${row.trim()}${lines[after].endsWith('\r') ? '\r' : ''}`);
  return lines.join('\n');
}

export function removeCatalogRow(readme, { name, domain }) {
  const gone = new Set(catalogRows(readme).filter((r) => r.name === name && r.domain === domain).map((r) => r.line));
  return gone.size ? readme.split('\n').filter((_, i) => !gone.has(i)).join('\n') : readme;
}

// ── Staging ────────────────────────────────────────────────────────────────────────────────────

/** SKILL.md as a domain library wants it: a one-line quoted description, and no hub provenance. */
export function normaliseForDomain(content) {
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(content);
  if (!m) return content;
  const lines = m[2].split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].startsWith('description:')) {
      const { text, end } = scalarText(lines, i);
      out.push(text ? `description: "${text.replaceAll('\\', '\\\\').replaceAll('"', "'")}"` : lines[i]);
      i = end;
    } else if (/^\s*created(?:From|By)\s*:/.test(lines[i])) {
      const indent = lines[i].match(/^\s*/)[0].length;
      i += 1;
      // Its value: deeper lines, or a list written at the key's own indent.
      while (i < lines.length && (lines[i].match(/^\s*/)[0].length > indent || /^\s*-\s/.test(lines[i]))) i += 1;
    } else {
      out.push(lines[i]);
      i += 1;
    }
  }
  return m[1] + out.join(m[1].endsWith('\r\n') ? '\r\n' : '\n') + content.slice(m[0].length - m[3].length);
}

// ── Placement ──────────────────────────────────────────────────────────────────────────────────

const realpath = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** Why a draft made for another library can not be delivered to this one, or null. */
export function otherLibraryError(candidate) {
  const made = candidate?.libraryRoot;
  if (!made || realpath(made) === realpath(LIBRARY_ROOT)) return null;
  return `This draft was made for the library at ${made}, but the hub is now using ${LIBRARY_ROOT}. Switch back to approve it.`;
}

export function isDomainName(value) {
  return typeof value === 'string' && DOMAIN_RE.test(value) && value !== 'node_modules';
}

/**
 * Where a candidate goes in a domain library, and what stands in the way (`errors`). Null in an
 * ai-shared library, where there is nothing to choose. Only a skill that is not in the library yet has
 * a folder to choose (`selectable`) and a README row; `catalogRow` is the edited row, else the default.
 */
export function placementOf(candidate) {
  if (LIBRARY_LAYOUT !== 'domain' || !candidate) return null;
  const name = candidate.skillName;
  const skills = listSkills(LIVE_SKILLS_DIR);
  const live = skills.find((s) => s.name === name) ?? null;
  const domains = [...new Set(domainSkills(LIBRARY_ROOT).map((s) => s.domain))];
  const selectable = !live && candidate.kind === 'new';
  const domain = live ? live.domain : selectable ? candidate.domain ?? null : null;
  const out = {
    domain, domains, selectable, isNew: !live, path: domain && `${domain}/skills/${name}`,
    catalogRow: null, catalogRowEdited: false, catalogNote: null, errors: [],
  };
  const clashError = (s) => `"${s.name}" is in more than one domain (${s.clash.join(' and ')}). Rename or remove one of them first.`;
  if (live?.clash) out.errors.push(clashError(live));
  if (!live && !selectable) out.errors.push(`This draft changes "${name}", which is not in the library any more.`);
  if (selectable && builtinSkillDir(name)) out.errors.push(`"${name}" is the name of one of the hub's own skills. Use another name.`);
  for (const absorbed of candidate.absorbs ?? []) {
    const s = skills.find((x) => x.name === absorbed);
    if (absorbed === name) out.errors.push(`"${name}" can not replace itself.`);
    else if (!s) out.errors.push(`"${absorbed}", which this draft replaces, is not in the library.`);
    else if (s.clash) out.errors.push(clashError(s));
  }
  if (!selectable) return out;

  if (!domain) {
    out.errors.push('Choose the domain folder this skill goes in.');
    return out;
  }
  if (!isDomainName(domain)) {
    out.errors.push(`"${domain}" is not a domain name: use lower-case letters, digits and hyphens.`);
    return out;
  }
  const readme = readText(join(LIBRARY_ROOT, 'README.md'));
  const fallback = defaultCatalogRow(readme, { name, domain, description: stagedDescription(candidate) });
  if (fallback === null) {
    out.catalogNote = 'The README has no table of skills, so no row is added. If the library\'s own tests need the README to name the skill, add that in the pull request.';
    return out;
  }
  out.catalogRowEdited = typeof candidate.catalogRow === 'string';
  out.catalogRow = out.catalogRowEdited ? candidate.catalogRow : fallback;
  out.errors.push(...catalogRowErrors(out.catalogRow, readme, { name, domain }));
  return out;
}

export function stagedDescription(candidate) {
  return descriptionOf(readText(join(stagingSkillDir(candidate.id, candidate.skillName), 'SKILL.md')));
}

/** Is any folder from `root` down to `path` (or `path` itself) a symlink? Such a path leaves the repo. */
export function crossesSymlink(root, path) {
  let at = root;
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part);
    try { if (lstatSync(at).isSymbolicLink()) return true; } catch { return false; }
  }
  return false;
}

/**
 * What a person is shown when they open a draft, as one hash: every staged file, the folder and the README
 * row. Approving sends it back, so an approval is about what was read and not about what is there by then.
 */
export function reviewHash(candidate, placement = placementOf(candidate)) {
  const files = stagedHash(stagingSkillDir(candidate.id, candidate.skillName));
  return sha256(JSON.stringify([files, placement?.domain ?? null, placement?.catalogRow ?? null]));
}
