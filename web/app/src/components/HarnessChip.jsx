/**
 * HarnessChip — one install target as a chip: the harness mark and a short name.
 *
 * Used wherever the app says WHERE something is installed (the skills list, the install summary on
 * a detail page), so a reader scans marks instead of reading a comma list. An outdated copy is the
 * warn tone; the title says which.
 */
import { installHarnessMeta } from '../harness.js';

const TONES = {
  ok: 'border-hair bg-ok-soft text-ink',
  warn: 'border-hair bg-warn-soft text-warn',
  muted: 'border-hair bg-hair text-muted',
};

export function HarnessLogoBadge({ harness, size = 14 }) {
  const m = installHarnessMeta(harness);
  if (!m.logo) {
    return <span aria-hidden="true" className="inline-block shrink-0 rounded-sm border border-hair-strong" style={{ width: size, height: size }} />;
  }
  return <img src={m.logo} alt="" width={size} height={size} className="inline-block shrink-0 rounded-sm" style={{ width: size, height: size }} />;
}

/** `harness` picks the mark; `label` overrides the text (a workflow target is a repo, not a harness). */
export function HarnessChip({ harness, label, tone = 'ok', title, size = 14 }) {
  const m = installHarnessMeta(harness);
  return (
    <span title={title ?? m.label}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-pill border px-2 py-0.5 text-[11px] leading-none ${TONES[tone] || TONES.ok}`}>
      <HarnessLogoBadge harness={harness} size={size} />
      <span>{label ?? m.short}</span>
    </span>
  );
}

/** A repo install: the repo's name and the mark of every harness that repo has the skill for. */
export function RepoChip({ repo, harnesses = [], pending = false, title }) {
  const names = harnesses.map((h) => installHarnessMeta(h).label).join(', ');
  return (
    <span title={title ?? `${repo}: ${names}${pending ? ' (update pending)' : ''}`}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-pill border px-2 py-0.5 text-[11px] leading-none ${pending ? TONES.warn : 'border-hair bg-accent-soft text-ink'}`}>
      <span className="font-mono">{repo}</span>
      <span className="inline-flex items-center gap-0.5">{harnesses.map((h) => <HarnessLogoBadge key={h} harness={h} size={12} />)}</span>
    </span>
  );
}
