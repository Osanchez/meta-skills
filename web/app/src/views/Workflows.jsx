import { createContext, Fragment, useContext, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { useUrlState } from '../hooks/useUrlState.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote, Stat } from '../components/ui.jsx';
import { CodeBlock } from '../components/Code.jsx';
import { InstallSummary } from '../components/InstallDialog.jsx';
import { DataTable } from '../components/DataTable.jsx';

/**
 * Workflows — Kiro workflow recipes from `.ai-shared/workflows/`, drawn as the graph Kiro runs.
 *
 * A recipe is a tree: steps run in order, a sequence groups them, a repeat loops them, a parallel
 * runs branches side by side, a watch waits on something outside. The graph is drawn from the
 * parsed recipe the server returns; structural errors are listed above it, never instead of it,
 * so a recipe with one bad node still shows the rest.
 */

const REF = /(\{\{\s*[^}]+?\s*\}\})/g;
const refProducer = (ref) => {
  const m = ref.replace(/[{}\s]/g, '').match(/^(?:steps\.)?([^.]+)\.output$/);
  return m && m[1] !== 'previous' ? m[1] : null;
};

/** Hovering a reference lights up the node that produces it. */
const FocusCtx = createContext({ focus: null, setFocus: () => {} });

function RefText({ text, clamp }) {
  const { setFocus } = useContext(FocusCtx);
  const parts = String(text ?? '').split(REF);
  return (
    <span className={`whitespace-pre-wrap break-words ${clamp ? 'line-clamp-3' : ''}`}>
      {parts.map((p, i) => (p.startsWith('{{') && p.endsWith('}}')
        ? (
          <span key={i}
            onMouseEnter={() => setFocus(refProducer(p))} onMouseLeave={() => setFocus(null)}
            className="mx-0.5 rounded-md bg-accent-soft px-1 py-px font-mono text-[11px] text-accent">
            {p.replace(/\s+/g, '')}
          </span>
        )
        : <Fragment key={i}>{p}</Fragment>))}
    </span>
  );
}

function useFocusRing(id) {
  const { focus } = useContext(FocusCtx);
  return focus && id === focus ? 'ring-2 ring-accent ring-offset-2 ring-offset-[var(--bg)]' : '';
}

function Connector() {
  return (
    <div className="flex justify-center py-1" aria-hidden="true">
      <div className="flex flex-col items-center">
        <span className="h-4 w-px bg-hair-strong" />
        <span className="h-1.5 w-1.5 rotate-45 border-b border-r border-hair-strong -mt-1" />
      </div>
    </div>
  );
}

function StepNode({ node, defaultModel }) {
  const [open, setOpen] = useState(false);
  const ring = useFocusRing(node.id);
  const model = node.modelId || null;
  return (
    <div className={`relative overflow-hidden rounded-xl2 border border-hair bg-panel p-4 shadow-sm transition-all duration-300 ease-spring hover:border-hair-strong ${ring}`}>
      <span className="absolute inset-y-0 left-0 w-1 bg-accent/70" aria-hidden="true" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="eyebrow">step</span>
          <span className="truncate font-mono text-sm font-semibold text-ink">{node.id || '(no id)'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Pill tone="accent" title="The Kiro agent that runs this step">{node.agent || 'no agent'}</Pill>
          <Pill tone={model ? 'muted' : 'outline'} title={model ? 'Model set on this step' : `Inherits ${defaultModel || 'the parent session model'}`}>
            {model || `inherits${defaultModel ? ` ${defaultModel}` : ''}`}
          </Pill>
          {node.effortLevel ? <Pill tone="outline">effort {node.effortLevel}</Pill> : null}
          {node.completion ? <Pill tone="warn" title="Waits for a person to finish this step">interactive</Pill> : null}
          {node.captureOutput === false ? <Pill tone="outline" title="Later steps can't refer to this step's output">no capture</Pill> : null}
        </div>
      </div>
      {node.prompt ? (
        <div className="mt-3 text-[13px] leading-relaxed text-ink/90">
          <RefText text={node.prompt} clamp={!open} />
          {String(node.prompt).split('\n').length > 3 || String(node.prompt).length > 240 ? (
            <button className="mt-1 text-[11px] text-accent hover:underline" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show full prompt'}</button>
          ) : null}
        </div>
      ) : null}
      {node.artifacts ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          <span className="eyebrow">artifacts</span>
          {(Array.isArray(node.artifacts) ? node.artifacts : Object.keys(node.artifacts)).map((a) => (
            <code key={typeof a === 'string' ? a : JSON.stringify(a)} className="rounded-md bg-hair px-1.5 py-0.5 font-mono">{typeof a === 'string' ? a : a.name || JSON.stringify(a)}</code>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function WatchNode({ node }) {
  const ring = useFocusRing(node.id);
  const cfg = node.config || {};
  const what = node.handler === 'github-pr' ? (cfg.prRef || cfg.url) : cfg.command;
  return (
    <div className={`rounded-xl2 border border-dashed border-warn/60 bg-warn-soft/40 p-4 ${ring}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-warn" aria-hidden="true">◉</span>
          <span className="eyebrow !text-warn">watch</span>
          <span className="font-mono text-sm font-semibold text-ink">{node.id}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Pill tone="warn">{node.handler || 'no handler'}</Pill>
          {cfg.pollIntervalSec ? <Pill tone="outline">every {cfg.pollIntervalSec}s</Pill> : null}
          {node.idleTimeoutSec ? <Pill tone="outline">idle timeout {node.idleTimeoutSec}s</Pill> : null}
        </div>
      </div>
      {what ? <div className="mt-2 truncate font-mono text-[12px] text-ink/80" title={String(what)}><RefText text={String(what)} /></div> : null}
    </div>
  );
}

function Frame({ kind, id, badges, footer, tone = 'hair', children }) {
  const ring = useFocusRing(id);
  const border = tone === 'accent' ? 'border-accent/40' : 'border-hair-strong';
  return (
    <div className={`rounded-xl2 border ${border} border-dashed bg-hair/10 p-3 pt-2 ${ring}`}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2">
          <span className="eyebrow">{kind}</span>
          <span className="font-mono text-xs text-muted">{id}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">{badges}</div>
      </div>
      {children}
      {footer ? <div className="mt-2 px-1 text-[11px] text-muted">{footer}</div> : null}
    </div>
  );
}

function stopText(node) {
  if (node.stopWhen) return <>stops when <RefText text={node.stopWhen} /></>;
  const sc = node.stopCondition;
  if (!sc) return `no stop condition, so it runs all ${node.maxIterations ?? '?'} times`;
  if (sc.containsText) return <>stops when the latest output contains <code className="font-mono text-ink">{sc.containsText}</code></>;
  if (sc.completionSignal) return <>stops when it sees the signal <code className="font-mono text-ink">{sc.completionSignal}</code></>;
  if (sc.fileCheck) return <>stops when <code className="font-mono text-ink">{sc.fileCheck.path}</code> {sc.fileCheck.jsonPath ? <code className="font-mono">{sc.fileCheck.jsonPath}</code> : null} = <code className="font-mono text-ink">{JSON.stringify(sc.fileCheck.value)}</code></>;
  return <code className="font-mono">{JSON.stringify(sc)}</code>;
}

function branchLists(branches) {
  if (!Array.isArray(branches)) return [];
  return branches.map((b) => (Array.isArray(b) ? b : b && Array.isArray(b.steps) && !b.type ? b.steps : [b]));
}

function NodeView({ node, defaultModel }) {
  if (!node || typeof node !== 'object') return <div className="rounded-lg bg-bad-soft p-3 text-sm text-bad">Not a node: {JSON.stringify(node)}</div>;
  switch (node.type) {
    case 'step': return <StepNode node={node} defaultModel={defaultModel} />;
    case 'watch': return <WatchNode node={node} />;
    case 'sequence':
      return <Frame kind="sequence" id={node.id}><NodeList nodes={node.steps} defaultModel={defaultModel} /></Frame>;
    case 'repeat':
      return (
        <Frame kind="repeat" id={node.id} tone="accent"
          badges={<>
            <Pill tone="accent">↻ up to {node.maxIterations ?? '?'}×</Pill>
            <Pill tone="outline" title="What happens when it hits the limit">on max: {node.onMaxIterations || '?'}</Pill>
          </>}
          footer={stopText(node)}>
          <NodeList nodes={node.steps} defaultModel={defaultModel} />
        </Frame>
      );
    case 'parallel': {
      const lanes = branchLists(node.branches);
      return (
        <Frame kind="parallel" id={node.id}
          badges={<>
            <Pill tone="muted">{lanes.length} branch{lanes.length === 1 ? '' : 'es'}</Pill>
            <Pill tone="outline" title="When this parallel block counts as finished">join: {node.joinPolicy || '?'}</Pill>
          </>}>
          {/* Lanes wrap onto a second row instead of scrolling: a hidden horizontal scroll hid
              every branch past the third with nothing on screen to say it was there. */}
          <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${lanes.length === 4 ? 2 : Math.min(Math.max(1, lanes.length), 3)}, minmax(0, 1fr))` }}>
            {lanes.map((lane, i) => (
              <div key={i} className="min-w-0 rounded-xl border border-hair bg-bg/40 p-2">
                <div className="eyebrow mb-1 px-1">branch {i + 1}</div>
                <NodeList nodes={lane} defaultModel={defaultModel} />
              </div>
            ))}
          </div>
        </Frame>
      );
    }
    default:
      return <div className="rounded-lg border border-hair-strong bg-bad-soft p-3 text-sm text-bad">Unknown node type "{String(node.type)}" {node.id ? `(${node.id})` : ''}</div>;
  }
}

function NodeList({ nodes, defaultModel }) {
  if (!Array.isArray(nodes) || nodes.length === 0) return <div className="px-1 py-2 text-[12px] italic text-muted">empty</div>;
  return (
    <div>
      {nodes.map((n, i) => (
        <Fragment key={n?.id || i}>
          {i ? <Connector /> : null}
          <NodeView node={n} defaultModel={defaultModel} />
        </Fragment>
      ))}
    </div>
  );
}

export function WorkflowGraph({ recipe }) {
  const [focus, setFocus] = useState(null);
  const ctx = useMemo(() => ({ focus, setFocus }), [focus]);
  const inputs = Object.entries(recipe?.inputs || {});
  return (
    <FocusCtx.Provider value={ctx}>
      <div className="mx-auto max-w-4xl">
        <div className="flex flex-wrap items-center justify-center gap-2 rounded-pill border border-hair bg-panel px-4 py-2 text-[12px] text-muted">
          <span className="eyebrow">launch</span>
          {inputs.length ? inputs.map(([k, v]) => (
            <span key={k} className="rounded-md bg-accent-soft px-1.5 py-px font-mono text-[11px] text-accent" title={`type hint: ${v}`}>{`{{${k}}}`}<span className="text-muted"> · {String(v)}</span></span>
          )) : <span>no inputs</span>}
        </div>
        <Connector />
        <NodeList nodes={recipe?.steps} defaultModel={recipe?.modelId && recipe.modelId !== 'auto' ? recipe.modelId : null} />
        <Connector />
        <div className="mx-auto w-fit rounded-pill border border-hair bg-panel px-4 py-1.5 text-[11px] text-muted"><span className="eyebrow">done</span></div>
      </div>
    </FocusCtx.Provider>
  );
}

function Issues({ errors = [], warnings = [] }) {
  if (!errors.length && !warnings.length) return null;
  return (
    <div className="space-y-3">
      {errors.length ? (
        <div className="rounded-xl2 border border-hair-strong bg-bad-soft p-4 text-sm text-bad">
          <div className="eyebrow !text-bad mb-1">{errors.length} error{errors.length === 1 ? '' : 's'}. Kiro won't run this recipe.</div>
          <ul className="list-disc space-y-0.5 pl-5 font-mono text-[12px]">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      ) : null}
      {warnings.length ? (
        <div className="rounded-xl2 border border-hair-strong bg-warn-soft p-4 text-sm text-warn">
          <div className="eyebrow !text-warn mb-1">{warnings.length} warning{warnings.length === 1 ? '' : 's'}</div>
          <ul className="list-disc space-y-0.5 pl-5 font-mono text-[12px]">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

const workflowStatus = (w) => (w.errorCount ? 'errors' : w.warningCount ? 'warnings' : 'valid');

const WORKFLOW_COLUMNS = [
  {
    id: 'name', label: 'Workflow', hideable: false, width: 340, filter: 'text', value: (w) => w.title || w.name,
    render: (w) => (
      <div className="min-w-0">
        <div className="truncate font-medium text-ink">{w.title}</div>
        <div className="truncate text-xs text-muted" title={w.description || w.file}>{w.description || w.file}</div>
      </div>
    ),
  },
  {
    id: 'status', label: 'Status', width: 120, filter: 'values', defaultFilter: true, value: workflowStatus,
    title: "Whether Kiro will accept the recipe. Errors mean Kiro won't run it.",
    render: (w) => (w.errorCount ? <span className="text-bad">{w.errorCount} error{w.errorCount === 1 ? '' : 's'}</span>
      : w.warningCount ? <span className="text-warn">{w.warningCount} warning{w.warningCount === 1 ? '' : 's'}</span>
        : <span className="text-ok">valid</span>),
  },
  { id: 'steps', label: 'Steps', width: 80, filter: 'range', value: (w) => w.steps ?? 0, className: 'tabular-nums' },
  { id: 'inputs', label: 'Inputs', width: 150, filter: 'values', value: (w) => Object.keys(w.inputs || {}) },
  { id: 'agents', label: 'Agents', width: 160, defaultHidden: true, filter: 'values', value: (w) => Object.keys(w.agents || {}),
    render: (w) => <span className="text-xs">{Object.entries(w.agents || {}).map(([a, n]) => (n > 1 ? `${a} ×${n}` : a)).join(', ') || '—'}</span> },
  { id: 'nodes', label: 'Nodes', width: 80, defaultHidden: true, filter: 'range', value: (w) => w.nodes ?? 0, className: 'tabular-nums' },
  { id: 'model', label: 'Model', width: 150, defaultHidden: true, filter: 'values', value: (w) => w.modelId || null },
  { id: 'file', label: 'File', width: 240, defaultHidden: true, value: (w) => w.file, className: 'font-mono text-xs text-muted' },
];

function WorkflowList() {
  const nav = useNavigate();
  const { data, loading, error } = useApi(() => api.workflows(), []);
  if (loading) return <Loading label="Loading workflows…" />;
  if (error) return <ErrorNote error={error} />;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-semibold text-ink">Workflows</h2>
          <p className="mt-1 text-sm text-muted">Kiro workflow recipes from <code className="font-mono text-[12px]">{data.dir}/</code>. Open one to install it into a repo's <code className="font-mono text-[12px]">.kiro/workflows/</code>.</p>
        </div>
      </div>
      {data.workflows.length === 0 ? (
        <Card>
          <div className="space-y-3 py-6 text-center text-sm text-muted">
            <div>No workflow recipes yet.</div>
            <div>Add one as <code className="rounded-md bg-hair px-1.5 py-0.5 font-mono text-[12px] text-ink">.ai-shared/workflows/&lt;name&gt;.workflow.json</code> in the skill library.</div>
            <div className="text-[12px]">Each recipe is a <code className="font-mono">&lt;name&gt;.workflow.json</code> or <code className="font-mono">.workflow.yaml</code> file. You install it into a repo, where it goes in <code className="font-mono">.kiro/workflows/</code>.</div>
          </div>
        </Card>
      ) : (
        <Card>
          <DataTable id="workflows" columns={WORKFLOW_COLUMNS} rows={data.workflows} rowKey={(w) => w.name} label="workflows"
            defaultSort={{ id: 'name', dir: 'asc' }} onRowClick={(w) => nav(`/assets/workflows/${encodeURIComponent(w.name)}`)} />
        </Card>
      )}
    </div>
  );
}

const projectionState = (p) => (!p.projected ? 'not installed' : p.inSync ? 'in sync' : 'differs from source');

const PROJECTION_COLUMNS = [
  { id: 'repo', label: 'Repo', hideable: false, width: 180, filter: 'text', value: (p) => p.repo, className: 'font-medium text-ink' },
  { id: 'state', label: 'State', width: 170, filter: 'values', defaultFilter: true, value: projectionState,
    render: (p) => (!p.projected ? <Pill tone="outline">not installed</Pill> : p.inSync ? <Pill tone="ok">in sync</Pill> : <Pill tone="warn">differs from source</Pill>) },
  { id: 'path', label: 'Path', width: 380, value: (p) => p.path, className: 'break-all font-mono text-[11px] text-muted' },
];

const TABS = ['Graph', 'Source', 'Projections'];

function WorkflowDetail({ name }) {
  const nav = useNavigate();
  const { data: d, loading, error, reload } = useApi(() => api.workflow(name), [name]);
  const [tab, setTab] = useUrlState('tab', 'Graph');
  if (loading) return <Loading label={`Loading ${name}…`} />;
  if (error) return <ErrorNote error={error} />;
  const projected = d.projections.filter((p) => p.projected);
  return (
    <div className="space-y-5">
      <button className="btn" onClick={() => nav('/assets/workflows')}>← All workflows</button>
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-2xl font-semibold text-ink">{d.title}</h2>
            <div className="font-mono text-[11px] text-muted">.ai-shared/workflows/{d.file}</div>
            {d.description ? <p className="mt-2 text-sm text-muted">{d.description}</p> : null}
          </div>
          {d.errorCount ? <Pill tone="bad">{d.errorCount} error{d.errorCount === 1 ? '' : 's'}</Pill> : <Pill tone="ok">structurally valid</Pill>}
        </div>
        <div className="mt-4 border-t border-hair pt-4">
          <InstallSummary kind="workflow" name={d.name} onChanged={reload} />
        </div>
        <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-5">
          <Stat k="Steps" v={d.steps} sub={`${d.nodes} nodes · depth ${d.depth}`} />
          <Stat k="Agents" v={Object.keys(d.agents).length} />
          <Stat k="Default model" v={d.modelId || 'inherit'} />
          <Stat k="Effort" v={d.effortLevel || 'inherit'} />
          <Stat k="Installed" v={`${projected.length}/${d.projections.length}`} sub={projected.some((p) => !p.inSync) ? 'some out of sync' : 'repos'} />
        </div>
      </Card>

      <Issues errors={d.errors} warnings={d.warnings} />

      <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
        {TABS.map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${tab === t ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>
            {t}
          </button>
        ))}
      </div>

      {tab === 'Graph' && (
        <Card>
          {d.recipe ? <WorkflowGraph recipe={d.recipe} /> : <Empty>This recipe couldn't be read, so there's no graph. Check the errors above and the Source tab.</Empty>}
          {d.recipe ? <div className="mt-6 text-center text-[11px] text-muted">Hover a highlighted reference to find the step that produces it.</div> : null}
        </Card>
      )}
      {tab === 'Source' && (
        <Card className="space-y-2">
          <SectionTitle right={d.format.toUpperCase()}>{d.file}</SectionTitle>
          <CodeBlock>{d.raw}</CodeBlock>
        </Card>
      )}
      {tab === 'Projections' && (
        <Card>
          <SectionTitle info="Which repos have a copy of this recipe in .kiro/workflows/, and whether each copy still matches the source exactly. Use Manage installs above to add or remove copies. Installed copies update on their own.">Installed copies</SectionTitle>
          <div className="mt-3">
            <DataTable id="workflow-copies" columns={PROJECTION_COLUMNS} rows={d.projections} rowKey={(p) => p.repo} label="repos" paged={false} />
          </div>
        </Card>
      )}
    </div>
  );
}

export default function Workflows() {
  const { name } = useParams();
  return name ? <WorkflowDetail name={name} /> : <WorkflowList />;
}
