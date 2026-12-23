import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import { isMainWindow } from '@/lib/appWindow';
import { disposeTerminalEntry } from '@/lib/terminalRegistry';
import { zoneOrdered } from '@/lib/tabZones';

// When persisting a tab for the next launch, a Claude terminal must come back
// RESUMING its conversation, not trying to claim a fresh session id. A "new
// conversation" tab was spawned with `--session-id <uuid>`; re-running that on
// restore would collide with the now-existing transcript. Rewriting it to
// `--resume <uuid>` makes the restored tab reload the exact conversation.
// (`--resume <id>` tabs already resume and pass through unchanged.)
const toRestorableTab = (tab: TabConfig): TabConfig => {
  if (tab.type !== 'terminal' || !tab.agentSessionId || !tab.initialCommand) return tab;
  return { ...tab, initialCommand: tab.initialCommand.replace('--session-id', '--resume') };
};

// Kill the backend PTY and dispose the cached xterm instance for a tab.
// Browser tabs don't have either. Fire-and-forget on the IPC side.
const killTerminalIfNeeded = (tab: TabConfig | undefined) => {
  if (tab?.type === 'terminal') {
    invoke('kill_terminal', { id: tab.id }).catch((err) => {
      console.error('[workspaceStore] kill_terminal failed:', err);
    });
    disposeTerminalEntry(tab.id);
  }
};

// Sidebar width limits. Below the minimum the workspace pills stop being
// readable; above the maximum the sidebar starts eating the terminal.
export const SIDEBAR_DEFAULT_WIDTH = 256; // the old fixed w-64
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;

export type TabType = 'terminal' | 'browser' | 'ai-dashboard';

export type TabColor = 'default' | 'green' | 'red' | 'pink' | 'blue' | 'orange' | 'purple' | 'cyan';

// The workspace view's docked side panels.
export type PanelKind = 'files' | 'todo' | 'notes' | 'checks';

export interface TabConfig {
  id: string;
  type: 'terminal' | 'browser' | 'ai-dashboard';
  title: string;
  color?: TabColor;
  // Per-terminal text size (Ctrl + / - / 0, Ctrl + wheel). Persisted with the
  // tab, so a zoomed terminal comes back zoomed after a restart.
  fontSize?: number;
  // Terminal specific
  shell?: string;
  cwd?: string;
  initialCommand?: string;
  // Claude Code specific. Set when this terminal runs a Claude session we
  // launched (via --session-id), so we can map the tab to its transcript
  // (~/.claude/projects/.../<agentSessionId>.jsonl) and track its status.
  agentSessionId?: string;
  // Browser specific
  url?: string;
}

export type LayoutDirection = 'horizontal' | 'vertical';

export type LayoutNode = 
  | { id: string; type: 'pane'; tabIds: string[]; activeTabId: string | null }
  | { id: string; type: 'split'; direction: LayoutDirection; children: LayoutNode[]; sizes: number[] };

export interface Workspace {
  id: string;
  name: string;
  layout: LayoutNode;
  allTabs: Record<string, TabConfig>;
  metadata?: {
    projectPath?: string;
    defaultPort?: number;
  };
  // When set, this pane visually covers the whole workspace area. Other
  // panes stay mounted (terminals + listeners intact) but are hidden behind.
  fullscreenPaneId?: string | null;
  // Last pane the user interacted with (clicked or activated a tab in).
  // Drives keyboard shortcuts like Ctrl+Tab that need a "current pane"
  // context. Falls back to the first pane in the layout when missing.
  focusedPaneId?: string | null;
}

interface WorkspaceState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  addWorkspace: (workspace: Workspace) => void;
  removeWorkspace: (id: string) => void;
  renameWorkspace: (id: string, newName: string) => void;
  /** Moves a project in the sidebar (and every window, via workspaceSync). */
  moveWorkspace: (fromId: string, toId: string) => void;
  setActiveWorkspace: (id: string) => void;
  
  addTab: (workspaceId: string, tab: TabConfig, paneId?: string) => void;
  removeTab: (workspaceId: string, tabId: string) => void;
  renameTab: (workspaceId: string, tabId: string, newTitle: string) => void;
  /** A browser tab's address, kept so the tab reopens there. */
  setTabUrl: (tabId: string, url: string) => void;
  setTabColor: (workspaceId: string, tabId: string, color: TabColor) => void;
  setTabFontSize: (tabId: string, size: number) => void;
  setActiveTab: (workspaceId: string, tabId: string, paneId: string) => void;
  
  setFocusedPane: (workspaceId: string, paneId: string) => void;
  // Cycle the active tab inside the currently-focused pane. direction +1 →
  // next tab, -1 → previous, wrapping. No-op if pane has 0 or 1 tab.
  cycleTabInFocusedPane: (workspaceId: string, direction: 1 | -1) => void;

  // Split management
  splitPane: (workspaceId: string, paneId: string, tabId: string, direction: LayoutDirection, side: 'before' | 'after') => void;
  moveTab: (workspaceId: string, tabId: string, targetPaneId: string, position?: number) => void;
  // Reorder inside a pane: put `tabId` just before/after `targetTabId`. The
  // tab strip only offers this between tabs of the same zone.
  reorderTab: (workspaceId: string, paneId: string, tabId: string, targetTabId: string, side: 'before' | 'after') => void;
  updateLayout: (workspaceId: string, layout: LayoutNode) => void;
  toggleFullscreenPane: (workspaceId: string, paneId: string) => void;
  // Remove a tab from this window's layout WITHOUT killing its PTY — the
  // tab is being moved into a separate detached window which will reconnect
  // to the same backend session via spawn_terminal's reconnect path.
  detachTab: (workspaceId: string, tabId: string) => void;

  // View management
  activeView: string;
  setActiveView: (view: string) => void;

  // Docked side panels open in the workspace view. Several at once is fine:
  // they stack in one column under the toggle buttons. Kept here rather than
  // inside WorkspaceView because the sidebar opens one (a workspace's note
  // button) and the tab strip drops its button reserve while any is open.
  // Deliberately NOT persisted: reopening the app should restore the
  // workspaces, not transient panels.
  openPanels: PanelKind[];
  togglePanel: (panel: PanelKind) => void;
  openPanel: (panel: PanelKind) => void;
  closePanel: (panel: PanelKind) => void;
  // Width of each docked side panel, set by dragging its left edge. Kept per
  // panel kind (notes want more room than the to-do list) and persisted with
  // the rest of this store — file-backed, not localStorage.
  panelWidths: Partial<Record<PanelKind, number>>;
  setPanelWidth: (panel: PanelKind, width: number) => void;
  // Width of the left sidebar, dragged by its right edge. Persisted with the
  // rest of this store so a workspace list sized for long project names comes
  // back that way.
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;

  // Project status tracking
  projectStatuses: Record<string, boolean>;
  setProjectStatus: (path: string, active: boolean) => void;

  // Current git branch per project path, refreshed on the sidebar's tick.
  // Absent key = not a repo (or not read yet); the UI renders nothing.
  gitBranches: Record<string, string>;
  setGitBranch: (path: string, branch: string | null) => void;

  // Claude agent status, keyed by agentSessionId: 'working' while the session
  // is generating, 'idle' otherwise. Driven by PTY output activity.
  agentStatus: Record<string, 'working' | 'idle'>;
  setAgentStatus: (sessionId: string, status: 'working' | 'idle') => void;

  // "Unread" flag, keyed by agentSessionId: set true when a session finishes
  // generating (like a pending notification), cleared when the user interacts
  // with that conversation (types, clicks, or switches to it).
  agentUnread: Record<string, boolean>;
  setAgentUnread: (sessionId: string, unread: boolean) => void;
}

// Helper to find a pane and its parent in the layout tree
const findPane = (node: LayoutNode, paneId: string): { pane: any; parent: any; index: number } | null => {
  if (node.type === 'pane') {
    return node.id === paneId ? { pane: node, parent: null, index: -1 } : null;
  }
  
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.type === 'pane' && child.id === paneId) {
      return { pane: child, parent: node, index: i };
    }
    const result = findPane(child, paneId);
    if (result) return result;
  }
  return null;
};

// Helper to find the first leaf pane in a layout (DFS).
const findFirstPane = (node: LayoutNode): { id: string; tabIds: string[]; activeTabId: string | null } | null => {
  if (node.type === 'pane') return node;
  for (const child of node.children) {
    const r = findFirstPane(child);
    if (r) return r;
  }
  return null;
};

// Helper to find which pane contains a tab
const findPaneByTab = (node: LayoutNode, tabId: string): any | null => {
  if (node.type === 'pane') {
    return node.tabIds.includes(tabId) ? node : null;
  }
  for (const child of node.children) {
    const result = findPaneByTab(child, tabId);
    if (result) return result;
  }
  return null;
};

// Helper to remove a tab from any pane it might be in
const removeTabFromLayout = (node: LayoutNode, tabId: string): boolean => {
  if (node.type === 'pane') {
    if (node.tabIds.includes(tabId)) {
      node.tabIds = node.tabIds.filter(id => id !== tabId);
      if (node.activeTabId === tabId) {
        node.activeTabId = node.tabIds[0] || null;
      }
      return true;
    }
    return false;
  }
  for (const child of node.children) {
    if (removeTabFromLayout(child, tabId)) return true;
  }
  return false;
};

// Compact the layout tree:
// - drop empty panes from splits
// - if a split ends up with one child, replace it with that child
// - re-normalize sizes when children are removed
// Returns the compacted node (or null if it should be removed entirely).
/** The layout without ids that are not tabs of the workspace (left by a
 *  text drag once taken for a tab drag), then compacted. */
const pruneUnknownTabs = (w: Workspace): Workspace => {
  const known = (id: string) => !!w.allTabs[id];
  let changed = false;
  const prune = (node: LayoutNode): LayoutNode => {
    if (node.type !== 'pane') return { ...node, children: node.children.map(prune) };
    const tabIds = node.tabIds.filter(known);
    if (tabIds.length === node.tabIds.length) return node;
    changed = true;
    const activeTabId = node.activeTabId && known(node.activeTabId) ? node.activeTabId : tabIds[0] ?? null;
    return { ...node, tabIds, activeTabId };
  };
  const pruned = prune(w.layout);
  if (!changed) return w;
  return { ...w, layout: compactLayout(pruned) ?? pruned };
};

const compactLayout = (node: LayoutNode): LayoutNode | null => {
  if (node.type === 'pane') {
    return node.tabIds.length === 0 ? null : node;
  }

  const compactedChildren: LayoutNode[] = [];
  const keptIndices: number[] = [];
  node.children.forEach((child, i) => {
    const c = compactLayout(child);
    if (c) {
      compactedChildren.push(c);
      keptIndices.push(i);
    }
  });

  if (compactedChildren.length === 0) return null;
  if (compactedChildren.length === 1) return compactedChildren[0];

  const oldSizes = node.sizes ?? compactedChildren.map(() => 100 / compactedChildren.length);
  const keptSizes = keptIndices.map(i => oldSizes[i] ?? 100 / compactedChildren.length);
  const total = keptSizes.reduce((s, v) => s + v, 0) || 1;
  const normalized = keptSizes.map(s => (s / total) * 100);

  return { ...node, children: compactedChildren, sizes: normalized };
};

// Make sure the workspace always has at least one pane at the root.
const ensureRoot = (node: LayoutNode | null): LayoutNode => {
  if (node) return node;
  return { id: `pane-${Date.now()}`, type: 'pane', tabIds: [], activeTabId: null };
};

export const useWorkspaceStore = create<WorkspaceState>()(persist((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,

  addWorkspace: (workspace) => set((state) => ({
    workspaces: [...state.workspaces, workspace],
    activeWorkspaceId: workspace.id,
  })),

  removeWorkspace: (id) => {
    // Kill every terminal PTY in this workspace before dropping it from state,
    // otherwise the dev server (and its grandchildren like `node`) keeps the
    // port open and the dashboard still shows the project as active.
    const workspace = get().workspaces.find(w => w.id === id);
    if (workspace) {
      Object.values(workspace.allTabs).forEach(killTerminalIfNeeded);
    }
    set((state) => {
      const newWorkspaces = state.workspaces.filter(w => w.id !== id);
      return {
        workspaces: newWorkspaces,
        activeWorkspaceId: state.activeWorkspaceId === id
          ? (newWorkspaces[0]?.id || null)
          : state.activeWorkspaceId
      };
    });
  },

  moveWorkspace: (fromId, toId) => set((state) => {
    const from = state.workspaces.findIndex((w) => w.id === fromId);
    const to = state.workspaces.findIndex((w) => w.id === toId);
    if (from < 0 || to < 0 || from === to) return state;
    const next = state.workspaces.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return { workspaces: next };
  }),
  renameWorkspace: (id, newName) => set((state) => ({
    workspaces: state.workspaces.map(w => w.id === id ? { ...w, name: newName } : w)
  })),

  setActiveWorkspace: (id) => set({ activeWorkspaceId: id }),

  addTab: (workspaceId, tab, paneId) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      
      const newAllTabs = { ...w.allTabs, [tab.id]: tab };
      const newLayout = JSON.parse(JSON.stringify(w.layout));
      
      // If paneId is provided, add to that pane. Otherwise find any pane or create root.
      const targetPane = paneId ? findPane(newLayout, paneId)?.pane : null;
      
      if (targetPane && targetPane.type === 'pane') {
        targetPane.tabIds.push(tab.id);
        targetPane.activeTabId = tab.id;
      } else {
        // Find first pane or just use the root if it's a pane
        const firstPane = (function findFirst(n: LayoutNode): any {
          if (n.type === 'pane') return n;
          return findFirst(n.children[0]);
        })(newLayout);
        
        firstPane.tabIds.push(tab.id);
        firstPane.activeTabId = tab.id;
      }

      return { ...w, allTabs: newAllTabs, layout: newLayout };
    }),
  })),

  removeTab: (workspaceId, tabId) => {
    const tab = get().workspaces.find(w => w.id === workspaceId)?.allTabs[tabId];
    killTerminalIfNeeded(tab);
    set((state) => ({
      workspaces: state.workspaces.map((w) => {
        if (w.id !== workspaceId) return w;
        const newLayout = JSON.parse(JSON.stringify(w.layout));
        removeTabFromLayout(newLayout, tabId);
        const newAllTabs = { ...w.allTabs };
        delete newAllTabs[tabId];
        return { ...w, layout: ensureRoot(compactLayout(newLayout)), allTabs: newAllTabs };
      }),
    }));
  },

  setTabUrl: (tabId, url) => set((state) => ({
    workspaces: state.workspaces.map((w) =>
      w.allTabs[tabId] && w.allTabs[tabId].url !== url
        ? { ...w, allTabs: { ...w.allTabs, [tabId]: { ...w.allTabs[tabId], url } } }
        : w
    ),
  })),
  renameTab: (workspaceId, tabId, newTitle) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      return {
        ...w,
        allTabs: {
          ...w.allTabs,
          [tabId]: { ...w.allTabs[tabId], title: newTitle },
        },
      };
    }),
  })),

  setTabFontSize: (tabId, size) => set((state) => ({
    workspaces: state.workspaces.map((w) =>
      w.allTabs[tabId]
        ? { ...w, allTabs: { ...w.allTabs, [tabId]: { ...w.allTabs[tabId], fontSize: size } } }
        : w
    ),
  })),

  setTabColor: (workspaceId, tabId, color) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      return {
        ...w,
        allTabs: {
          ...w.allTabs,
          [tabId]: { ...w.allTabs[tabId], color },
        },
      };
    }),
  })),

  setActiveTab: (workspaceId, tabId, paneId) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      const newLayout = JSON.parse(JSON.stringify(w.layout));
      const target = findPane(newLayout, paneId);
      if (target && target.pane.type === 'pane') {
        target.pane.activeTabId = tabId;
      }
      return { ...w, layout: newLayout, focusedPaneId: paneId };
    }),
  })),

  setFocusedPane: (workspaceId, paneId) => set((state) => ({
    workspaces: state.workspaces.map((w) =>
      w.id === workspaceId ? { ...w, focusedPaneId: paneId } : w,
    ),
  })),

  cycleTabInFocusedPane: (workspaceId, direction) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      // Resolve the target pane: explicit focused one, or the first pane in
      // the layout as fallback (layouts always have ≥1 pane after compact).
      let paneId = w.focusedPaneId ?? null;
      let target = paneId ? findPane(w.layout, paneId) : null;
      if (!target) {
        const firstPane = findFirstPane(w.layout);
        if (!firstPane) return w;
        paneId = firstPane.id;
        target = findPane(w.layout, paneId);
      }
      if (!target || target.pane.type !== 'pane') return w;
      // Cycle in the order the strip SHOWS — grouped by zone (AI, terminals,
      // browsers) — not raw insertion order, or Ctrl+Tab would jump between zones.
      const tabs = zoneOrdered(target.pane.tabIds as string[], w.allTabs);
      if (tabs.length < 2) return w;
      const currentIdx = Math.max(0, tabs.indexOf(target.pane.activeTabId));
      const nextIdx = (currentIdx + direction + tabs.length) % tabs.length;
      const nextTabId = tabs[nextIdx];
      const newLayout = JSON.parse(JSON.stringify(w.layout));
      const t = findPane(newLayout, paneId!);
      if (t && t.pane.type === 'pane') t.pane.activeTabId = nextTabId;
      return { ...w, layout: newLayout, focusedPaneId: paneId };
    }),
  })),

  splitPane: (workspaceId, paneId, tabId, direction, side) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      if (!w.allTabs[tabId]) return w; // not a tab of ours (dragged text, a file name…)

      // Reject no-op: dragging the only tab of a single-tab pane onto its own
      // edge would just create an empty source pane that gets cleaned up,
      // which looks like nothing happened.
      const sourcePane = findPaneByTab(w.layout, tabId);
      if (sourcePane && sourcePane.id === paneId && sourcePane.tabIds.length === 1) {
        return w;
      }

      const newLayout = JSON.parse(JSON.stringify(w.layout));
      const target = findPane(newLayout, paneId);
      if (!target) return w;

      const { pane, parent, index } = target;
      const stamp = Date.now();
      const newPaneId = `pane-${stamp}-${Math.random().toString(36).slice(2, 7)}`;
      const newPane: LayoutNode = { id: newPaneId, type: 'pane', tabIds: [tabId], activeTabId: tabId };

      // Remove tab from original location (after we captured target by id)
      removeTabFromLayout(newLayout, tabId);

      let nextLayout: LayoutNode;
      if (!parent) {
        // Splitting the root
        const children = side === 'before' ? [newPane, newLayout] : [newLayout, newPane];
        nextLayout = {
          id: `split-${stamp}`,
          type: 'split',
          direction,
          children,
          sizes: [50, 50]
        };
      } else {
        if (parent.direction === direction) {
          parent.children.splice(side === 'before' ? index : index + 1, 0, newPane);
          parent.sizes = parent.children.map(() => 100 / parent.children.length);
        } else {
          const oldPane = pane;
          const children = side === 'before' ? [newPane, oldPane] : [oldPane, newPane];
          parent.children[index] = {
            id: `split-${stamp}`,
            type: 'split',
            direction,
            children,
            sizes: [50, 50]
          };
        }
        nextLayout = newLayout;
      }

      return { ...w, layout: ensureRoot(compactLayout(nextLayout)) };
    }),
  })),

  moveTab: (workspaceId, tabId, targetPaneId) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      if (!w.allTabs[tabId]) return w;

      const newLayout = JSON.parse(JSON.stringify(w.layout));

      // Remove from old
      removeTabFromLayout(newLayout, tabId);

      // Add to new
      const target = findPane(newLayout, targetPaneId);
      if (target && target.pane.type === 'pane') {
        target.pane.tabIds.push(tabId);
        target.pane.activeTabId = tabId;
      }

      return { ...w, layout: ensureRoot(compactLayout(newLayout)) };
    }),
  })),

  reorderTab: (workspaceId, paneId, tabId, targetTabId, side) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId || tabId === targetTabId) return w;
      const newLayout = JSON.parse(JSON.stringify(w.layout));
      const target = findPane(newLayout, paneId);
      if (!target || target.pane.type !== 'pane') return w;
      const ids = (target.pane.tabIds as string[]).filter((x) => x !== tabId);
      if (ids.length === target.pane.tabIds.length) return w; // tabId isn't in this pane
      const at = ids.indexOf(targetTabId);
      if (at < 0) return w;
      ids.splice(side === 'before' ? at : at + 1, 0, tabId);
      target.pane.tabIds = ids;
      target.pane.activeTabId = tabId;
      return { ...w, layout: newLayout };
    }),
  })),

  updateLayout: (workspaceId, layout) => set((state) => ({
    workspaces: state.workspaces.map((w) =>
      w.id === workspaceId ? { ...w, layout } : w
    ),
  })),

  toggleFullscreenPane: (workspaceId, paneId) => set((state) => ({
    workspaces: state.workspaces.map((w) =>
      w.id === workspaceId
        ? { ...w, fullscreenPaneId: w.fullscreenPaneId === paneId ? null : paneId }
        : w
    ),
  })),

  detachTab: (workspaceId, tabId) => set((state) => ({
    workspaces: state.workspaces.map((w) => {
      if (w.id !== workspaceId) return w;
      const newLayout = JSON.parse(JSON.stringify(w.layout));
      removeTabFromLayout(newLayout, tabId);
      const newAllTabs = { ...w.allTabs };
      delete newAllTabs[tabId];
      return { ...w, layout: ensureRoot(compactLayout(newLayout)), allTabs: newAllTabs };
    }),
  })),

  panelWidths: {},
  setPanelWidth: (panel, width) => set((state) => ({
    panelWidths: { ...state.panelWidths, [panel]: width },
  })),

  sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
  setSidebarWidth: (width) => set({
    sidebarWidth: Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width))),
  }),

  projectStatuses: {},
  setProjectStatus: (path, active) => set((state) => ({
    projectStatuses: { ...state.projectStatuses, [path]: active }
  })),

  gitBranches: {},
  setGitBranch: (path, branch) => set((state) => {
    // No-op when unchanged: this runs every 10s for every workspace and a
    // fresh object each time would re-render the whole sidebar for nothing.
    if (state.gitBranches[path] === (branch ?? undefined)) return state;
    const next = { ...state.gitBranches };
    if (branch) next[path] = branch; else delete next[path];
    return { gitBranches: next };
  }),

  agentStatus: {},
  setAgentStatus: (sessionId, status) => set((state) => {
    // Return the SAME state ref when unchanged. Returning {} would still make
    // Zustand build a new state object and notify every subscriber (e.g. the
    // Sidebar) — re-rendering on each PTY chunk / keystroke and causing lag.
    if (state.agentStatus[sessionId] === status) return state;
    return { agentStatus: { ...state.agentStatus, [sessionId]: status } };
  }),

  agentUnread: {},
  setAgentUnread: (sessionId, unread) => set((state) => {
    if (!!state.agentUnread[sessionId] === unread) return state; // true no-op
    const next = { ...state.agentUnread };
    if (unread) next[sessionId] = true; else delete next[sessionId];
    return { agentUnread: next };
  }),

  activeView: 'dashboard',
  setActiveView: (view) => set({ activeView: view }),

  openPanels: [],
  togglePanel: (panel) => set((state) => ({
    openPanels: state.openPanels.includes(panel)
      ? state.openPanels.filter((p) => p !== panel)
      : [...state.openPanels, panel],
  })),
  openPanel: (panel) => set((state) =>
    state.openPanels.includes(panel) ? state : { openPanels: [...state.openPanels, panel] }
  ),
  closePanel: (panel) => set((state) => ({
    openPanels: state.openPanels.filter((p) => p !== panel),
  })),
}), {
  // ── Session persistence ────────────────────────────────────────────────
  // Saves the open workspaces, their split layout, every tab (type, title,
  // COLOR, shell, and Claude agentSessionId) and the active view to
  // localStorage, so closing the app or rebooting restores the exact set of
  // projects + conversations + tab colors on next launch. Live, non-restorable
  // runtime state (PTY status, unread flags, project running-status) is
  // deliberately excluded — it's rebuilt from scratch as terminals re-spawn.
  name: 'equilibrium-workspace-session',
  version: 4,
  // v1 -> v2: the Cheat Sheet view was removed. A session persisted while it
  // was open would otherwise restore to a view that no longer renders, i.e.
  // a blank window. Rewriting it here also drops the last stored trace of
  // that view from the session file on the next save.
  // v2 -> v3: the first tab of a project workspace stopped being "the Claude
  // conversation list" and became the workspace's own dashboard (conversations
  // AND addresses). Sessions saved before that carry the old title, and a tab
  // title is never recomputed at runtime — so rename it here, once.
  // v3 -> v4: WSL support was dropped — everything runs in PowerShell. Names
  // carried the environment (" · PS", " · WSL", "Workspace · PS"); strip it,
  // move any leftover WSL terminal to PowerShell, and drop the per-tab
  // environment field.
  // Layouts saved with a stray empty half (see pruneUnknownTabs) heal at load.
  onRehydrateStorage: () => (state) => {
    if (!state) return;
    const workspaces = state.workspaces.map(pruneUnknownTabs);
    if (workspaces.some((w, i) => w !== state.workspaces[i])) {
      setTimeout(() => useWorkspaceStore.setState({ workspaces }), 0);
    }
  },
  migrate: (persisted, version) => {
    const state = persisted as
      | {
          activeView?: string;
          workspaces?: {
            name?: string;
            allTabs?: Record<string, TabConfig & { agentEnv?: string }>;
            metadata?: Record<string, unknown>;
          }[];
        }
      | undefined;
    if (!state) return state as never;
    if (version < 2 && state.activeView === 'cheatsheet') {
      state.activeView = 'dashboard';
    }
    if (version < 3) {
      for (const w of state.workspaces ?? []) {
        for (const tab of Object.values(w.allTabs ?? {})) {
          if (tab.type === 'ai-dashboard' && tab.title?.startsWith('Claude')) {
            tab.title = tab.title.replace(/^Claude/, 'Workspace');
          }
        }
      }
    }
    if (version < 4) {
      const envSuffix = / · (PS|WSL)$/;
      for (const w of state.workspaces ?? []) {
        if (w.name) w.name = w.name.replace(envSuffix, '');
        if (w.metadata) delete w.metadata.agentShell;
        for (const tab of Object.values(w.allTabs ?? {})) {
          delete tab.agentEnv;
          if (tab.title) tab.title = tab.title.replace(envSuffix, '');
          if (tab.shell === 'wsl' || tab.shell === 'wsl.exe') {
            tab.shell = 'powershell.exe';
            if (tab.title === 'WSL') tab.title = 'PowerShell';
          }
        }
      }
    }
    return state as never;
  },
  // File-backed via Rust, NOT localStorage. localStorage is scoped to the
  // page origin INCLUDING the port, and release builds serve the UI from
  // http://localhost:<random port> — a different (empty) storage bucket on
  // every launch, which is why session restore silently never worked in
  // installed builds. The session JSON now lives in the app-data dir next to
  // the rest of the config. getItem falls back to localStorage once so an
  // existing dev session migrates instead of vanishing.
  // SSR/build-safe: Next.js prerenders this in Node where window/invoke are
  // undefined — a no-op store is used there; the real one runs in the webview.
  storage: createJSONStorage(() =>
    typeof window !== 'undefined'
      ? {
          getItem: async (name: string): Promise<string | null> => {
            // Extra windows (Ctrl+N) start from the main window's list and
            // then follow it live (lib/workspaceSync.ts).
            try {
              const fromFile = await invoke<string | null>('session_load');
              if (fromFile) return fromFile;
            } catch (e) {
              console.error('[workspaceStore] session_load failed:', e);
            }
            // One-time migration path from the pre-file localStorage era.
            return isMainWindow() ? window.localStorage.getItem(name) : null;
          },
          setItem: async (_name: string, value: string): Promise<void> => {
            if (!isMainWindow()) return;
            // Nothing is written before the saved list has been read: a
            // change in the first instants (a status, a sync from another
            // window) would otherwise save the empty starting list over it.
            if (!useWorkspaceStore.persist?.hasHydrated()) return;
            try {
              await invoke('session_save', { value });
            } catch (e) {
              console.error('[workspaceStore] session_save failed:', e);
            }
          },
          removeItem: async (_name: string): Promise<void> => {
            if (!isMainWindow()) return;
            try {
              await invoke('session_save', { value: '' });
            } catch (e) {
              console.error('[workspaceStore] session clear failed:', e);
            }
          },
        }
      : { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }
  ),
  partialize: (state) => ({
    workspaces: state.workspaces.map((w) => ({
      ...w,
      fullscreenPaneId: null, // never restore stuck in fullscreen
      allTabs: Object.fromEntries(
        Object.entries(w.allTabs).map(([id, tab]) => [id, toRestorableTab(tab)])
      ),
    })),
    activeWorkspaceId: state.activeWorkspaceId,
    activeView: state.activeView,
    panelWidths: state.panelWidths,
    sidebarWidth: state.sidebarWidth,
    // Keep the green "finished, not read yet" ring across restarts, but
    // only for conversations that still have an open tab.
    agentUnread: Object.fromEntries(
      Object.keys(state.agentUnread)
        .filter((id) => state.workspaces.some((w) =>
          Object.values(w.allTabs).some((t) => t.agentSessionId === id)))
        .map((id) => [id, true])
    ),
  }),
}));
