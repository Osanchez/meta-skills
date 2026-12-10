import { useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote, Stat } from '../components/ui.jsx';
import Markdown from '../components/Markdown.jsx';
import { InstallSummary } from '../components/InstallDialog.jsx';
import { HarnessChip } from '../components/HarnessChip.jsx';
import { DataTable } from '../components/DataTable.jsx';

/**
 * MCPs — the MCP servers this repo ships (`.ai-shared/mcp/<name>/mcp.meta.json`).
 *
 * Each one is a local server that runs on its own; "installed" means a harness is registered to
 * connect to it. So a card answers two separate questions: is the server running, and which
 * harnesses will talk to it.
 */

function RunningPill({ running }) {
  return running
    ? <Pill tone="ok" title="The server answered just now.">running</Pill>
    : <Pill tone="warn" title="Nothing answered at this address. Start the server to use it.">not running</Pill>;
}

function mcpColumns(installs) {
  const where = (m) => (installs?.[m.name]?.targets ?? []).filter((t) => t.state === 'installed');
  return [
    {
      id: 'name', label: 'Server', hideable: false, width: 320, filter: 'text', value: (m) => m.title || m.name,
      render: (m) => (
        <div className="min-w-0">
          <div className="truncate font-medium text-ink">{m.title}</div>
          <div className="truncate text-xs text-muted" title={m.description || ''}>{m.description || m.name}</div>
        </div>
      ),
    },
    { id: 'running', label: 'Running', width: 120, filter: 'values', defaultFilter: true, value: (m) => (m.running ? 'running' : 'not running'), render: (m) => <RunningPill running={m.running} /> },
    {
      id: 'installed', label: 'Registered with', width: 220, filter: 'values', defaultFilter: true,
      title: 'Harnesses set up to connect to this server.',
      value: (m) => where(m).map((t) => t.label ?? t.harness),
      filterValues: (m) => { if (!installs?.[m.name]) return []; const w = where(m).map((t) => t.label ?? t.harness); return w.length ? w : ['none']; },
      render: (m) => {
        if (!installs?.[m.name]) return <span className="text-muted">—</span>;
        const inn = where(m);
        return inn.length ? <div className="flex flex-wrap gap-1">{inn.map((t) => <HarnessChip key={t.id} harness={t.harness} />)}</div>
          : <span className="text-xs text-muted">none</span>;
      },
    },
    { id: 'url', label: 'Address', width: 240, value: (m) => m.url, className: 'font-mono text-xs text-muted' },
  ];
}

function McpList() {
  const nav = useNavigate();
  const { data, loading, error } = useApi(() => api.mcps(), []);
  // Install state for every server up front, so the table can filter and sort on it.
  const { data: installs } = useApi(async () => {
    const list = (await api.mcps()).mcps;
    const pairs = await Promise.all(list.map(async (m) => [m.name, await api.installStatus('mcp', m.name).catch(() => null)]));
    return Object.fromEntries(pairs);
  }, []);
  const columns = useMemo(() => mcpColumns(installs), [installs]);
  if (loading) return <Loading label="Loading MCP servers…" />;
  if (error) return <ErrorNote error={error} />;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-semibold text-ink">MCP servers</h2>
          <p className="mt-1 text-sm text-muted">
            Tool servers from <code className="font-mono text-[12px]">{data.dir}/</code>. Each runs on its own; open one to choose which harnesses connect to it.
          </p>
        </div>
      </div>
      {data.mcps.length === 0 ? (
        <Card><Empty>No MCP servers yet. A server is a folder under <code className="font-mono">.ai-shared/mcp/&lt;name&gt;/</code> with an <code className="font-mono">mcp.meta.json</code> that gives its address.</Empty></Card>
      ) : (
        <Card>
          <DataTable id="mcps" columns={columns} rows={data.mcps} rowKey={(m) => m.name} label="servers"
            defaultSort={{ id: 'name', dir: 'asc' }} onRowClick={(m) => nav(`/assets/mcps/${encodeURIComponent(m.name)}`)} />
        </Card>
      )}
    </div>
  );
}

function McpDetail({ name }) {
  const nav = useNavigate();
  const { data: d, loading, error, reload } = useApi(() => api.mcp(name), [name]);
  if (loading && !d) return <Loading label={`Loading ${name}…`} />;
  if (error && !d) return <ErrorNote error={error} />;
  return (
    <div className="space-y-5">
      <button className="btn" onClick={() => nav('/assets/mcps')}>← All MCP servers</button>
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-2xl font-semibold text-ink">{d.title}</h2>
            <div className="font-mono text-[11px] text-muted">.ai-shared/mcp/{d.name}/</div>
            {d.description ? <p className="mt-2 text-sm text-muted">{d.description}</p> : null}
          </div>
          <RunningPill running={d.running} />
        </div>
        <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Stat k="Address" v={<code className="text-sm">{d.url}</code>} />
          <Stat k="Token" v={d.bearerTokenEnv ? <code className="text-sm">{d.bearerTokenEnv}</code> : 'none'} sub={d.bearerTokenEnv ? 'read from this environment variable' : 'no login needed'} />
          <Stat k="Auto-approved tools" v={d.autoApprove.length} sub="in Kiro, no prompt for these" />
        </div>
        {!d.running && d.start ? (
          <div className="mt-4 rounded-lg border border-hair-strong bg-warn-soft p-3 text-xs text-warn">
            The server isn't answering, so a harness registered with it will show it as disconnected. Start it with{' '}
            <code className="text-ink">{d.start}</code>
          </div>
        ) : null}
        <div className="mt-4 border-t border-hair pt-4">
          <InstallSummary kind="mcp" name={d.name} onChanged={reload} />
        </div>
      </Card>
      <Card>
        <SectionTitle>About</SectionTitle>
        <div className="mt-3">
          {d.readme ? <Markdown size="doc">{d.readme}</Markdown> : <Empty>This server has no README in its folder.</Empty>}
        </div>
      </Card>
    </div>
  );
}

export default function Mcps() {
  const { name } = useParams();
  return name ? <McpDetail name={name} /> : <McpList />;
}
