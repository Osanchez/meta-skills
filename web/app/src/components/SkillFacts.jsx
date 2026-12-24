import { useApi } from '../useApi.js';
import { api } from '../api.js';
import { Pill, SectionTitle } from './ui.jsx';

/**
 * Small facts about a skill that more than one page shows: what it needs before it works, whose work
 * it builds on, a name that is in two domains, and whether an agent has tried it.
 *
 * The declarations are parsed on the server (tooling/skill-requires.mjs), which also words the lines.
 */

/** Which needs deserve a pill in a list: [label, names], most important first. */
export function needsPills(requires) {
  if (!requires?.declared) return [];
  const names = (items) => items.map((i) => i.name).join(', ');
  const optional = (items) => items.every((i) => i.optional);
  const paid = (requires.services ?? []).filter((s) => s.paid);
  const { env = [], mcp = [] } = requires;
  return [
    env.length ? [optional(env) ? 'optional key' : 'needs key', names(env)] : null,
    paid.length ? [optional(paid) ? 'optional paid service' : 'paid service', names(paid)] : null,
    mcp.length ? [optional(mcp) ? 'optional MCP' : 'MCP', names(mcp)] : null,
  ].filter(Boolean);
}

export function NeedsPills({ requires }) {
  const title = (requires?.text ?? []).join('\n');
  const pills = needsPills(requires);
  if (!requires?.declared) return <span className="text-xs text-muted" title="The skill does not say what it needs. That is not the same as needing nothing.">none declared</span>;
  if (requires.errors?.length) return <Pill tone="warn" title={requires.errors.join('\n')}>can&apos;t be read</Pill>;
  if (!pills.length) return <span className="text-xs text-muted" title={title}>{requires.tools?.length ? 'commands only' : 'no key'}</span>;
  return <span className="flex flex-wrap gap-1">{pills.map(([label, names]) => <Pill key={label} title={names}>{label}</Pill>)}</span>;
}

/** What the skill says it needs. `notes` are warnings about the declaration itself. */
export function Needs({ requires, notes = [], className = '' }) {
  if (!requires) return null;
  return (
    <div className={`well p-3 ${className}`} data-testid="needs">
      <SectionTitle info="Keys, services, MCP servers and commands, as the skill declares them. The hub does not check whether you have them.">Needs</SectionTitle>
      <ul className="mt-1.5 space-y-0.5 break-words text-sm text-ink">
        {requires.text.map((line) => <li key={line}>{line}</li>)}
      </ul>
      {!requires.declared ? <p className="mt-1 text-xs text-muted">The skill does not say what it needs. It may still need something.</p> : null}
      {[...(requires.errors ?? []), ...notes].map((e) => <p key={e} className="mt-1 break-words text-xs text-warn">{e}</p>)}
    </div>
  );
}

const DRAFT_LABELS = [['requires-env', 'Environment variable'], ['requires-services', 'Service'], ['requires-mcp', 'MCP server'], ['requires-tools', 'Command']];

/**
 * The same facts for a draft, which has no route that parses them: the declared lines of its SKILL.md.
 * Whether they are valid is the `requires` check's answer, so its errors are passed in and nothing is
 * listed when there are any.
 */
export function draftRequires(content, errors = []) {
  const front = String(content ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const text = DRAFT_LABELS.flatMap(([key, label]) => {
    const value = front.match(new RegExp(`^  ${key}: *"([^"\\\\]*)" *$`, 'm'))?.[1];
    return (value ?? '').split(';').map((item) => item.trim()).filter(Boolean).map((item) => {
      const [, name, flags] = item.match(/^([^()]*?)\s*(?:\(([^()]*)\))?$/) ?? [null, item, null];
      const said = (flags ?? '').split(',').map((f) => f.trim());
      const shown = ['paid', 'optional'].filter((f) => said.includes(f));
      return `${label}: ${name}${shown.length ? ` (${shown.join(', ')})` : ''}`;
    });
  });
  if (errors.length) return { declared: true, errors, text: ['Some declarations could not be read'] };
  return { declared: text.length > 0, errors: [], text: text.length ? text : ['None declared'] };
}

/** `version` changes whenever the draft was read again, so an edit to SKILL.md shows here too. */
export function DraftNeeds({ id, version, check }) {
  const { data, error } = useApi(() => api.candidateFile(id, 'SKILL.md'), [id, version]);
  if (error) return <p className="text-xs text-muted">What this draft needs could not be read: {error.message}</p>;
  if (!data) return null;
  return <Needs requires={draftRequires(data.content, check?.errors)} notes={checkWarnings(check)} />;
}

/** A gate row's warnings as sentences. They never block. */
export function checkWarnings(row) {
  return (row?.warnings ?? []).map((w) => (typeof w === 'string' ? w : `${w.label}: ${w.why}`));
}

/** "Lauren Tan, pstack, MIT", linked to the original. */
export function Credits({ credits }) {
  return credits.map((c, i) => (
    <span key={`${c.url}-${c.project}`}>
      {i ? '; ' : null}
      <a className="text-accent hover:underline" href={c.url} target="_blank" rel="noreferrer">{c.author}, {c.project}, {c.licence}</a>
    </span>
  ));
}

export function ClashBadge({ clash }) {
  if (!clash?.length) return null;
  return <Pill tone="bad" title={clashText(clash)}>name clash</Pill>;
}

export const clashText = (clash) => `This name is in more than one domain: ${clash.join(' and ')}. Rename or remove one of them. Until then the skill can't be installed or changed from here.`;

export function NotAgentTestedBadge({ show }) {
  if (!show) return null;
  return <Pill tone="warn" title="It was approved without an agent test, so nothing shows yet whether it helps. This goes away once an agent run has measured it.">Not agent-tested</Pill>;
}
