#!/usr/bin/env node
/**
 * judge-skills.mjs — Structure gate: rubric scoring for all skills.
 *
 * Scores each skill 0-100 based on structural quality signals.
 * Fails (exit 1) if any skill scores below PASSING_SCORE.
 * Caches scores by skill content hash in .ai-shared/generated/skill-scores.json
 * so unchanged skills are not re-scored on repeated runs.
 *
 * Usage:
 *   node scripts/ai/judge-skills.mjs              # score all, fail below threshold
 *   node scripts/ai/judge-skills.mjs --report     # print full report, don't fail
 *   node scripts/ai/judge-skills.mjs --skill <n>  # score one skill
 */

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
import { REPO_ROOT } from '../lib/roots.mjs';
const SKILLS_DIR = join(REPO_ROOT, '.ai-shared', 'skills');
const GENERATED = join(REPO_ROOT, '.ai-shared', 'generated');
const SCORES_FILE = join(GENERATED, 'skill-scores.json');

export const PASSING_SCORE = 85;

const args = process.argv.slice(2);
const REPORT_ONLY = args.includes('--report');
const TARGET_SKILL = args.includes('--skill') ? args[args.indexOf('--skill') + 1] : null;

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// Simple regex-based YAML frontmatter extractor
export function extractFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const result = {};
  const lines = match[1].split('\n');
  let i = 0;

  function parseLine(line) {
    const m = line.match(/^(\s*)([\w-]+):\s*(.*)/);
    if (!m) return null;
    return { indent: m[1].length, key: m[2], value: m[3].trim() };
  }

  function parseBlock(baseIndent) {
    const obj = {};
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '' || line.trim().startsWith('#')) { i++; continue; }
      const p = parseLine(line);
      if (!p) { i++; continue; }
      if (p.indent < baseIndent) break;
      if (p.indent > baseIndent) { i++; continue; }

      let nextLine = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() !== '' && !lines[j].trim().startsWith('#')) { nextLine = lines[j]; break; }
      }

      if (p.value === '|' || p.value === '>') {
        const blockIndent = p.indent + 2;
        const parts = [];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (l.trim() === '') { parts.push(''); i++; continue; }
          if (l.match(/^(\s*)/)[1].length < blockIndent) break;
          parts.push(l.slice(blockIndent));
          i++;
        }
        obj[p.key] = parts.join('\n').trimEnd();
      } else if (p.value === '' && nextLine) {
        if (nextLine.trim().startsWith('- ')) {
          i++;
          const list = [];
          while (i < lines.length) {
            const l = lines[i];
            if (l.trim() === '' || l.trim().startsWith('#')) { i++; continue; }
            const lm = l.match(/^(\s*)- (.*)/);
            if (!lm || lm[1].length < p.indent + 1) break;
            list.push(lm[2].trim().replace(/^['"]|['"]$/g, ''));
            i++;
          }
          obj[p.key] = list;
        } else {
          i++;
          obj[p.key] = parseBlock(p.indent + 2);
        }
      } else {
        let val = p.value.replace(/^['"]|['"]$/g, '');
        if (val === 'true') val = true;
        else if (val === 'false') val = false;
        obj[p.key] = val;
        i++;
      }
    }
    return obj;
  }

  return parseBlock(0);
}

// A heading like "## PR Description Template" or "### Spec Comment Format" immediately followed
// by a large fenced block is the classic smell of a reusable template/skeleton that should live
// in assets/ instead of being embedded inline — see creating-skills.md "When to use each
// directory". Procedural bash/code snippets under an ordinary step heading don't match this (no
// "template"/"format" word in the heading), so this does not penalize normal Procedure sections.
function hasUnextractedTemplate(body) {
  const lines = body.split('\n');
  const headingRe = /^#{2,4}\s.*\b(template|format)\b/i;
  for (let i = 0; i < lines.length; i++) {
    if (!headingRe.test(lines[i])) continue;
    for (let j = i + 1; j < Math.min(i + 7, lines.length); j++) {
      if (!/^```/.test(lines[j].trim())) continue;
      let k = j + 1;
      while (k < lines.length && !/^```/.test(lines[k].trim())) k++;
      if (k - j - 1 >= 10) return true;
    }
  }
  return false;
}

function hasNonEmptyAssetsDir(skillDir) {
  const dir = join(skillDir, 'assets');
  return existsSync(dir) && readdirSync(dir).length > 0;
}

/**
 * The rubric as data: 11 structural checks, weights sum to 110 (score is normalized by total
 * weight so new checks can be added later without manually rebalancing every existing check).
 * Stable `id`s let downstream consumers (e.g. the meta-skills gate runner / author-feedback
 * loop) reference a specific failed check without depending on the exact label wording.
 * Exported as RUBRIC for the same reason.
 */
export const RUBRIC = [
  { id: 'desc.length', label: 'description ≥ 100 chars', weight: 10 },
  { id: 'meta.category', label: 'metadata.skillport.category set (not "general")', weight: 10 },
  { id: 'meta.tags', label: 'metadata.skillport.tags has ≥ 2 entries', weight: 10 },
  { id: 'trigger.positive', label: 'positive trigger language in description', weight: 10 },
  { id: 'trigger.negative', label: 'negative trigger language (do not use / exclusions)', weight: 10 },
  { id: 'content.procedural', label: 'procedural content (steps, bash blocks, or procedure section)', weight: 15 },
  { id: 'content.constraints', label: 'constraint language (NEVER, ALWAYS, must not, ## Constraints)', weight: 15 },
  { id: 'content.output', label: 'output description (## Output, returns, produces, artifacts)', weight: 10 },
  { id: 'path.absolute', label: 'no prohibited absolute paths', weight: 5 },
  { id: 'meta.lastReviewed', label: 'lastReviewed metadata present', weight: 5 },
  { id: 'assets.extracted', label: 'template/format content extracted to assets/ (not embedded inline)', weight: 10 },
];

/**
 * Score a skill 0–100. `opts.skillDir` is the skill's own package directory — defaults to
 * `.ai-shared/skills/<name>` for the canonical case, but the meta-skills gate runner passes a
 * staged candidate directory here so the assets/ check resolves against the STAGED tree, not
 * whatever (possibly nonexistent, possibly unrelated) entry happens to share that name in the
 * live skills dir.
 * Returns { score, breakdown, notes, checks: [{id, label, weight, pass}] }.
 */
export function scoreSkill(name, content, opts = {}) {
  const skillDir = opts.skillDir ?? join(SKILLS_DIR, name);
  const fm = extractFrontmatter(content);
  const sp = fm.metadata?.skillport || {};
  const body = content.replace(/^---[\s\S]*?---\n/, '');
  const lower = body.toLowerCase();
  const descLower = (fm.description || '').toLowerCase();
  const combined = descLower + ' ' + lower;

  const PASS_BY_ID = {
    'desc.length': (fm.description || '').replace(/\s+/g, ' ').trim().length >= 100,
    'meta.category': Boolean(sp.category && sp.category !== 'general'),
    'meta.tags': Array.isArray(sp.tags) && sp.tags.length >= 2,
    'trigger.positive': /use when|triggers on|when the user|when to use|invoked when/.test(descLower),
    'trigger.negative': /do not use|not for|don't use|never use|do NOT/.test(combined),
    'content.procedural': /```bash|## procedure|## step|## routing|^\d+\.\s/m.test(body) ||
      /step \d|phase \d/i.test(body),
    'content.constraints': /\bNEVER\b|\bALWAYS\b|must not|never do|## constraints|## constraint/i.test(combined),
    'content.output': /## output|## returns|produces|artifacts|output contract|return[s]?:/i.test(combined),
    'path.absolute': !/\/Users\/[^/]+\/|C:\\Users\\/.test(content),
    'meta.lastReviewed': Boolean(sp.lastReviewed),
    'assets.extracted': !hasUnextractedTemplate(body) || hasNonEmptyAssetsDir(skillDir),
  };

  const checks = RUBRIC.map((r) => ({ ...r, pass: PASS_BY_ID[r.id] }));

  let earned = 0;
  let total = 0;
  const breakdown = [];
  const notes = [];

  for (const c of checks) {
    total += c.weight;
    if (c.pass) {
      earned += c.weight;
      breakdown.push(`  ✓ (+${c.weight}) ${c.label}`);
    } else {
      breakdown.push(`  ✗ ( 0) ${c.label}`);
      notes.push(`Fix: ${c.label}`);
      if (c.id === 'assets.extracted') {
        notes.push(`  → Move the templated block into assets/ and link to it from SKILL.md (see creating-skills.md)`);
      }
    }
  }

  const score = Math.round((earned / total) * 100);
  return { score, breakdown, notes, checks };
}

function loadScoreCache() {
  if (existsSync(SCORES_FILE)) {
    try { return JSON.parse(readFileSync(SCORES_FILE, 'utf8')); } catch { /* */ }
  }
  return {};
}

function externalSkillNames() {
  const file = join(REPO_ROOT, '.ai-shared/external-skills.json');
  try { return new Set(Object.keys(JSON.parse(readFileSync(file, 'utf8')).skills ?? {})); }
  catch { return new Set(); }
}

function saveScoreCache(cache) {
  if (!existsSync(GENERATED)) mkdirSync(GENERATED, { recursive: true });
  writeFileSync(SCORES_FILE, JSON.stringify(cache, null, 2), 'utf8');
}

function main() {
  if (!existsSync(SKILLS_DIR)) {
    console.error('Skills directory not found:', SKILLS_DIR);
    process.exit(1);
  }

  const cache = loadScoreCache();
  // Third-party skills are written to their author's template, not ours, so the structure rubric
  // would measure template compliance against a standard they never saw. They are still validated
  // (safety scan) by validate.mjs; they are just not scored here, and the score cache is left alone.
  const external = externalSkillNames();
  const entries = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .filter(name => !external.has(name))
    .filter(name => !TARGET_SKILL || name === TARGET_SKILL);
  if (external.size) console.log(`  (${external.size} external skill(s) not scored: ${[...external].join(', ')})`);

  if (TARGET_SKILL && entries.length === 0) {
    console.error(`Skill not found: ${TARGET_SKILL}`);
    process.exit(1);
  }

  console.log('\n─── Structure gate: LM-judge rubric ────────────────');
  console.log(`Threshold: ${PASSING_SCORE}/100\n`);

  const results = [];
  let cacheHits = 0;

  for (const name of entries) {
    const skillFile = join(SKILLS_DIR, name, 'SKILL.md');
    if (!existsSync(skillFile)) continue;

    const content = readFileSync(skillFile, 'utf8');
    const hash = sha256(content);

    let result;
    if (cache[name]?.hash === hash) {
      result = cache[name];
      cacheHits++;
    } else {
      const { score, breakdown, notes } = scoreSkill(name, content);
      result = { hash, score, breakdown, notes, scoredAt: new Date().toISOString() };
      cache[name] = result;
    }

    results.push({ name, ...result });
  }

  saveScoreCache(cache);

  const passed = results.filter(r => r.score >= PASSING_SCORE);
  const failed = results.filter(r => r.score < PASSING_SCORE);

  for (const r of results) {
    const icon = r.score >= PASSING_SCORE ? '✓' : '✗';
    const cached = cache[r.name]?.hash === sha256(readFileSync(join(SKILLS_DIR, r.name, 'SKILL.md'), 'utf8')) ? '' : '';
    console.log(`  ${icon} ${r.name}: ${r.score}/100`);
    if (r.score < PASSING_SCORE || args.includes('--verbose')) {
      for (const line of r.breakdown) console.log(`   ${line}`);
      if (r.notes.length) {
        console.log(`   → Required fixes:`);
        for (const n of r.notes) console.log(`     - ${n}`);
      }
    }
  }

  if (cacheHits > 0) {
    console.log(`\n  (${cacheHits}/${results.length} skills scored from cache by content hash)`);
  }

  console.log(`\n  Passed: ${passed.length}/${results.length}  |  Failed: ${failed.length}/${results.length}`);

  if (failed.length > 0 && !REPORT_ONLY) {
    console.error(`\n✗ Structure gate failed: ${failed.length} skill(s) score below ${PASSING_SCORE}/100`);
    console.error('  Run with --report to print full details without blocking.');
    process.exit(1);
  }

  if (failed.length === 0) {
    console.log(`\n✓ Structure gate passed: all skills score ≥ ${PASSING_SCORE}/100`);
  }
}

// Only run as a CLI when executed directly — importing this module (e.g. the meta-skills gate
// runner pulling in scoreSkill/RUBRIC) must never score every canonical skill or exit the process.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
