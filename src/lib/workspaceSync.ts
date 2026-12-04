import { emit, emitTo, listen } from '@tauri-apps/api/event';
import { useWorkspaceStore, type LayoutNode, type Workspace } from '@/app/store/workspaceStore';
import { disposeTerminalEntry } from '@/lib/terminalRegistry';
import { claimTabs, isMainWindow, markProvisional, ownerOf, windowLabel } from '@/lib/appWindow';

// Every app window shows the same projects and tabs. Each window sends its
// list whenever it changes; the others take it in. What stays per window:
// which project and view it shows, and which tab each pane has on screen —
// clicking a tab in one window must not switch the other.
//
// Only the main window saves the list to disk (workspaceStore's storage);
// an extra window starts from that file, then asks the main for its latest.

const EVENT = 'eq-workspaces';
// Working / finished-unread rings: the window a conversation is live in
// decides, and the others show the same.
const AGENT_EVENT = 'eq-agent-state';
type AgentPayload = {
  from: string;
  status: Record<string, 'working' | 'idle'>;
  unread: Record<string, boolean>;
};
let applyingAgent = false;

/** Conversation ids of the tabs live in `label`. */
function sessionsLiveIn(label: string): string[] {
  return useWorkspaceStore.getState().workspaces
    .flatMap((w) => Object.values(w.allTabs))
    .filter((t) => t.agentSessionId && ownerOf(t.id) === label)
    .map((t) => t.agentSessionId!);
}

function applyAgent({ from, status, unread }: AgentPayload) {
  const ids = sessionsLiveIn(from);
  if (!ids.length) return;
  const st = useWorkspaceStore.getState();
  const nextStatus = { ...st.agentStatus };
  const nextUnread = { ...st.agentUnread };
  for (const id of ids) {
    if (status[id]) nextStatus[id] = status[id];
    else delete nextStatus[id];
    if (unread[id]) nextUnread[id] = true;
    else delete nextUnread[id];
  }
  applyingAgent = true;
  try {
    useWorkspaceStore.setState({ agentStatus: nextStatus, agentUnread: nextUnread });
  } finally {
    applyingAgent = false;
  }
}
const REQUEST = 'eq-workspaces-request';

type Payload = { from: string; workspaces: Workspace[] };

let applying = false;
// Every tab id this window has seen, to spot the ones it creates itself.
const known = new Set<string>();
const allTabIds = (ws: Workspace[]) => ws.flatMap((w) => Object.keys(w.allTabs));

/** Per-pane on-screen tab, keyed by pane id. */
function activeTabs(node: LayoutNode, out: Record<string, string | null> = {}) {
  if (node.type === 'pane') out[node.id] = node.activeTabId;
  else node.children.forEach((c) => activeTabs(c, out));
  return out;
}

/** The remote layout, with our own on-screen tab kept where it still exists. */
function keepActive(node: LayoutNode, mine: Record<string, string | null>): LayoutNode {
  if (node.type === 'pane') {
    const a = mine[node.id];
    return a && node.tabIds.includes(a) ? { ...node, activeTabId: a } : node;
  }
  return { ...node, children: node.children.map((c) => keepActive(c, mine)) };
}

function apply({ from, workspaces }: Payload) {
  const st = useWorkspaceStore.getState();
  const localById = new Map(st.workspaces.map((w) => [w.id, w]));
  const knownTabs = new Set(st.workspaces.flatMap((w) => Object.keys(w.allTabs)));
  const incomingTabs = new Set(workspaces.flatMap((w) => Object.keys(w.allTabs)));

  // Terminal tabs the sender just created are its own: never start them here.
  const created = workspaces
    .flatMap((w) => Object.values(w.allTabs))
    .filter((t) => t.type === 'terminal' && !knownTabs.has(t.id))
    .map((t) => t.id);
  markProvisional(created, from);

  const merged = workspaces.map((w) => {
    const local = localById.get(w.id);
    if (!local) return w;
    return {
      ...w,
      layout: keepActive(w.layout, activeTabs(local.layout)),
      fullscreenPaneId: local.fullscreenPaneId ?? null,
      focusedPaneId: local.focusedPaneId ?? null,
    };
  });

  applying = true;
  try {
    useWorkspaceStore.setState({
      workspaces: merged,
      activeWorkspaceId: merged.some((w) => w.id === st.activeWorkspaceId)
        ? st.activeWorkspaceId
        : merged[0]?.id ?? null,
    });
  } finally {
    applying = false;
  }

  incomingTabs.forEach((id) => known.add(id));
  // Tabs closed elsewhere: drop our view of them (the sender ended the terminal).
  for (const id of Array.from(knownTabs)) if (!incomingTabs.has(id)) disposeTerminalEntry(id);
}

let started = false;
export function startWorkspaceSync(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  const me = windowLabel();

  let last: Workspace[] | null = null;
  const send = (target?: string) => {
    const workspaces = useWorkspaceStore.getState().workspaces;
    last = workspaces;
    const payload: Payload = { from: me, workspaces };
    (target ? emitTo(target, EVENT, payload) : emit(EVENT, payload)).catch(() => {});
  };

  const seedKnown = () => allTabIds(useWorkspaceStore.getState().workspaces).forEach((id) => known.add(id));
  if (useWorkspaceStore.persist.hasHydrated()) seedKnown();
  else useWorkspaceStore.persist.onFinishHydration(seedKnown);

  useWorkspaceStore.subscribe((s) => {
    if (applying || s.workspaces === last || !useWorkspaceStore.persist.hasHydrated()) return;
    // A terminal opened in an extra window is live there.
    const mine = s.workspaces
      .flatMap((w) => Object.values(w.allTabs))
      .filter((t) => !known.has(t.id))
      .map((t) => { known.add(t.id); return t; })
      .filter((t) => t.type === 'terminal')
      .map((t) => t.id);
    if (mine.length && !isMainWindow()) void claimTabs(mine);
    send();
  });

  listen<Payload>(EVENT, (e) => {
    if (e.payload.from !== me) apply(e.payload);
  }).catch(() => {});

  // Rings: send ours when they change; take the others' for their tabs.
  let lastStatus = useWorkspaceStore.getState().agentStatus;
  let lastUnread = useWorkspaceStore.getState().agentUnread;
  useWorkspaceStore.subscribe((s) => {
    if (s.agentStatus === lastStatus && s.agentUnread === lastUnread) return;
    lastStatus = s.agentStatus;
    lastUnread = s.agentUnread;
    if (applyingAgent) return;
    const payload: AgentPayload = { from: me, status: s.agentStatus, unread: s.agentUnread };
    emit(AGENT_EVENT, payload).catch(() => {});
  });
  listen<AgentPayload>(AGENT_EVENT, (e) => {
    if (e.payload.from !== me) applyAgent(e.payload);
  }).catch(() => {});

  if (isMainWindow()) {
    // A new window asks for the current list.
    // Never before our own list is read: an empty answer would empty theirs.
    listen<string>(REQUEST, (e) => {
      if (useWorkspaceStore.persist.hasHydrated()) send(e.payload);
      else useWorkspaceStore.persist.onFinishHydration(() => send(e.payload));
    }).catch(() => {});
  } else {
    // Our list was read from disk; the main's may be newer.
    const ask = () => emitTo('main', REQUEST, me).catch(() => {});
    if (useWorkspaceStore.persist.hasHydrated()) void ask();
    else useWorkspaceStore.persist.onFinishHydration(() => void ask());
  }
}
