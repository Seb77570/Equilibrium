import { create } from 'zustand';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { windowLabel } from '@/lib/appWindow';

// Several app windows (Ctrl+N) show the same notes: each saved note is
// announced, and the other windows take it unless they hold an unsaved edit
// of their own for that note.
const NOTE_SAVED_EVENT = 'eq-note-saved';
async function saveAndAnnounce(note: Note): Promise<void> {
  await invoke('note_save', { note });
  emit(NOTE_SAVED_EVENT, { from: windowLabel(), note }).catch(() => {});
}
let listening = false;

// One free-form note per project. Field names mirror the Rust struct
// (src-tauri/src/notes.rs) so serde round-trips without per-field renames.
export interface Note {
  /** Registry path of the owning project. */
  project_path: string;
  /** Body as HTML — see the editor's paste handling for why it stays clean. */
  html: string;
  updated_ms: number;
}

// A note is typed continuously, so — unlike the to-do list, where every
// mutation writes through immediately — writes are debounced. The delay is
// long enough that a burst of typing collapses into one write, short enough
// that nothing meaningful is at risk if the app dies: the in-memory state is
// always current, and `flush` forces a write at the moments that matter
// (closing the panel, switching project, unmounting).
const WRITE_DELAY_MS = 800;

const timers = new Map<string, ReturnType<typeof setTimeout>>();

interface NoteState {
  notes: Record<string, Note>;
  loaded: boolean;
  load: () => Promise<void>;
  /** Body of `projectPath`, or '' when nothing has been written yet. */
  html: (projectPath: string) => string;
  /** Records an edit locally and schedules the write. */
  setHtml: (projectPath: string, html: string) => void;
  /** Writes a pending edit now. Safe to call when nothing is pending. */
  flush: (projectPath: string) => Promise<void>;
}

export const useNoteStore = create<NoteState>((set, get) => ({
  notes: {},
  loaded: false,

  load: async () => {
    try {
      const list = await invoke<Note[]>('notes_get_all');
      const map: Record<string, Note> = {};
      for (const n of list) map[n.project_path] = n;
      set({ notes: map, loaded: true });
      if (!listening) {
        listening = true;
        void listen<{ from: string; note: Note }>(NOTE_SAVED_EVENT, (event) => {
          const { from, note } = event.payload;
          if (from === windowLabel() || timers.has(note.project_path)) return;
          const mine = get().notes[note.project_path];
          if (mine && mine.updated_ms > note.updated_ms) return;
          set({ notes: { ...get().notes, [note.project_path]: note } });
        });
      }
    } catch (e) {
      console.error('[noteStore] load failed:', e);
      set({ loaded: true });
    }
  },

  html: (projectPath) => get().notes[projectPath]?.html ?? '',

  setHtml: (projectPath, html) => {
    const next: Note = { project_path: projectPath, html, updated_ms: Date.now() };
    set({ notes: { ...get().notes, [projectPath]: next } });

    const pending = timers.get(projectPath);
    if (pending) clearTimeout(pending);
    timers.set(
      projectPath,
      setTimeout(() => {
        timers.delete(projectPath);
        // Re-read from the store rather than closing over `next`: by the time
        // this fires the user has usually typed more, and writing the stale
        // snapshot would undo those keystrokes on the next load.
        const current = get().notes[projectPath];
        if (!current) return;
        void saveAndAnnounce(current).catch((e) =>
          console.error('[noteStore] save failed:', e)
        );
      }, WRITE_DELAY_MS)
    );
  },

  flush: async (projectPath) => {
    const pending = timers.get(projectPath);
    if (pending) clearTimeout(pending);
    timers.delete(projectPath);
    const current = get().notes[projectPath];
    if (!current) return;
    try {
      await saveAndAnnounce(current);
    } catch (e) {
      console.error('[noteStore] flush failed:', e);
    }
  },
}));

/** Writes every edit still waiting for its timer (before the app is closed by an update). */
export async function flushPendingNotes(): Promise<void> {
  const flush = useNoteStore.getState().flush;
  await Promise.all(Array.from(timers.keys()).map((p) => flush(p)));
}

/** Loads every note once per app session. Safe to call from several components. */
export function useNotes(): void {
  const loaded = useNoteStore((s) => s.loaded);
  const load = useNoteStore((s) => s.load);
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);
}

/**
 * Rough "is there anything in here?" test, used for the dot on the Notes
 * buttons. Tags alone don't count — an empty paragraph left behind by the
 * editor shouldn't light up the indicator.
 */
export function noteHasContent(html: string): boolean {
  return html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim().length > 0;
}
