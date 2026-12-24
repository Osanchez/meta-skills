/**
 * check-contracts.mjs — ENFORCE that the eval suite is complete. Exits non-zero on any gap, so CI
 * (ai:validate) and the selftest fail rather than let a skill ship with no eval.
 *
 * For every canonical skill in the library, this asserts:
 *   1. it has a classification entry (skill-classification.json);
 *   2. it has an eval-contract.md;
 *   3. that contract is not still the UNFILLED scaffold;
 *   4. it parses AND calibrates (every case's trace passes, its counter fails).
 *
 * A domain library is a collection the hub did not write, so there a skill with no contract is listed as
 * UNMEASURED instead of failing.
 *
 * Free and deterministic — no agent, no model. Importable (`checkContracts()`) and runnable.
 */

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { SKILLS_DIR, REPO_ROOT, SKILL_CLASSIFICATION_PATH } from '../lib/paths.mjs';
import { AI_SHARED_DIR, DOMAIN_RE, LIBRARY_LAYOUT } from '../lib/roots.mjs';
import { evalDir } from '../lib/skill-locator.mjs';
import { discoverContract, isLiveDomain, skillNames } from './lib/discover.mjs';
import { calibrateContract, isScaffoldContract } from './lib/contract.mjs';

// Where a tracked SKILL.md is ALLOWED to live. Anything else is a rogue skill — authored in a harness
// subfolder, bypassing classification + contract. A prefix is added here, with a comment, only by a
// person who has decided that subtree owns its own skills.
const ALLOWED_SKILL_PREFIXES = [
  '.ai-shared/skills/',   // canonical — the eval system itself
  '.claude/skills/',      // generated provider projection (npm run ai:sync)
  '.cursor/skills/',      // generated provider projection
  '.kiro/skills/',        // generated provider projection
];
const SKILLS_HOME = LIBRARY_LAYOUT === 'domain' ? '<domain>/skills/' : '.ai-shared/skills/';

/** In a domain library `<domain>/skills/` is the canonical location. */
function inDomainSkills(path) {
  const [domain, skills] = path.split('/');
  return LIBRARY_LAYOUT === 'domain' && DOMAIN_RE.test(domain) && domain !== 'node_modules' && skills === 'skills';
}

const contractPath = (skill) => join(evalDir(skill), 'eval-contract.md');

/** Tracked SKILL.md files that live OUTSIDE every allowed location — skills that escape the system. */
export function rogueSkills() {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', '*SKILL.md'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch { return []; }   // not a git checkout — nothing to police
  return tracked.filter((p) => !inDomainSkills(p) && !ALLOWED_SKILL_PREFIXES.some((pre) => p.startsWith(pre)));
}

// Read the catalog + skill dirs directly (no session-store dependency), so this stays a fast,
// import-light check that ai:validate and CI can run.
export function canonicalSkills() {
  return skillNames(SKILLS_DIR);
}

/** Names of skills installed from outside (scripts/ai/external-skills.mjs), from its lockfile. */
export function externalSkillNames() {
  try { return new Set(Object.keys(JSON.parse(readFileSync(join(AI_SHARED_DIR, 'external-skills.json'), 'utf8')).skills ?? {})); }
  catch { return new Set(); }
}

/** External skills with no eval-contract: not failures, but never to be read as "measured and fine". */
export function externalUnmeasured() {
  return [...externalSkillNames()].filter((n) => canonicalSkills().includes(n) && !existsSync(contractPath(n)));
}

/** Every skill allowed to have no eval-contract, and without one: external, or live in a domain library. */
export function unmeasuredSkills() {
  const external = externalSkillNames();
  return canonicalSkills().filter((n) => (isLiveDomain(SKILLS_DIR) || external.has(n)) && !existsSync(contractPath(n)));
}

/** Returns { ok, failures: [{skill, reason}], unmeasured: [skill] }. */
export function checkContracts() {
  const classification = JSON.parse(readFileSync(SKILL_CLASSIFICATION_PATH, 'utf8')).skills || {};
  const failures = [];
  const unmeasured = unmeasuredSkills();
  for (const skill of canonicalSkills()) {
    // A third-party skill is not ours to grade by default: it is listed as UNMEASURED (see
    // `unmeasuredSkills`) rather than failing the suite or being given a contract nobody calibrated.
    if (unmeasured.includes(skill)) continue;
    if (!classification[skill]) failures.push({ skill, reason: 'no classification entry in skill-classification.json' });

    const path = contractPath(skill);
    if (!existsSync(path)) { failures.push({ skill, reason: 'no eval-contract.md — run: npm run ms:contract:scaffold ' + skill }); continue; }
    if (isScaffoldContract(readFileSync(path, 'utf8'))) { failures.push({ skill, reason: 'eval-contract.md is still the UNFILLED scaffold — fill it from a real trace' }); continue; }

    const { contract, errors } = discoverContract(evalDir(skill));
    if (errors.length || !contract) { failures.push({ skill, reason: `contract does not parse: ${errors[0] || 'unknown'}` }); continue; }
    const cal = calibrateContract(contract);
    if (!cal.calibrated) failures.push({ skill, reason: `not calibrated: ${cal.cases.filter((c) => !c.calibrated).map((c) => c.name).join(', ')}` });
  }
  // No skill may be authored outside the canonical location without an explicit, commented allowlist —
  // so ingestion cannot slip a skill into a harness subfolder past the eval system.
  for (const p of rogueSkills()) {
    failures.push({ skill: p, reason: `SKILL.md outside ${SKILLS_HOME} — it bypasses the eval system. Move it to ${SKILLS_HOME} and contract it, or allowlist its subtree in ALLOWED_SKILL_PREFIXES (check-contracts.mjs)` });
  }
  return { ok: failures.length === 0, failures, unmeasured };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const total = canonicalSkills().length;
  const { ok, failures, unmeasured } = checkContracts();
  if (unmeasured.length) console.log(`  note: ${unmeasured.length} ${LIBRARY_LAYOUT === 'domain' ? '' : 'external '}skill(s) have no contract and are UNMEASURED: ${unmeasured.join(', ')}`);
  if (ok) { console.log(`✓ eval suite complete: all ${total - unmeasured.length} ${LIBRARY_LAYOUT === 'domain' ? 'measured' : 'first-party'} skills have a classification entry and a calibrated contract, and no skill is authored outside ${SKILLS_HOME}`); process.exit(0); }
  console.error(`✗ eval suite INCOMPLETE — ${failures.length} skill(s) of ${total}:`);
  for (const f of failures) console.error(`  ${f.skill}: ${f.reason}`);
  process.exit(1);
}
