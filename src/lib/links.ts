import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore, TabConfig } from '@/app/store/workspaceStore';

// Links typed into to-dos and notes: full http(s) URLs and bare `www.` hosts.
// Trailing punctuation is dropped so "see https://x.com." links x.com, not
// "x.com." — sentences end with a dot far more often than URLs do.
const URL_RE = /\b(?:https?:\/\/|www\.|file:\/\/\/)[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?)\]}'"»]+$/;

export type LinkSegment = { text: string; url?: string };

/** Where "open in Equilibrium" lands: the workspace the link was clicked in
 *  (a side panel), or a project whose workspace we focus — or create. */
export type LinkTarget = { workspaceId: string } | { projectPath: string };

export function normalizeUrl(raw: string): string {
  return /^(?:https?|file):\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** Inbox items belong to no project, so there is no workspace to open in. */
export function canOpenInApp(target: LinkTarget): boolean {
  return 'workspaceId' in target || target.projectPath !== '';
}

function trimmed(match: string): string {
  return match.replace(TRAILING, '');
}

/** Split `text` into plain runs and link runs, in order. */
export function splitLinks(text: string): LinkSegment[] {
  const out: LinkSegment[] = [];
  let last = 0;
  for (const m of Array.from(text.matchAll(URL_RE))) {
    const url = trimmed(m[0]);
    const start = m.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: url, url });
    last = start + url.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** The URL covering character `index` of `text`, if there is one. */
export function urlAt(text: string, index: number): string | null {
  for (const m of Array.from(text.matchAll(URL_RE))) {
    const url = trimmed(m[0]);
    const start = m.index ?? 0;
    if (index >= start && index < start + url.length) return url;
  }
  return null;
}

/** Every URL in `text` with its [start, end) span — what the note editor
 *  needs to paint links without touching the text itself. */
export function findLinks(text: string): { url: string; start: number; end: number }[] {
  return Array.from(text.matchAll(URL_RE)).map((m) => {
    const url = trimmed(m[0]);
    const start = m.index ?? 0;
    return { url, start, end: start + url.length };
  });
}

function hostOf(href: string): string {
  // A local file: its name.
  if (/^file:/i.test(href)) {
    const name = href.split(/[\\/]/).pop() || href;
    try { return decodeURIComponent(name); } catch { return name; }
  }
  try {
    return new URL(href).host || href;
  } catch {
    return href;
  }
}

export async function openInDefaultBrowser(url: string): Promise<void> {
  await invoke('open_url', { url: normalizeUrl(url) });
}

/**
 * Open `url` in an Equilibrium browser tab:
 *  - clicked inside a workspace side panel → a new tab in that workspace;
 *  - clicked in the global To-do / Notes views → the project's workspace
 *    (brought to front if open, created if not), then the tab;
 *  - Inbox items have no project → the default browser instead.
 */
export async function openInEquilibrium(url: string, target: LinkTarget): Promise<void> {
  const href = normalizeUrl(url);
  const store = useWorkspaceStore.getState();
  const makeTab = (): TabConfig => ({
    id: crypto.randomUUID(),
    type: 'browser',
    title: hostOf(href),
    url: href,
  });

  if ('workspaceId' in target) {
    const w = store.workspaces.find((x) => x.id === target.workspaceId);
    store.addTab(target.workspaceId, makeTab(), w?.focusedPaneId ?? undefined);
    return;
  }

  if (!target.projectPath) {
    await openInDefaultBrowser(url);
    return;
  }

  const existing = store.workspaces.find((w) => w.metadata?.projectPath === target.projectPath);
  if (existing) {
    store.addTab(existing.id, makeTab(), existing.focusedPaneId ?? undefined);
    store.setActiveWorkspace(existing.id);
    store.setActiveView('workspaces');
    return;
  }

  // No workspace for this project yet: create one holding just the browser
  // tab. Name and port come from the project list, the way the sidebar does.
  let name = target.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? 'Project';
  let port: number | undefined;
  try {
    const projects = await invoke<{ name: string; path: string; port?: number | null }[]>('get_projects');
    const p = projects.find((x) => x.path === target.projectPath);
    if (p) {
      name = p.name;
      port = p.port ?? undefined;
    }
  } catch {
    /* keep the folder name */
  }

  const tab = makeTab();
  const workspaceId = crypto.randomUUID();
  const paneId = crypto.randomUUID();
  store.addWorkspace({
    id: workspaceId,
    name,
    layout: { id: paneId, type: 'pane', tabIds: [tab.id], activeTabId: tab.id },
    allTabs: { [tab.id]: tab },
    metadata: { projectPath: target.projectPath, defaultPort: port },
  });
  store.setActiveWorkspace(workspaceId);
  store.setActiveView('workspaces');
}
