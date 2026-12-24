#!/usr/bin/env node
// Export one canonical skill as a self-contained package for a given harness, so it can be
// handed to someone who does not have this repo: a .tar.gz, a .zip or a plain folder holding
// `<name>/` (exactly what the harness reads) and an INSTALL.md that says where it goes.
//
// The package is the same content a per-user install copies (skill-package.mjs decides that, so
// tests/ and eval-contract.md never leave), plus a small provenance file. Before writing anything
// it checks what a recipient would trip over: frontmatter the Agent Skills spec rejects, files
// SKILL.md points at that are not in the package, secrets, and references to this repo that do
// not exist on the recipient's machine.
//
//   npm run ai:skills:export -- <skill> --harness <id> [--format tar.gz|zip|dir] [--out <dir>]
//   npm run ai:skills:export -- --list-harnesses
import { readFile, readdir, mkdir, rm, cp, writeFile, mkdtemp, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, relative, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packageCopyFilter, isExcludedFromPackage } from './skill-package.mjs';
import { SKILL_HARNESSES, SKILLS_SRC, sourceDir, sourceLabel } from './installs-lib.mjs';
import { parseRequires, requiresText, undeclared } from './skill-requires.mjs';
import { loadForbiddenStrings, scanForForbidden, VALID_NAME_RE } from './validate.mjs';

import { REPO_ROOT, AI_SHARED_DIR } from '../lib/roots.mjs';
import { assertNoClash, builtinSkillDir, SkillClashError } from '../lib/skill-locator.mjs';
import { ensureSupport } from '../lib/library-support.mjs';
export const DEFAULT_OUT = join(AI_SHARED_DIR, 'personal/exports');
export const EXPORT_MARKER = '.skill-export.json';
export const FORMATS = ['tar.gz', 'zip', 'dir'];

// Agent Skills specification limits (https://agentskills.io/specification). Codex rejects a
// description over the limit outright; the others accept it today, but it is still out of spec.
export const NAME_MAX = 64;
export const DESCRIPTION_MAX = 1024;

/**
 * Every harness a skill can be exported for. The first five are the harnesses this repo installs
 * into (installs-lib.mjs); `generic` is a bare Agent Skills folder for anything else.
 * `strictDescription` = the harness refuses a description over DESCRIPTION_MAX.
 */
export const EXPORT_HARNESSES = [
  ...SKILL_HARNESSES.map((h) => ({ ...h, strictDescription: h.id === 'codex' })),
  { id: 'generic', label: 'Any Agent Skills harness', dir: null, projectDir: null, strictDescription: true },
];

/** `status` is for the download route: 400 a wrong request, 409 a clash, 422 a refused package. */
export class ExportError extends Error {
  constructor(message, status = 422) { super(message); this.status = status; }
}

export function harnessFor(id) {
  const h = EXPORT_HARNESSES.find((x) => x.id === id);
  if (!h) throw new ExportError(`unknown harness '${id}' (one of: ${EXPORT_HARNESSES.map((x) => x.id).join(', ')})`, 400);
  return h;
}

/** The YAML frontmatter block, or null. */
function frontmatterBlock(content) {
  const m = String(content).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : null;
}

/**
 * Read one top-level frontmatter key, including a `|` / `>` block scalar. The flat parser in
 * validate.mjs only reads single-line values, and every skill in this library writes its
 * description as a block, so its length could not be checked through it.
 */
export function frontmatterValue(content, key) {
  const block = frontmatterBlock(content);
  if (block == null) return null;
  const lines = block.split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return null;
  const inline = lines[i].slice(key.length + 1).trim();
  if (!/^[|>][-+]?$/.test(inline)) return inline.replace(/^["']|["']$/g, '');
  const body = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() && !/^\s/.test(l)) break;
    body.push(l.trim());
  }
  // A folded or literal description is read as one line of text by every harness's router.
  return body.join(' ').replace(/\s+/g, ' ').trim();
}

/** Package-relative paths SKILL.md tells the agent to use (scripts/x.sh, references/y.md, …). */
export function referencedPaths(content) {
  const found = new Set();
  for (const m of String(content).matchAll(/(?<![\w./-])((?:scripts|references|assets)\/[\w./-]*\w)/g)) found.add(m[1]);
  return [...found].sort();
}

// References to things only this repo has. Each is a warning: the skill still works for a reader
// who has them, and a recipient should know which steps assume them.
const REPO_ONLY = [
  { pattern: /\.ai-shared\//, label: 'a .ai-shared/ path (this repo only)' },
  { pattern: /npx openskills read/, label: '`npx openskills read` (assumes OpenSkills and this library are installed)' },
  { pattern: /npm run (?:--silent )?(?:ai|ms|repo):/, label: 'an `npm run ai:/ms:/repo:` script from the skill library repo' },
  { pattern: /~\/(?:dev-tools|web-app|go-services)\b/, label: 'a ~/dev-tools, ~/web-app or ~/go-services path (fine when it means a checkout on the machine the skill works on; check it does not assume the author\'s)' },
];

const SECRET_PATTERNS = [
  { pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, label: 'a private key' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, label: 'a GitHub token' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, label: 'an AWS access key id' },
];

async function listFiles(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    const rel = relative(base, abs).replaceAll('\\', '/');
    if (isExcludedFromPackage(rel)) continue;
    if (e.isDirectory()) out.push(...(await listFiles(abs, base)));
    else out.push(rel);
  }
  return out.sort();
}

/**
 * Check a skill before it leaves the repo. Errors stop the export; warnings are reported and kept
 * in the provenance file so a recipient sees them too.
 */
export async function checkSkillForExport(skillDir, name, harness, { forbiddenStrings = [], allowLongDescription = false } = {}) {
  const errors = [], warnings = [];
  const skillMd = join(skillDir, 'SKILL.md');
  if (!existsSync(skillMd)) return { errors: [`${name}: no SKILL.md`], warnings, files: [], needs: requiresText() };
  const content = await readFile(skillMd, 'utf8');

  const fmName = frontmatterValue(content, 'name');
  const description = frontmatterValue(content, 'description');
  if (!fmName) errors.push('frontmatter has no `name`');
  else {
    if (fmName !== name) errors.push(`frontmatter name '${fmName}' does not match the folder '${name}'`);
    if (fmName.length > NAME_MAX || !VALID_NAME_RE.test(fmName)) errors.push(`name '${fmName}' breaks the spec (1-${NAME_MAX} chars, lowercase letters, digits, hyphens)`);
  }
  if (!description) errors.push('frontmatter has no `description`');
  else if (description.length > DESCRIPTION_MAX) {
    const msg = `description is ${description.length} characters; the Agent Skills spec allows ${DESCRIPTION_MAX}`;
    const who = harness.id === 'generic' ? 'strict harnesses such as Codex reject' : `${harness.label} rejects`;
    if (harness.strictDescription && !allowLongDescription) errors.push(`${msg}, and ${who} a longer one. Shorten it, or pass --allow-long-description to export anyway`);
    else warnings.push(`${msg}. ${harness.id === 'generic' ? 'Strict harnesses' : 'Codex'} will reject it`);
  }

  const files = await listFiles(skillDir);
  for (const ref of referencedPaths(content)) {
    if (ref.endsWith('/')) continue;
    if (!files.some((f) => f === ref || f.startsWith(`${ref}/`))) errors.push(`SKILL.md references ${ref}, which is not in the package`);
  }

  const scripts = [];
  for (const rel of files) {
    let text;
    try { text = await readFile(join(skillDir, rel), 'utf8'); } catch { continue; }
    if (text.includes('\u0000')) continue; // binary
    if (rel.startsWith('scripts/')) scripts.push(text);
    for (const { pattern, label } of SECRET_PATTERNS) if (pattern.test(text)) errors.push(`${rel} contains ${label}`);
    for (const { string } of scanForForbidden(text, forbiddenStrings)) errors.push(`${rel} contains the forbidden string "${string}"`);
    for (const { pattern, label } of REPO_ONLY) if (pattern.test(text)) warnings.push(`${rel} uses ${label}`);
  }

  const requires = parseRequires(content);
  const needs = requiresText(requires);
  if (requires.declared) warnings.push(...needs.map((line) => `needs ${line}`));
  const missing = undeclared(content, scripts);
  for (const n of [...missing.env, ...missing.mcp]) warnings.push(`the skill mentions ${n} but does not declare that it needs it`);
  return { errors, warnings: [...new Set(warnings)], files, needs };
}

function gitInfo(skillDir) {
  try {
    const commit = execFileSync('git', ['-C', skillDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', skillDir, 'status', '--porcelain', '--', '.'], { encoding: 'utf8' }).trim() !== '';
    return { commit, uncommittedChanges: dirty };
  } catch {
    return { commit: null, uncommittedChanges: null };
  }
}

export function installInstructions(name, harness, format, file, needs = requiresText()) {
  const where = harness.dir
    ? `- Just for you: \`~/${harness.dir}/${name}/\`\n- For one repo: \`<repo>/${harness.projectDir}/${name}/\``
    : '- The folder your agent reads skills from (see its docs). The Agent Skills standard is a folder per skill holding SKILL.md.';
  const target = harness.dir ? `~/${harness.dir}` : '<your skills folder>';
  const cmd = {
    'tar.gz': `mkdir -p ${target} && tar -xzf ${file} -C ${target} ${name}`,
    zip: `mkdir -p ${target} && unzip -o ${file} '${name}/*' -d ${target}`,
    dir: `mkdir -p ${target} && cp -R ${name} ${target}/`,
  }[format];
  return `# Install ${name} for ${harness.label}

Copy the \`${name}/\` folder (not this file) to:

${where}

${format === 'dir' ? 'From this folder' : 'From the folder holding the download'}:

\`\`\`bash
${cmd}
\`\`\`

## Before you use it

What the skill says it needs:

${needs.map((line) => `- ${line}`).join('\n')}

Then start a new ${harness.label} session; the skill loads when a request matches its description.
Scripts under \`${name}/scripts/\` keep their executable bit. \`${name}/${EXPORT_MARKER}\` records where
this copy came from and any warnings found when it was exported.
`;
}

/**
 * Write the export. Returns { path, warnings, files }. Throws ExportError when a check fails, so
 * nothing half-checked is ever written.
 */
export async function exportSkill(name, harnessId, {
  skillsSrc = SKILLS_SRC, outDir = DEFAULT_OUT, format = 'tar.gz', allowLongDescription = false,
  forbiddenStrings = loadForbiddenStrings(join(AI_SHARED_DIR, 'context/forbidden-strings.yaml')),
  now = new Date(),
} = {}) {
  const harness = harnessFor(harnessId);
  if (!FORMATS.includes(format)) throw new ExportError(`unknown format '${format}' (one of: ${FORMATS.join(', ')})`, 400);
  const skillDir = sourceDir(name, skillsSrc);
  if (!skillDir) throw new ExportError(`no skill '${name}' in the library`, 400);
  if (skillsSrc === SKILLS_SRC) {
    try { assertNoClash(name); } catch (err) {
      if (err instanceof SkillClashError) throw new ExportError(err.message, err.status);
      throw err;
    }
  }
  const fromHub = skillsSrc === SKILLS_SRC && skillDir === builtinSkillDir(name);
  const source = fromHub ? `meta-skills:templates/library/.ai-shared/skills/${name}` : `${basename(REPO_ROOT)}:${sourceLabel(name, skillsSrc)}`;

  const { errors, warnings, files, needs } = await checkSkillForExport(skillDir, name, harness, { forbiddenStrings, allowLongDescription });
  if (errors.length) throw new ExportError(`cannot export ${name} for ${harness.id}:\n  - ${errors.join('\n  - ')}`);

  const base = `${name}-${harness.id}`;
  const stage = await mkdtemp(join(tmpdir(), 'skill-export-'));
  try {
    const root = join(stage, base);
    await cp(skillDir, join(root, name), { recursive: true, filter: packageCopyFilter(skillDir) });
    const fileName = format === 'dir' ? base : `${base}.${format}`;
    await writeFile(join(root, name, EXPORT_MARKER), JSON.stringify({
      skill: name, harness: harness.id, source,
      ...gitInfo(skillDir), exportedAt: now.toISOString(), requires: needs, warnings,
    }, null, 2) + '\n');
    await writeFile(join(root, 'INSTALL.md'), installInstructions(name, harness, format, fileName, needs));

    await mkdir(outDir, { recursive: true });
    const dest = join(outDir, fileName);
    await rm(dest, { recursive: true, force: true });
    if (format === 'dir') await cp(root, dest, { recursive: true });
    // Archives hold `<name>/` and INSTALL.md at the top, so a single tar/unzip member filter
    // extracts exactly the skill folder into the harness's skills directory.
    else if (format === 'tar.gz') execFileSync('tar', ['-czf', dest, '-C', root, name, 'INSTALL.md']);
    else execFileSync('zip', ['-qr', '-X', dest, name, 'INSTALL.md'], { cwd: root });
    return { path: dest, harness: harness.id, format, warnings, files: [...files, EXPORT_MARKER] };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { format: 'tar.gz', outDir: DEFAULT_OUT, harnesses: [], allowLongDescription: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--harness' || a === '--to') opts.harnesses.push(...String(argv[++i] ?? '').split(',').filter(Boolean));
    else if (a === '--format') opts.format = argv[++i];
    else if (a === '--out') opts.outDir = resolve(argv[++i]);
    else if (a === '--allow-long-description') opts.allowLongDescription = true;
    else if (a === '--list-harnesses') opts.list = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (!a.startsWith('-') && !opts.name) opts.name = a;
    else throw new ExportError(`unknown argument '${a}'`);
  }
  return opts;
}

const USAGE = `Usage: npm run ai:skills:export -- <skill> --harness <id>[,<id>...] [--format tar.gz|zip|dir] [--out <dir>] [--allow-long-description]
       npm run ai:skills:export -- --list-harnesses
Writes to ${DEFAULT_OUT.startsWith(REPO_ROOT) ? relative(REPO_ROOT, DEFAULT_OUT) : DEFAULT_OUT}/ by default (never committed).`;

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error(USAGE); process.exit(2); }
  if (opts.help) { console.log(USAGE); return; }
  if (opts.list) {
    for (const h of EXPORT_HARNESSES) console.log(`  ${h.id.padEnd(12)} ${h.label.padEnd(26)} ${h.dir ? `~/${h.dir}  ·  <repo>/${h.projectDir}` : '(any Agent Skills folder)'}`);
    return;
  }
  if (!opts.name || !opts.harnesses.length) { console.error(USAGE); process.exit(2); }
  const targets = opts.harnesses.includes('all') ? EXPORT_HARNESSES.map((h) => h.id) : opts.harnesses;
  ensureSupport();
  let failed = 0;
  for (const harnessId of targets) {
    try {
      const r = await exportSkill(opts.name, harnessId, opts);
      const size = (await stat(r.path)).isDirectory() ? '' : ` (${Math.ceil((await stat(r.path)).size / 1024)} KB)`;
      console.log(`✓ ${opts.name} → ${harnessId}: ${relative(process.cwd(), r.path)}${size}, ${r.files.length} files`);
      for (const w of r.warnings) console.log(`    ⚠ ${w}`);
    } catch (e) {
      failed++;
      console.error(`✗ ${e instanceof ExportError ? e.message : e.stack}`);
    }
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
