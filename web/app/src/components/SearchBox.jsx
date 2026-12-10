import { useState } from 'react';

/**
 * SearchBox — the one search input. It takes the page's search SCHEMA so the "?" help lists exactly
 * the fields that page's matcher reads, and it shows the parser's warnings under the box (an
 * unknown field, a number field given text) instead of silently matching nothing.
 *
 * Controlled: the page owns `value` and does the filtering with search.js, because several pages
 * keep the query in the URL.
 */
export function SearchBox({ value, onChange, schema, placeholder = 'Search…', warnings = [], className = '' }) {
  const [help, setHelp] = useState(false);
  const fields = Object.entries(schema?.fields ?? {});
  return (
    <div className={`relative min-w-[220px] flex-1 ${className}`}>
      <div className="flex items-center gap-1.5">
        <input className="field flex-1" value={value} placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') { if (help) setHelp(false); else if (value) onChange(''); } }} />
        {value ? <button className="btn !px-3" onClick={() => onChange('')} aria-label="Clear search">✕</button> : null}
        {fields.length ? (
          <button className={`btn !px-3 ${help ? 'border-accent text-accent' : ''}`} onClick={() => setHelp(!help)}
            aria-expanded={help} aria-label="Search syntax" title="Search syntax">?</button>
        ) : null}
      </div>
      {warnings.length ? <div className="mt-1 text-[11px] text-warn">{warnings.join(' · ')}</div> : null}
      {help && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setHelp(false)} aria-hidden="true" />
          <div className="absolute right-0 z-50 mt-2 w-[min(34rem,calc(100vw-2rem))] rounded-xl2 border border-hair-strong bg-panel-solid p-4 text-xs shadow-glass">
            <div className="eyebrow mb-2">Search syntax</div>
            <ul className="space-y-1 text-muted">
              <li><code className="text-ink">word</code> or <code className="text-ink">"a phrase"</code> searches {schema.text.join(', ')}</li>
              <li><code className="text-ink">field:value</code> searches one field. <code className="text-ink">field:a,b</code> matches either value. <code className="text-ink">field:none</code> and <code className="text-ink">field:any</code> match empty or filled fields.</li>
              <li>Put <code className="text-ink">-</code> in front to exclude: <code className="text-ink">-word</code>, <code className="text-ink">-field:value</code></li>
              <li>Number fields take <code className="text-ink">&gt;70</code>, <code className="text-ink">&lt;=3</code> or <code className="text-ink">10..20</code>. Results match every term you type.</li>
            </ul>
            <div className="eyebrow mb-1.5 mt-3">Fields</div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              {fields.map(([key, def]) => (
                <div key={key} className="contents">
                  <dt><code className="text-ink">{key}:</code>{def.aliases?.length ? <span className="text-muted"> ({def.aliases.join(', ')})</span> : null}</dt>
                  <dd className="text-muted">{def.help}</dd>
                </div>
              ))}
            </dl>
            {schema.examples?.length ? (
              <>
                <div className="eyebrow mb-1.5 mt-3">Try</div>
                <div className="flex flex-wrap gap-1.5">
                  {schema.examples.map((ex) => (
                    <button key={ex} className="pill bg-hair font-mono text-ink hover:bg-accent-soft hover:text-accent"
                      onClick={() => { onChange(ex); setHelp(false); }}>{ex}</button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
