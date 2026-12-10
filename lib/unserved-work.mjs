/**
 * unserved-work.mjs — "what recurring work has no skill?", answered with a VERDICT per row rather
 * than a count plus a wall of caveats.
 *
 * This replaces `detectSkillGaps`. That detector asked one question — did any (feature area × repo)
 * bucket appear in three or more sessions where no `Skill` call was observed — and reported every
 * yes as a skill gap. Measured on the live corpus (77 sessions, 33 real) it produced four rows and
 * not one of them was a skill gap:
 *
 *   devtools-tooling · devtools   4x  every session is metaskills building ITSELF. `not-harness-
 *                                     selfwork` refuses this category one layer down; the dashboard
 *                                     ranked it first.
 *   database/performance · devtools 3x the same three metaskills sessions. Its keyword hits are
 *                                     `partition`, `prune`, `partition-prune`, `explain` — i.e.
 *                                     `partitionRealSessions` and `partition-metrics.mjs`. There is
 *                                     no database work in any of them.
 *   networking · web-app         3x  two of the three sessions share a prompt and a step count:
 *   messaging · web-app          3x  one task captured twice, counted into TWO rows, and covered
 *                                     by `orchestrate-local-stack` / `register-worker-cluster` already.
 *
 * So the failure was never the threshold. It was that one word — "gap" — was carrying four
 * different findings that need four different actions. Each is now decided and named:
 *
 *   unserved     no live skill claims this area, and the evidence survives every exclusion.
 *                → author one.
 *   not-routed   a skill DOES claim this area and was not loaded. That is a routing/description
 *                problem, not a missing skill, and it is the more common finding by far.
 *                → fix the skill's description and triggers.
 *   excluded     the row reached the threshold on evidence that cannot support it — harness
 *                self-work, an area matched only in prose, or a harness that barely ever shows a
 *                skill call. Counted and shown, never promoted.
 *
 * Three rules carried over from the rest of the pipeline, deliberately rather than by coincidence:
 * support is reported as distinct SESSIONS and distinct DAYS as separate numbers (never merged);
 * the skill-coverage match is a PROXY and says so everywhere it surfaces; and nothing is deleted —
 * an excluded row is still returned with its reason, because a widget that silently shrank is
 * indistinguishable from a detector that stopped working.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from './paths.mjs';
import { classifySession, loadSessionTaxonomy } from '../classification/classify.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { writeBuckets, surfaceOf } from './cluster-intent.mjs';
import { inHarnessTree, EXTERNAL_SURFACES, PRODUCT_RUNNERS } from './pre-author-gates.mjs';
import { skillsUsedInSession } from './context-signals.mjs';

const WINDOW_DAYS = 30;
const MIN_OCCURRENCES = 3;

/** See context-signals: the area must be one of the two strongest AND have matched more than once. */
const PRIMARY_AREA_MAX_RANK = 2;
const PRIMARY_AREA_MIN_HITS = 2;

/**
 * How many of an area's keywords a skill must hit before it counts as CLAIMING that area.
 *
 * One hit is noise — `secrets` matches "password" and half the library mentions a password
 * somewhere. Two is the same bar `PRIMARY_AREA_MIN_HITS` sets on the session side, for the same
 * reason: a single keyword is a brush, not a subject.
 */
const SKILL_CLAIM_MIN_HITS = 2;

// ─────────────────────────────────────────────────────────────────────────────
// session-grain primitives
// ─────────────────────────────────────────────────────────────────────────────

const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);

function sessionTimeIso(session) {
  return session?.finalizedAt || session?.endedAt || '';
}

function windowCutoffIso(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function stableId(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (Math.imul(31, h) + key.charCodeAt(i)) | 0;
  return `usw_${(h >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Buckets that are the AGENT'S OWN scratch rather than work product.
 *
 * A plan file under `~/.claude/plans` and a scratch file under `/tmp` are written by sessions in
 * every repo doing every kind of work; they say nothing about where the work landed. Measured: two
 * of the four sessions behind `devtools-tooling · devtools` had `.claude/plans` as their ONLY
 * write, which is how a row of sessions that changed nothing reached the threshold looking like
 * recurring hand-done work.
 */
const AGENT_SCRATCH = /^(?:\.claude\/plans(?:\/|$)|tmp(?:\/|$)|var\/tmp(?:\/|$))/;

/** Directories a session WROTE to. Paths arrive absolute (`/home/<user>/web-app/…`); `writeBuckets`
 *  strips the home prefix and reduces each to its three-segment bucket, same as every other grain. */
function sessionWriteBuckets(session) {
  const dirs = [];
  for (const step of session?.steps || []) {
    if (!WRITE_TOOLS.has(step.tool_name)) continue;
    const fp = step.tool_input?.file_path ?? step.tool_input?.path;
    if (typeof fp === 'string' && fp) dirs.push(fp.split('/').slice(0, -1).join('/'));
  }
  return writeBuckets(dirs).filter(Boolean);
}

/**
 * Where a session's work actually LANDED — its write buckets minus agent scratch.
 *
 * A session with none is NON-ATTRIBUTABLE: there is no repo to credit the work to, which is the
 * same objection `auto-draft-policy`'s repo-allowlist raises one layer down ("no writes landed
 * anywhere — there is no repo to attribute this procedure to"). It is not a judgement that nothing
 * happened; it is a statement that nothing here says where.
 */
export function attributableBuckets(session) {
  return sessionWriteBuckets(session).filter((b) => !AGENT_SCRATCH.test(b));
}

function sessionCommands(session) {
  return (session?.steps || [])
    .map((s) => s.tool_input?.command)
    .filter((c) => typeof c === 'string' && c);
}

/**
 * A heredoc body is DATA, not a program — drop it before looking for one.
 *
 * Found by the check below firing on every `python3 - <<'PYEOF'` in a metaskills session: the body
 * was a patch script containing the literal regex `/^(pytest|jest|vitest|mocha|tox)\s+/`, and
 * splitting a shell line on `|` turned its alternation into segments beginning `jest`, `vitest`,
 * `mocha`. Seven false lifts in one session, every one of them source code about a test runner
 * rather than a run of one. The same failure the mutation-similarity extractor hit from the other
 * direction, where prose from echo'd strings arrived in the token space as binaries.
 */
function stripHeredocs(command) {
  return command
    // A terminated heredoc: everything up to a line that is just the marker.
    .replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[\s\S]*?^\s*\2\s*$/gm, '<<HEREDOC')
    // An unterminated one (the capture truncated it) runs to the end of the command.
    .replace(/<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1[\s\S]*$/, '<<HEREDOC')
    // A quoted argument that spans a newline is a SCRIPT BODY, not shell — `node -e "…"`,
    // `python3 -c '…'`. A program in program position never lives inside one.
    .replace(/(['"])(?:(?!\1)[\s\S])*\n(?:(?!\1)[\s\S])*\1/g, ' SCRIPT ');
}

/**
 * Did this command RUN a product repo's test suite, as opposed to merely mentioning one?
 *
 * `PRODUCT_RUNNERS` is written for `verificationSink` entries, which are already normalised runner
 * strings. Pointing it at a raw shell line matches `grep -rn pytest lib/` and
 * `sed -n '1,40p' vitest.config.js` — and it did: two pure-`.ai-shared` metaskills sessions were
 * lifted out of the self-work verdict by exactly that, which is the escape hatch firing on a
 * session that never ran a product test at all. So the runner must appear in PROGRAM position:
 * after any env assignments, `sudo`, a container exec wrapper, or a `bash -lc` wrapper are peeled
 * off the front of a segment.
 */
export function runsProductRunner(command) {
  for (const raw of stripHeredocs(String(command)).split(/&&|\|\||;|\|/)) {
    let seg = raw.trim()
      .replace(/^(?:sudo\s+)?/, '')
      .replace(/^(?:docker|podman)\s+(?:exec|run)\s+(?:-\S+\s+)*\S+\s+/i, '')
      .replace(/^(?:bash|sh|zsh)\s+-[a-z]*c\s+['"]/i, '')
      .replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '')
      .replace(/^(?:npx|poetry\s+run|uv\s+run|python3?(?:\.\d+)?\s+-m)\s+/i, '');
    if (!seg) continue;
    // The first two tokens are enough for `go test` / `manage.py test` and for a bare `pytest`.
    const program = seg.split(/\s+/).slice(0, 2).join(' ');
    if (PRODUCT_RUNNERS.test(program)) return true;
  }
  return false;
}

/** External systems a session reached, via the SAME table `integrationSurface` uses. */
function sessionSurfaces(session) {
  const out = new Set();
  for (const cmd of sessionCommands(session)) {
    // A shell line can chain several programs; classify each segment, not just the first. Heredoc
    // and inline-script bodies are stripped first for the same reason as in `runsProductRunner`:
    // this repo's own prose about `jira_tool` is not a call to it.
    for (const seg of stripHeredocs(cmd).split(/&&|\|\||;|\|/)) {
      const s = surfaceOf(seg.trim());
      if (s) out.add(s);
    }
  }
  return [...out].sort();
}

/**
 * Is this ONE session the harness working on itself?
 *
 * The session-grain restatement of `not-harness-selfwork`, reusing that gate's own regex, runner
 * allowlist and surface set rather than a second copy of them. Two differences, both forced by the
 * grain: there is no cluster to take a majority over, so the escape hatch is evaluated on the
 * session itself; and a session that wrote nothing is NOT self-work — no writes is the plumbing
 * case, which the row-level substance rule owns.
 */
export function sessionIsHarnessSelfWork(session) {
  const buckets = attributableBuckets(session).filter((b) => b !== 'no-writes');
  if (!buckets.length) return null;
  if (!buckets.every(inHarnessTree)) return null;

  const lifted = sessionSurfaces(session).some((s) => EXTERNAL_SURFACES.has(s))
    || sessionCommands(session).some(runsProductRunner);
  if (lifted) return null;

  return { buckets };
}

/**
 * Did the area's evidence reach anything the session actually DID?
 *
 * `classifyFeatureAreas` matches over the whole transcript, prose and read file contents included,
 * so an area can be "matched" entirely by text that scrolled past. This asks the narrower question:
 * does any of the area's matched keywords appear in a path the session WROTE or a command it RAN?
 *
 * ADVISORY. It is reported as a reason and contributes to the excluded verdict only alongside
 * another signal, because it has not been shown to discriminate on its own against a corpus this
 * size — the repo's own rule that a new check lands advisory first.
 */
export function areaIsProseOnly(session, matchedKeywords) {
  const acted = [
    ...sessionWriteBuckets(session),
    ...sessionCommands(session),
  ].join(' \n ').toLowerCase();
  if (!acted.trim()) return true;
  return !matchedKeywords.some((kw) => acted.includes(String(kw).toLowerCase().trim()));
}

/**
 * Sessions collapsed onto one observation when they are the same task captured twice.
 *
 * Keyed on the PROMPT plus the anchor repo plus the step count — never on the steps alone, because
 * two genuine runs of one procedure SHOULD look alike and collapsing those would destroy the exact
 * recurrence this detector measures. A session with no captured prompt is never collapsed: absence
 * of a prompt is not evidence of sameness. Live effect: `kiro-devtools` and `kiro-8f275…` share a
 * prompt and 14 steps each, and were counted as two.
 */
function collapseDuplicates(sessions) {
  const seen = new Map();
  const kept = [];
  const collapsed = [];
  for (const s of sessions) {
    const prompt = String(s?.prompt || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (!prompt) { kept.push(s); continue; }
    const key = `${prompt}::${s?.repoName || ''}::${(s?.steps || []).length}`;
    const first = seen.get(key);
    if (first) { collapsed.push({ keptId: first, droppedId: s.sessionId }); continue; }
    seen.set(key, s.sessionId);
    kept.push(s);
  }
  return { kept, collapsed };
}

// ─────────────────────────────────────────────────────────────────────────────
// which skills CLAIM an area — a proxy, labelled as one
// ─────────────────────────────────────────────────────────────────────────────

function keywordHit(text, keyword) {
  if (/^[a-z0-9]+$/.test(keyword)) {
    return new RegExp(`(?:^|[^a-z0-9])${keyword}(?:s|es|ing|ed)?(?![a-z0-9])`, 'i').test(text);
  }
  return text.includes(keyword);
}

/** Every area's keyword list, sub-area keywords folded into the `area/sub` compound key. */
function areaKeywordIndex(tax = loadSessionTaxonomy()) {
  const index = new Map();
  for (const [area, data] of Object.entries(tax.featureAreas || {})) {
    index.set(area, data.keywords || []);
    for (const [sub, kws] of Object.entries(data.subAreas || {})) {
      index.set(`${area}/${sub}`, [...(data.keywords || []), ...(kws || [])]);
    }
  }
  return index;
}

/**
 * Which LIVE skills claim each area, by running the taxonomy's own keyword matcher over each
 * skill's text.
 *
 * A PROXY, and the word is on every row that carries it. It answers "does the library already say
 * it covers this subject", which is the question that separates a missing skill from a skill nobody
 * loaded — but it is a vocabulary overlap, not a judgement that the skill would actually have
 * helped. The alternative, an embedding threshold, would put an uncalibrated number in a widget
 * whose whole problem was uncalibrated numbers.
 */
export function skillsClaimingAreas(skillsDir = SKILLS_DIR) {
  const index = areaKeywordIndex();
  const byArea = new Map();
  if (!existsSync(skillsDir)) return byArea;

  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const md = join(skillsDir, entry.name, 'SKILL.md');
    if (!existsSync(md)) continue;
    let text;
    try { text = readFileSync(md, 'utf8').toLowerCase(); } catch { continue; }
    // The name itself is evidence: `orchestrate-local-stack` says what it covers before a word of prose.
    text = `${entry.name.replace(/-/g, ' ')}\n${text}`;
    for (const [area, keywords] of index) {
      const matched = keywords.filter((kw) => keywordHit(text, kw));
      if (matched.length < SKILL_CLAIM_MIN_HITS) continue;
      if (!byArea.has(area)) byArea.set(area, []);
      byArea.get(area).push({ name: entry.name, matched: matched.slice(0, 6), hits: matched.length });
    }
  }
  for (const list of byArea.values()) list.sort((a, b) => b.hits - a.hits);
  return byArea;
}

// ─────────────────────────────────────────────────────────────────────────────
// the detector
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-harness rate at which a captured session shows ANY skill call.
 *
 * Computed from the live corpus each run rather than hardcoded, so it self-corrects as harnesses
 * and their skill plumbing change. It exists because "no skill was used" is only evidence of an
 * unserved task if that harness would have SHOWN one: Claude autoloads from a description, Kiro
 * needs an injected block plus an explicit fetch. Measured here: claude 7/14, kiro 1/11. A row
 * built only on kiro sessions is therefore weak evidence by construction — the same shape as the
 * `*-noskill-*` eval-worktree bug this pipeline already had to fix once.
 */
export function harnessObservationRates(sessions) {
  const bySource = new Map();
  for (const s of sessions) {
    const key = s?.source || 'unknown';
    const row = bySource.get(key) || { source: key, sessions: 0, withSkill: 0 };
    row.sessions += 1;
    if (skillsUsedInSession(s).size > 0) row.withSkill += 1;
    bySource.set(key, row);
  }
  let sessionsAll = 0;
  let withSkillAll = 0;
  for (const row of bySource.values()) {
    row.rate = row.sessions ? row.withSkill / row.sessions : 0;
    sessionsAll += row.sessions;
    withSkillAll += row.withSkill;
  }
  const corpusRate = sessionsAll ? withSkillAll / sessionsAll : 0;
  // Half the corpus rate: a harness that shows a skill call at less than half everyone else's rate
  // is not reliably reporting them. Reported as a number on the row, never as a bare boolean.
  for (const row of bySource.values()) row.underReporting = row.sessions >= 3 && row.rate < corpusRate / 2;
  return { corpusRate, bySource };
}

/**
 * Recurring hand-done work, grouped by (feature area × anchor repo), each row carrying a verdict.
 *
 * Returns `{ rows, corpus }`. Rows below the occurrence threshold are not returned at all — the
 * same bar the old detector used. Rows that reach it are ALWAYS returned, verdict and reasons
 * attached, including the excluded ones.
 */
export function detectUnservedWork(sessions, { skillsDir = SKILLS_DIR } = {}) {
  const cutoff = windowCutoffIso(WINDOW_DAYS);
  // Eval worktrees run their control arm with NO skills installed, so every `noskill` trial is a
  // gap by construction. Measured before this filter existed: 8 of 16 rows sat on `*-noskill-*`.
  const { real, excluded: evalRuns } = partitionRealSessions(sessions);
  const inWindow = real.filter((s) => sessionTimeIso(s) >= cutoff);
  const { kept, collapsed } = collapseDuplicates(inWindow);
  const unserved = kept.filter((s) => skillsUsedInSession(s).size === 0);

  const rates = harnessObservationRates(inWindow);
  const claims = skillsClaimingAreas(skillsDir);

  const groups = new Map();
  for (const session of unserved) {
    const c = classifySession(session);
    c.featureAreas.forEach((fa, rank) => {
      const area = fa.subArea ? `${fa.area}/${fa.subArea}` : fa.area;
      const key = `${area}::${c.repos.anchor}`;
      const g = groups.get(key) || {
        area, anchorRepo: c.repos.anchor,
        members: [], incidentalSessionIds: [], workTypes: {},
      };
      const primary = rank < PRIMARY_AREA_MAX_RANK && (fa.hits ?? 0) >= PRIMARY_AREA_MIN_HITS;
      if (primary) {
        g.members.push({ session, matched: fa.matched || [] });
        g.workTypes[c.workType.type] = (g.workTypes[c.workType.type] || 0) + 1;
      } else {
        // Kept, not discarded: "this area also came up weakly in three other sessions" is real
        // context, and dropping it would hide what the bar removed.
        g.incidentalSessionIds.push(session.sessionId);
      }
      groups.set(key, g);
    });
  }

  const rows = [];
  for (const g of groups.values()) {
    if (g.members.length < MIN_OCCURRENCES) continue;

    const sessionIds = g.members.map((m) => m.session.sessionId);
    const days = new Set(g.members.map((m) => sessionTimeIso(m.session).slice(0, 10)).filter(Boolean));
    const sources = {};
    for (const m of g.members) {
      const src = m.session.source || 'unknown';
      sources[src] = (sources[src] || 0) + 1;
    }

    // Members whose work landed SOMEWHERE — agent scratch and no-writes do not attribute.
    const attributable = g.members.filter((m) => attributableBuckets(m.session).length > 0);
    const selfWork = attributable.filter((m) => sessionIsHarnessSelfWork(m.session));
    const proseOnly = g.members.filter((m) => areaIsProseOnly(m.session, m.matched));
    const underReporting = Object.keys(sources)
      .every((src) => rates.bySource.get(src)?.underReporting);

    const reasons = [];
    // A strict majority, matching how `not-harness-selfwork` counts its own lift: one member cannot
    // speak for the row in either direction.
    const majority = Math.floor(g.members.length / 2) + 1;
    // Taken over ATTRIBUTABLE members, not all of them. A row of four where two wrote only a plan
    // file can never reach a majority of four, so the two that DID write into this repo's tooling
    // tree could not carry the verdict — the row escaped on the silence of its weakest members.
    const selfWorkMajority = attributable.length
      ? selfWork.length >= Math.floor(attributable.length / 2) + 1 : false;
    if (g.members.length - attributable.length >= majority) {
      reasons.push({
        code: 'no-attributable-writes',
        detail: `${g.members.length - attributable.length} of ${g.members.length} session(s) wrote nothing `
          + 'outside agent scratch space (a plan file, /tmp). There is no repo to credit the work to and no '
          + 'change to learn a procedure from. The auto-draft repo allowlist refuses these for the same reason.',
      });
    }
    if (selfWorkMajority) {
      reasons.push({
        code: 'harness-self-work',
        detail: `${selfWork.length} of ${attributable.length} session(s) that wrote anything wrote only into this repo's own `
          + `tooling (${[...new Set(selfWork.flatMap((m) => sessionIsHarnessSelfWork(m.session).buckets))].join(', ')}) `
          + 'and checked their work with this repo\'s own test runners. A skill made from them would describe '
          + 'the build loop every session in this repo already follows.',
      });
    }
    if (underReporting) {
      const detail = Object.keys(sources).map((src) => {
        const r = rates.bySource.get(src);
        return `${src} ${r?.withSkill ?? 0}/${r?.sessions ?? 0}`;
      }).join(', ');
      reasons.push({
        code: 'harness-observation-confound',
        detail: `every session here came from an agent tool that rarely records skill use at all `
          + `(${detail}, against ${Math.round(rates.corpusRate * 100)}% across all sessions). So "no skill used" `
          + 'proves nothing here, because the tool would not have shown one anyway.',
      });
    }
    if (proseOnly.length >= majority) {
      reasons.push({
        code: 'area-matched-in-prose-only',
        advisory: true,
        detail: `in ${proseOnly.length} of ${g.members.length} session(s) none of this area's keywords `
          + 'appear in a file that was written or a command that was run. The area was matched only in text '
          + 'that scrolled past. Advisory: shown here, but not yet strong enough to exclude the row on its own.',
      });
    }

    const coveringSkills = (claims.get(g.area) || []).slice(0, 4);

    const blocking = reasons.filter((r) => !r.advisory);
    const verdict = blocking.length ? 'excluded'
      : coveringSkills.length ? 'not-routed'
        : 'unserved';

    rows.push({
      id: stableId(`unserved::${g.area}::${g.anchorRepo}`),
      area: g.area,
      anchorRepo: g.anchorRepo,
      verdict,
      reasons,
      // Three separate numbers, never merged into one. Sessions and days are what the rest of the
      // pipeline reports support as; slots is how many rows this evidence also feeds.
      sessions: g.members.length,
      attributableSessions: attributable.length,
      days: days.size,
      sessionIds,
      incidental: g.incidentalSessionIds.length,
      incidentalSessionIds: g.incidentalSessionIds,
      workTypes: g.workTypes,
      sources,
      // Marked a proxy on the record itself so no consumer can render it as a measurement.
      coveringSkills,
      coverageIsProxy: true,
    });
  }

  // Which sessions feed more than one row. `networking::web-app` and `messaging::web-app`
  // were the SAME two sessions printed as two findings, and nothing said so.
  const rowsBySession = new Map();
  for (const r of rows) for (const id of r.sessionIds) {
    if (!rowsBySession.has(id)) rowsBySession.set(id, []);
    rowsBySession.get(id).push(r.area);
  }
  for (const r of rows) {
    r.sharedEvidence = r.sessionIds
      .filter((id) => rowsBySession.get(id).length > 1)
      .map((id) => ({ sessionId: id, alsoIn: rowsBySession.get(id).filter((a) => a !== r.area) }));
  }

  const order = { unserved: 0, 'not-routed': 1, excluded: 2 };
  rows.sort((a, b) => order[a.verdict] - order[b.verdict] || b.sessions - a.sessions);

  return {
    rows,
    corpus: {
      capturedSessions: sessions.length,
      evalRunsExcluded: evalRuns.length,
      realSessions: real.length,
      inWindow: inWindow.length,
      duplicatesCollapsed: collapsed,
      consideredSessions: unserved.length,
      windowDays: WINDOW_DAYS,
      minOccurrences: MIN_OCCURRENCES,
      harnessObservation: {
        corpusRate: rates.corpusRate,
        bySource: [...rates.bySource.values()].sort((a, b) => b.sessions - a.sessions),
      },
    },
  };
}
