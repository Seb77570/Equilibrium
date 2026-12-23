'use client';
import { useState, useRef } from 'react';
import { useWorkspaceStore, PanelKind } from '@/app/store/workspaceStore';
import { useTodoStore, useTodos } from '@/app/store/todoStore';
import { useNoteStore, useNotes, noteHasContent } from '@/app/store/noteStore';
import { useCheckStore, useChecks, isDue } from '@/app/store/checkStore';
import { Terminal, FolderTree, ListTodo, NotebookPen, SearchCheck } from 'lucide-react';
import SplitLayout from './SplitLayout';
import FileExplorer from './FileExplorer';
import WorkspaceTodo from './WorkspaceTodo';
import WorkspaceNotes from './WorkspaceNotes';
import WorkspaceChecks from './WorkspaceChecks';

// Docked side panels. Several can be open at once: they stack top to bottom
// in one column, in button order. The column's width is dragged from its left
// edge and stored per panel kind; the terminal always keeps TERMINAL_MIN.
const PANEL_ORDER: PanelKind[] = ['files', 'todo', 'notes', 'checks'];
const PANEL_DEFAULT: Record<PanelKind, number> = { files: 288, todo: 288, notes: 460, checks: 320 };
const PANEL_MIN = 220;
const TERMINAL_MIN = 320;
// Stacked panels share the column's height by weight; the line between two
// of them is dragged to move height from one to the other. Remembered on
// this machine only (a convenience, nothing to lose).
const PANEL_HEIGHT_MIN = 80;
const HEIGHTS_KEY = 'eq.panelHeights';
function loadHeights(): Partial<Record<PanelKind, number>> {
  try { return JSON.parse(localStorage.getItem(HEIGHTS_KEY) || '{}') || {}; } catch { return {}; }
}

// Toggle button look: lit in the brand colour while its panel is open, so the
// buttons double as a "what's open" indicator.
function toggleClass(active: boolean): string {
  return `relative p-1.5 rounded-md border transition-colors ${
    active
      ? 'bg-brand/20 hover:bg-brand/30 text-brand border-brand/50'
      : 'bg-white/5 hover:bg-white/10 text-white/40 hover:text-brand border-white/10'
  }`;
}

export default function WorkspaceView() {
  const { workspaces, activeWorkspaceId } = useWorkspaceStore();
  const activeWorkspace = workspaces.find(w => w.id === activeWorkspaceId);
  const projectPath = activeWorkspace?.metadata?.projectPath;

  const openPanels = useWorkspaceStore((s) => s.openPanels);
  const togglePanel = useWorkspaceStore((s) => s.togglePanel);
  const closePanel = useWorkspaceStore((s) => s.closePanel);
  const panelWidths = useWorkspaceStore((s) => s.panelWidths);
  const setPanelWidth = useWorkspaceStore((s) => s.setPanelWidth);

  // Panels only exist for a workspace bound to a project folder.
  const shown = projectPath ? PANEL_ORDER.filter((k) => openPanels.includes(k)) : [];
  const isOpen = (k: PanelKind) => shown.includes(k);
  // One column holds them all, as wide as the widest open panel wants.
  const dockWidth = shown.length ? Math.max(...shown.map((k) => panelWidths[k] ?? PANEL_DEFAULT[k])) : 0;

  // ── Panel resize ────────────────────────────────────────────────────────
  // Dragging only moves a guide line; the width is applied on RELEASE. Resizing
  // the terminal continuously would bombard ConPTY with size changes, and a
  // ConPTY out of step with xterm is what corrupted the screen before.
  const rootRef = useRef<HTMLDivElement>(null);
  const [resize, setResize] = useState<{ startX: number; x: number; rootLeft: number; rootRight: number; minX: number; maxX: number } | null>(null);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !rootRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const root = rootRef.current.getBoundingClientRect();
    // The edge may travel between "terminal at its minimum" (leftmost) and
    // "panel at its minimum" (rightmost), measured once at grab time.
    const maxX = root.right - PANEL_MIN;
    const minX = Math.min(maxX, root.left + TERMINAL_MIN);
    const x = Math.min(maxX, Math.max(minX, e.clientX));
    setResize({ startX: x, x, rootLeft: root.left, rootRight: root.right, minX, maxX });
  };
  const moveResize = (e: React.PointerEvent<HTMLDivElement>) => {
    setResize((r) => (r ? { ...r, x: Math.min(r.maxX, Math.max(r.minX, e.clientX)) } : r));
  };
  const endResize = () => {
    // A plain click on the edge must not nudge the width (and resize the
    // terminal) by the few pixels between the border and where it was grabbed.
    if (resize && shown.length && Math.abs(resize.x - resize.startX) >= 2) {
      const width = Math.round(resize.rootRight - resize.x);
      // The column is resized as a whole: every panel in it takes the width.
      shown.forEach((k) => setPanelWidth(k, width));
    }
    setResize(null);
  };

  // ── Height split between stacked panels ────────────────────────────────
  const [heights, setHeights] = useState<Partial<Record<PanelKind, number>>>(() =>
    typeof window === 'undefined' ? {} : loadHeights()
  );
  const weight = (k: PanelKind) => (heights[k] && heights[k]! > 0 ? heights[k]! : 1);
  const panelRefs = useRef<Partial<Record<PanelKind, HTMLDivElement | null>>>({});
  const [hDrag, setHDrag] = useState<{ a: PanelKind; b: PanelKind; y: number; ha: number; hb: number; wa: number; wb: number } | null>(null);
  const saveHeights = (h: Partial<Record<PanelKind, number>>) => {
    try { localStorage.setItem(HEIGHTS_KEY, JSON.stringify(h)); } catch { /* not kept, fine */ }
  };
  const startHDrag = (e: React.PointerEvent<HTMLDivElement>, a: PanelKind, b: PanelKind) => {
    const ea = panelRefs.current[a], eb = panelRefs.current[b];
    if (e.button !== 0 || !ea || !eb) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setHDrag({ a, b, y: e.clientY, ha: ea.offsetHeight, hb: eb.offsetHeight, wa: weight(a), wb: weight(b) });
  };
  const moveHDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!hDrag) return;
    const { a, b, y, ha, hb, wa, wb } = hDrag;
    const total = ha + hb;
    if (total <= 2 * PANEL_HEIGHT_MIN) return;
    const na = Math.min(total - PANEL_HEIGHT_MIN, Math.max(PANEL_HEIGHT_MIN, ha + (e.clientY - y)));
    // Keep the pair's combined weight, split in proportion to the new heights.
    const sum = wa + wb;
    setHeights((h) => ({ ...h, [a]: (sum * na) / total, [b]: (sum * (total - na)) / total }));
  };
  const endHDrag = () => {
    if (hDrag) setHeights((h) => { saveHeights(h); return h; });
    setHDrag(null);
  };
  const resetHeights = (a: PanelKind, b: PanelKind) => {
    setHeights((h) => { const n = { ...h, [a]: 1, [b]: 1 }; saveHeights(n); return n; });
  };

  // Drives the badge on the to-do button: how much is still open here.
  useTodos();
  const openHere = useTodoStore(
    (s) => s.todos.filter((t) => !t.done && t.project_path === projectPath).length
  );

  // A dot rather than a count on the notes button — a note is either started
  // or it isn't.
  useNotes();
  const hasNote = useNoteStore((s) =>
    projectPath ? noteHasContent(s.notes[projectPath]?.html ?? '') : false
  );

  // Count on the checks button: how many of this project's are due.
  useChecks();
  const checksDue = useCheckStore(
    (s) => s.checks.filter((c) => c.project_path === projectPath && isDue(c, s.now)).length
  );

  if (!activeWorkspace) {
    return (
      <div className="flex-1 flex items-center justify-center bg-[#0f1016]">
        <div className="text-center space-y-4">
          <div className="w-16 h-16 bg-white/5 rounded-2xl flex items-center justify-center mx-auto mb-6">
            <Terminal size={32} className="text-white/20" />
          </div>
          <h2 className="text-xl font-bold text-white/40 uppercase tracking-[0.2em]">Select a workspace</h2>
          <p className="text-sm text-white/20 font-medium">Choose a project from the sidebar to begin.</p>
        </div>
      </div>
    );
  }

  // `shown` is empty without a project path, so '' never reaches a panel.
  const path = projectPath ?? '';

  return (
    // Row: the terminal area, then the column of docked side panels when any
    // is open. The column takes real width, so the terminal resizes beside it
    // instead of being covered.
    <div ref={rootRef} className="flex-1 flex min-w-0 bg-[#0f1016] overflow-hidden relative">
      {/* `relative` so a fullscreen TabPane (absolute inset-0) anchors here
          and covers exactly the terminal area — not the sidebar, not the panels. */}
      <div className="flex-1 flex flex-col min-w-0 relative">
        <SplitLayout
          node={activeWorkspace.layout}
          workspaceId={activeWorkspace.id}
          metadata={activeWorkspace.metadata}
        />
      </div>

      {/* Panel toggles: files, to-do, note, checks. Always in the same spot at the top
          right, beside the window fullscreen toggle: over the tab strip when
          no panel is open, over the panel column's top strip otherwise. Only
          shown when the workspace is bound to a project path on disk. */}
      {projectPath && (
        // right-[118px]: clear of the QuotaPill (right 42→114px) and the
        // FullscreenToggle (right 8→38px), both fixed at the window's corner.
        <div className="absolute top-2 right-[118px] z-[150] flex items-center gap-1">
          <button
            onClick={() => togglePanel('files')}
            title={isOpen('files') ? 'Hide file explorer' : 'Show file explorer'}
            className={toggleClass(isOpen('files'))}
          >
            <FolderTree size={15} />
          </button>
          <button
            onClick={() => togglePanel('todo')}
            title={
              isOpen('todo')
                ? 'Hide to-do list'
                : openHere > 0
                  ? `${openHere} open task${openHere > 1 ? 's' : ''}`
                  : 'Show to-do list'
            }
            className={toggleClass(isOpen('todo'))}
          >
            <ListTodo size={15} />
            {openHere > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-1 rounded-full bg-brand text-[9px] font-bold leading-[14px] text-white tabular-nums">
                {openHere}
              </span>
            )}
          </button>
          <button
            onClick={() => togglePanel('notes')}
            title={isOpen('notes') ? 'Hide project note' : hasNote ? 'Show project note' : 'Write a project note'}
            className={toggleClass(isOpen('notes'))}
          >
            <NotebookPen size={15} />
            {hasNote && (
              <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-brand" />
            )}
          </button>
          <button
            onClick={() => togglePanel('checks')}
            title={isOpen('checks') ? 'Hide checks' : checksDue > 0 ? `${checksDue} to check` : 'Show checks'}
            className={toggleClass(isOpen('checks'))}
          >
            <SearchCheck size={15} />
            {checksDue > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-1 rounded-full bg-amber-400 text-[9px] font-bold leading-[14px] text-black tabular-nums">
                {checksDue}
              </span>
            )}
          </button>
        </div>
      )}

      {shown.length > 0 && (
        <div
          className="relative h-full shrink-0 flex flex-col"
          // CSS clamp at render too: if the window shrinks below what the saved
          // width assumed, the terminal still keeps TERMINAL_MIN.
          style={{
            width: dockWidth,
            minWidth: PANEL_MIN,
            maxWidth: `calc(100% - ${TERMINAL_MIN}px)`,
          }}
        >
          {/* Top strip, level with the tab strip. The toggles float over it,
              so the panels start below them rather than under them. */}
          <div className="h-9 shrink-0 bg-[#16161a] border-l border-b border-white/10 border-b-white/5" />
          {shown.map((k, i) => (
            // Stacked panels share the height by weight (equal until dragged).
            <div
              key={k}
              ref={(el) => { panelRefs.current[k] = el; }}
              className={`relative min-h-0 flex ${i > 0 ? 'border-t border-white/10' : ''}`}
              style={{ flex: `${weight(k)} 1 0px`, minHeight: PANEL_HEIGHT_MIN }}
            >
              {i > 0 && (
                // The line above this panel: drag to share the height with the
                // one above, double-click to split them evenly again.
                <div
                  onPointerDown={(e) => startHDrag(e, shown[i - 1], k)}
                  onPointerMove={moveHDrag}
                  onPointerUp={endHDrag}
                  onPointerCancel={endHDrag}
                  onDoubleClick={() => resetHeights(shown[i - 1], k)}
                  title="Drag to resize · double-click: equal sizes"
                  className={`absolute left-0 right-0 -top-[4px] h-[7px] z-20 cursor-row-resize touch-none transition-colors ${hDrag?.b === k ? 'bg-brand/40' : 'hover:bg-brand/40'}`}
                />
              )}
              {k === 'files' && <FileExplorer projectPath={path} onClose={() => closePanel('files')} />}
              {k === 'todo' && (
                <WorkspaceTodo projectPath={path} workspaceId={activeWorkspace.id} onClose={() => closePanel('todo')} />
              )}
              {k === 'notes' && (
                <WorkspaceNotes projectPath={path} workspaceId={activeWorkspace.id} onClose={() => closePanel('notes')} />
              )}
              {k === 'checks' && (
                <WorkspaceChecks projectPath={path} workspaceId={activeWorkspace.id} onClose={() => closePanel('checks')} />
              )}
            </div>
          ))}

          {/* The column's left edge: drag to resize, double-click for the default. */}
          <div
            onPointerDown={startResize}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={() => setResize(null)}
            onDoubleClick={() => shown.forEach((k) => setPanelWidth(k, PANEL_DEFAULT[k]))}
            title="Drag to resize · double-click: default size"
            className="absolute left-0 top-0 bottom-0 w-1.5 -translate-x-1/2 z-10 cursor-col-resize touch-none hover:bg-brand/40 transition-colors"
          />
        </div>
      )}

      {/* While resizing: a guide where the edge will land, over a full-window
          shield — browser tabs are iframes and would otherwise swallow the
          pointer the moment it crosses them, freezing the drag. */}
      {resize && (
        <>
          <div className="fixed inset-0 z-[400] cursor-col-resize" />
          <div
            className="absolute top-0 bottom-0 w-0.5 bg-brand z-[401] pointer-events-none"
            style={{ left: resize.x - resize.rootLeft }}
          />
        </>
      )}
    </div>
  );
}
