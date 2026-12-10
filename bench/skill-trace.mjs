/**
 * skill-trace.mjs — show the commands a skill actually drove, by motif window, newest+cleanest first.
 *
 *   node bench/skill-trace.mjs <skill> [--stub] [--all]
 *
 * Use it to author a trajectory contract from a REAL run instead of by hand: the top CLEAN candidate
 * is a single-purpose window whose commands are safely attributable. `--stub` prints a ready-to-edit
 * `## case: happy` block. Read-only; no agent, no model.
 */

import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { skillTrajectories, draftContractStub } from '../lib/skill-trace.mjs';

async function main() {
  const [skill, ...rest] = process.argv.slice(2);
  if (!skill) { console.error('usage: skill-trace.mjs <skill> [--stub] [--all]'); process.exit(2); }
  const sessions = await loadFinalizedSessions();
  const cands = skillTrajectories(sessions, skill);
  if (!cands.length) {
    console.log(`no observable fire of "${skill}" in any real session (a Skill call or "openskills read ${skill}").`);
    console.log('note: an auto-loaded skill leaves no fire step, so it cannot be attributed here.');
    return;
  }

  const show = rest.includes('--all') ? cands : cands.slice(0, 5);
  console.log(`${skill}: ${cands.length} attributed window(s), ${cands.filter((c) => c.clean).length} clean\n`);
  for (const c of show) {
    const flag = c.clean ? 'CLEAN'
      : c.windowIndex == null ? `unwindowed${c.otherSkills.length ? ` (+${c.otherSkills.length} other)` : ', single-skill'}`
        : c.oversized ? 'oversized'
          : `mixed (+${c.otherSkills.length} other skill(s))`;
    console.log(`[${flag}]  ${c.commandCount} cmds  session ${c.sessionId} window ${c.windowIndex ?? '-'}  ${c.finalizedAt || ''}`);
    if (c.otherSkills.length) console.log(`  also fired: ${c.otherSkills.join(', ')}`);
    for (const l of c.trace.slice(0, rest.includes('--all') ? undefined : 14)) console.log(`  ${l}`);
    if (!rest.includes('--all') && c.trace.length > 14) console.log(`  … ${c.trace.length - 14} more (use --all)`);
    console.log('');
  }

  if (rest.includes('--stub')) {
    const draft = draftContractStub(sessions, skill);
    if (draft) {
      console.log(`\n--- draft contract case (from ${draft.clean ? 'a CLEAN' : 'the best available'} window) ---`);
      console.log(draft.stub);
      if (!draft.clean) console.log('\n# WARNING: no clean single-skill window — review the trace before trusting it.');
    }
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
