import { create } from 'zustand';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { windowLabel } from '@/lib/appWindow';

// Things the user wants to be reminded to go and look at (a bill, an error
// page). The app only remembers when each was last checked; it never reads the
// account itself. Field names mirror src-tauri/src/checks.rs.

export type CheckEvery = 'day' | 'week' | '2weeks' | 'month' | 'quarter' | 'none';

export const EVERY_ORDER: CheckEvery[] = ['day', 'week', '2weeks', 'month', 'quarter', 'none'];
export const EVERY_LABEL: Record<CheckEvery, string> = {
  day: 'Every day',
  week: 'Every week',
  '2weeks': 'Every 2 weeks',
  month: 'Every month',
  quarter: 'Every 3 months',
  none: 'No reminder',
};

/** The same, for a narrow column. */
export const EVERY_SHORT: Record<CheckEvery, string> = {
  day: '1d', week: '1w', '2weeks': '2w', month: '1m', quarter: '3m', none: '–',
};

export interface Check {
  id: string;
  /** Registry path of the owning project, '' = general. */
  project_path: string;
  text: string;
  /** Page to open to do the check, or ''. */
  url: string;
  every: CheckEvery;
  created_ms: number;
  last_checked_ms: number | null;
  /** The date last_checked_ms replaced: unticking puts it back. */
  prev_checked_ms?: number | null;
}

/** What the add / edit form fills in. */
export type CheckDraft = Pick<Check, 'project_path' | 'text' | 'url' | 'every'>;

function startOfDay(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Start of the day a check comes due, or null when it has no rhythm. Counted
 * in calendar days, so something checked on a Monday afternoon is due again
 * the next Monday morning. Never checked = due since it was added.
 */
export function dueDay(c: Check): number | null {
  if (c.every === 'none') return null;
  if (c.last_checked_ms == null) return startOfDay(c.created_ms).getTime();
  const d = startOfDay(c.last_checked_ms);
  if (c.every === 'month' || c.every === 'quarter') {
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + (c.every === 'month' ? 1 : 3));
    // 31 January + 1 month = the last day of February, not 3 March.
    d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  } else {
    d.setDate(d.getDate() + (c.every === 'week' ? 7 : c.every === '2weeks' ? 14 : 1));
  }
  return d.getTime();
}

export function isDue(c: Check, now: number): boolean {
  const due = dueDay(c);
  return due !== null && due <= now;
}

/** Whole calendar days from today to `ms` (negative = past). */
function dayDiff(ms: number, now: number): number {
  return Math.round((startOfDay(ms).getTime() - startOfDay(now).getTime()) / 86_400_000);
}

/** Ticked = up to date. The box empties by itself when the check comes due. */
export function isTicked(c: Check, now: number): boolean {
  return c.last_checked_ms != null && !isDue(c, now);
}

/** What ticking or unticking changes. */
export function toggled(c: Check, now: number): Pick<Check, 'last_checked_ms' | 'prev_checked_ms'> {
  if (!isTicked(c, now)) return { last_checked_ms: now, prev_checked_ms: c.last_checked_ms };
  // Unticking always means "to check again": the date before is only put back
  // if it is due (its rhythm may have been made longer since).
  const before = c.prev_checked_ms ?? null;
  const due = isDue({ ...c, last_checked_ms: before }, now);
  return { last_checked_ms: due ? before : null, prev_checked_ms: null };
}

export function lastLabel(c: Check, now: number): string {
  if (c.last_checked_ms == null) return 'Never';
  const n = -dayDiff(c.last_checked_ms, now);
  return n <= 0 ? 'Today' : n === 1 ? 'Yesterday' : `${n} days ago`;
}

/** Short enough for a narrow column: "3d late", "today", "in 7d". */
export function dueLabel(c: Check, now: number): string {
  const due = dueDay(c);
  if (due === null) return '–';
  // Never checked: nothing is late yet, it is simply waiting for its first time.
  if (c.last_checked_ms == null) return 'to do';
  const n = dayDiff(due, now);
  return n < 0 ? `${-n}d late` : n === 0 ? 'today' : `in ${n}d`;
}

/** The three groups both lists show, in order. */
export function groupChecks(list: Check[], now: number): { title: string; due: boolean; items: Check[] }[] {
  const sorted = sortChecks(list);
  return [
    { title: 'To check', due: true, items: sorted.filter((c) => isDue(c, now)) },
    { title: 'Later', due: false, items: sorted.filter((c) => c.every !== 'none' && !isDue(c, now)) },
    { title: 'No reminder', due: false, items: sorted.filter((c) => c.every === 'none') },
  ].filter((g) => g.items.length > 0);
}

/** Soonest due first; checks without a rhythm last. */
export function sortChecks(list: Check[]): Check[] {
  return [...list].sort(
    (a, b) => (dueDay(a) ?? Infinity) - (dueDay(b) ?? Infinity) || a.created_ms - b.created_ms
  );
}

const CHANGED_EVENT = 'eq-checks-changed';
let started = false;

interface CheckState {
  checks: Check[];
  loaded: boolean;
  /** Last failure to show, '' when all is well. */
  error: string;
  /** Refreshed every minute, so a check comes due while the app stays open. */
  now: number;
  load: () => Promise<void>;
  /** All four resolve to false when nothing was saved. */
  add: (draft: CheckDraft) => Promise<boolean>;
  edit: (id: string, draft: CheckDraft) => Promise<boolean>;
  toggle: (id: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
}

export const useCheckStore = create<CheckState>((set, get) => {
  // The file is written first, then the screen: what is shown is what is saved.
  const write = async (cmd: string, args: Record<string, unknown>, apply: (l: Check[]) => Check[]) => {
    try {
      await invoke(cmd, args);
    } catch (e) {
      console.error(`[checkStore] ${cmd} failed:`, e);
      set({ error: String(e) });
      return false;
    }
    set({ checks: apply(get().checks), error: '', now: Date.now() });
    emit(CHANGED_EVENT, { from: windowLabel() }).catch(() => {});
    return true;
  };
  const patch = async (id: string, change: Partial<Check>) => {
    const current = get().checks.find((c) => c.id === id);
    if (!current) return false;
    const check = { ...current, ...change };
    return write('check_save', { check }, (l) => l.map((c) => (c.id === id ? check : c)));
  };
  const clean = (d: CheckDraft): CheckDraft => ({
    project_path: d.project_path,
    text: d.text.trim(),
    url: d.url.trim(),
    every: d.every,
  });

  return {
    checks: [],
    loaded: false,
    error: '',
    now: Date.now(),

    load: async () => {
      try {
        set({ checks: await invoke<Check[]>('checks_get_all'), loaded: true, error: '', now: Date.now() });
      } catch (e) {
        console.error('[checkStore] load failed:', e);
        set({ loaded: true, error: String(e) });
      }
    },

    add: async (draft) => {
      const d = clean(draft);
      if (!d.text) return false;
      const check: Check = {
        ...d,
        id: `check-${crypto.randomUUID()}`,
        created_ms: Date.now(),
        last_checked_ms: null,
      };
      return write('check_save', { check }, (l) => [...l, check]);
    },

    edit: async (id, draft) => {
      const d = clean(draft);
      return d.text ? patch(id, d) : false;
    },

    toggle: async (id) => {
      const c = get().checks.find((x) => x.id === id);
      return c ? patch(id, toggled(c, Date.now())) : false;
    },

    remove: (id) => write('check_delete', { id }, (l) => l.filter((c) => c.id !== id)),
  };
});

/** Loads the checks once per window. Safe to call from several components. */
export function useChecks(): void {
  useEffect(() => {
    if (started) return;
    started = true;
    const { load } = useCheckStore.getState();
    void load();
    // Another app window (Ctrl+N) changed the list.
    listen<{ from: string }>(CHANGED_EVENT, (e) => {
      if (e.payload.from !== windowLabel()) void load();
    }).catch(() => {});
    setInterval(() => useCheckStore.setState({ now: Date.now() }), 60_000);
  }, []);
}
