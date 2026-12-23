'use client';

import { pasteImageAsLink } from '@/lib/todoImagePaste';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LinkText } from '../LinkText';
import type { LinkTarget } from '@/lib/links';
import { ListTodo, Plus, Check, Flag, Trash2, X, ChevronRight, ChevronDown } from 'lucide-react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, verticalListSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  useTodoStore,
  useTodos,
  sortTodos,
  colorRank,
  nextStatus,
  STATUS_LABEL,
  Todo,
  TodoColor,
  TodoStatus,
} from '@/app/store/todoStore';
import { STATUS_STEPS, STEP_HEADING, StepArrows, statusAccent, useFoldedSteps } from '../todoStatus';
import { useFlipMove } from '../useFlipMove';
import { todoTextClass, TodoColorMenu } from '../todoColors';

// Retractable to-do panel, docked to the right edge of the workspace next
// to the file explorer — it takes layout space, so the terminal beside it
// resizes instead of being covered. Deliberately a reduced version of the full
// To Do view: tick, add, flag, colour, delete, and drag open tasks to reorder
// them (within their colour group only) — the things you reach for without
// leaving your terminal. Moving tasks between projects and the cross-project
// view stay in the To Do tab.
//
// It reads and writes the same store as that tab, so a box ticked here is
// already ticked there (and on disk) before the panel closes.
export default function WorkspaceTodo({
  projectPath,
  workspaceId,
  onClose,
}: {
  projectPath: string;
  workspaceId?: string;
  onClose: () => void;
}) {
  // Links clicked in this panel open as a tab of the workspace it sits in.
  const linkTarget: LinkTarget = workspaceId ? { workspaceId } : { projectPath };
  useTodos();
  const todos = useTodoStore((s) => s.todos);
  const { add, step, togglePriority, remove, reorder, setColor, setText } = useTodoStore();
  const [draft, setDraft] = useState('');
  const [showDone, setShowDone] = useState(false);
  // The task whose text is being edited inline (double-click), if any.
  const [editingId, setEditingId] = useState<string | null>(null);
  // A task changing step slides to its new place (see useFlipMove).
  const listRef = useRef<HTMLDivElement>(null);
  const markMoved = useFlipMove(listRef);

  // Same activation rule as the To Do tab: a click is never mistaken for a drag.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const mine = useMemo(
    () => sortTodos(todos.filter((t) => t.project_path === projectPath)),
    [todos, projectPath]
  );
  // One list per step, each shown with its heading even when empty: the panel
  // is a board, and an empty column is information — nothing is being tested
  // right now. Only the reported archive stays behind the ✓ toggle.
  const byStatus = (status: TodoStatus) => mine.filter((t) => t.status === status);
  const reported = byStatus('reported');
  const folded = useFoldedSteps((s) => s.folded);
  const toggleFold = useFoldedSteps((s) => s.toggle);

  const projectName = projectPath.split(/[\\/]/).filter(Boolean).pop() ?? 'Project';

  const submit = () => {
    if (!draft.trim()) return;
    void add(projectPath, draft);
    setDraft('');
  };

  // Drag to reorder open tasks. Colour groups are locked: a task only moves
  // among tasks of its own colour, the way a tab only moves within its zone.
  // `order` is shared with the To Do tab, so both views agree on the result.
  const handleDragEnd = (list: Todo[]) => (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const dragged = list.find((t) => t.id === active.id);
    const target = list.find((t) => t.id === over.id);
    if (!dragged || !target || colorRank(dragged) !== colorRank(target)) return;
    const ids = list.map((t) => t.id);
    void reorder(arrayMove(ids, ids.indexOf(dragged.id), ids.indexOf(target.id)));
  };

  const rowProps = (t: Todo): PanelRowProps => ({
    todo: t,
    linkTarget,
    onStep: (direction: 1 | -1) => {
      markMoved(t.id);
      void step(t.id, direction);
    },
    onPriority: () => togglePriority(t.id),
    onRemove: () => remove(t.id),
    onColor: (c) => void setColor(t.id, c),
    editing: editingId === t.id,
    onStartEdit: () => setEditingId(t.id),
    onEndEdit: (text: string) => {
      void setText(t.id, text);
      setEditingId(null);
    },
  });

  return (
    <div className="h-full w-full bg-[#141519] border-l border-white/10 flex flex-col">
      {/* No right reserve for the fullscreen toggle: the panel column starts
          below the strip that toggle floats over (WorkspaceView). */}
      <div className="flex items-center justify-between pl-3 pr-2 py-2 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <ListTodo size={13} className="text-brand shrink-0" />
          <span className="text-[11px] font-bold uppercase tracking-widest text-white/60 truncate">
            {projectName}
          </span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button onClick={onClose} title="Close" className="p-1 text-white/30 hover:text-white rounded">
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="px-2 py-2 border-b border-white/5 shrink-0">
        <div className="flex items-center gap-2 bg-white/[0.03] border border-white/5 rounded-md px-2 py-1.5 focus-within:border-brand/40 transition-colors">
          <Plus size={12} className="text-white/25 shrink-0" />
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={pasteImageAsLink}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
              if (e.key === 'Escape') setDraft('');
            }}
            placeholder="Add a task…"
            className="flex-1 bg-transparent text-[11px] text-white/80 placeholder:text-white/20 outline-none"
          />
        </div>
      </div>

      <div ref={listRef} className="flex-1 overflow-y-auto py-1">
        {/* The four steps are always drawn, empty or not: the panel is a
            board, and a column that comes and goes makes the list jump. */}
        {STATUS_STEPS.map((status) => {
            const list = byStatus(status);
            const accent = statusAccent(status);
            const isFolded = folded.includes(status);
            return (
              <div key={status} className="pb-1">
                <div
                  onClick={() => toggleFold(status)}
                  title={isFolded ? 'Show' : 'Hide'}
                  className={`group/step flex items-center gap-1.5 px-3 pt-2 pb-1 text-[9px] uppercase tracking-[0.18em] font-bold cursor-pointer select-none ${STEP_HEADING}`}
                >
                  {accent.icon}
                  {STATUS_LABEL[status]}
                  {list.length > 0 && <span className="text-white/25 tabular-nums">{list.length}</span>}
                  <span className={`text-white/30 transition-opacity ${isFolded ? '' : 'opacity-0 group-hover/step:opacity-100'}`}>
                    {isFolded ? <ChevronRight size={10} /> : <ChevronDown size={10} />}
                  </span>
                </div>
                {isFolded ? null : list.length === 0 ? (
                  <div className="px-3 pb-1 text-[10px] text-white/15 italic">—</div>
                ) : (
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragEnd={handleDragEnd(list)}
                  >
                    <SortableContext items={list.map((t) => t.id)} strategy={verticalListSortingStrategy}>
                      {list.map((t, i) => (
                        <Fragment key={t.id}>
                          {/* A little air between colour groups makes them read as groups. */}
                          {i > 0 && colorRank(t) !== colorRank(list[i - 1]) && (
                            <div aria-hidden className="h-2" />
                          )}
                          <SortablePanelRow {...rowProps(t)} />
                        </Fragment>
                      ))}
                    </SortableContext>
                  </DndContext>
                )}
              </div>
          );
        })}

        {/* Done: the archive. Always listed so the board has an end, always
            folded so finished work doesn't push the live steps off screen. */}
        <button
          onClick={() => setShowDone((v) => !v)}
          className="w-full flex items-center gap-1.5 px-3 pt-3 pb-1 text-[9px] uppercase tracking-[0.18em] text-white/25 hover:text-white/50 font-bold transition-colors"
        >
          {showDone ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          Done
          {reported.length > 0 && <span className="text-white/20 tabular-nums">{reported.length}</span>}
        </button>
        {showDone &&
          (reported.length === 0 ? (
            <div className="px-3 pb-1 text-[10px] text-white/15 italic">Nothing done yet.</div>
          ) : (
            reported.map((t) => <PanelRow key={t.id} {...rowProps(t)} />)
          ))}
      </div>

      <div className="px-3 py-1.5 border-t border-white/10 text-[10px] text-white/25 shrink-0">
        {byStatus('todo').length + byStatus('doing').length + byStatus('testing').length} open
        {byStatus('done').length > 0 && (
          <span className="text-amber-400/70"> · {byStatus('done').length} to report</span>
        )}{' '}
        · full list in the To Do tab
      </div>
    </div>
  );
}

// When a task was added, as "14:32" over "1st Feb 26": 24-hour time, then
// ordinal day, short month, two-digit year (two lines, to spare width). Always a real date — unlike the To Do tab's compact stamp, which turns
// into a bare time or a weekday for recent tasks.
function formatAddedDate(ms: number): { time: string; date: string } {
  const d = new Date(ms);
  const day = d.getDate();
  const teen = day % 100 >= 11 && day % 100 <= 13;
  const suffix = teen ? 'th' : day % 10 === 1 ? 'st' : day % 10 === 2 ? 'nd' : day % 10 === 3 ? 'rd' : 'th';
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  const yy = String(d.getFullYear() % 100).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return { time: `${hh}:${mm}`, date: `${day}${suffix} ${month} ${yy}` };
}

type PanelRowProps = {
  todo: Todo;
  linkTarget: LinkTarget;
  /** One step along the pipeline: +1 forward, -1 back. */
  onStep: (direction: 1 | -1) => void;
  onPriority: () => void;
  onRemove: () => void;
  /** Right-click on the checkbox: set or clear the task's colour. */
  onColor: (color: TodoColor | null) => void;
  /** Inline edit, same gesture as the To Do tab: double-click the text. */
  editing?: boolean;
  onStartEdit?: () => void;
  onEndEdit?: (text: string) => void;
};

// Open tasks are draggable by the whole row — the panel is too narrow for a
// grip. The 5px activation distance keeps clicks (tick, flag, links) clicks,
// and dnd-kit's pointer sensor ignores the right button, so the colour menu
// never starts a drag.
function SortablePanelRow(props: PanelRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.todo.id,
    // While its text is being edited the row must not drag: selecting text
    // in the input with the mouse would otherwise pick the whole task up.
    disabled: !!props.editing,
  });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.4 : 1,
        zIndex: isDragging ? 20 : undefined,
        position: 'relative',
      }}
    >
      <PanelRow {...props} />
    </div>
  );
}

function PanelRow({
  todo,
  linkTarget,
  onStep,
  onPriority,
  onRemove,
  onColor,
  editing,
  onStartEdit,
  onEndEdit,
}: PanelRowProps) {
  const { text, status, priority } = todo;
  const accent = statusAccent(status);
  const next = nextStatus(status);
  const [colorMenu, setColorMenu] = useState<{ top: number; left: number } | null>(null);
  const [value, setValue] = useState(text);
  useEffect(() => setValue(text), [text, editing]);

  return (
    <div
      data-flip-id={todo.id}
      className={`group flex items-start gap-2 px-3 py-1.5 transition-colors ${accent.row}`}
    >
      <StepArrows
        status={status}
        color={todo.color}
        compact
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
        <EditBox value={value} onChange={setValue} onSave={() => onEndEdit(value)} onCancel={() => onEndEdit(text)} />
      ) : (
        <span
          // Double-click to edit. LinkText stops the double-click on a link,
          // so double-clicking a link opens it instead of editing.
          onDoubleClick={onStartEdit}
          className={`flex-1 text-[11px] leading-snug break-words whitespace-pre-wrap ${
            // Only the archive is struck through. A task waiting to be
            // reported is still live work and reads like the steps before it.
            status === 'reported'
              ? 'text-white/25 line-through'
              : todoTextClass(todo.color) || 'text-white/75'
          }`}
        >
          <LinkText text={text} target={linkTarget} />
        </span>
      )}

      {/* Right column: when the task was added, with its three actions
          underneath rather than beside it — the text keeps the width. */}
      <div className="shrink-0 flex flex-col items-end gap-1 mt-[2px]">
        {/* When the task was added — for information, deliberately quiet.
            Time over date; the tooltip gives the full date. */}
        <span
          className="shrink-0 flex flex-col items-end text-[9px] leading-[11px] tabular-nums text-white/50"
          title={`Added ${new Date(todo.created_ms).toLocaleString()}`}
        >
          <span>{formatAddedDate(todo.created_ms).time}</span>
          <span>{formatAddedDate(todo.created_ms).date}</span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            onClick={onPriority}
            title={priority ? 'Remove flag' : 'Flag as important'}
            className={`shrink-0 transition-opacity ${
              priority
                ? 'text-amber-400 opacity-100'
                : 'text-white/25 opacity-0 group-hover:opacity-100 hover:text-amber-400'
            }`}
          >
            <Flag size={11} fill={priority ? 'currentColor' : 'none'} />
          </button>

          <button
            onClick={onRemove}
            title="Delete task"
            className="shrink-0 text-white/25 opacity-0 group-hover:opacity-100 hover:text-red-400 transition-all"
          >
            <Trash2 size={11} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Inline editor for a task: a textarea that grows to show the whole text on
 *  as many lines as the label it replaces. A single-line input made a long
 *  task scroll sideways, hiding the part you wanted to fix. Enter saves,
 *  Shift+Enter starts a new line inside the task, Escape cancels. */
function EditBox({
  value,
  onChange,
  onSave,
  onCancel,
}: {
  value: string;
  onChange: (v: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // Fit the height to the content on every change, before paint, so the box
  // never flashes at one line.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      autoFocus
      rows={1}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onPaste={pasteImageAsLink}
      // Caret at the end, like the input it replaces.
      onFocus={(e) => {
        const n = e.currentTarget.value.length;
        e.currentTarget.setSelectionRange(n, n);
      }}
      onBlur={onSave}
      onKeyDown={(e) => {
        // Shift+Enter falls through to the textarea's own newline.
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          onSave();
        }
        if (e.key === 'Escape') onCancel();
      }}
      className="flex-1 min-w-0 resize-none overflow-hidden bg-transparent text-[11px] leading-snug text-white/85 outline-none border-b border-brand/50 pb-px break-words"
    />
  );
}
