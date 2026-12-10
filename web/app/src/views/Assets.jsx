import { NavLink } from 'react-router-dom';

/**
 * Assets — the three kinds of thing this harness authors and distributes, side by side.
 *
 * Skills were the only kind until mods (Claude Code plugins of function hooks) and Kiro workflow
 * recipes joined them. Each keeps its own view; this is only the shared header and the switch
 * between them, so a Skills deep link still renders exactly the Skills page it always did.
 */
const SECTIONS = [
  { to: '/assets/skills', label: 'Skills', hint: 'Instructions an agent loads when a task needs them. Works in every harness.' },
  { to: '/assets/mods', label: 'Mods', hint: 'Claude Code plugins that add hooks, panes, commands and tools.' },
  { to: '/assets/workflows', label: 'Workflows', hint: 'Kiro recipes that chain agent steps into one workflow.' },
  { to: '/assets/mcps', label: 'MCPs', hint: 'Tool servers your harnesses can connect to.' },
];

export default function AssetsLayout({ children }) {
  return (
    <div className="space-y-6">
      <nav aria-label="Asset kinds"
        className="no-scrollbar inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-pill border border-hair bg-panel p-1">
        {SECTIONS.map((s) => (
          <NavLink key={s.to} to={s.to} title={s.hint}
            className={({ isActive }) =>
              `shrink-0 whitespace-nowrap rounded-pill px-4 py-1.5 text-sm transition-all duration-300 ease-spring ${
                isActive ? 'bg-accent-soft text-accent font-medium' : 'text-muted hover:text-ink'}`}>
            {s.label}
          </NavLink>
        ))}
      </nav>
      {children}
    </div>
  );
}
