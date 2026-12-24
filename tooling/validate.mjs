#!/usr/bin/env node
// Validates the library's skills (either layout, see lib/roots.mjs), mods, Kiro workflows and repo config.
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { parseSimpleYaml } from './config.mjs';
import { checkSkillName } from './skill-name.mjs';
import { MODS_SRC, canonicalModNames, validateModPackage } from './mods-lib.mjs';
import { WORKFLOWS_SRC, validateWorkflowDir } from './workflows-lib.mjs';
import { declaredRepos, ANY_REPO } from './installs-lib.mjs';
import { parseRequires, parseCredits } from './skill-requires.mjs';
import { REPO_ROOT, AI_SHARED_DIR, LIBRARY_LAYOUT, LIVE_SKILLS_DIR } from '../lib/roots.mjs';
import { listSkills, skillDir, SkillClashError } from '../lib/skill-locator.mjs';
import { ensureSupport } from '../lib/library-support.mjs';

const DOMAIN_LAYOUT = LIBRARY_LAYOUT === 'domain';

export const VALID_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
export const PROHIBITED_IN_SKILLS = [
  { pattern: /@\.\.\//,              label: '@ import with ../ relative path' },
  { pattern: /@\.ai-shared\//,       label: '@ import pointing into .ai-shared/' },
  { pattern: /\.claude\/skills\//,   label: 'references .claude/skills/' },
  { pattern: /C:\\Users\\/,          label: 'Windows absolute user path' },
  { pattern: /\/Users\/[^/]{1,}\//,  label: 'macOS absolute home path' },
  // Safety scan (A5) — dangerous patterns that should not appear in skill instructions
  { pattern: /\/etc\/(?:passwd|shadow|sudoers)/, label: 'references sensitive system file (/etc/passwd|shadow|sudoers)' },
  { pattern: /--no-verify\b/,        label: 'instructs agent to skip git hooks (--no-verify)' },
  { pattern: /--force-with-lease\b|--force\b.*push|push.*--force\b/, label: 'instructs agent to force-push' },
  { pattern: /git\s+reset\s+--hard/, label: 'instructs agent to hard-reset git state' },
  { pattern: /rm\s+-rf\s+[^/\s]/,   label: 'instructs agent to rm -rf a relative path' },
];

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const result = {};
  for (const line of match[1].split('\n')) {
    const m = line.match(/^([\w-]+):\s*(.+)$/);
    if (m) result[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return result;
}


/**
 * Validate one skill package directory (SKILL.md + frontmatter + prohibited-pattern scan).
 * Exported so the meta-skills gate runner can validate a STAGED candidate directory — anywhere
 * on disk, under any name — not just entries already living in the library.
 *
 * A domain library holds skills written before the hub knew it, so there a skill whose name is
 * already in the library only gets a warning for our naming rule, and no `repos` list means `all`.
 */
export async function validateSkillPackage(dirPath, name, { external = false } = {}) {
  const errors = [], warnings = [];
  const skillMd = join(dirPath, 'SKILL.md');
  if (!existsSync(skillMd)) { errors.push(`${name}: missing SKILL.md`); return { errors, warnings: [] }; }
  const content = await readFile(skillMd, 'utf8');
  const meta = parseFrontmatter(content);
  if (!meta) { errors.push(`${name}: SKILL.md missing frontmatter`); return { errors, warnings: [] }; }
  if (!meta.name) errors.push(`${name}: missing 'name' in frontmatter`);
  else if (meta.name !== name) errors.push(`${name}: frontmatter name '${meta.name}' doesn't match directory`);
  if (!meta.description) errors.push(`${name}: missing 'description' in frontmatter`);
  if (meta.name && !VALID_NAME_RE.test(meta.name)) errors.push(`${name}: invalid name format`);
  else if (meta.name && !external) {
    // Our verb-object naming convention is not imposed on third-party skills: the name is the
    // author's, and renaming it would also break the link back to upstream.
    const naming = checkSkillName(meta.name);
    const inLibrary = DOMAIN_LAYOUT && skillDir(name, LIVE_SKILLS_DIR) !== null;
    for (const p of naming.problems) (inLibrary ? warnings : errors).push(`${name}: skill name ${p}`);
  }
  for (const { pattern, label } of PROHIBITED_IN_SKILLS) {
    if (pattern.test(content)) errors.push(`${name}: SKILL.md contains prohibited pattern — ${label}`);
  }
  // A declaration nobody can read looks like "nothing declared", so it stops a skill of ours. In a
  // third-party skill it is the author's to fix.
  for (const e of [...parseRequires(content).errors, ...parseCredits(content).errors]) (external ? warnings : errors).push(`${name}: ${e}`);
  // metadata.skillport.repos decides which repos a skill may be installed into, so a key repos.yaml
  // does not know would silently offer no repo at all.
  const repoKeys = new Set(Object.keys(parseSimpleYaml(readFileSync(join(AI_SHARED_DIR, 'context/repos.yaml'), 'utf8')).repos || {}));
  const repos = declaredRepos(content);
  // Every skill of ours says where it applies, so the repo filter and repo installs never have to
  // guess. Third-party skills are exempt: their frontmatter is the upstream author's.
  if (!repos.length && !external && !DOMAIN_LAYOUT) errors.push(`${name}: missing metadata.skillport.repos — list the repos.yaml keys it works in, or '${ANY_REPO}' if it is not tied to one repo`);
  if (repos.includes(ANY_REPO) && repos.length > 1) errors.push(`${name}: metadata.skillport.repos '${ANY_REPO}' cannot be combined with named repos`);
  for (const r of repos) {
    // `library` is reserved: the skill library repo itself (tooling/repo-path.mjs).
    if (r !== ANY_REPO && r !== 'library' && !repoKeys.has(r)) errors.push(`${name}: metadata.skillport.repos '${r}' is not a repos.yaml key (${[...repoKeys, 'library'].join(', ')}, or ${ANY_REPO})`);
  }
  return { errors, warnings };
}

function externalSkillNames() {
  try { return new Set(Object.keys(JSON.parse(readFileSync(join(AI_SHARED_DIR, 'external-skills.json'), 'utf8')).skills ?? {})); }
  catch { return new Set(); }
}

async function validateSkills() {
  const errors = [], warnings = [];
  // The ai-shared layout lists every folder, so one without a SKILL.md is reported, not skipped.
  const skills = DOMAIN_LAYOUT ? listSkills(LIVE_SKILLS_DIR)
    : (await readdir(LIVE_SKILLS_DIR, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => ({ name: e.name, dir: join(LIVE_SKILLS_DIR, e.name), clash: null }));

  for (const { name, dir, clash } of skills) {
    if (clash) errors.push(new SkillClashError(name, clash.map((d) => `${d}/skills/${name}`)).message);
    const result = await validateSkillPackage(dir, name, { external: externalSkillNames().has(name) });
    errors.push(...result.errors);
    warnings.push(...result.warnings);
  }
  return { skills, errors, warnings };
}

async function validateMods() {
  const errors = [], warnings = [];
  const names = await canonicalModNames();
  for (const name of names) {
    const r = await validateModPackage(join(MODS_SRC, name), name);
    errors.push(...r.errors);
    warnings.push(...r.warnings);
  }
  return { mods: names, errors, warnings };
}

async function validateWorkflows() {
  const r = await validateWorkflowDir(WORKFLOWS_SRC);
  return { workflows: r.files, errors: r.errors, warnings: r.warnings };
}

function validateContextRegistry() {
  const errors = [];
  const contextDir = join(AI_SHARED_DIR, 'context');
  const reposYaml = join(contextDir, 'repos.yaml');

  if (!existsSync(reposYaml)) {
    errors.push('context/repos.yaml not found');
  } else {
    const parsed = parseSimpleYaml(readFileSync(reposYaml, 'utf8'));
    for (const [name, cfg] of Object.entries(parsed.repos || {})) {
      if (cfg.profile && !existsSync(join(AI_SHARED_DIR, cfg.profile))) {
        errors.push(`repos.yaml: repo '${name}' profile references non-existent file '${cfg.profile}'`);
      }
      for (const p of (cfg.standards || [])) {
        if (!existsSync(join(AI_SHARED_DIR, p))) {
          errors.push(`repos.yaml: repo '${name}' standards references non-existent file '${p}'`);
        }
      }
    }
  }

  // devtools' own repo_spec_catalog.json (References gate: every catalog doc id must exist on disk).
  const catalogPath = join(REPO_ROOT, 'repo_spec_catalog.json');
  if (existsSync(catalogPath)) {
    let catalog;
    try {
      catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    } catch {
      errors.push('repo_spec_catalog.json: not valid JSON');
      catalog = null;
    }
    if (catalog) {
      for (const doc of (catalog.docs || [])) {
        if (!doc.path || !existsSync(join(REPO_ROOT, doc.path))) {
          errors.push(`repo_spec_catalog.json: doc '${doc.id}' references non-existent path '${doc.path}'`);
        }
      }
    }
  }

  console.log('\n─── Validating context registry ───────────────────────');
  if (errors.length === 0) {
    console.log('  ✓ Context registry checks passed');
  } else {
    for (const e of errors) console.error(`  ✗  ${e}`);
  }
  return errors.length;
}

// Validate the steering sources' targeting frontmatter against repos.yaml + the surface/inclusion
// enums, so a bad target or a conditional rule with no globs is caught before projection.
function validateSteering() {
  const errors = [];
  const steeringDir = join(AI_SHARED_DIR, 'steering');
  if (!existsSync(steeringDir)) { console.log('\n─── Validating steering catalog ───────────────────────\n  (no steering/ dir)'); return 0; }

  const repoKeys = new Set(Object.keys(parseSimpleYaml(readFileSync(join(AI_SHARED_DIR, 'context/repos.yaml'), 'utf8')).repos || {}));
  const KNOWN_SURFACES = new Set(['claude', 'cursor', 'kiro', 'copilot']);
  const KNOWN_INCLUSION = new Set(['always', 'conditional', 'manual']);

  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(dir, e.name)) : (e.name.endsWith('.md') ? [join(dir, e.name)] : []));

  for (const file of walk(steeringDir)) {
    const rel = file.replace(REPO_ROOT + '/', '');
    const fm = readFileSync(file, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) { errors.push(`${rel}: missing frontmatter`); continue; }
    const get = (k) => { const m = fm[1].match(new RegExp(`^${k}:\\s*(.*)$`, 'm')); return m ? m[1].trim() : null; };
    const list = (v) => v && v.startsWith('[') ? v.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean) : [];

    const targets = get('targets');
    if (targets && targets.replace(/["']/g, '') !== '*') {
      for (const t of list(targets)) if (!repoKeys.has(t)) errors.push(`${rel}: targets '${t}' is not a repos.yaml key`);
    }
    const inclusion = (get('inclusion') || 'always').replace(/["']/g, '');
    if (!KNOWN_INCLUSION.has(inclusion)) errors.push(`${rel}: inclusion '${inclusion}' not in [always, conditional, manual]`);
    if (inclusion === 'conditional' && list(get('globs')).length === 0) errors.push(`${rel}: inclusion=conditional requires non-empty globs`);
    for (const s of list(get('surfaces'))) if (!KNOWN_SURFACES.has(s)) errors.push(`${rel}: surface '${s}' not in [claude, cursor, kiro, copilot]`);
  }

  console.log('\n─── Validating steering catalog ───────────────────────');
  if (errors.length === 0) console.log('  ✓ Steering catalog checks passed');
  else for (const e of errors) console.error(`  ✗  ${e}`);
  return errors.length;
}

function validateAiConfig() {
  const configPath = join(AI_SHARED_DIR, 'ai.config.yaml');
  const errors = [];
  if (!existsSync(configPath)) { errors.push('ai.config.yaml not found'); return errors; }

  const config = parseSimpleYaml(readFileSync(configPath, 'utf8'));

  // skillProvider.type must be filesystem (no subprocess providers)
  const spType = config.contextMcp?.skillProvider?.type;
  if (spType !== undefined && spType !== 'filesystem') {
    errors.push(`ai.config.yaml: contextMcp.skillProvider.type "${spType}" must be "filesystem" — subprocess providers are retired`);
  }

  // Skills loader must be openskills (the only supported mechanism in v3)
  const loader = config.skills?.loader;
  if (loader !== undefined && loader !== 'openskills') {
    errors.push(`ai.config.yaml: skills.loader "${loader}" is not in schema enum [openskills]`);
  }

  console.log('\n─── ai.config.yaml schema check ────────────────────────');
  if (errors.length === 0) {
    console.log('  ✓ ai.config.yaml passes schema checks');
  } else {
    for (const e of errors) console.error(`  ✗  ${e}`);
  }
  return errors;
}

export function scanForForbidden(text, strings) {
  const findings = [];
  for (const str of strings) {
    if (text.includes(str)) findings.push({ string: str });
  }
  return findings;
}

/** One list item as text, or null when it is written in a form this reader does not know. */
function listItem(raw) {
  const s = raw.trim();
  const quoted = s.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/)?.[1].replace(/\\(.)/g, '$1')
    ?? s.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/)?.[1].replaceAll("''", "'");
  if (quoted !== undefined) return quoted;
  if (/^["'[{|>&*!]/.test(s)) return null;
  return s.replace(/(?:^|\s)#.*$/, '').trim();
}

/**
 * The `strings:` list of a forbidden-strings file: indented or not, quoted or not, or inline as
 * `[a, "b"]`. `unread` holds the lines under it that could not be read, because a list that is
 * silently empty would look like a library that forbids nothing.
 */
export function readForbiddenStrings(filePath) {
  const strings = [], unread = [];
  if (!existsSync(filePath)) return { strings, unread };
  const take = (raw, line) => {
    const item = listItem(raw);
    if (item) strings.push(item);
    else if (item === null) unread.push(line.trim());
  };
  let inStrings = false;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const head = line.match(/^(?:strings|"strings"|'strings')\s*:(.*)$/);
    if (head) {
      inStrings = true;
      const value = head[1].replace(/(?:^|\s)#.*$/, '').trim();
      const inline = value.match(/^\[(.*)\]$/)?.[1];
      if (inline !== undefined) for (const part of inline.match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+/g) ?? []) { if (part.trim()) take(part, line); }
      else if (value && !/^(?:~|null)$/.test(value)) unread.push(line.trim());
    } else if (inStrings && /^\s*-(?:\s|$)/.test(line)) take(line.replace(/^\s*-/, ''), line);
    else if (inStrings && !/^\s/.test(line)) inStrings = false;
    else if (inStrings) unread.push(line.trim());
  }
  return { strings, unread };
}

export function loadForbiddenStrings(filePath) {
  return readForbiddenStrings(filePath).strings;
}

async function runForbiddenStringsCheck() {
  const SCAN_ROOT = AI_SHARED_DIR;
  const configPath = join(SCAN_ROOT, 'context/forbidden-strings.yaml');
  const forbiddenStrings = loadForbiddenStrings(configPath);

  console.log('\n─── Forbidden strings check ────────────────────────────');
  if (forbiddenStrings.length === 0) {
    console.log('  ✓ Forbidden strings check skipped (context/forbidden-strings.yaml not found or empty)');
    return 0;
  }

  const EXCLUDED_DIRS  = new Set(['venv', 'personal', 'generated']);
  const EXCLUDED_FILES = new Set([
    join(SCAN_ROOT, 'CONSOLIDATION-LOG.md'),
    configPath,
  ]);
  // Path-PREFIX exclusions (unlike EXCLUDED_DIRS, which matches by basename anywhere in the
  // tree). metaskills/state/ can contain LLM-authored staged drafts mid-review that happen to
  // use banned vocabulary in prose before a human rejects them — that must not fail ai:validate
  // for everyone. metaskills/lib, hooks, tests, etc. are NOT excluded — our own committed code
  // still obeys the vocabulary ban.
  const EXCLUDED_PREFIXES = [join(SCAN_ROOT, 'metaskills', 'state')];
  const SCAN_EXTS = new Set(['.md', '.mdc', '.yaml', '.yml', '.mjs', '.js', '.sh', '.ts', '.tsx']);

  const errors = [];

  async function scanDir(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (EXCLUDED_PREFIXES.some((p) => fullPath === p || fullPath.startsWith(p + '/'))) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        await scanDir(fullPath);
      } else if (entry.isFile()) {
        if (EXCLUDED_FILES.has(fullPath)) continue;
        const ext = entry.name.includes('.') ? entry.name.slice(entry.name.lastIndexOf('.')) : '';
        if (!SCAN_EXTS.has(ext)) continue;
        const content = await readFile(fullPath, 'utf8').catch(() => '');
        for (const { string } of scanForForbidden(content, forbiddenStrings)) {
          errors.push(`${fullPath.replace(REPO_ROOT + '/', '')}: contains forbidden string "${string}"`);
        }
      }
    }
  }

  await scanDir(SCAN_ROOT);
  if (DOMAIN_LAYOUT) for (const { dir } of listSkills(LIVE_SKILLS_DIR)) await scanDir(dir);

  if (errors.length === 0) {
    console.log('  ✓ No forbidden strings found');
  } else {
    for (const e of errors) console.error(`  ✗  ${e}`);
  }
  return errors.length;
}

async function main() {
  ensureSupport();
  console.log('\n─── Validating canonical skills ───────────────────────');
  const sr = await validateSkills();
  console.log(`Validated ${sr.skills.length} skills`);
  if (sr.warnings.length) for (const w of sr.warnings) console.warn(`  ⚠  ${w}`);
  if (sr.errors.length) for (const e of sr.errors) console.error(`  ✗  ${e}`);
  else console.log('  ✓ All skills pass validation');

  console.log('\n─── Validating canonical mods ─────────────────────────');
  const mr = await validateMods();
  console.log(`Validated ${mr.mods.length} mods`);
  if (mr.warnings.length) for (const w of mr.warnings) console.warn(`  ⚠  ${w}`);
  if (mr.errors.length) for (const e of mr.errors) console.error(`  ✗  ${e}`);
  else console.log('  ✓ All mods pass validation');

  console.log('\n─── Validating Kiro workflows ─────────────────────────');
  const wr = await validateWorkflows();
  console.log(`Validated ${wr.workflows.length} workflows`);
  if (wr.warnings.length) for (const w of wr.warnings) console.warn(`  ⚠  ${w}`);
  if (wr.errors.length) for (const e of wr.errors) console.error(`  ✗  ${e}`);
  else console.log('  ✓ All workflows pass validation');

  const total = sr.errors.length + mr.errors.length + wr.errors.length;
  if (total > 0) { console.error(`\n✗ Validation failed (${total} error(s))`); process.exit(1); }
  console.log('\n✓ All canonical sources pass validation');

  const policyIssues = validateContextRegistry();
  if (policyIssues > 0) {
    console.error(`\n✗ Validation failed (${policyIssues} context registry error(s))`);
    process.exit(1);
  }

  const steeringIssues = validateSteering();
  if (steeringIssues > 0) {
    console.error(`\n✗ Validation failed (${steeringIssues} steering catalog error(s))`);
    process.exit(1);
  }

  const configErrors = validateAiConfig();
  if (configErrors.length > 0) {
    console.error(`\n✗ Validation failed (${configErrors.length} config schema error(s))`);
    process.exit(1);
  }

  const forbiddenIssues = await runForbiddenStringsCheck();
  if (forbiddenIssues > 0) {
    console.error(`\n✗ Validation failed (${forbiddenIssues} forbidden string(s) found)`);
    process.exit(1);
  }

  // Every skill must have a classification entry and a calibrated (non-scaffold) eval-contract, so a
  // skill can never ship unevaluated. Dynamic import: keep this module side-effect-free when imported.
  const { checkContracts } = await import('../bench/check-contracts.mjs');
  const contracts = checkContracts();
  if (!contracts.ok) {
    console.error(`\n✗ Validation failed (${contracts.failures.length} skill(s) without a calibrated eval-contract):`);
    for (const f of contracts.failures) console.error(`  ✗  ${f.skill}: ${f.reason}`);
    process.exit(1);
  }
  console.log('  ✓ Eval-contract coverage: every skill has a classification entry and a calibrated contract, and no skill escapes the library');
}

// Only run as a CLI when executed directly — importing this module (e.g. the meta-skills gate
// runner pulling in validateSkillPackage/scanForForbidden) must never trigger a full repo-wide
// validation pass or an unsolicited process.exit().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
