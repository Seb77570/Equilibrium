'use client';
import { Fragment, useState, useRef, useEffect } from 'react';
import { useWorkspaceStore, Workspace, TabColor } from '@/app/store/workspaceStore';
import { X, Plus, Terminal, Globe, Sparkles, LayoutDashboard } from 'lucide-react';
import { tabZone, ZONE_ORDER, TabZone } from '@/lib/tabZones';
import TerminalTab from '../Terminal/TerminalTab';
import { useTabOwners, heldElsewhere, takeOver, windowName, HATCH_STYLE } from '@/lib/appWindow';
import BrowserTab from '../Browser/BrowserTab';
import AiDashboard from './AiDashboard';

// Tailwind class sets per color × active-state. Inlined as a lookup so
// Tailwind's JIT scanner sees the literal class names at build time.
const TAB_COLOR_CLASSES: Record<Exclude<TabColor, 'default'>, { inactive: string }> = {
  green: {
    inactive: 'bg-emerald-600/15 text-emerald-200/70 hover:text-emerald-50 hover:bg-emerald-600/25',
  },
  red: {
    inactive: 'bg-rose-600/15 text-rose-200/70 hover:text-rose-50 hover:bg-rose-600/25',
  },
  pink: {
    inactive: 'bg-pink-400/15 text-pink-100/70 hover:text-pink-50 hover:bg-pink-400/25',
  },
  blue: {
    inactive: 'bg-blue-600/15 text-blue-200/70 hover:text-blue-50 hover:bg-blue-600/25',
  },
  orange: {
    inactive: 'bg-orange-500/15 text-orange-100/70 hover:text-orange-50 hover:bg-orange-500/25',
  },
  purple: {
    inactive: 'bg-violet-600/15 text-violet-200/70 hover:text-violet-50 hover:bg-violet-600/25',
  },
  cyan: {
    inactive: 'bg-cyan-500/15 text-cyan-100/70 hover:text-cyan-50 hover:bg-cyan-500/25',
  },
};

// The active tab's colour dot — the same shades as the sidebar's.
const TAB_COLOR_DOT: Record<Exclude<TabColor, 'default'>, string> = {
  green: 'bg-emerald-400',
  red: 'bg-rose-400',
  pink: 'bg-pink-400',
  blue: 'bg-blue-400',
  orange: 'bg-orange-400',
  purple: 'bg-violet-400',
  cyan: 'bg-cyan-400',
};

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

// Tab detach (one tab → its own OS window) is intentionally NOT exposed in
// the UI. The Rust commands (`open_detached_window`, `get_detached_tab_data`,
// `reattach_tab`) and the DetachedTabView component remain in the codebase
// because the underlying machinery is sound — but Tauri 2 + WebView2 on
// Windows reproducibly creates a blank zombie window that survives the
// crashing webview process and can only be killed via Task Manager. We
// retried with both Tauri 2.0.0-rc.0 and the latest 2.x release; same
// result. Re-enable when this lands fixed upstream.

interface TabPaneProps {
  paneId: string;
  tabIds: string[];
  activeTabId: string | null;
  workspaceId: string;
  metadata?: Workspace['metadata'];
}

type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center' | null;

// The tab being dragged, shared by every pane's strip. dataTransfer can't be
// read during dragover (browser security), yet the strip must know the
// dragged tab's zone right then, to allow the drop or refuse it.
let draggingTab: { id: string; zone: TabZone; paneId: string } | null = null;

export default function TabPane({ paneId, tabIds, activeTabId, workspaceId, metadata }: TabPaneProps) {
  // Re-render when a tab moves between windows.
  const tabOwners = useTabOwners();
  const allTabs = useWorkspaceStore(s => s.workspaces.find(w => w.id === workspaceId)?.allTabs ?? {});
  const fullscreenPaneId = useWorkspaceStore(s => s.workspaces.find(w => w.id === workspaceId)?.fullscreenPaneId ?? null);
  const setActiveTab = useWorkspaceStore(s => s.setActiveTab);
  const setFocusedPane = useWorkspaceStore(s => s.setFocusedPane);
  const removeTab = useWorkspaceStore(s => s.removeTab);
  const renameTab = useWorkspaceStore(s => s.renameTab);
  const setTabColor = useWorkspaceStore(s => s.setTabColor);
  const splitPane = useWorkspaceStore(s => s.splitPane);
  const moveTab = useWorkspaceStore(s => s.moveTab);
  const reorderTab = useWorkspaceStore(s => s.reorderTab);
  const panelsOpen = useWorkspaceStore(s => s.openPanels.length > 0);
  const addTab = useWorkspaceStore(s => s.addTab);
  const toggleFullscreenPane = useWorkspaceStore(s => s.toggleFullscreenPane);

  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabName, setEditingTabName] = useState('');
  const [colorMenu, setColorMenu] = useState<{ tabId: string; top: number; left: number } | null>(null);

  const startRenaming = (tabId: string, currentName: string) => {
    setEditingTabId(tabId);
    setEditingTabName(currentName);
  };

  const commitRename = () => {
    if (editingTabId && editingTabName.trim()) {
      renameTab(workspaceId, editingTabId, editingTabName.trim());
    }
    setEditingTabId(null);
  };

  const isFullscreen = fullscreenPaneId === paneId;

  const [dropZone, setDropZone] = useState<DropZone>(null);
  // Where a same-zone tab drop would land: before/after the hovered tab.
  const [reorder, setReorder] = useState<{ targetId: string; side: 'before' | 'after' } | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ top: number; left: number } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  // The overlay ref is toggled synchronously via direct DOM manipulation (not React state)
  // so pointer-events flip BEFORE any dragover events fire — no async React re-render needed.
  const overlayRef = useRef<HTMLDivElement>(null);

  const activeTab = activeTabId ? allTabs[activeTabId] : null;

  // Tabs are shown in zones by kind — AI conversations, terminals, browsers —
  // each scrolling on its own. A zone exists only while it holds a tab.
  const zones = ZONE_ORDER
    .map((key) => ({ key, ids: tabIds.filter((id) => allTabs[id] && tabZone(allTabs[id]) === key) }))
    .filter((z) => z.ids.length > 0);

  // ── Overlay activation via document dragstart/dragend ──────────────────────
  // Using direct DOM style mutation (not setState) so the toggle is instant.
  useEffect(() => {
    // Only for a tab being dragged: selected text dragged by mistake used to
    // land here too and split the pane, around an empty half.
    const show = () => {
      if (draggingTab && overlayRef.current) overlayRef.current.style.pointerEvents = 'auto';
    };
    const hide = () => {
      if (overlayRef.current) overlayRef.current.style.pointerEvents = 'none';
      setDropZone(null);
      setReorder(null);
      draggingTab = null;
    };

    document.addEventListener('dragstart', show);
    document.addEventListener('dragend', hide);
    document.addEventListener('drop', hide);
    return () => {
      document.removeEventListener('dragstart', show);
      document.removeEventListener('dragend', hide);
      document.removeEventListener('drop', hide);
    };
  }, []);

  // ── Zone calculation ───────────────────────────────────────────────────────
  const calcZone = (e: React.DragEvent): DropZone => {
    const el = containerRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const t = 0.25;
    if (x < r.width * t) return 'left';
    if (x > r.width * (1 - t)) return 'right';
    if (y < r.height * t) return 'top';
    if (y > r.height * (1 - t)) return 'bottom';
    return 'center';
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!draggingTab) return; // not a tab: refuse the drop
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropZone(calcZone(e));
    // Not over a tab (tabs stop propagation), so no insertion mark either.
    setReorder(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const tabId = draggingTab?.id;
    const zone = calcZone(e); // recalculate at drop point
    setDropZone(null);
    if (!tabId || !allTabs[tabId] || !zone) return;

    if (zone === 'center')  moveTab(workspaceId, tabId, paneId);
    if (zone === 'left')    splitPane(workspaceId, paneId, tabId, 'horizontal', 'before');
    if (zone === 'right')   splitPane(workspaceId, paneId, tabId, 'horizontal', 'after');
    if (zone === 'top')     splitPane(workspaceId, paneId, tabId, 'vertical', 'before');
    if (zone === 'bottom')  splitPane(workspaceId, paneId, tabId, 'vertical', 'after');

    // If we just created a split while fullscreen was active, the new pane
    // would be hidden behind the overlay. Exit fullscreen so the user sees it.
    if (zone !== 'center' && isFullscreen) {
      toggleFullscreenPane(workspaceId, paneId);
    }
  };

  // ── Add tab ────────────────────────────────────────────────────────────────
  const handleAddTab = (type: 'terminal' | 'browser', shell?: string) => {
    const port = metadata?.defaultPort;
    addTab(workspaceId, {
      id: crypto.randomUUID(),
      type,
      title: type === 'browser' ? `Browser${port ? ` :${port}` : ''}` : 'PowerShell',
      shell,
      cwd: metadata?.projectPath,
      url: type === 'browser' ? (port ? `http://localhost:${port}` : 'http://localhost:3000') : undefined,
    }, paneId);
    setMenuPosition(null);
  };

  return (
    // Root uses h-full (not flex-1) so it fills the Panel's h-full wrapper from SplitLayout.
    // When fullscreen: position:absolute breaks out of the split's panel and covers the
    // whole workspace area (anchored to WorkspaceView's `relative` wrapper). The pane's
    // place inside SplitLayout still exists in the tree, just empty; other panes stay
    // mounted underneath the z-50 overlay.
    <div
      ref={containerRef}
      data-pane-id={paneId}
      // mousedown (capture) so we win the focus race vs xterm/iframe focus.
      onMouseDownCapture={() => setFocusedPane(workspaceId, paneId)}
      className={
        isFullscreen
          ? 'absolute inset-0 z-40 flex flex-col bg-[#0f1016]'
          : 'h-full w-full flex flex-col bg-[#0f1016] relative'
      }
      onDragOver={handleDragOver}
      onDragLeave={e => {
        if (!containerRef.current?.contains(e.relatedTarget as Node)) setDropZone(null);
      }}
      onDrop={handleDrop}
    >

      {/* ── Tab strip ─────────────────────────────────────────────────────
          Tab zones only. The buttons that used to sit on the right are gone:
          the pane-level fullscreen toggle (in a one-pane workspace it visibly
          did nothing — the window-level FullscreenToggle remains the single
          fullscreen control) and the display-bug capture button (retired once
          the xterm/ConPTY width mismatch was fixed, see terminalRegistry). */}
      {/* The right padding keeps the tabs and the + button clear of what floats
          over its right end: the window FullscreenToggle (fixed top-2
          right-2), the QuotaPill just left of it (fixed, right 42→114px)
          and, in a project workspace, the files / to-do / notes / checks toggles
          (WorkspaceView, absolute top-2 right-[118px], ~128px wide). Once a
          side panel is open, all of those sit over the panel column instead,
          so the strip needs no reserve. */}
      <div className={`flex items-center bg-[#16161a] border-b border-white/5 h-9 shrink-0 ${
        !metadata?.projectPath ? 'pr-[118px]' : panelsOpen ? 'pr-1' : 'pr-[255px]'
      }`}>
        {/* Zones: AI conversations | terminals | browsers, each scrolling on
            its own. mr-3 keeps the last zone off the buttons on the right. */}
        <div className="flex items-center flex-1 min-w-0 h-full mr-3">
          {zones.map((zone, zi) => (
            <Fragment key={zone.key}>
              {/* Zone divider: full height and 2px, so the three kinds of tab
                  read as three groups at a glance rather than one long row. */}
              {zi > 0 && <span aria-hidden className="w-0.5 h-full bg-white/25 mx-3 shrink-0" />}
              <div
                className="flex items-center h-full min-w-[80px] overflow-x-auto custom-scrollbar"
                // A mouse wheel scrolls vertically; turn it sideways so each zone
                // can be scrolled without aiming at its 6px scrollbar.
                onWheel={e => { if (e.deltaY && !e.shiftKey) e.currentTarget.scrollLeft += e.deltaY; }}
                // Natural width while there is room; once the strip is full the
                // zones share it and each one scrolls independently.
                style={{ flex: '0 1 auto' }}
              >
                {zone.ids.map(id => {
                  const tab = allTabs[id];
                  if (!tab) return null;
                  const isActive = id === activeTabId;
                  const isEditing = editingTabId === id;
                  // The workspace dashboard is not a document like the others —
                  // it's the workspace's home page, always there and never
                  // closable — so it reads differently: its own icon, a
                  // heavier label and a faint ground of its own when idle.
                  const isDashboard = tab.type === 'ai-dashboard';
                  const color = tab.color && tab.color !== 'default' ? tab.color : null;
                  // Same look as the sidebar's conversation rows. The active
                  // tab wears the "you are here" light ground with dark text,
                  // and its colour, if any, shrinks to a dot (right slot
                  // below) so the active tab stays unmistakable. Inactive
                  // coloured tabs keep their tint. The dashboard's label is
                  // the app's blue — the same brand blue as the workspace's
                  // panel toggles — unless a colour was picked for it.
                  const colorClasses = isActive
                    ? `bg-[#CDD3DB] ${isDashboard && !color ? 'text-brand-dark' : 'text-[#14171C]'}`
                    : color
                      ? TAB_COLOR_CLASSES[color].inactive
                      : isDashboard
                        ? 'text-brand/60 hover:text-brand hover:bg-white/5'
                        : 'text-white/40 hover:text-white/60 hover:bg-white/5';
                  return (
                    <div
                      key={id}
                      // Disable drag while renaming so the input can be focused/typed in.
                      draggable={!isEditing}
                      onDragStart={e => {
                        e.dataTransfer.setData('text/plain', id);
                        e.dataTransfer.effectAllowed = 'move';
                        draggingTab = { id, zone: tabZone(tab), paneId };
                      }}
                      onDragEnd={() => { draggingTab = null; setReorder(null); }}
                      // Reorder within the strip — same zone only. Over a tab of
                      // another kind the drop is refused (not-allowed cursor): that
                      // is the lock keeping AI tabs out of the terminal zone.
                      onDragOver={e => {
                        const src = draggingTab;
                        if (!src) return; // not a tab drag: let the pane handle it
                        e.stopPropagation(); // tab drops are the strip's job, not a split
                        setDropZone(null); // over a tab, the pane-split zones don't apply
                        if (src.zone !== tabZone(tab) || src.id === id) {
                          e.dataTransfer.dropEffect = 'none';
                          setReorder(null);
                          return;
                        }
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        const r = e.currentTarget.getBoundingClientRect();
                        const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
                        setReorder(prev => (prev?.targetId === id && prev.side === side ? prev : { targetId: id, side }));
                      }}
                      onDrop={e => {
                        const src = draggingTab;
                        if (!src) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setReorder(null);
                        setDropZone(null);
                        draggingTab = null;
                        if (src.zone !== tabZone(tab) || src.id === id) return;
                        const r = e.currentTarget.getBoundingClientRect();
                        const side = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
                        // From another pane: bring it over first, then place it.
                        if (src.paneId !== paneId) moveTab(workspaceId, src.id, paneId);
                        reorderTab(workspaceId, paneId, src.id, id, side);
                      }}
                      onClick={() => { if (!isEditing) setActiveTab(workspaceId, id, paneId); }}
                      onDoubleClick={e => {
                        e.stopPropagation();
                        // Claude conversation tabs (and the AI dashboard) take their
                        // name from the conversation — not user-editable here.
                        if (!tab.agentSessionId && tab.type !== 'ai-dashboard') {
                          startRenaming(id, tab.title);
                        }
                      }}
                      onContextMenu={e => {
                        // Right-click → color picker. Native menu suppressed.
                        e.preventDefault();
                        e.stopPropagation();
                        setColorMenu({ tabId: id, top: e.clientY + 4, left: e.clientX });
                      }}
                      className={`
                        group/tab relative flex items-center gap-1.5 px-3 h-full border-r border-white/5
                        select-none shrink-0 transition-colors
                        ${isEditing ? 'cursor-text' : 'cursor-grab'}
                        ${isDashboard ? 'font-semibold' : ''}
                        ${colorClasses}
                      `}
                    >
                      {isDashboard
                        ? <LayoutDashboard size={13} />
                        : tab.agentSessionId
                          ? <Sparkles size={13} />
                          : tab.type === 'terminal' ? <Terminal size={13} /> : <Globe size={13} />}
                      {isEditing ? (
                        <input
                          autoFocus
                          type="text"
                          value={editingTabName}
                          onChange={e => setEditingTabName(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={e => {
                            if (e.key === 'Enter') commitRename();
                            else if (e.key === 'Escape') setEditingTabId(null);
                          }}
                          onClick={e => e.stopPropagation()}
                          onMouseDown={e => e.stopPropagation()}
                          className="bg-black/40 text-xs text-white px-1 outline-none border border-sky-500/50 rounded max-w-[140px]"
                        />
                      ) : (
                        <span className="text-xs font-medium truncate max-w-[110px]">{tab.title}</span>
                      )}
                      {reorder?.targetId === id && (
                        <span
                          className={`absolute top-1.5 bottom-1.5 w-0.5 bg-brand pointer-events-none ${reorder.side === 'before' ? 'left-0' : 'right-0'}`}
                        />
                      )}
                      {/* The dashboard is the workspace's home page, not a
                          document: no close button, so it can't be lost by a
                          stray click. Every other tab keeps one. */}
                      {/* Right slot, as in the sidebar: the active tab's
                          colour dot at rest, the close button on hover — one
                          takes the other's place so the tab never reflows. */}
                      {(!isDashboard || (isActive && color)) && (
                        <span className="relative w-3.5 h-3.5 shrink-0 flex items-center justify-center">
                          {isActive && color && (
                            <span
                              className={`w-2 h-2 rounded-full transition-opacity ${isDashboard ? '' : 'group-hover/tab:opacity-0'} ${TAB_COLOR_DOT[color]}`}
                            />
                          )}
                          {!isDashboard && (
                            <button
                              onClick={e => { e.stopPropagation(); removeTab(workspaceId, id); }}
                              className="absolute inset-0 flex items-center justify-center opacity-0 group-hover/tab:opacity-100 hover:text-red-400 rounded transition-all"
                            >
                              <X size={11} />
                            </button>
                          )}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </Fragment>
          ))}
          <button
            onClick={e => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenuPosition({ top: r.bottom + 4, left: r.left });
            }}
            className="px-3 h-full text-white/20 hover:text-white hover:bg-white/5 transition-colors shrink-0"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      {/* ── Tab color picker (opens via right-click on a tab) ───────────── */}
      {colorMenu && (
        <>
          <div className="fixed inset-0 z-[150]" onClick={() => setColorMenu(null)} />
          <div
            className="fixed bg-[#18181b] border border-white/10 shadow-2xl rounded-lg p-1.5 z-[200]"
            style={{ top: colorMenu.top, left: colorMenu.left }}
          >
            <div className="flex items-center gap-1">
              {COLOR_SWATCHES.map(({ value, label, dot }) => {
                const current = allTabs[colorMenu.tabId]?.color ?? 'default';
                const selected = current === value;
                return (
                  <button
                    key={value}
                    title={label}
                    onClick={() => {
                      setTabColor(workspaceId, colorMenu.tabId, value);
                      setColorMenu(null);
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

      {/* ── Add-tab menu ────────────────────────────────────────────────── */}
      {menuPosition && (
        <>
          <div className="fixed inset-0 z-[150]" onClick={() => setMenuPosition(null)} />
          <div
            className="fixed w-44 bg-[#18181b] border border-white/10 shadow-2xl rounded-lg p-1.5 z-[200]"
            style={{ top: menuPosition.top, left: menuPosition.left }}
          >
            {[
              { label: 'PowerShell', action: () => handleAddTab('terminal', 'powershell.exe') },
            ].map(({ label, action }) => (
              <button key={label} onClick={action}
                className="w-full flex items-center gap-3 px-3 py-2 hover:bg-white/5 rounded-md text-xs text-white/60 hover:text-white transition-colors">
                <Terminal size={13} /> {label}
              </button>
            ))}
            <div className="my-1 border-t border-white/5" />
            <button onClick={() => handleAddTab('browser')}
              className="w-full flex items-center gap-3 px-3 py-2 hover:bg-white/5 rounded-md text-xs text-white/60 hover:text-white transition-colors">
              <Globe size={13} />
              Browser
            </button>
          </div>
        </>
      )}

      {/* ── Content area ────────────────────────────────────────────────── */}
      <div className="flex-1 min-h-0 relative">
        {/* Browser tabs stay MOUNTED for every tab in the pane and are merely
            hidden (visibility, not display) when inactive. Unmounting a
            BrowserTab destroys its <iframe>, which on remount reloads the page
            and drops the Supabase session — the "it reloads every time I come
            back to the tab" symptom. Keeping the node alive (with its real
            dimensions, hence `visibility` rather than `display:none`) preserves
            the loaded page and login across tab switches. Stacked absolute and
            below the drag overlay (z-100). */}
        {tabIds.map(tid => {
          const tab = allTabs[tid];
          if (!tab || tab.type !== 'browser') return null;
          const isActive = tid === activeTabId;
          return (
            <div
              key={tid}
              className="absolute inset-0"
              style={{
                visibility: isActive ? 'visible' : 'hidden',
                zIndex: isActive ? 1 : 0,
                pointerEvents: isActive ? 'auto' : 'none',
              }}
            >
              <BrowserTab id={tab.id} initialUrl={tab.url} />
            </div>
          );
        })}

        {/* Terminals already persist their xterm + PTY via terminalRegistry,
            so they restore cleanly on remount — only the active one is rendered.
            key={id} keeps a distinct instance per tab id (no ref carryover). */}
        {activeTab && activeTab.type === 'terminal' && (
          heldElsewhere(activeTab.id, tabOwners) ? (
            // Live in another window: hatched here, one click (and a
            // confirmation) brings it over. The terminal itself never stops.
            <div className="absolute inset-0 flex items-center justify-center" style={HATCH_STYLE}>
              <div className="flex flex-col items-center gap-3 rounded-lg bg-[#0f1016]/90 border border-white/10 px-6 py-5 text-center">
                <div className="text-sm text-white/70">
                  Active in {windowName(heldElsewhere(activeTab.id, tabOwners)!)}
                </div>
                <button
                  onClick={() => void takeOver(activeTab.id, activeTab.title)}
                  className="px-3 py-1.5 rounded-md border border-white/20 text-xs font-semibold text-white/80 hover:text-white hover:bg-white/10 transition-colors"
                >
                  Use it here
                </button>
              </div>
            </div>
          ) : (
            <TerminalTab key={activeTab.id} id={activeTab.id} shell={activeTab.shell} cwd={activeTab.cwd} initialCommand={activeTab.initialCommand} agentSessionId={activeTab.agentSessionId} />
          )
        )}

        {activeTab && activeTab.type === 'ai-dashboard' && (
          <div className="absolute inset-0">
            <AiDashboard
              key={activeTab.id}
              workspaceId={workspaceId}
              paneId={paneId}
              projectPath={activeTab.cwd || ''}
            />
          </div>
        )}

        {!activeTab && (
          <div className="absolute inset-0 flex items-center justify-center text-white/10 text-xs uppercase tracking-widest">
            No active tab
          </div>
        )}

        {/* ── Drag capture overlay ──────────────────────────────────────────
            Always in the DOM but pointer-events:none by default.
            Switched to pointer-events:auto synchronously (via direct DOM ref)
            on document dragstart — BEFORE the first dragover fires.
            This intercepts drag events that would otherwise be absorbed
            by the xterm.js canvas or the iframe in BrowserTab.           */}
        <div
          ref={overlayRef}
          style={{ pointerEvents: 'none' }}
          className="absolute inset-0 z-[100]"
          onDragOver={handleDragOver}
          onDragLeave={e => {
            // Only clear when cursor truly leaves this container
            if (!containerRef.current?.contains(e.relatedTarget as Node)) setDropZone(null);
          }}
          onDrop={handleDrop}
        />
      </div>

      {/* ── Drop zone visual overlays ────────────────────────────────────── */}
      {dropZone && (
        <div className="absolute inset-0 z-[200] pointer-events-none">
          {dropZone === 'center' && (
            <div className="absolute inset-1 rounded border-2"
              style={{ background: 'rgba(14,165,233,.15)', borderColor: 'rgba(14,165,233,.65)' }} />
          )}
          {dropZone === 'left' && (
            <div className="absolute inset-y-0 left-0 w-1/2"
              style={{ background: 'rgba(14,165,233,.15)', borderRight: '2px solid rgba(14,165,233,.65)' }} />
          )}
          {dropZone === 'right' && (
            <div className="absolute inset-y-0 right-0 w-1/2"
              style={{ background: 'rgba(14,165,233,.15)', borderLeft: '2px solid rgba(14,165,233,.65)' }} />
          )}
          {dropZone === 'top' && (
            <div className="absolute inset-x-0 top-0 h-1/2"
              style={{ background: 'rgba(14,165,233,.15)', borderBottom: '2px solid rgba(14,165,233,.65)' }} />
          )}
          {dropZone === 'bottom' && (
            <div className="absolute inset-x-0 bottom-0 h-1/2"
              style={{ background: 'rgba(14,165,233,.15)', borderTop: '2px solid rgba(14,165,233,.65)' }} />
          )}
        </div>
      )}
    </div>
  );
}
