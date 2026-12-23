'use client';

import { pasteImageAsLink } from '@/lib/todoImagePaste';
import { LinkText } from './LinkText';
import { STATUS_STEPS, STEP_HEADING, StepArrows, statusAccent, useFoldedSteps } from './todoStatus';
import { useFlipMove } from './useFlipMove';
import { todoTextClass, TodoColorMenu } from './todoColors';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ListTodo,
  Plus,
  Trash2,
  Flag,
  Inbox,
  GripVertical,
  Check,
  Eraser,
  FolderOpen,
  ChevronRight,
  ChevronDown,
} from 'lucide-react';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Todo,
  TodoColor,
  colorRank,
  INBOX,
  SortMode,
  useTodoStore,
  useTodos,
  sortTodos,
  formatStamp,
  isOpen,
  needsReport,
  nextStatus,
  STATUS_LABEL,
  TodoStatus,
} from '@/app/store/todoStore';

interface Project {
  name: string;
  path: string;
}

// Mirrors the dashboard's section config (dashboard.json) so the rail and the
// list group projects exactly like the Dashboard does, with the same colors.
interface ProjectSection {
  id: string;
  title: string;
  color: string;
  project_paths: string[];
}

// The left rail's selection. A real project path selects that project;
// ALL is the cross-project view, INBOX the unattached tasks.
const ALL = ' all';

// One project's worth of tasks inside a section block.
interface ProjectBucket {
  path: string;
  name: string;
  color?: string;
  todos: Todo[];
}

// A dashboard section (or the synthetic Inbox / Ungrouped blocks) with the
// project buckets that actually have something to show.
interface SectionBlock {
  id: string;
  title: string;
  color?: string;
  buckets: ProjectBucket[];
}

const NEUTRAL = '#6B7280';

const SORT_LABELS: { mode: SortMode; label: string; hint: string }[] = [
  { mode: 'manual', label: 'Project', hint: 'Grouped by project, drag to reorder' },
  { mode: 'created', label: 'Added', hint: 'Newest task first' },
  { mode: 'updated', label: 'Updated', hint: 'Most recently changed first' },
];

export default function TodoView() {
  useTodos();
  const todos = useTodoStore((s) => s.todos);
  const {
    add,
    step,
    remove,
    reorder,
    togglePriority,
    setText,
    clearDone,
  } = useTodoStore();

  const [projects, setProjects] = useState<Project[]>([]);
  const [sections, setSections] = useState<ProjectSection[]>([]);
  const [scope, setScope] = useState<string>(ALL);
  const [sortMode, setSortMode] = useState<SortMode>('manual');
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  // The Done archive starts folded: it is history, and it grows forever.
  const [showDone, setShowDone] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // A task changing step slides to its new place (see useFlipMove).
  const listRef = useRef<HTMLElement>(null);
  const markMoved = useFlipMove(listRef);

  // Project list and section layout come from the same sources the Dashboard
  // reads, so the two views can never drift apart.
  useEffect(() => {
    invoke<Project[]>('get_projects')
      .then(setProjects)
      .catch((e) => console.error('[TodoView] get_projects failed:', e));
    invoke<{ sections: ProjectSection[] }>('get_dashboard_config')
      .then((cfg) => setSections(cfg.sections ?? []))
      .catch((e) => console.error('[TodoView] get_dashboard_config failed:', e));
  }, []);

  // A project removed from the dashboard leaves its tasks in the Inbox
  // (see orphan_project_todos), so a stale selection can't strand them.
  useEffect(() => {
    if (scope !== ALL && scope !== INBOX && !projects.some((p) => p.path === scope)) {
      setScope(ALL);
    }
  }, [projects, scope]);

  const openCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of todos) {
      if (!isOpen(t)) continue;
      counts.set(t.project_path, (counts.get(t.project_path) ?? 0) + 1);
    }
    return counts;
  }, [todos]);

  const totalOpen = useMemo(() => todos.filter(isOpen).length, [todos]);
  // Counted across every project regardless of the selected scope: what still
  // needs announcing is the one thing you want to know without hunting for it.
  const totalToReport = useMemo(() => todos.filter(needsReport).length, [todos]);

  // Same grouping as the Dashboard: sections in their configured order, each
  // listing its projects in section order, then anything not filed into a
  // section under a neutral "Ungrouped" heading.
  const { grouped, ungrouped } = useMemo(() => {
    const byPath = new Map(projects.map((p) => [p.path, p]));
    const used = new Set<string>();
    const grouped = sections
      .map((s) => ({
        section: s,
        items: s.project_paths
          .map((path) => {
            const p = byPath.get(path);
            if (p) used.add(path);
            return p;
          })
          .filter((p): p is Project => !!p),
      }))
      .filter((g) => g.items.length > 0);
    return { grouped, ungrouped: projects.filter((p) => !used.has(p.path)) };
  }, [projects, sections]);

  // A section's badge counts every open task across its projects, so a glance
  // at the rail tells you where the work is.
  const sectionOpenCount = (items: Project[]): number =>
    items.reduce((sum, p) => sum + (openCounts.get(p.path) ?? 0), 0);

  const colorByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sections) for (const path of s.project_paths) map.set(path, s.color);
    return map;
  }, [sections]);

  const projectName = (path: string): string =>
    path === INBOX
      ? 'Inbox'
      : projects.find((p) => p.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;

  const visible = useMemo(
    () => (scope === ALL ? todos : todos.filter((t) => t.project_path === scope)),
    [todos, scope]
  );

  // Everything still live — the four steps, archive excluded. The board shows
  // these grouped by step, per project, so "to report" sits under the project
  // it belongs to instead of in one pile at the bottom of the page.
  const liveTodos = useMemo(
    () => sortTodos(visible.filter((t) => t.status !== 'reported'), sortMode),
    [visible, sortMode]
  );
  // Finished but unannounced, kept in its own band between the open work and
  // the archive — this is the list you read out at a stand-up.
  const reportedTodos = useMemo(
    () => sortTodos(visible.filter((t) => t.status === 'reported'), sortMode),
    [visible, sortMode]
  );

  // Grouped layout for the cross-project view: section, then project, then
  // tasks. Only used in 'manual' mode; the date modes deliberately flatten
  // everything, since a global "newest first" that restarts inside each
  // project isn't newest first.
  const blocks = useMemo<SectionBlock[]>(() => {
    if (scope !== ALL || sortMode !== 'manual') return [];
    const byProject = new Map<string, Todo[]>();
    for (const t of liveTodos) {
      const list = byProject.get(t.project_path);
      if (list) list.push(t);
      else byProject.set(t.project_path, [t]);
    }

    const bucket = (path: string, color?: string): ProjectBucket | null => {
      const list = byProject.get(path);
      return list?.length ? { path, name: projectName(path), color, todos: list } : null;
    };

    const result: SectionBlock[] = [];
    const inbox = bucket(INBOX);
    if (inbox) result.push({ id: 'inbox', title: 'Inbox', buckets: [inbox] });

    for (const { section, items } of grouped) {
      const buckets = items
        .map((p) => bucket(p.path, section.color))
        .filter((b): b is ProjectBucket => !!b);
      if (buckets.length) {
        result.push({ id: section.id, title: section.title, color: section.color, buckets });
      }
    }

    const rest = ungrouped.map((p) => bucket(p.path)).filter((b): b is ProjectBucket => !!b);
    if (rest.length) result.push({ id: 'ungrouped', title: 'Ungrouped', buckets: rest });

    return result;
    // projectName reads `projects`, already pulled in via `grouped`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, sortMode, liveTodos, grouped, ungrouped, projects]);

  const sensors = useSensors(
    // A few pixels of slop so a click on the checkbox isn't read as a drag.
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // Dragging is scoped to the dragged task's own project: the reorder payload
  // only ever contains that project's open tasks, so a drag in one list can't
  // renumber another. Only meaningful in 'manual' mode.
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const dragged = todos.find((t) => t.id === active.id);
    if (!dragged) return;
    // Colour groups are locked: a task only moves among tasks of its own
    // colour, the way a tab only moves within its zone.
    const target = todos.find((t) => t.id === over.id);
    if (!target || colorRank(target) !== colorRank(dragged)) return;
    if (target.status !== dragged.status) return;
    const ids = liveTodos
      .filter((t) => t.project_path === dragged.project_path && t.status === dragged.status)
      .map((t) => t.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    void reorder(arrayMove(ids, from, to));
  };

  // In the cross-project view there's no unambiguous owner for a new task,
  // so it goes to the Inbox.
  const addTarget = scope === ALL ? INBOX : scope;

  const submit = () => {
    if (!draft.trim()) return;
    void add(addTarget, draft);
    setDraft('');
    inputRef.current?.focus();
  };

  const rowProps = (t: Todo) => ({
    todo: t,
    stampMode: sortMode,
    onStep: (direction: 1 | -1) => {
      markMoved(t.id);
      void step(t.id, direction);
    },
    onPriority: () => togglePriority(t.id),
    onRemove: () => remove(t.id),
    onColor: (c: TodoColor | null) => void useTodoStore.getState().setColor(t.id, c),
  });

  const editProps = (t: Todo) => ({
    editing: editingId === t.id,
    onStartEdit: () => setEditingId(t.id),
    onEndEdit: (text: string) => {
      void setText(t.id, text);
      setEditingId(null);
    },
  });

  const isEmpty = liveTodos.length === 0 && reportedTodos.length === 0;

  return (
    <div className="max-w-6xl mx-auto animate-in fade-in slide-in-from-bottom-4 duration-700">
      <header className="mb-10 flex items-end justify-between gap-6">
        <div className="flex items-center gap-4">
          <div className="p-3 bg-brand/10 text-brand rounded-2xl">
            <ListTodo size={28} />
          </div>
          <div>
            <h1 className="text-4xl font-bold text-white tracking-tight">To Do</h1>
            <p className="text-white/40 text-sm font-medium tracking-wide mt-1">
              {totalOpen === 0 && totalToReport === 0
                ? 'Nothing pending. Enjoy it.'
                : totalOpen === 0
                  ? 'All done — just the announcements left.'
                  : `${totalOpen} open task${totalOpen > 1 ? 's' : ''} across your projects.`}
              {totalToReport > 0 && (
                <span className="text-amber-400/80">
                  {' · '}
                  {totalToReport} to report
                </span>
              )}
            </p>
          </div>
        </div>
        <button
          onClick={() => invoke('open_config_dir').catch(() => {})}
          title="Your tasks live in the app data folder — untouched by updates and uninstalls"
          className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-white/30 hover:text-white/70 font-bold transition-colors whitespace-nowrap"
        >
          <FolderOpen size={13} /> Data folder
        </button>
      </header>

      <div className="flex gap-8 items-start">
        {/* ── Project rail ─────────────────────────────────────────────── */}
        <nav className="w-56 flex-shrink-0 space-y-1">
          <RailItem
            label="All projects"
            icon={<ListTodo size={15} />}
            count={totalOpen}
            active={scope === ALL}
            onClick={() => setScope(ALL)}
          />
          <RailItem
            label="Inbox"
            icon={<Inbox size={15} />}
            count={openCounts.get(INBOX) ?? 0}
            active={scope === INBOX}
            onClick={() => setScope(INBOX)}
          />

          {grouped.map(({ section, items }) => (
            <RailGroup
              key={section.id}
              title={section.title}
              color={section.color}
              count={sectionOpenCount(items)}
            >
              {items.map((p) => (
                <RailItem
                  key={p.path}
                  label={p.name}
                  color={section.color}
                  count={openCounts.get(p.path) ?? 0}
                  active={scope === p.path}
                  onClick={() => setScope(p.path)}
                />
              ))}
            </RailGroup>
          ))}

          {ungrouped.length > 0 && (
            <RailGroup title="Ungrouped" count={sectionOpenCount(ungrouped)}>
              {ungrouped.map((p) => (
                <RailItem
                  key={p.path}
                  label={p.name}
                  count={openCounts.get(p.path) ?? 0}
                  active={scope === p.path}
                  onClick={() => setScope(p.path)}
                />
              ))}
            </RailGroup>
          )}
        </nav>

        {/* ── List ─────────────────────────────────────────────────────── */}
        <section ref={listRef} className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-4">
            <div className="flex-1 flex items-center gap-3 bg-surface border border-line rounded-xl px-4 py-3 focus-within:border-brand/50 transition-colors">
              <Plus size={16} className="text-white/30 flex-shrink-0" />
              <input
                ref={inputRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onPaste={pasteImageAsLink}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submit();
                  if (e.key === 'Escape') setDraft('');
                }}
                placeholder={
                  scope === ALL || scope === INBOX
                    ? 'Add a task to the Inbox…'
                    : `Add a task to ${projectName(scope)}…`
                }
                className="flex-1 bg-transparent text-sm text-ink placeholder:text-white/25 outline-none"
              />
            </div>
            {reportedTodos.length > 0 && (
              <button
                onClick={() => clearDone(scope === ALL ? null : scope)}
                title="Remove reported tasks. Anything still waiting to be announced is left alone."
                className="flex items-center gap-2 px-3 py-3 rounded-xl border border-line text-white/40 hover:text-white hover:bg-surface-raised text-xs font-medium transition-colors"
              >
                <Eraser size={14} /> Clear reported
              </button>
            )}
          </div>

          {/* Sort switch. 'Project' keeps the hand-made order and the section
              grouping; the date modes flatten the list. */}
          <div className="flex items-center gap-1 mb-5">
            <span className="text-[10px] uppercase tracking-[0.18em] text-white/25 font-bold mr-2">
              Sort
            </span>
            {SORT_LABELS.map(({ mode, label, hint }) => (
              <button
                key={mode}
                onClick={() => setSortMode(mode)}
                title={hint}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                  sortMode === mode
                    ? 'bg-surface-raised text-ink'
                    : 'text-white/35 hover:text-white/70 hover:bg-surface'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {isEmpty ? (
            <div className="border border-dashed border-line rounded-2xl py-20 text-center">
              <p className="text-white/30 text-sm">No tasks here yet.</p>
              <p className="text-white/20 text-xs mt-1">Type above and press Enter.</p>
            </div>
          ) : (
            <>
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                {blocks.length > 0 ? (
                  // Grouped: section heading, then one sub-list per project,
                  // each project showing the four steps of its own board.
                  <div className="space-y-7">
                    {blocks.map((block) => (
                      <div key={block.id}>
                        <div className="flex items-center gap-2 mb-2.5">
                          <span
                            className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                            style={{ backgroundColor: block.color ?? NEUTRAL }}
                          />
                          <h2
                            className="text-[10px] font-bold uppercase tracking-[0.18em]"
                            style={{ color: block.color ?? NEUTRAL }}
                          >
                            {block.title}
                          </h2>
                          <span
                            className="flex-1 h-px"
                            style={{ backgroundColor: `${block.color ?? NEUTRAL}22` }}
                          />
                        </div>

                        <div className="space-y-5">
                          {block.buckets.map((bucket) => (
                            <div key={bucket.path}>
                              <h3 className="text-xs font-semibold text-white/45 mb-1.5 px-1 truncate">
                                {bucket.name}
                                <span className="text-white/20 font-normal ml-2">
                                  {bucket.todos.length}
                                </span>
                              </h3>
                              <StepGroups
                                todos={bucket.todos}
                                sortable={sortMode === 'manual'}
                                rowProps={rowProps}
                                editProps={editProps}
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  // One project, or a date-sorted view: the same four steps,
                  // without the section/project headings above them.
                  <StepGroups
                    todos={liveTodos}
                    sortable={sortMode === 'manual'}
                    rowProps={rowProps}
                    editProps={editProps}
                    showProject={scope === ALL}
                    projectLabel={projectName}
                    projectColor={(path) => colorByPath.get(path)}
                  />
                )}
              </DndContext>

              {/* Done: the archive. Always listed so the board has an end,
                  always folded so finished work doesn't bury the live steps. */}
              <div className="mt-8">
                <button
                  onClick={() => setShowDone((v) => !v)}
                  className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-white/25 hover:text-white/60 font-bold mb-3 px-1 transition-colors"
                >
                  {showDone ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  Done
                  {reportedTodos.length > 0 && <span>· {reportedTodos.length}</span>}
                </button>
                {showDone &&
                  (reportedTodos.length === 0 ? (
                    <p className="px-1 text-xs text-white/20 italic">Nothing done yet.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {reportedTodos.map((t) => (
                        <TodoRow
                          key={t.id}
                          {...rowProps(t)}
                          showProject={scope === ALL}
                          projectLabel={projectName(t.project_path)}
                          projectColor={colorByPath.get(t.project_path)}
                        />
                      ))}
                    </ul>
                  ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

// A dashboard section in the rail: colored heading, then its projects hanging
// off a vertical rule tinted with the section color.
function RailGroup({
  title,
  color,
  count,
  children,
}: {
  title: string;
  color?: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <div className="pt-4">
      <div className="flex items-center gap-2 px-3 mb-1.5">
        <span
          className="w-1.5 h-1.5 rounded-full flex-shrink-0"
          style={{ backgroundColor: color ?? NEUTRAL }}
        />
        <span
          className="flex-1 text-[10px] font-bold uppercase tracking-[0.15em] truncate"
          style={{ color: color ?? NEUTRAL }}
          title={title}
        >
          {title}
        </span>
        {count > 0 && (
          <span className="text-[10px] font-bold tabular-nums text-white/30">{count}</span>
        )}
      </div>
      <div
        className="pl-2 ml-[6px] border-l space-y-0.5"
        style={{ borderColor: `${color ?? NEUTRAL}33` }}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A project's board: the four live steps, each with its heading, each shown
 * even when empty.
 *
 * The empty ones carry their weight — "nothing is being tested right now" is
 * something you want to see at a glance, and a column that appears and
 * disappears makes the list jump around as tasks move.
 */
function StepGroups({
  todos,
  sortable,
  rowProps,
  editProps,
  showProject,
  projectLabel,
  projectColor,
}: {
  todos: Todo[];
  sortable: boolean;
  rowProps: (t: Todo) => any;
  editProps: (t: Todo) => any;
  showProject?: boolean;
  projectLabel?: (path: string) => string;
  projectColor?: (path: string) => string | undefined;
}) {
  const folded = useFoldedSteps((s) => s.folded);
  const toggleFold = useFoldedSteps((s) => s.toggle);
  return (
    <div className="space-y-3">
      {STATUS_STEPS.map((status) => {
        const list = todos.filter((t) => t.status === status);
        const isFolded = folded.includes(status);
        const accent = statusAccent(status);
        const rows = list.map((t, i) => (
          <Fragment key={t.id}>
            {/* A little air between colour groups. */}
            {i > 0 && colorRank(t) !== colorRank(list[i - 1]) && <div aria-hidden className="h-2" />}
            {sortable ? (
              <SortableTodoRow {...rowProps(t)} {...editProps(t)} />
            ) : (
              <TodoRow
                {...rowProps(t)}
                {...editProps(t)}
                showProject={showProject}
                projectLabel={projectLabel?.(t.project_path)}
                projectColor={projectColor?.(t.project_path)}
              />
            )}
          </Fragment>
        ));

        return (
          <div key={status}>
            <h4
              onClick={() => toggleFold(status)}
              title={isFolded ? 'Show' : 'Hide'}
              className={`group/step flex items-center gap-1.5 text-[10px] uppercase tracking-[0.18em] font-bold mb-1.5 px-1 cursor-pointer select-none ${STEP_HEADING}`}
            >
              {accent.icon}
              {STATUS_LABEL[status]}
              {list.length > 0 && <span className="text-white/25 tabular-nums">{list.length}</span>}
              <span className={`text-white/30 transition-opacity ${isFolded ? '' : 'opacity-0 group-hover/step:opacity-100'}`}>
                {isFolded ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
              </span>
            </h4>
            {isFolded ? null : list.length === 0 ? (
              <p className="px-1 pb-0.5 text-[11px] text-white/15 italic">Nothing here.</p>
            ) : sortable ? (
              <SortableContext items={list.map((t) => t.id)} strategy={verticalListSortingStrategy}>
                <ul className="space-y-1.5">{rows}</ul>
              </SortableContext>
            ) : (
              <ul className="space-y-1.5">{rows}</ul>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RailItem({
  label,
  icon,
  color,
  count,
  active,
  onClick,
}: {
  label: string;
  icon?: React.ReactNode;
  /** Section color, used to tint the row while it's selected. */
  color?: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      title={label}
      style={active && color ? { backgroundColor: `${color}1f`, color: '#F4F6F8' } : undefined}
      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors text-left ${
        active ? 'bg-surface-raised text-ink' : 'text-ink-dim hover:bg-surface hover:text-ink'
      }`}
    >
      {icon && <span className="flex-shrink-0 text-white/40">{icon}</span>}
      <span className="flex-1 truncate">{label}</span>
      {count > 0 && (
        <span className="text-[10px] font-bold tabular-nums text-white/35 bg-white/5 rounded-full px-1.5 py-0.5">
          {count}
        </span>
      )}
    </button>
  );
}

interface RowProps {
  todo: Todo;
  /** Which timestamp the row's stamp shows — follows the active sort. */
  stampMode: SortMode;
  /** Only set where the list mixes projects (flat views). */
  showProject?: boolean;
  projectLabel?: string;
  /** Dashboard section color of the owning project, if it's in one. */
  projectColor?: string;
  /** Right-click on the checkbox: set or clear the task's colour. */
  onColor: (color: TodoColor | null) => void;
  /** One step along the pipeline: +1 forward, -1 back. */
  onStep: (direction: 1 | -1) => void;
  onPriority: () => void;
  onRemove: () => void;
  editing?: boolean;
  onStartEdit?: () => void;
  onEndEdit?: (text: string) => void;
  dragHandle?: React.ReactNode;
}

// The visual row, shared by the draggable and static lists.
function TodoRow({
  todo,
  stampMode,
  showProject,
  projectLabel,
  projectColor,
  onStep,
  onPriority,
  onRemove,
  onColor,
  editing,
  onStartEdit,
  onEndEdit,
  dragHandle,
}: RowProps) {
  const [value, setValue] = useState(todo.text);
  const [colorMenu, setColorMenu] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => setValue(todo.text), [todo.text, editing]);

  // Derived from `status`, not from the `done` mirror: one source of truth in
  // the UI too, so a stale flag from an older file can't render a half-state.
  const accent = statusAccent(todo.status);
  const next = nextStatus(todo.status);

  // Show the date the list is currently sorted by, so the column always
  // explains the order on screen. The tooltip carries both, in full.
  const stamp = stampMode === 'created' ? todo.created_ms : todo.updated_ms;
  const stampTitle = `Added ${new Date(todo.created_ms).toLocaleString()}\nUpdated ${new Date(
    todo.updated_ms
  ).toLocaleString()}`;

  return (
    <li
      data-flip-id={todo.id}
      // Every live step wears its own quiet tint, "to report" included: it is
      // work like the rest, not a special case. Only the archive is greyed.
      className={`group flex items-center gap-3 px-3 py-2.5 rounded-xl border transition-colors ${
        todo.status === 'reported'
          ? 'border-transparent bg-white/[0.02] hover:bg-white/[0.04]'
          : `border-line bg-surface ${accent.row}`
      }`}
    >
      {dragHandle ?? <span className="w-4" />}

      {/* Up and down: the task's step, moved by hand in either direction. */}
      <StepArrows
        status={todo.status}
        color={todo.color}
        onStep={onStep}
        onColorMenu={setColorMenu}
        toPush={todo.to_push}
        onToggleToPush={() => void useTodoStore.getState().toggleToPush(todo.id)}
      />

      {colorMenu && (
        <TodoColorMenu
          top={colorMenu.top}
          left={colorMenu.left}
          current={todo.color}
          onPick={onColor}
          onClose={() => setColorMenu(null)}
        />
      )}

      {editing && onEndEdit ? (
        <input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onPaste={pasteImageAsLink}
          onBlur={() => onEndEdit(value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onEndEdit(value);
            if (e.key === 'Escape') onEndEdit(todo.text);
          }}
          className="flex-1 bg-transparent text-sm text-ink outline-none border-b border-brand/50 pb-px"
        />
      ) : (
        <span
          onDoubleClick={onStartEdit}
          className={`flex-1 text-sm truncate ${
            todo.status === 'reported'
              ? 'text-white/30 line-through'
              : todoTextClass(todo.color) || 'text-ink'
          }`}
          title={todo.text}
        >
          <LinkText text={todo.text} target={{ projectPath: todo.project_path }} />
        </span>
      )}

      {showProject && projectLabel && (
        <span
          className="text-[10px] uppercase tracking-wider font-semibold truncate max-w-[140px] flex-shrink-0"
          style={{ color: projectColor ?? NEUTRAL, opacity: todo.done ? 0.4 : 0.85 }}
        >
          {projectLabel}
        </span>
      )}

      <span
        title={stampTitle}
        className="text-[10px] tabular-nums text-white/30 font-medium w-[68px] text-right flex-shrink-0"
      >
        {formatStamp(stamp)}
      </span>

      <button
        onClick={onPriority}
        title={todo.priority ? 'Remove flag' : 'Flag as important'}
        className={`flex-shrink-0 transition-opacity ${
          todo.priority
            ? 'text-amber-400 opacity-100'
            : 'text-white/30 opacity-0 group-hover:opacity-100 hover:text-amber-400'
        }`}
      >
        <Flag size={14} fill={todo.priority ? 'currentColor' : 'none'} />
      </button>

      <button
        onClick={onRemove}
        title="Delete task"
        className="flex-shrink-0 text-white/30 opacity-0 group-hover:opacity-100 hover:text-red-400 transition-all"
      >
        <Trash2 size={14} />
      </button>
    </li>
  );
}

// Open tasks in manual mode get a drag handle; the handle — not the whole row
// — carries the listeners so text selection and double-click-to-edit keep
// working.
function SortableTodoRow(props: RowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.todo.id,
  });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.4 : 1,
        zIndex: isDragging ? 20 : undefined,
        position: 'relative',
      }}
    >
      <TodoRow
        {...props}
        dragHandle={
          <span
            {...attributes}
            {...listeners}
            className="flex-shrink-0 text-white/15 group-hover:text-white/40 cursor-grab active:cursor-grabbing transition-colors"
          >
            <GripVertical size={14} />
          </span>
        }
      />
    </div>
  );
}
