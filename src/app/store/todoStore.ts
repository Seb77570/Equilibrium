import { create } from 'zustand';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

// A single task. Field names mirror the Rust struct (src-tauri/src/todos.rs)
// so serde round-trips without per-field renames.
//
// Persistence lives entirely on the Rust side, in the app-data dir — NOT in
// the project folders (a shared repo would mean shared lists) and NOT in the
// install dir (an upgrade would wipe them). See todos.rs for the rationale.
/**
 * Where a task sits in its life:
 *
 *   todo → doing → testing → done → reported
 *
 * Linear rather than a set of independent flags, because the states are
 * sequential and mutually exclusive — you aren't "working on it" and "finished"
 * at once, and "reported" only means something after the work is over.
 */
export type TodoStatus = 'todo' | 'doing' | 'testing' | 'done' | 'reported';

/** The pipeline, in order. Everything that walks the steps reads this. */
export const STATUS_ORDER: TodoStatus[] = ['todo', 'doing', 'testing', 'done', 'reported'];

/** What each step is called on screen. */
export const STATUS_LABEL: Record<TodoStatus, string> = {
  todo: 'Pending',
  doing: 'Currently working',
  testing: 'Currently testing',
  done: 'To report',
  reported: 'Done',
};

/** The step after this one, or null at the end of the line. */
export function nextStatus(status: TodoStatus): TodoStatus | null {
  return STATUS_ORDER[STATUS_ORDER.indexOf(status) + 1] ?? null;
}

/** The step before this one, or null at the start. */
export function previousStatus(status: TodoStatus): TodoStatus | null {
  const i = STATUS_ORDER.indexOf(status);
  return i > 0 ? STATUS_ORDER[i - 1] : null;
}

export interface Todo {
  id: string;
  /** Registry path of the owning project; '' = Inbox (no project). */
  project_path: string;
  text: string;
  /**
   * Mirror of `status`, recomputed by the Rust side on every write. Read it
   * for "is the work over?"; never assign it — set `status` instead.
   */
  done: boolean;
  status: TodoStatus;
  priority: boolean;
  created_ms: number;
  /** Last edit to the task itself. Drag-reordering doesn't bump it. */
  updated_ms: number;
  done_ms: number | null;
  /** When it was announced. null while it still needs reporting. */
  reported_ms: number | null;
  order: number;
  /** Colour label from the tab palette, used to group tasks. null/absent = none. */
  color?: TodoColor | null;
  /** Ticked in To report: done, but still waiting to be pushed. */
  to_push?: boolean;
}

/** The work is over, announced or not. */
export const isFinished = (t: Todo): boolean => t.status === 'done' || t.status === 'reported';
/** Being worked on right now, in one sense or another. */
export const isActive = (t: Todo): boolean => t.status === 'doing' || t.status === 'testing';
/** Still on the plate: not started, or under way. */
export const isOpen = (t: Todo): boolean => !isFinished(t);
/** Done, but nobody has been told. */
export const needsReport = (t: Todo): boolean => t.status === 'done';

/** Sentinel project_path for tasks not attached to any project. */
export const INBOX = '';

/** Colour labels a task can carry: the tab palette. Also the order in which
 *  colour groups are listed, after the uncoloured tasks. */
export type TodoColor = 'green' | 'red' | 'pink' | 'blue' | 'orange' | 'purple' | 'cyan';
export const TODO_COLOR_ORDER: TodoColor[] = ['green', 'red', 'pink', 'blue', 'orange', 'purple', 'cyan'];

/** Rank of a task's colour group: uncoloured first — new tasks are born
 *  without a colour and must keep landing at the top — then palette order. */
export function colorRank(t: Pick<Todo, 'color'>): number {
  if (!t.color) return 0;
  const i = TODO_COLOR_ORDER.indexOf(t.color);
  return i < 0 ? 0 : i + 1;
}

interface TodoState {
  todos: Todo[];
  loaded: boolean;
  load: () => Promise<void>;
  add: (projectPath: string, text: string) => Promise<void>;
  /** The row's step box: one step along the pipeline. From the last step,
   *  back to the start — a task advanced by mistake is recoverable in one
   *  click. `step(id, -1)` walks back one at a time instead. */
  toggle: (id: string) => Promise<void>;
  /** Starts or stops work on a task. From a finished task, reopens it. */
  toggleDoing: (id: string) => Promise<void>;
  /** Marks a finished task as announced, or takes the announcement back. */
  toggleReported: (id: string) => Promise<void>;
  /** Moves a task to an explicit state; the toggles above route here. */
  setStatus: (id: string, status: TodoStatus) => Promise<void>;
  /** One step along the pipeline, forwards or back. Does nothing at the ends. */
  step: (id: string, direction: 1 | -1) => Promise<void>;
  setText: (id: string, text: string) => Promise<void>;
  togglePriority: (id: string) => Promise<void>;
  /** Ticks or unticks "To push" (shown in To report only). */
  toggleToPush: (id: string) => Promise<void>;
  /** Colour label, or null to clear it. */
  setColor: (id: string, color: TodoColor | null) => Promise<void>;
  move: (id: string, projectPath: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  reorder: (ids: string[]) => Promise<void>;
  clearDone: (projectPath: string | null) => Promise<void>;
}

// Every mutation writes through to disk immediately, then updates local
// state. The dataset is tiny (a full rewrite is a sub-millisecond file
// write), so there's no debounce or dirty-tracking to get wrong — what you
// see on screen is always what's on disk.
// The file is also edited from outside the app (Claude's /todoeq command),
// so the list reloads itself when the file changes — see watchTodosFile.
// The app's own writes change it too; those are skipped for a moment so a
// reload never lands between an on-screen change and its write.
let lastLocalWrite = 0;
function write(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  lastLocalWrite = Date.now();
  return invoke(cmd, args).finally(() => { lastLocalWrite = Date.now(); });
}

async function persist(todo: Todo): Promise<void> {
  await write('todo_save', { todo });
}

/**
 * Moves a task to `status`, keeping the timestamps that hang off it honest.
 *
 * The stamps follow the state rather than accumulating: reopening a finished
 * task clears `done_ms`, and un-announcing one clears `reported_ms`, so a
 * task never carries a completion date it no longer has. `done_ms` survives
 * the done → reported step, since finishing and announcing are different
 * moments and the list sorts on both.
 */
function applyStatus(todo: Todo, status: TodoStatus): Todo {
  const now = Date.now();
  const finished = status === 'done' || status === 'reported';
  return {
    ...todo,
    status,
    done: finished,
    done_ms: finished ? todo.done_ms ?? now : null,
    reported_ms: status === 'reported' ? todo.reported_ms ?? now : null,
    updated_ms: now,
  };
}

export const useTodoStore = create<TodoState>((set, get) => ({
  todos: [],
  loaded: false,

  load: async () => {
    try {
      const todos = await invoke<Todo[]>('todos_get_all');
      set({ todos, loaded: true });
    } catch (e) {
      console.error('[todoStore] load failed:', e);
      set({ loaded: true });
    }
  },

  add: async (projectPath, text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    // New tasks land at the top of their project's open list: `order` is one
    // below the current minimum, so no other row needs rewriting.
    const siblings = get().todos.filter((t) => t.project_path === projectPath);
    const minOrder = siblings.length ? Math.min(...siblings.map((t) => t.order)) : 0;
    const todo: Todo = {
      id: `todo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      project_path: projectPath,
      text: trimmed,
      done: false,
      status: 'todo',
      priority: false,
      created_ms: Date.now(),
      updated_ms: Date.now(),
      done_ms: null,
      reported_ms: null,
      order: minOrder - 1,
    };
    set({ todos: [...get().todos, todo] });
    try {
      await persist(todo);
    } catch (e) {
      console.error('[todoStore] add failed:', e);
      set({ todos: get().todos.filter((t) => t.id !== todo.id) });
    }
  },

  toggle: async (id) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current) return;
    // Forward one step, and from the end back to the beginning. Jumping
    // straight to the last step — which is what this used to do — made the
    // middle steps unreachable by the control people click first.
    const target = nextStatus(current.status) ?? 'todo';
    await get().setStatus(id, target);
  },

  toggleDoing: async (id) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current) return;
    await get().setStatus(id, current.status === 'doing' ? 'todo' : 'doing');
  },

  toggleReported: async (id) => {
    const current = get().todos.find((t) => t.id === id);
    // Only meaningful once the work is over — an unfinished task has nothing
    // to announce, so the control is a no-op rather than a hidden shortcut
    // that would silently mark it complete too.
    if (!current || !isFinished(current)) return;
    await get().setStatus(id, current.status === 'reported' ? 'done' : 'reported');
  },

  step: async (id, direction) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current) return;
    const target = direction === 1 ? nextStatus(current.status) : previousStatus(current.status);
    if (target) await get().setStatus(id, target);
  },

  setStatus: async (id, status) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current || current.status === status) return;
    const next = applyStatus(current, status);
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] status change failed:', e);
      set({ todos: get().todos.map((t) => (t.id === id ? current : t)) });
    }
  },

  setText: async (id, text) => {
    const current = get().todos.find((t) => t.id === id);
    const trimmed = text.trim();
    // An emptied field is treated as "no change" rather than as a delete —
    // deleting is an explicit action, never an accidental side effect of
    // clearing an input.
    if (!current || !trimmed || trimmed === current.text) return;
    const next: Todo = { ...current, text: trimmed, updated_ms: Date.now() };
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] rename failed:', e);
    }
  },

  togglePriority: async (id) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current) return;
    const next: Todo = { ...current, priority: !current.priority, updated_ms: Date.now() };
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] priority failed:', e);
    }
  },

  toggleToPush: async (id) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current) return;
    const next: Todo = { ...current, to_push: !current.to_push, updated_ms: Date.now() };
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] to push failed:', e);
    }
  },

  setColor: async (id, color) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current || (current.color ?? null) === color) return;
    // Not an edit to the task itself: like drag-reordering it organises the
    // view, so updated_ms stays put and the "updated" sort isn't reshuffled.
    const next: Todo = { ...current, color };
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] color failed:', e);
    }
  },

  move: async (id, projectPath) => {
    const current = get().todos.find((t) => t.id === id);
    if (!current || current.project_path === projectPath) return;
    const siblings = get().todos.filter((t) => t.project_path === projectPath);
    const minOrder = siblings.length ? Math.min(...siblings.map((t) => t.order)) : 0;
    const next: Todo = {
      ...current,
      project_path: projectPath,
      order: minOrder - 1,
      updated_ms: Date.now(),
    };
    set({ todos: get().todos.map((t) => (t.id === id ? next : t)) });
    try {
      await persist(next);
    } catch (e) {
      console.error('[todoStore] move failed:', e);
    }
  },

  remove: async (id) => {
    const before = get().todos;
    set({ todos: before.filter((t) => t.id !== id) });
    try {
      await write('todo_delete', { id });
    } catch (e) {
      console.error('[todoStore] delete failed:', e);
      set({ todos: before });
    }
  },

  reorder: async (ids) => {
    // Local state mirrors what the backend is about to write: position in
    // `ids` becomes the new `order`.
    const rank = new Map(ids.map((id, i) => [id, i]));
    set({
      todos: get().todos.map((t) => (rank.has(t.id) ? { ...t, order: rank.get(t.id)! } : t)),
    });
    try {
      await write('todos_reorder', { ids });
    } catch (e) {
      console.error('[todoStore] reorder failed:', e);
    }
  },

  // Sweeps announced tasks only. Anything done but still unannounced is the
  // one thing the user hasn't dealt with yet, so it stays — see the matching
  // guard in todos_clear_done.
  clearDone: async (projectPath) => {
    const before = get().todos;
    set({
      todos: before.filter(
        (t) =>
          !(t.status === 'reported' && (projectPath === null || t.project_path === projectPath))
      ),
    });
    try {
      await write('todos_clear_done', { projectPath });
    } catch (e) {
      console.error('[todoStore] clearDone failed:', e);
      set({ todos: before });
    }
  },
}));

/** Loads the list once per app session. Safe to call from several components. */
export function useTodos(): void {
  const loaded = useTodoStore((s) => s.loaded);
  const load = useTodoStore((s) => s.load);
  useEffect(() => {
    if (!loaded) void load();
    watchTodosFile();
  }, [loaded, load]);
}

// One watcher for the whole app, however many components use the list.
// Polls the file's change time (a stat, not a read) every 2 s.
let watching = false;
const WATCH_MS = 2000;
const OWN_WRITE_GRACE_MS = 1500;
function watchTodosFile(): void {
  if (watching) return;
  watching = true;
  let seen = -1;
  setInterval(async () => {
    try {
      const mtime = await invoke<number>('todos_mtime');
      if (seen === -1) { seen = mtime; return; }
      if (mtime === seen) return;
      // Just after our own write: wait, and look again next tick (seen is
      // left as is, so an outside edit made meanwhile is not lost).
      if (Date.now() - lastLocalWrite < OWN_WRITE_GRACE_MS) return;
      seen = mtime;
      await useTodoStore.getState().load();
    } catch (_) {
      // An older backend without todos_mtime, or a transient error: the list
      // simply doesn't auto-refresh.
    }
  }, WATCH_MS);
}

/**
 * How the list is ordered.
 *   'manual'  — grouped by project, hand-ordered inside each (drag to sort)
 *   'created' — newest task first, groups flattened
 *   'updated' — most recently touched first, groups flattened
 */
export type SortMode = 'manual' | 'created' | 'updated';

/**
 * Three bands, in the order the work flows: still open, then finished but
 * unannounced, then announced. Inside the last two, most recent first — so
 * ticking something off moves it straight to the top of the pile it lands in.
 *
 * `doing` is *not* floated above `todo`. The manual order is hand-made by
 * dragging, and quietly promoting a task because it was started would rewrite
 * an arrangement the user built on purpose; the state shows as a marker on
 * the row instead.
 *
 * The date modes ignore the priority flag on purpose: asking for "newest
 * first" and getting flagged items pinned above them isn't newest first.
 */
function band(t: Todo): number {
  return t.status === 'reported' ? 2 : t.status === 'done' ? 1 : 0;
}

export function sortTodos(todos: Todo[], mode: SortMode = 'manual'): Todo[] {
  return [...todos].sort((a, b) => {
    const ba = band(a);
    const bb = band(b);
    if (ba !== bb) return ba - bb;
    if (ba === 2) return (b.reported_ms ?? b.done_ms ?? 0) - (a.reported_ms ?? a.done_ms ?? 0);
    if (ba === 1) {
      // "To report" keeps the same colour order as the other steps, newest
      // first inside each colour.
      const ca = colorRank(a);
      const cb = colorRank(b);
      if (ca !== cb) return ca - cb;
      return (b.done_ms ?? 0) - (a.done_ms ?? 0);
    }
    if (mode === 'created') return b.created_ms - a.created_ms;
    if (mode === 'updated') return b.updated_ms - a.updated_ms;
    // Manual order: colour groups first (uncoloured on top), then the priority
    // flag inside each group, then the hand-made order. The date modes above
    // ignore colour for the same reason they ignore priority.
    const ca = colorRank(a);
    const cb = colorRank(b);
    if (ca !== cb) return ca - cb;
    if (a.priority !== b.priority) return a.priority ? -1 : 1;
    return a.order - b.order;
  });
}

/**
 * Compact stamp for the right of a task row: time for today, weekday for the
 * last week, then day+month, plus the year once it's not the current one.
 * Long enough to be unambiguous, short enough not to crowd the task text.
 */
export function formatStamp(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  // Fixed English locale: the system one (French here) gave French day and
  // month names. en-GB keeps the 24-hour clock.
  if (sameDay) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  if (days >= 1 && days < 7) return d.toLocaleDateString('en-GB', { weekday: 'short' });
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: '2-digit' }),
  });
}
