import { LayoutDashboard, FolderClosed, Github, Globe, Terminal, Plus, X, ListTodo, ChevronDown, ChevronRight, ChevronUp, History, Sparkles, Clock, Pause, NotebookPen, SearchCheck, Layers, GitBranch, GripVertical } from "lucide-react";
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useState, useEffect } from 'react';
import {
  useWorkspaceStore,
  Workspace,
  LayoutNode,
  TabConfig,
  TabColor,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
} from '@/app/store/workspaceStore';
import { useTimeStore } from '@/app/store/timeStore';
import { isMainWindow, useTabOwners, heldElsewhere, HATCH_STYLE, windowName } from '@/lib/appWindow';
import { BackdateStartModal } from './ProjectCard';
import { invoke } from '@tauri-apps/api/core';
import SidebarAddressGroup from './SidebarAddressGroup';
import AppLogo from './AppLogo';
import AliasIcon from './AliasIcon';
import AddShortcutButton from './AddShortcutButton';
import { SETTINGS_CHANGED } from '@/lib/settings';
import EditShortcutButton from './EditShortcutButton';
import { flashClick } from '@/lib/clickFlash';
import { ProjectAlias, PROJECTS_CHANGED, aliasTarget, openAlias, removeProjectAlias } from '@/lib/aliases';
import { usePortStore } from '@/app/store/portStore';
import { useCheckStore, useChecks, isDue } from '@/app/store/checkStore';

/** The line between two groups of a workspace's rail. Inset from the rail's
 *  own left border so the two never touch and read as one bent line. */
/** One project card in the sidebar, movable by its grip (top left). Its
 *  conversations and tabs go with it: they are part of the same workspace. */
function SortableWorkspace({ id, children }: { id: string; children: (grip: React.ReactNode) => React.ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  const grip = (
    <button
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      title="Drag to move this project"
      className="shrink-0 -ml-1 touch-none cursor-grab active:cursor-grabbing text-white/25 hover:text-white/70 transition-colors"
    >
      <GripVertical size={12} />
    </button>
  );
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        position: 'relative',
        zIndex: isDragging ? 50 : undefined,
        opacity: isDragging ? 0.7 : 1,
      }}
    >
      {children(grip)}
    </div>
  );
}

function GroupRule() {
  return <div aria-hidden className="my-2 ml-1 mr-2 border-t border-white/15" />;
}

// Background+text classes per tab color, for the Claude sub-tab rows in the
// sidebar. Mirrors TabPane's TAB_COLOR_CLASSES so a tab tinted green there
// reads as the same green here. `active` = the user is currently viewing
// this tab; `inactive` = it exists but is in the background.
const SUB_TAB_COLOR_CLASSES: Record<Exclude<TabColor, 'default'>, { active: string; inactive: string }> = {
  green:  { active: 'bg-emerald-600/40 text-emerald-50', inactive: 'bg-emerald-600/10 text-emerald-200/70 hover:bg-emerald-600/20 hover:text-emerald-50' },
  red:    { active: 'bg-rose-600/40 text-rose-50',     inactive: 'bg-rose-600/10 text-rose-200/70 hover:bg-rose-600/20 hover:text-rose-50' },
  pink:   { active: 'bg-pink-400/40 text-pink-50',     inactive: 'bg-pink-400/10 text-pink-100/70 hover:bg-pink-400/20 hover:text-pink-50' },
  blue:   { active: 'bg-blue-600/40 text-blue-50',     inactive: 'bg-blue-600/10 text-blue-200/70 hover:bg-blue-600/20 hover:text-blue-50' },
  orange: { active: 'bg-orange-500/40 text-orange-50', inactive: 'bg-orange-500/10 text-orange-100/70 hover:bg-orange-500/20 hover:text-orange-50' },
  purple: { active: 'bg-violet-600/40 text-violet-50', inactive: 'bg-violet-600/10 text-violet-200/70 hover:bg-violet-600/20 hover:text-violet-50' },
  cyan:   { active: 'bg-cyan-500/40 text-cyan-50',     inactive: 'bg-cyan-500/10 text-cyan-100/70 hover:bg-cyan-500/20 hover:text-cyan-50' },
};

// Small right-side dot shown on the ACTIVE conversation row when the tab has
// a custom color — the active row itself always wears the blue gradient, so
// the tab color is carried by this dot instead of the row background.
const TAB_COLOR_DOT: Record<Exclude<TabColor, 'default'>, string> = {
  green: 'bg-emerald-400',
  red: 'bg-rose-400',
  pink: 'bg-pink-400',
  blue: 'bg-blue-400',
  orange: 'bg-orange-400',
  purple: 'bg-violet-400',
  cyan: 'bg-cyan-400',
};

// Swatches for the right-click color picker on conversation rows — same set
// as TabPane's tab color menu so both entry points feel identical.
const COLOR_SWATCHES: { value: TabColor; label: string; dot: string }[] = [
  { value: 'default', label: 'Default', dot: 'bg-white/20' },
  { value: 'green',   label: 'Green',   dot: 'bg-emerald-500' },
  { value: 'red',     label: 'Red',     dot: 'bg-rose-500' },
  { value: 'pink',    label: 'Pink',    dot: 'bg-pink-400' },
  { value: 'blue',    label: 'Blue',    dot: 'bg-blue-500' },
  { value: 'orange',  label: 'Orange',  dot: 'bg-orange-500' },
  { value: 'purple',  label: 'Purple',  dot: 'bg-violet-500' },
  { value: 'cyan',    label: 'Cyan',    dot: 'bg-cyan-500' },
];

// Return the pane node containing a given tab id (or null), so we can check
// whether that pane currently has the tab activated — i.e. the user is
// actually looking at this tab right now. A workspace with split panes can
// have several panes active simultaneously, so we check per-pane.
function findContainingPane(node: LayoutNode, tabId: string): LayoutNode | null {
  if (node.type === 'pane') return node.tabIds.includes(tabId) ? node : null;
  for (const child of node.children) {
    const found = findContainingPane(child, tabId);
    if (found) return found;
  }
  return null;
}

// Walk the layout tree to find which pane currently holds a given tab.
function findPaneIdForTab(node: LayoutNode, tabId: string): string | null {
  if (node.type === 'pane') {
    return node.tabIds.includes(tabId) ? node.id : null;
  }
  for (const child of node.children) {
    const found = findPaneIdForTab(child, tabId);
    if (found) return found;
  }
  return null;
}

// Working → amber spinner. Finished-but-unread → green dot (notification).
// Read/idle → nothing.
// Agent status (working / finished-unread) is rendered as a ring around the
// row or pill — see .ai-ring-* in globals.css.
// Git speaks English and in git terms. The one refusal that actually happens
// here — a dirty working tree blocking the switch — gets said plainly instead.
function friendlyGitError(raw: string): string {
  if (/would be overwritten|local changes|commit your changes/i.test(raw)) {
    return "Can't switch branches: commit your current changes first.";
  }
  return raw;
}

function aiRingClass(working: boolean, unread: boolean): string {
  return working ? 'ai-ring-working' : unread ? 'ai-ring-done' : '';
}

interface SidebarProps {
  activeView: string;
  onNavigate: (view: string) => void;
}

export default function Sidebar({ activeView, onNavigate }: SidebarProps) {
  useChecks();
  const checksDue = useCheckStore((s) => s.checks.filter((c) => isDue(c, s.now)).length);
  const moveWorkspace = useWorkspaceStore((s) => s.moveWorkspace);
  // A small move first, so a plain click on the grip stays a click.
  const dragSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const onWorkspaceDragEnd = (e: DragEndEvent) => {
    if (e.over && e.active.id !== e.over.id) moveWorkspace(String(e.active.id), String(e.over.id));
  };
  const { workspaces, activeWorkspaceId, setActiveWorkspace, addWorkspace, removeWorkspace, renameWorkspace, projectStatuses, gitBranches, setGitBranch, agentStatus, agentUnread, setActiveTab, renameTab, setTabColor, removeTab } = useWorkspaceStore();
  // Addresses live in their own store; the rail needs the count to know
  // whether to draw a rule above that group.
  const addressesByProject = usePortStore((s) => s.addresses);
  // Clamped on read as well as on write: a width restored from an older
  // session file never went through setSidebarWidth.
  const sidebarWidth = useWorkspaceStore((s) =>
    Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, s.sidebarWidth || SIDEBAR_DEFAULT_WIDTH))
  );
  const setSidebarWidth = useWorkspaceStore((s) => s.setSidebarWidth);
  // Width resize: dragging moves a guide line and the width lands on release.
  // Same reason as the workspace's side panels — resizing continuously would
  // re-lay out every terminal in the window on each mouse move.
  const [widthDrag, setWidthDrag] = useState<{ startX: number; x: number } | null>(null);

  const startWidthDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const x = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, e.clientX));
    setWidthDrag({ startX: x, x });
  };
  const moveWidthDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    setWidthDrag((d) =>
      d ? { ...d, x: Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, e.clientX)) } : d
    );
  };
  const endWidthDrag = () => {
    // A plain click on the edge shouldn't nudge the width by the few pixels
    // between the border and where it was grabbed.
    if (widthDrag && Math.abs(widthDrag.x - widthDrag.startX) >= 2) setSidebarWidth(widthDrag.x);
    setWidthDrag(null);
  };

  // Right-click color picker for a conversation row (mirrors TabPane's).
  const [convColorMenu, setConvColorMenu] = useState<{ wId: string; tabId: string; top: number; left: number } | null>(null);
  // Branch switcher opened from the little branch button above a workspace.
  const [branchMenu, setBranchMenu] = useState<{ wId: string; path: string; top: number; left: number; list: string[]; busy?: boolean; error?: string } | null>(null);
  // Workspaces are expanded by default; we track the ones the user collapsed.
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(new Set());
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [projects, setProjects] = useState<any[]>([]);
  const [projectSearch, setProjectSearch] = useState("");
  const [dashboardConfig, setDashboardConfig] = useState<any>(null);
  const [filterActive, setFilterActive] = useState(false);
  const [editingWorkspaceId, setEditingWorkspaceId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [showShellModal, setShowShellModal] = useState(false);
  const [pendingProject, setPendingProject] = useState<any>(null);
  const [defaultAgentCommand, setDefaultAgentCommand] = useState("claude --dangerously-skip-permissions");

  useEffect(() => {
    invoke('get_projects').then((res: any) => setProjects(res)).catch(console.error);
    invoke('get_dashboard_config').then((res: any) => setDashboardConfig(res)).catch(console.error);
    // Re-read when the settings change (e.g. the first-launch Claude choice).
    const loadSettings = () =>
      invoke<any>('get_settings').then((res) => {
        if (res.default_agent_command) setDefaultAgentCommand(res.default_agent_command);
      }).catch(console.error);
    loadSettings();
    window.addEventListener(SETTINGS_CHANGED, loadSettings);
    return () => window.removeEventListener(SETTINGS_CHANGED, loadSettings);
  }, []);

  // Keep Claude tab names in sync with the conversation's ai-title. (Working/
  // idle status is detected in TerminalTab from the terminal's "to interrupt"
  // marker — file mtime/size are unreliable here because Windows updates them
  // lazily for files Claude holds open.)
  useEffect(() => {
    let cancelled = false;
    const refreshSessions = async () => {
      for (const w of useWorkspaceStore.getState().workspaces) {
        const projectPath = w.metadata?.projectPath;
        if (!projectPath) continue;
        // Branch label above the pill. Reading .git/HEAD is ~30 bytes, so it
        // rides the same 10s tick instead of earning its own timer.
        invoke<string | null>('git_branch', { path: projectPath })
          .then((b) => { if (!cancelled) setGitBranch(projectPath, b ?? null); })
          .catch(() => { /* not a repo — leave the label off */ });
        for (const tab of Object.values(w.allTabs)) {
          if (!tab.agentSessionId) continue;
          try {
            const meta = await invoke<any>('read_session_title', {
              projectPath,
              sessionId: tab.agentSessionId,
            });
            if (cancelled) return;
            if (!meta) continue;
            // Priority: Claude's native /rename > Equilibrium label > ai-title.
            // /rename wins because it's the most direct user intent — typed
            // inside Claude itself, in <home>/.claude/sessions/<pid>.json.
            const title = meta.claude_name || meta.label || meta.title;
            if (title && title !== '(untitled)' && title !== tab.title) {
              renameTab(w.id, tab.id, title);
            }
          } catch { /* transcript not ready yet — leave name as-is */ }
        }
      }
    };
    refreshSessions();
    const iv = setInterval(refreshSessions, 10000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [renameTab, setGitBranch]);

  const handleAddWorkspace = (project?: any, shell?: string, isBrowser?: boolean) => {
    console.log('[Sidebar] handleAddWorkspace:', { project, shell, isBrowser });
    if (!shell && !isBrowser) {
      setPendingProject(project || null);
      setShowShellModal(true);
      setShowAddMenu(false);
      return;
    }

    const workspaceId = crypto.randomUUID();
    const tabId = crypto.randomUUID();
    const paneId = crypto.randomUUID();
    
    addWorkspace({
      id: workspaceId,
      name: project ? project.name : isBrowser ? 'Browser Workspace' : 'Terminal',
      layout: {
        id: paneId,
        type: 'pane',
        tabIds: [tabId],
        activeTabId: tabId
      },
      allTabs: {
        [tabId]: {
          id: tabId,
          type: isBrowser ? 'browser' : 'terminal',
          title: isBrowser ? 'Browser' : 'PowerShell',
          cwd: project ? project.path : undefined,
          url: project?.port ? `http://localhost:${project.port}` : undefined,
          shell,
          initialCommand: project ? defaultAgentCommand : undefined
        }
      },
      metadata: project ? {
        projectPath: project.path,
        defaultPort: project.port
      } : undefined
    });
    setShowAddMenu(false);
    setShowShellModal(false);
    setPendingProject(null);
    onNavigate('workspaces');
  };

  const toggleExpanded = (id: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Terminal tabs live in another window are hatched; opening one asks first.
  const tabOwners = useTabOwners();
  const heldBy = (t: TabConfig) => (t.type === 'terminal' ? heldElsewhere(t.id, tabOwners) : null);
  const heldTitle = (t: TabConfig) => {
    const h = heldBy(t);
    return h ? `${t.title} · active in ${windowName(h)}` : t.title;
  };

  // Activate a specific Claude conversation tab from the sidebar tree. A
  // tab live in another window shows here hatched, with its "Use it here"
  // button (TabPane): no question asked on the click itself.
  const openClaudeTab = async (w: Workspace, tab: TabConfig) => {
    const paneId = findPaneIdForTab(w.layout, tab.id);
    setActiveWorkspace(w.id);
    if (paneId) setActiveTab(w.id, tab.id, paneId);
    onNavigate('workspaces');
  };

  return (
    <aside
      style={{ width: sidebarWidth }}
      className="glass-sidebar h-full px-3 py-6 flex flex-col z-50 relative shrink-0"
    >
      {/* Right edge: drag to resize, double-click for the default width. The
          sidebar sits at x=0, so the pointer's own x is the width. */}
      <div
        onPointerDown={startWidthDrag}
        onPointerMove={moveWidthDrag}
        onPointerUp={endWidthDrag}
        onPointerCancel={endWidthDrag}
        onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
        title="Drag to resize · double-click: default width"
        className="absolute right-0 top-0 bottom-0 w-1.5 translate-x-1/2 z-[60] cursor-col-resize touch-none hover:bg-brand/40 transition-colors"
      />
      {widthDrag && (
        <>
          {/* Full-window layer so the cursor stays a resize cursor and nothing
              else reacts to the pointer while dragging. */}
          <div className="fixed inset-0 z-[400] cursor-col-resize" />
          <div
            className="fixed top-0 bottom-0 w-px bg-brand z-[401] pointer-events-none"
            style={{ left: widthDrag.x }}
          />
        </>
      )}
      <div className="mb-8 flex items-center space-x-3 px-2">
        <AppLogo className="w-8 h-8 rounded-lg flex-shrink-0" />
        <span className="text-xl font-bold tracking-tight text-ink">Equilibrium</span>
      </div>

      {/* min-h-0 is what makes the workspace list scrollable: a flex child
          defaults to min-height:auto, so without it this nav refuses to
          shrink below its content and the overflow-y-auto below never
          gets a bounded height to scroll inside. */}
      <nav className="flex-1 min-h-0 flex flex-col gap-6">
        {/* Main Nav: icons only, side by side, wrapping to the sidebar's
            width; the name shows on hover. */}
        <div className="flex flex-wrap gap-1 px-2">
          <NavItem
            icon={<LayoutDashboard size={20} />}
            label="Dashboard"
            active={activeView === 'dashboard'}
            onClick={() => onNavigate('dashboard')}
          />
          {/* Time is tracked by the main window only. */}
          {isMainWindow() && (
            <NavItem
              icon={<Clock size={20} />}
              label="Time"
              active={activeView === 'time'}
              onClick={() => onNavigate('time')}
            />
          )}
          <NavItem
            icon={<ListTodo size={20} />}
            label="To Do"
            active={activeView === 'todo'}
            onClick={() => onNavigate('todo')}
          />
          <NavItem
            icon={<NotebookPen size={20} />}
            label="Notes"
            active={activeView === 'notes'}
            onClick={() => onNavigate('notes')}
          />
          <NavItem
            icon={<SearchCheck size={20} />}
            label="Checks"
            badge={checksDue}
            active={activeView === 'checks'}
            onClick={() => onNavigate('checks')}
          />
          <NavItem
            icon={<Layers size={20} />}
            label="Artifacts"
            active={activeView === 'artifacts'}
            onClick={() => onNavigate('artifacts')}
          />
        </div>

        {/* Workspaces Section */}
        <div className="flex flex-col flex-1 min-h-0">
          <div className="flex items-center justify-between px-4 mb-1.5 relative z-[100]">
            <span className="text-xs font-semibold text-ink-faint uppercase tracking-wider">Workspaces</span>
            <div className="relative">
              <button 
                onClick={() => setShowAddMenu(!showAddMenu)}
                className="text-white/40 hover:text-white transition-colors"
                title="Add Workspace"
              >
                <Plus size={16} />
              </button>
              
              {showAddMenu && (
                <>
                  <div className="fixed inset-0 z-[150] bg-black/40 backdrop-blur-sm" onClick={() => setShowAddMenu(false)}></div>
                  <div className="fixed top-20 left-72 w-[340px] bg-[#1c1c1f]/95 backdrop-blur-2xl border border-white/10 rounded-[10px] shadow-[0_30px_60px_rgba(0,0,0,0.7)] z-[200] overflow-hidden animate-in fade-in slide-in-from-left-4 duration-300">
                    <div className="p-5 border-b border-white/5">
                      <h3 className="text-sm font-bold text-white tracking-tight flex items-center gap-2">
                        <Plus size={16} className="text-brand-light" /> Create Workspace
                      </h3>
                    </div>

                    <div className="p-4 space-y-4">
                      <button 
                        onClick={() => handleAddWorkspace()}
                        className="w-full flex items-center gap-3 p-3 rounded-lg bg-white/5 hover:bg-white/10 border border-white/5 transition-all group"
                      >
                        <div className="p-2 rounded-lg bg-white/5 text-white/70 group-hover:bg-brand/20 group-hover:text-brand-light transition-colors">
                          <Terminal size={18} />
                        </div>
                        <div className="text-left">
                          <span className="block text-sm font-medium text-white">New Blank Session</span>
                          <span className="text-[10px] text-white/30">Manual configuration</span>
                        </div>
                      </button>

                      <div className="relative">
                        <div className="flex items-center justify-between mb-3 px-1">
                          <div className="text-[10px] font-bold text-white/30 uppercase tracking-[0.2em]">Project Workspaces</div>
                          <button 
                            onClick={() => setFilterActive(!filterActive)}
                            className={`text-[9px] font-bold uppercase tracking-wider px-2 py-1 rounded-md transition-all ${filterActive ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-white/5 text-white/30 border border-transparent hover:border-white/10'}`}
                          >
                            {filterActive ? '● Running Only' : 'Show All'}
                          </button>
                        </div>
                        
                        <input 
                          type="text"
                          placeholder="Search projects..."
                          value={projectSearch}
                          onChange={(e) => setProjectSearch(e.target.value)}
                          className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-brand/50 mb-3"
                        />
                        
                        <div className="max-h-[400px] overflow-y-auto custom-scrollbar space-y-4 pr-1">
                          {dashboardConfig?.sections.map((section: any) => {
                            const sectionProjects = section.project_paths
                              .map((path: string) => projects.find(p => p.path === path))
                              .filter((p: any) => p && p.name.toLowerCase().includes(projectSearch.toLowerCase()))
                              .filter((p: any) => !filterActive || projectStatuses[p.path]);

                            if (sectionProjects.length === 0) return null;

                            return (
                              <div key={section.id} className="space-y-1.5">
                                <div className="flex items-center gap-2 px-1 mb-2">
                                  <div className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: section.color }} />
                                  <span className="text-[9px] font-bold text-white/20 uppercase tracking-widest">{section.title}</span>
                                </div>
                                {sectionProjects.map((p: any) => {
                                  const isActive = projectStatuses[p.path];
                                  return (
                                    <button 
                                      key={p.path}
                                      onClick={() => handleAddWorkspace(p)}
                                      className="w-full text-left px-3 py-2 rounded-lg text-sm text-gray-300 hover:bg-white/10 hover:text-white transition-all flex items-center gap-3 group"
                                    >
                                      <div className={`w-6 h-6 rounded flex items-center justify-center text-[10px] font-bold transition-all ${isActive ? 'bg-emerald-500/20 text-emerald-400 shadow-[0_0_10px_rgba(16,185,129,0.2)]' : 'bg-white/5 text-white/40'}`}>
                                        {p.name.charAt(0)}
                                      </div>
                                      <span className="truncate flex-1 font-medium">{p.name}</span>
                                      {isActive && (
                                        <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shadow-[0_0_8px_rgba(16,185,129,0.5)]" />
                                      )}
                                      <div className="opacity-0 group-hover:opacity-100 transition-opacity">
                                        <Plus size={12} className="text-white/40" />
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            );
                          })}
                          
                          {/* Fallback for projects not in any section */}
                          {(() => {
                            const categorizedPaths = new Set(dashboardConfig?.sections.flatMap((s: any) => s.project_paths) || []);
                            const uncategorized = projects
                              .filter(p => !categorizedPaths.has(p.path))
                              .filter(p => p.name.toLowerCase().includes(projectSearch.toLowerCase()))
                              .filter(p => !filterActive || projectStatuses[p.path]);
                            
                            if (uncategorized.length === 0) return null;

                            return (
                              <div className="space-y-1.5 pt-2 border-t border-white/5">
                                <div className="flex items-center gap-2 px-1 mb-2">
                                  <div className="w-1.5 h-1.5 rounded-full bg-white/10" />
                                  <span className="text-[9px] font-bold text-white/20 uppercase tracking-widest">Uncategorized</span>
                                </div>
                                {uncategorized.map((p: any) => {
                                  const isActive = projectStatuses[p.path];
                                  return (
                                    <button 
                                      key={p.path}
                                      onClick={() => handleAddWorkspace(p)}
                                      className="w-full text-left px-3 py-2 rounded-lg text-sm text-gray-300 hover:bg-white/10 hover:text-white transition-all flex items-center gap-3 group"
                                    >
                                      <div className={`w-6 h-6 rounded flex items-center justify-center text-[10px] font-bold transition-all ${isActive ? 'bg-emerald-500/20 text-emerald-400' : 'bg-white/5 text-white/40'}`}>
                                        {p.name.charAt(0)}
                                      </div>
                                      <span className="truncate flex-1 font-medium">{p.name}</span>
                                      {isActive && (
                                        <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
          
          {/* The 3px inset is clearance for the AI status ring, which is an
              `outline` plus a `::before` at inset:-2px — both paint outside
              the pill's box and would be shaved off by `overflow-y-auto`.
              Vertical padding matters as much as horizontal: without it the
              first workspace loses the top of its ring, and the last one the
              bottom. The header above gives back the 3px so the gap under
              "Workspaces" stays where it was. */}
          <div className="space-y-3 overflow-y-auto custom-scrollbar p-[3px]">
            <DndContext sensors={dragSensors} collisionDetection={closestCenter} onDragEnd={onWorkspaceDragEnd}>
            <SortableContext items={workspaces.map((w) => w.id)} strategy={verticalListSortingStrategy}>
            {workspaces.map(w => {
              const isActive = activeView === 'workspaces' && activeWorkspaceId === w.id;
              const claudeTabs = Object.values(w.allTabs).filter(t => t.agentSessionId);
              const hasClaude = claudeTabs.length > 0;
              const expanded = !collapsedWorkspaces.has(w.id);
              const anyWorking = claudeTabs.some(t => agentStatus[t.agentSessionId!] === 'working');
              const anyUnread = claudeTabs.some(t => agentUnread[t.agentSessionId!]);
              const branch = w.metadata?.projectPath ? gitBranches[w.metadata.projectPath] : undefined;
              // The expanded rail is grouped by kind: conversations, plain
              // terminals, browsers, then the project's addresses. A project
              // workspace always has the last group (even with zero tabs
              // open), so the expand badge can't be hidden on `hasClaude`.
              const termTabs = Object.values(w.allTabs).filter(t => t.type === 'terminal' && !t.agentSessionId);
              const webTabs = Object.values(w.allTabs).filter(t => t.type === 'browser');
              const addressCount = w.metadata?.projectPath
                ? (addressesByProject[w.metadata.projectPath]?.length ?? 0)
                : 0;
              const hasContent =
                hasClaude || termTabs.length > 0 || webTabs.length > 0 || addressCount > 0;
              // Rows for terminals and browsers: same shape as a conversation
              // row (click = show, hover = close) minus the AI-only parts.
              const renderPlainTab = (t: TabConfig, Icon: typeof Terminal) => {
                const pane = findContainingPane(w.layout, t.id);
                const isTabActive =
                  pane !== null && pane.type === 'pane' &&
                  pane.activeTabId === t.id &&
                  activeView === 'workspaces' &&
                  activeWorkspaceId === w.id;
                return (
                  <div
                    key={t.id}
                    onClick={() => void openClaudeTab(w, t)}
                    title={heldTitle(t)}
                    style={heldBy(t) ? HATCH_STYLE : undefined}
                    className={`group/conv relative flex items-center gap-2 px-2 py-1 text-[11px] font-normal cursor-pointer transition-colors ${heldBy(t) ? 'opacity-50' : ''} ${
                      isTabActive ? 'bg-[#CDD3DB] text-[#14171C]' : 'text-white/35 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Icon size={10} className="shrink-0 opacity-70" />
                    <span className="truncate flex-1">{t.title}</span>
                    <span className="relative w-3 h-3 shrink-0">
                      <button
                        onClick={(e) => { e.stopPropagation(); removeTab(w.id, t.id); }}
                        title="Close tab"
                        className="absolute inset-0 flex items-center justify-center opacity-0 group-hover/conv:opacity-100 transition-opacity hover:bg-white/15 hover:text-white"
                      >
                        <X size={10} />
                      </button>
                    </span>
                  </div>
                );
              };
              return (
                <SortableWorkspace key={w.id} id={w.id}>{(grip) => (
                <div>
                  {/* Branch label — sits directly on top of the pill, left
                      aligned and deliberately quiet: it's context, not a
                      control. Absent when the folder isn't a git repo. */}
                  {branch && (
                    <button
                      title="Switch branch"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const path = w.metadata?.projectPath;
                        if (!path) return;
                        const r = e.currentTarget.getBoundingClientRect();
                        setBranchMenu({ wId: w.id, path, top: r.bottom + 4, left: r.left, list: [], busy: true });
                        try {
                          const list = await invoke<string[]>('git_branches', { path });
                          setBranchMenu((m) => (m && m.wId === w.id ? { ...m, list, busy: false } : m));
                        } catch (err) {
                          setBranchMenu((m) => (m && m.wId === w.id ? { ...m, busy: false, error: String(err) } : m));
                        }
                      }}
                      className="flex items-center gap-1 pl-2 pb-[2px] max-w-full text-[10px] leading-none text-ink-faint hover:text-ink transition-colors"
                    >
                      <GitBranch size={10} className="shrink-0" />
                      <span className="truncate">{branch}</span>
                    </button>
                  )}
                  {/* Workspace row: active = dark blue gradient (brand sky →
                      cyan family), inactive = gray raised surface — both
                      clearly distinct from the flat dark Claude sub-tab list
                      under it. Tab colors live on the per-tab rows below,
                      not on the workspace itself — coloring the workspace
                      was misleading (a single colored tab made the whole
                      project look colored). */}
                  <div
                    onClick={() => {
                      // Expand/collapse lives exclusively on the edge badge —
                      // clicking the pill opens the workspace on its dashboard
                      // tab (conversations + addresses), which is the workspace's
                      // home page. Workspaces without one (a bare terminal or
                      // browser workspace) just come to the front.
                      setActiveWorkspace(w.id);
                      const dash = Object.values(w.allTabs).find(t => t.type === 'ai-dashboard');
                      const dashPane = dash ? findPaneIdForTab(w.layout, dash.id) : null;
                      if (dash && dashPane) setActiveTab(w.id, dash.id, dashPane);
                      onNavigate('workspaces');
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setEditingWorkspaceId(w.id);
                      setEditingName(w.name);
                    }}
                    className={`
                      relative px-2 py-1.5 rounded-none border
                      transition-all duration-200 cursor-pointer group
                      ${isActive
                        ? "bg-[#2E353F] border-white/25 text-ink shadow-lg"
                        : "bg-surface-hi border-line text-ink-dim hover:border-white/15 hover:text-ink"}
                      ${hasContent && !expanded ? 'mb-5' : ''}
                      ${hasClaude ? `ai-ring-subtle ${aiRingClass(anyWorking, anyUnread)}` : ''}
                    `}
                  >
                    {/* Line 1 — the name gets the full width. */}
                    <div className="flex items-center gap-2">
                    {grip}
                    {editingWorkspaceId === w.id ? (
                      <input
                        autoFocus
                        type="text"
                        value={editingName}
                        onChange={(e) => setEditingName(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onBlur={() => {
                          if(editingName.trim()) renameWorkspace(w.id, editingName.trim());
                          setEditingWorkspaceId(null);
                        }}
                        onKeyDown={(e) => {
                          if(e.key === 'Enter') {
                            if(editingName.trim()) renameWorkspace(w.id, editingName.trim());
                            setEditingWorkspaceId(null);
                          } else if(e.key === 'Escape') {
                            setEditingWorkspaceId(null);
                          }
                        }}
                        className="flex-1 bg-black/50 text-sm text-white px-1 outline-none border border-white/40 rounded-none"
                      />
                    ) : (
                      <span className="font-semibold text-sm truncate flex-1 text-center select-none tracking-tight">{w.name}</span>
                    )}

                    </div>

                    {/* Line 2 — segmented action bar: chrono · backdate · close, then the shortcuts row. */}
                    <WorkspaceActionBar
                      workspaceId={w.id}
                      projectPath={w.metadata?.projectPath}
                      onClose={() => removeWorkspace(w.id)}
                    />

                    {/* Expand/collapse badge straddling the pill's bottom
                        edge — the ONLY control for the conversation list.
                        Chevron down = expand, up = collapse. White ring,
                        blue fill when the workspace is selected. */}
                    {hasContent && (
                      <button
                        onClick={(e) => { e.stopPropagation(); toggleExpanded(w.id); }}
                        onDoubleClick={(e) => e.stopPropagation()}
                        title={expanded ? 'Hide contents' : 'Show contents'}
                        className={`absolute -bottom-[18px] left-1/2 -translate-x-1/2 w-5 h-5 rounded-full border flex items-center justify-center cursor-pointer transition-colors ${
                          isActive
                            ? 'bg-[#2E353F] border-white/60 text-white hover:bg-[#39414D]'
                            : 'bg-surface-hi border-white/30 text-white/70 hover:border-white/60 hover:text-white'
                        }`}
                      >
                        {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </button>
                    )}
                  </div>

                  {hasContent && expanded && (
                    // Sub-tab list: smaller + dimmer than the workspace card
                    // so it reads as a child group, not another peer entry.
                    // pt-5 (not a margin on the pill) so the left rail runs
                    // uninterrupted from the pill's bottom edge down to the
                    // first conversation.
                    <div className="ml-[10px] pt-5 mb-1 border-l border-white/25 pl-1.5">
                      <div className="space-y-0.5">
                      {claudeTabs.map(t => {
                        const working = agentStatus[t.agentSessionId!] === 'working';
                        const unread = !!agentUnread[t.agentSessionId!];
                        // "Currently viewing this tab" = it's the activeTab of
                        // its pane AND the user is on the workspaces view of
                        // this workspace. Split layouts can have several panes
                        // active at once, so we check the tab's own pane.
                        const pane = findContainingPane(w.layout, t.id);
                        const isTabActive =
                          pane !== null && pane.type === 'pane' &&
                          pane.activeTabId === t.id &&
                          activeView === 'workspaces' &&
                          activeWorkspaceId === w.id;
                        const color = t.color && t.color !== 'default' ? t.color : null;
                        // The ACTIVE conversation is inverted: light grey
                        // ground, soft black text. No hue at all, so the only
                        // colors left in this rail are the per-tab dots. A
                        // custom tab color is demoted to that dot so the
                        // "you are here" row stays unmistakable. Inactive rows
                        // keep their tinted/plain treatment.
                        const rowClass = isTabActive
                          ? 'bg-[#CDD3DB] text-[#14171C]'
                          : color
                            ? SUB_TAB_COLOR_CLASSES[color].inactive
                            : 'text-white/35 hover:text-white hover:bg-white/5';
                        return (
                          <div
                            key={t.id}
                            onClick={() => void openClaudeTab(w, t)}
                            style={heldBy(t) ? HATCH_STYLE : undefined}
                            onContextMenu={(e) => {
                              // Right-click → color picker, same as tabs.
                              e.preventDefault();
                              e.stopPropagation();
                              setConvColorMenu({ wId: w.id, tabId: t.id, top: e.clientY + 4, left: e.clientX });
                            }}
                            title={heldTitle(t)}
                            className={`group/conv relative flex items-center gap-2 px-2 py-1 rounded-none text-[11px] font-normal cursor-pointer transition-colors ${heldBy(t) ? 'opacity-50' : ''} ${rowClass} ${aiRingClass(working, unread)}`}
                          >
                            {/* Sparkles inherits the row text color when the
                                row is tinted, so it matches the highlight. */}
                            <Sparkles size={10} className={`shrink-0 ${color || isTabActive ? 'opacity-80' : 'text-violet-300/50'}`} />
                            <span className="truncate flex-1">{t.title}</span>
                            {/* Right slot: the tab-color dot at rest, a close
                                button on hover — one occupies the other's spot
                                so the row never reflows. */}
                            <span className="relative w-3 h-3 shrink-0">
                              {isTabActive && color && (
                                <span
                                  className={`absolute inset-0 m-auto w-2 h-2 rounded-full transition-opacity group-hover/conv:opacity-0 ${TAB_COLOR_DOT[color]}`}
                                  title={`Tab color: ${color}`}
                                />
                              )}
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  removeTab(w.id, t.id);
                                }}
                                title="Close conversation"
                                className="absolute inset-0 flex items-center justify-center rounded-none opacity-0 group-hover/conv:opacity-100 transition-opacity hover:bg-white/15 hover:text-white"
                              >
                                <X size={10} />
                              </button>
                            </span>
                          </div>
                        );
                      })}
                      </div>

                      {/* Plain terminals, then browsers, then the project's
                          addresses. Each group is set off by a rule rather than
                          a gap alone: whitespace reads as "the list breathes",
                          a line reads as "different things". The rule is drawn
                          BEFORE a group and only when something precedes it,
                          so the rail never opens or closes on a stray line. */}
                      {termTabs.length > 0 && (
                        <>
                          {claudeTabs.length > 0 && <GroupRule />}
                          <div className="space-y-0.5">
                            {termTabs.map(t => renderPlainTab(t, Terminal))}
                          </div>
                        </>
                      )}
                      {webTabs.length > 0 && (
                        <>
                          {(claudeTabs.length > 0 || termTabs.length > 0) && <GroupRule />}
                          <div className="space-y-0.5">
                            {webTabs.map(t => renderPlainTab(t, Globe))}
                          </div>
                        </>
                      )}
                      {addressCount > 0 && (
                        <>
                          {(claudeTabs.length > 0 || termTabs.length > 0 || webTabs.length > 0) && (
                            <GroupRule />
                          )}
                          <div className="space-y-0.5">
                            <SidebarAddressGroup workspace={w} />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
                )}</SortableWorkspace>
              );
            })}
            </SortableContext>
            </DndContext>
            
            {workspaces.length === 0 && (
              <div className="px-4 py-6 text-center text-xs text-white/30">
                No workspaces yet.
              </div>
            )}
          </div>
        </div>
      </nav>

      {/* Shell Selection Modal */}
      {showShellModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm bg-[#18181b] border border-white/10 shadow-2xl p-8">
            <h3 className="text-sm font-bold text-white uppercase tracking-[0.2em] mb-1">
              {pendingProject ? pendingProject.name : 'New Workspace'}
            </h3>
            <p className="text-[10px] text-white/30 uppercase tracking-widest mb-8 font-bold">Select Environment</p>
            
            <div className="grid grid-cols-1 gap-2">
              <button 
                onClick={() => handleAddWorkspace(pendingProject, 'powershell.exe')}
                className="flex items-center gap-4 p-4 bg-white/[0.02] hover:bg-white/10 border border-white/5 transition-all group w-full"
              >
                <div className="p-2 bg-white/5 text-white/40 group-hover:text-white transition-colors">
                  <Terminal size={18} />
                </div>
                <div className="text-left">
                  <span className="block text-xs font-bold text-white/70 group-hover:text-white uppercase tracking-wider">PowerShell</span>
                  <span className="text-[9px] text-white/20 uppercase tracking-tight">Native Windows Terminal</span>
                </div>
              </button>

              <button 
                onClick={() => handleAddWorkspace(pendingProject, undefined, true)}
                className="flex items-center gap-4 p-4 bg-white/[0.02] hover:bg-white/10 border border-white/5 transition-all group w-full"
              >
                <div className="p-2 bg-white/5 text-white/40 group-hover:text-white transition-colors">
                  <Globe size={18} />
                </div>
                <div className="text-left">
                  <span className="block text-xs font-bold text-white/70 group-hover:text-white uppercase tracking-wider">Browser</span>
                  <span className="text-[9px] text-white/20 uppercase tracking-tight">Web Preview</span>
                </div>
              </button>
            </div>

            <button 
              onClick={() => setShowShellModal(false)}
              className="w-full mt-4 py-3 text-[9px] font-bold text-white/20 hover:text-white uppercase tracking-[0.3em] transition-colors border-t border-white/5"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ── Branch switcher (click the branch label above a workspace) ──── */}
      {branchMenu && (
        <>
          <div className="fixed inset-0 z-[150]" onClick={() => setBranchMenu(null)} />
          <div
            className="fixed bg-[#18181b] border border-white/10 shadow-2xl p-1 z-[200] min-w-[180px] max-w-[300px] max-h-[300px] overflow-y-auto custom-scrollbar"
            style={{ top: branchMenu.top, left: branchMenu.left }}
          >
            {branchMenu.busy && <div className="px-2 py-1.5 text-[11px] text-ink-faint">Loading…</div>}
            {!branchMenu.busy && !branchMenu.error && branchMenu.list.length <= 1 && (
              <div className="px-2 py-1.5 text-[11px] text-ink-faint">No other branch</div>
            )}
            {branchMenu.list.map((b) => {
              const current = gitBranches[branchMenu.path] === b;
              return (
                <button
                  key={b}
                  disabled={current}
                  onClick={async () => {
                    try {
                      await invoke('git_checkout', { path: branchMenu.path, branch: b });
                      setGitBranch(branchMenu.path, b);
                      setBranchMenu(null);
                    } catch (err) {
                      setBranchMenu((m) => (m ? { ...m, error: friendlyGitError(String(err)) } : m));
                    }
                  }}
                  className={`w-full text-left px-2 py-1.5 text-[11px] truncate transition-colors ${
                    current ? 'bg-white/10 text-ink cursor-default' : 'text-ink-dim hover:bg-white/10 hover:text-ink'
                  }`}
                >
                  {b}
                </button>
              );
            })}
            {branchMenu.error && (
              <div className="mt-1 border-t border-white/10 px-2 py-1.5 text-[10px] leading-snug text-rose-300 whitespace-pre-wrap">
                {branchMenu.error}
              </div>
            )}
          </div>
        </>
      )}

      {/* ── Conversation color picker (right-click on a sidebar conv) ───── */}
      {convColorMenu && (
        <>
          <div className="fixed inset-0 z-[150]" onClick={() => setConvColorMenu(null)} />
          <div
            className="fixed bg-[#18181b] border border-white/10 shadow-2xl rounded-lg p-1.5 z-[200]"
            style={{ top: convColorMenu.top, left: convColorMenu.left }}
          >
            <div className="flex items-center gap-1">
              {COLOR_SWATCHES.map(({ value, label, dot }) => {
                const current =
                  workspaces.find((ws) => ws.id === convColorMenu.wId)?.allTabs[convColorMenu.tabId]?.color ?? 'default';
                const selected = current === value;
                return (
                  <button
                    key={value}
                    title={label}
                    onClick={() => {
                      setTabColor(convColorMenu.wId, convColorMenu.tabId, value);
                      setConvColorMenu(null);
                    }}
                    className={`w-6 h-6 rounded-full ${dot} transition-all hover:scale-110 ${
                      selected ? 'ring-2 ring-white/80 ring-offset-1 ring-offset-[#18181b]' : 'ring-1 ring-white/10'
                    }`}
                  />
                );
              })}
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

function NavItem({ icon, label, active = false, badge = 0, onClick }: { icon: React.ReactNode, label: string, active?: boolean, badge?: number, onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={badge > 0 ? `${label} (${badge})` : label}
      aria-label={label}
      className={`
      relative flex items-center justify-center w-10 h-10 rounded-lg transition-all duration-200 cursor-pointer
      ${active
        ? "bg-surface-raised text-ink"
        : "text-ink-dim hover:text-ink hover:bg-surface-raised"}
    `}>
      {active && <span className="absolute left-2 right-2 bottom-0.5 h-[3px] rounded-full bg-alive" />}
      {icon}
      {badge > 0 && (
        <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-[16px] px-1 rounded-full bg-amber-400 text-[9px] font-bold leading-[16px] text-black text-center tabular-nums">
          {badge}
        </span>
      )}
    </button>
  );
}


// Segmented action bar under the workspace name, three equal sections filling
// the pill width: chrono toggle, backdate-start, close. The project's
// shortcuts (aliases: folder, file or command) get their own row below, three
// per line so they line up with the buttons above, and a "+" always closes
// that row to add one of any kind. Always rendered: it used to unfold on
// hover, but the row growing under the cursor made the whole list shift
// around, so the height is constant. Workspaces without a bound project only get the close section.
// Subscribes only to the boolean "is this project running?", so flipping
// unrelated chronos doesn't re-render every row.
function WorkspaceActionBar({ workspaceId, projectPath, onClose }: { workspaceId: string; projectPath?: string; onClose: () => void }) {
  const isRunning = useTimeStore((s) => (projectPath ? !!s.running[projectPath] : false));
  const toggle = useTimeStore((s) => s.toggle);
  const [backdating, setBackdating] = useState(false);
  // The project's shortcuts. Re-read when a dashboard card saves them.
  const [shortcuts, setShortcuts] = useState<ProjectAlias[]>([]);
  useEffect(() => {
    if (!projectPath) return;
    let cancelled = false;
    const load = () =>
      invoke<{ path: string; aliases?: ProjectAlias[] }[]>('get_projects')
        .then((list) => { if (!cancelled) setShortcuts(list.find((p) => p.path === projectPath)?.aliases ?? []); })
        .catch(() => {});
    load();
    window.addEventListener(PROJECTS_CHANGED, load);
    return () => {
      cancelled = true;
      window.removeEventListener(PROJECTS_CHANGED, load);
    };
  }, [projectPath]);
  const base = 'flex items-center justify-center py-1 rounded-none transition-colors cursor-pointer';
  // The chrono belongs to the main window (time is tracked there only).
  const chrono = !!projectPath && isMainWindow();
  return (
    <>
      <div
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`grid ${chrono ? 'grid-cols-3' : 'grid-cols-1'} gap-1 mt-1`}
      >
        {chrono && projectPath && (
          <button
            onClick={() => toggle(projectPath)}
            title={isRunning ? 'Tracking time · click to stop' : 'Start tracking'}
            className={`${base} ${
              isRunning
                ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                : 'bg-black/20 text-white/50 hover:bg-black/40 hover:text-amber-300'
            }`}
          >
            {isRunning ? <Pause size={12} /> : <Clock size={12} />}
          </button>
        )}
        {chrono && projectPath && (
          <button
            onClick={() => { if (!isRunning) setBackdating(true); }}
            disabled={isRunning}
            title={isRunning ? 'Already tracking' : 'Backdate start — begin at a past time and keep tracking'}
            className={`${base} ${
              isRunning
                ? 'bg-black/10 text-white/20 cursor-default'
                : 'bg-black/20 text-white/50 hover:bg-black/40 hover:text-amber-300'
            }`}
          >
            <History size={12} />
          </button>
        )}
        <button
          onClick={onClose}
          title="Close workspace"
          className={`${base} bg-black/20 text-red-400 hover:bg-red-500/20 hover:text-red-300`}
        >
          <X size={12} />
        </button>
      </div>
      {projectPath && (
        <div
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="grid grid-cols-3 gap-1 mt-1"
        >
          {shortcuts.map((a) => (
            // Hover shows a pencil top-left (edit the target) and a × top-right
            // (remove the shortcut — only the shortcut, never what it points to).
            <div key={a.id} className="relative group/sc flex">
              <EditShortcutButton projectPath={projectPath} alias={a} />
              <button
                onClick={(e) => {
                  flashClick(e.currentTarget);
                  openAlias(a, projectPath, workspaceId).catch((err) => console.error('Failed to open alias:', err));
                }}
                title={`${a.name} — ${aliasTarget(a)}`}
                className={`${base} w-full bg-black/20 text-white/50 hover:bg-black/40 hover:text-brand`}
              >
                <AliasIcon alias={a} size={12} />
              </button>
              <button
                onClick={() => removeProjectAlias(projectPath, a.id).catch((err) => console.error('Remove shortcut failed:', err))}
                title={`Remove shortcut “${a.name}”`}
                className="absolute top-0 right-0 p-px text-white/50 hover:text-red-400 opacity-0 group-hover/sc:opacity-100 transition-opacity"
              >
                <X size={9} strokeWidth={3} />
              </button>
            </div>
          ))}
          {/* Always last: add a shortcut of any kind. */}
          <AddShortcutButton
            projectPath={projectPath}
            className={`${base} bg-black/20 text-white/40 hover:bg-black/40 hover:text-brand`}
          />
        </div>
      )}
      {backdating && projectPath && (
        <BackdateStartModal projectPath={projectPath} onClose={() => setBackdating(false)} />
      )}
    </>
  );
}
