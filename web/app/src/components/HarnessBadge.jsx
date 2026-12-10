/**
 * HarnessBadge — the product mark plus name of the engine that produced a result.
 *
 * Small on purpose: it rides inside table cells, gate headers and pills, next to numbers that must
 * stay readable. `compact` drops the label to just the mark for the tightest cells; the label is
 * always in the hover title so the mark alone is never the only identification.
 */
import { harnessMeta, HARNESS_RULE } from '../harness.js';

export function HarnessLogo({ id, size = 14, className = '' }) {
  const m = harnessMeta(id);
  if (!m.logo) {
    return (
      <span aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center rounded-sm border border-dashed border-hair-strong text-[9px] leading-none text-muted ${className}`}
        style={{ width: size, height: size }}>?</span>
    );
  }
  return <img src={m.logo} alt="" width={size} height={size} className={`inline-block shrink-0 rounded-sm ${className}`} style={{ width: size, height: size }} />;
}

export function HarnessBadge({ id, compact = false, size = 14, className = '', title }) {
  const m = harnessMeta(id);
  const tip = title ?? `${m.label}${m.bills ? ` · bills in ${m.bills}` : ''}\n${m.how}\n\n${HARNESS_RULE}`;
  return (
    <span title={tip} data-harness={m.id}
      className={`inline-flex items-center gap-1 rounded-pill border px-1.5 py-0.5 align-middle text-[10px] leading-none ${m.unknown ? 'border-dashed border-hair-strong text-muted' : 'border-hair bg-panel-solid text-ink'} ${className}`}>
      <HarnessLogo id={id} size={size} />
      {!compact && <span className="whitespace-nowrap">{m.label}</span>}
    </span>
  );
}

/** Several harnesses side by side — a skill row that has been measured by more than one engine. */
export function HarnessList({ ids, compact = false, size = 14 }) {
  if (!ids?.length) return <span className="text-muted">—</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {ids.map((id) => <HarnessBadge key={id} id={id} compact={compact} size={size} />)}
    </span>
  );
}
