'use client';

import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AppWindow, ExternalLink, Layers, RefreshCw } from 'lucide-react';
import { useWorkspaceStore, type TabConfig } from '@/app/store/workspaceStore';
import { openInDefaultBrowser } from '@/lib/links';

// The user's claude.ai artifacts. The app cannot list them itself (only an
// interactive Claude session can), so "Refresh" opens a Claude tab running
// /artefacts, which writes artifacts.json; this page re-reads that file while
// it is shown. Field names mirror src-tauri/src/artifacts.rs.

interface Artifact {
  slug: string;
  title: string;
  url: string;
  rel: string;
  updated_at: string;
  kind: string;
}

interface ArtifactList {
  refreshed_ms: number | null;
  artifacts: Artifact[];
}

const WORKSPACE_NAME = 'Artifacts';

/** The workspace artifacts open in: reused if open, created if not. */
function artifactsWorkspace(firstTab: TabConfig): string {
  const store = useWorkspaceStore.getState();
  const existing = store.workspaces.find((w) => w.name === WORKSPACE_NAME && !w.metadata?.projectPath);
  if (existing) {
    store.addTab(existing.id, firstTab, existing.focusedPaneId ?? undefined);
    return existing.id;
  }
  const id = crypto.randomUUID();
  const paneId = crypto.randomUUID();
  store.addWorkspace({
    id,
    name: WORKSPACE_NAME,
    layout: { id: paneId, type: 'pane', tabIds: [firstTab.id], activeTabId: firstTab.id },
    allTabs: { [firstTab.id]: firstTab },
  });
  return id;
}

function show(workspaceId: string) {
  const store = useWorkspaceStore.getState();
  store.setActiveWorkspace(workspaceId);
  store.setActiveView('workspaces');
}

function openInApp(a: Artifact) {
  show(artifactsWorkspace({ id: crypto.randomUUID(), type: 'browser', title: a.title || 'Artifact', url: a.url }));
}

async function refresh() {
  let agent = 'claude --dangerously-skip-permissions';
  try {
    const s = await invoke<{ default_agent_command?: string }>('get_settings');
    if (s.default_agent_command) agent = s.default_agent_command;
  } catch {
    /* keep the default */
  }
  show(
    artifactsWorkspace({
      id: crypto.randomUUID(),
      type: 'terminal',
      title: 'Refresh artifacts',
      shell: 'powershell.exe',
      initialCommand: `${agent} "/artefacts"`,
    })
  );
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function ago(ms: number, now: number): string {
  const min = Math.round((now - ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function Row({ a }: { a: Artifact }) {
  const btn = 'p-1.5 text-white/30 hover:text-white hover:bg-white/10 rounded transition-colors';
  return (
    <div className="group flex items-center gap-3 px-3 py-2 hover:bg-white/[0.03]">
      <button
        onClick={() => openInApp(a)}
        className="flex-1 min-w-0 text-left text-sm text-white/85 hover:text-sky-300 truncate"
        title="Open in Equilibrium"
      >
        {a.title || a.url}
      </button>
      {a.kind && <span className="text-[11px] text-white/30 shrink-0">{a.kind}</span>}
      <span className="w-24 text-right text-[11px] text-white/30 tabular-nums shrink-0">{formatDate(a.updated_at)}</span>
      <button className={btn} title="Open in Equilibrium" onClick={() => openInApp(a)}>
        <AppWindow size={14} />
      </button>
      <button className={btn} title="Open in your default browser" onClick={() => void openInDefaultBrowser(a.url)}>
        <ExternalLink size={14} />
      </button>
    </div>
  );
}

export default function ArtifactsView() {
  const visible = useWorkspaceStore((s) => s.activeView === 'artifacts');
  const [list, setList] = useState<ArtifactList>({ refreshed_ms: null, artifacts: [] });
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => {
    invoke<ArtifactList>('artifacts_get')
      .then((l) => {
        setList(l);
        setError(null);
      })
      .catch((e) => setError(String(e)));
    setNow(Date.now());
  }, []);

  // Re-read while the page is shown, so a refresh run in a Claude tab shows
  // up without anything to click.
  useEffect(() => {
    if (!visible) return;
    load();
    const iv = setInterval(load, 3000);
    return () => clearInterval(iv);
  }, [visible, load]);

  const mine = list.artifacts.filter((a) => a.rel !== 'shared');
  const shared = list.artifacts.filter((a) => a.rel === 'shared');

  return (
    <div className="max-w-4xl mx-auto">
      <header className="mb-6 flex items-center gap-4">
        <div className="p-3 bg-brand/10 text-brand rounded-2xl">
          <Layers size={28} />
        </div>
        <div className="flex-1">
          <h1 className="text-4xl font-bold text-white tracking-tight">Artifacts</h1>
          <p className="text-white/40 text-sm font-medium tracking-wide mt-1">
            Your claude.ai artifacts.{' '}
            {list.refreshed_ms ? `Updated ${ago(list.refreshed_ms, now)}.` : 'Never fetched yet.'}
          </p>
        </div>
        <button
          onClick={() => void refresh()}
          className="flex items-center gap-2 px-3 py-2 text-sm text-white/80 hover:text-white border border-line rounded-lg hover:bg-white/5 transition-colors"
          title="Opens a Claude tab that fetches the list (about 20 seconds)"
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </header>

      {error && <p className="mb-4 text-sm text-red-400 break-words">{error}</p>}

      {[
        { title: 'Mine', items: mine },
        { title: 'Shared with me', items: shared },
      ]
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <section key={g.title} className="mb-5 border border-line rounded-xl bg-surface overflow-hidden">
            <h2 className="px-3 py-1.5 border-b border-line-soft bg-white/[0.02] text-[10px] font-bold uppercase tracking-[0.14em] text-white/35">
              {g.title} <span className="tabular-nums opacity-60">{g.items.length}</span>
            </h2>
            <div className="divide-y divide-line-soft">
              {g.items.map((a) => (
                <Row key={a.slug || a.url} a={a} />
              ))}
            </div>
          </section>
        ))}

      {!error && list.artifacts.length === 0 && (
        <p className="py-10 text-center text-sm text-white/30">
          No artifacts yet. Click Refresh to fetch them.
        </p>
      )}
    </div>
  );
}
