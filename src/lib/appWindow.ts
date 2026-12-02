import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { create } from 'zustand';

// Which app window this page runs in. The main window ("main") owns the
// app-wide jobs: time tracking, the phone page, keeping the PC awake. Extra
// windows (Ctrl+N, labels "win-2", "win-3"…) are for working on more
// conversations at once, one per screen. See src-tauri/src/app_windows.rs.

let cached: string | null = null;

export function windowLabel(): string {
  if (cached) return cached;
  try {
    cached = getCurrentWindow().label;
  } catch {
    cached = 'main'; // outside Tauri (build/prerender)
  }
  return cached;
}

export function isMainWindow(): boolean {
  return windowLabel() === 'main';
}

export function isDetachedWindow(): boolean {
  return windowLabel().startsWith('detached-');
}

// Events between windows.
export const ACTIVITY_EVENT = 'eq-activity'; // extra window → main: the user is active

// Which window each terminal tab is LIVE in (tab id → window label; absent
// = the main window). Every window shows every tab; a tab live elsewhere is
// shown hatched here and can be taken over (see src-tauri/src/app_windows.rs).
// `provisional`: a tab another window has just created, before its claim
// reaches us — so we never start its terminal ourselves in the meantime.
export const useTabOwners = create<{ owners: Record<string, string>; provisional: Record<string, string> }>(
  () => ({ owners: {}, provisional: {} })
);

export function ownerOf(tabId: string, st = useTabOwners.getState()): string {
  return st.owners[tabId] ?? st.provisional[tabId] ?? 'main';
}

/** The other window a tab is live in, or null when it is live here. */
export function heldElsewhere(tabId: string, st = useTabOwners.getState()): string | null {
  const o = ownerOf(tabId, st);
  return o === windowLabel() ? null : o;
}

/** Marks tabs another window just created as theirs for a few seconds. */
export function markProvisional(ids: string[], label: string): void {
  if (!ids.length) return;
  useTabOwners.setState((st) => {
    const provisional = { ...st.provisional };
    for (const id of ids) provisional[id] = label;
    return { provisional };
  });
  setTimeout(() => {
    useTabOwners.setState((st) => {
      const provisional = { ...st.provisional };
      for (const id of ids) if (provisional[id] === label) delete provisional[id];
      return { provisional };
    });
  }, 4000);
}

let watchingOwners = false;
export function watchTabOwners(onGained: (ids: string[]) => void): void {
  if (watchingOwners || typeof window === 'undefined') return;
  watchingOwners = true;
  const apply = (owners: Record<string, string>) => {
    const before = useTabOwners.getState();
    const me = windowLabel();
    // Tabs that were live elsewhere and are now live here.
    const all = new Set(Object.keys(before.owners).concat(Object.keys(owners)));
    const gained: string[] = [];
    for (const id of Array.from(all)) {
      const was = before.owners[id] ?? 'main';
      const now = owners[id] ?? 'main';
      if (was !== me && now === me) gained.push(id);
    }
    useTabOwners.setState({ owners });
    if (gained.length) onGained(gained);
  };
  invoke<Record<string, string>>('tab_owners').then(apply).catch(() => {});
  listen<Record<string, string>>('eq-tab-owners', (e) => apply(e.payload)).catch(() => {});
}

export function claimTabs(ids: string[]): Promise<void> {
  if (!ids.length) return Promise.resolve();
  // Ours at once locally, so the view switches without waiting for the echo.
  const me = windowLabel();
  useTabOwners.setState((st) => {
    const owners = { ...st.owners };
    for (const id of ids) {
      if (me === 'main') delete owners[id];
      else owners[id] = me;
    }
    return { owners };
  });
  return invoke('claim_tabs', { ids }).then(() => {}).catch(() => {});
}

/** "window 2" for "win-2", "the main window" for "main". */
export function windowName(label: string): string {
  return label === 'main' ? 'the main window' : `window ${label.replace(/^win-/, '')}`;
}

/** Hatching for anything live in another window. */
export const HATCH_STYLE = {
  backgroundImage: 'repeating-linear-gradient(135deg, rgba(255,255,255,0.08) 0 5px, transparent 5px 10px)',
};

/** Asks, then takes the tab over. Resolves true when it is now live here. */
export async function takeOver(tabId: string, title?: string): Promise<boolean> {
  const from = heldElsewhere(tabId);
  if (!from) return true;
  const { ask } = await import('@tauri-apps/plugin-dialog');
  const ok = await ask(
    `${title ? `"${title}"` : 'This tab'} is active in ${windowName(from)}.
Use it here instead? It will be locked there.`,
    { title: 'Equilibrium', kind: 'info', okLabel: 'Use it here', cancelLabel: 'Cancel' }
  ).catch(() => false);
  if (!ok) return false;
  await claimTabs([tabId]);
  return true;
}
