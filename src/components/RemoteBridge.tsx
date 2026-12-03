'use client';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore, type LayoutNode } from '@/app/store/workspaceStore';
import { peekTerminalEntry } from '@/lib/terminalRegistry';
import { emitTo, listen } from '@tauri-apps/api/event';
import { ownerOf } from '@/lib/appWindow';

// The phone's Console shows what a terminal displays. Only the window a
// conversation is live in has its screen right (the others keep no terminal
// for it, or one of another size), so the main window asks that window to
// send it.
const SCREEN_REQUEST = 'eq-screen-request';

async function sendScreen(tabId: string): Promise<void> {
  const text = screenText(tabId);
  if (text !== null) await invoke('remote_screen', { tabId, text, rich: screenRich(tabId) });
}

/** In an extra window: answer the main window's screen requests. */
export function startScreenRelay(): void {
  listen<string>(SCREEN_REQUEST, (e) => {
    sendScreen(e.payload).catch(() => {});
  }).catch(() => {});
}

// Link between this window and the phone page (src-tauri/src/remote.rs).
//
// The phone talks to the Rust side, which has no idea which conversations are
// open, what they are called or whether Claude is working: all of that lives
// here. So once a second we hand Rust the current list, and Rust hands back
// what the phone asked for in the meantime (a conversation was read, a
// sleeping one should be started, a terminal screen is being watched).

interface SyncReply {
  enabled: boolean;
  watch: string | null;
  read: string[];
  open: string[];
  create?: { path: string; session_id: string }[];
}

/** Same command the "New conversation" button uses: the Settings agent
 *  command (plain `claude` when none is set), started with a fixed session id
 *  so the phone can find the conversation. */
async function agentCommand(sessionId: string): Promise<string> {
  let base = 'claude';
  try {
    const s = await invoke<{ default_agent_command?: string | null }>('get_settings');
    if (s?.default_agent_command?.trim()) base = s.default_agent_command.trim();
  } catch { /* keep plain claude */ }
  return /^claude\b/.test(base) ? base.replace(/^claude\b/, `claude --session-id ${sessionId}`) : base;
}

async function createConversation(req: { path: string; session_id: string }) {
  const store = useWorkspaceStore.getState();
  // Already created (a repeated sync): just show it.
  for (const w of store.workspaces) {
    const t = Object.values(w.allTabs).find((x) => x.agentSessionId === req.session_id);
    if (t) return;
  }
  const initialCommand = await agentCommand(req.session_id);
  const name = req.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || req.path;
  const tab = {
    id: crypto.randomUUID(),
    type: 'terminal' as const,
    title: 'Conversation (téléphone)',
    shell: 'powershell.exe',
    cwd: req.path,
    initialCommand,
    agentSessionId: req.session_id,
  };
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
  const existing = store.workspaces.find((w) => w.metadata?.projectPath && norm(w.metadata.projectPath) === norm(req.path));
  if (existing) {
    const paneId = firstPaneId(existing.layout);
    store.addTab(existing.id, tab as any, paneId);
    store.setActiveWorkspace(existing.id);
    store.setActiveTab(existing.id, tab.id, paneId);
    return;
  }
  const paneId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  store.addWorkspace({
    id: workspaceId,
    name,
    layout: { id: paneId, type: 'pane', tabIds: [tab.id], activeTabId: tab.id },
    allTabs: { [tab.id]: tab as any },
    metadata: { projectPath: req.path },
  } as any);
  store.setActiveWorkspace(workspaceId);
}

function firstPaneId(node: LayoutNode): string {
  return node.type === 'pane' ? node.id : firstPaneId(node.children[0]);
}

const ACTIVE_MS = 1000;
// Phone access off: only check now and then whether it was turned on.
const IDLE_MS = 5000;

function findPaneIdForTab(node: LayoutNode, tabId: string): string | null {
  if (node.type === 'pane') return node.tabIds.includes(tabId) ? node.id : null;
  for (const child of node.children) {
    const found = findPaneIdForTab(child, tabId);
    if (found) return found;
  }
  return null;
}

// The terminal's 16 base colours (xterm's defaults, with the two this app
// overrides in terminalRegistry's theme), then the standard 256-colour table.
const ANSI16 = ['#1e1e1e', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#666666', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];
const DEFAULT_FG = '#d4d4d4';
const DEFAULT_BG = '#0f1016';
const hex2 = (n: number) => n.toString(16).padStart(2, '0');
function paletteHex(i: number): string {
  if (i < 16) return ANSI16[i];
  if (i < 232) {
    const n = i - 16;
    const v = (c: number) => (c ? 55 + c * 40 : 0);
    return '#' + hex2(v(Math.floor(n / 36))) + hex2(v(Math.floor(n / 6) % 6)) + hex2(v(n % 6));
  }
  const g = 8 + (i - 232) * 10;
  return '#' + hex2(g) + hex2(g) + hex2(g);
}
const rgbHex = (n: number) => '#' + hex2((n >> 16) & 255) + hex2((n >> 8) & 255) + hex2(n & 255);

/** What the terminal shows right now, with its colours: one array per line of
 *  runs `[text, fg, bg, flags]` — fg/bg as #rrggbb or '' for the default,
 *  flags 1 bold, 2 dim, 4 italic, 8 underline, 16 strikethrough. JSON, for
 *  the phone's Console. null if the terminal isn't there or reading fails,
 *  and the phone then falls back to the plain text. */
function screenRich(tabId: string): string | null {
  try {
    const term = peekTerminalEntry(tabId)?.term;
    if (!term) return null;
    const buffer = term.buffer.active;
    const cell = buffer.getNullCell();
    const lines: (string | number)[][][] = [];
    for (let y = 0; y < term.rows; y++) {
      const line = buffer.getLine(buffer.baseY + y);
      const runs: (string | number)[][] = [];
      if (line) {
        let text = '', key = '', fg = '', bg = '', flags = 0;
        const flush = () => { if (text) runs.push([text, fg, bg, flags]); text = ''; };
        for (let x = 0; x < term.cols; x++) {
          if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;   // right half of a wide character
          let f = cell.isFgDefault() ? '' : cell.isFgRGB() ? rgbHex(cell.getFgColor()) : paletteHex(cell.getFgColor());
          let b = cell.isBgDefault() ? '' : cell.isBgRGB() ? rgbHex(cell.getBgColor()) : paletteHex(cell.getBgColor());
          if (cell.isInverse()) { const t = f || DEFAULT_FG; f = b || DEFAULT_BG; b = t; }
          const fl = (cell.isBold() ? 1 : 0) | (cell.isDim() ? 2 : 0) | (cell.isItalic() ? 4 : 0)
            | (cell.isUnderline() ? 8 : 0) | (cell.isStrikethrough() ? 16 : 0);
          const k = f + '|' + b + '|' + fl;
          if (k !== key) { flush(); key = k; fg = f; bg = b; flags = fl; }
          text += cell.isInvisible() ? ' ' : (cell.getChars() || ' ');
        }
        flush();
        // Drop the blank tail of the line (unstyled spaces), keep coloured ones.
        while (runs.length) {
          const last = runs[runs.length - 1];
          if (last[2] !== '' || (last[3] as number) & 8) break;
          const trimmed = (last[0] as string).replace(/\s+$/, '');
          if (trimmed) { last[0] = trimmed; break; }
          runs.pop();
        }
      }
      lines.push(runs);
    }
    while (lines.length && !lines[lines.length - 1].length) lines.pop();
    return JSON.stringify(lines);
  } catch {
    return null;
  }
}

/** What the terminal shows right now, as plain text. */
function screenText(tabId: string): string | null {
  const term = peekTerminalEntry(tabId)?.term;
  if (!term) return null;
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < term.rows; y++) {
    lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? '');
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

export default function RemoteBridge() {
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      let delay = IDLE_MS;
      try {
        const store = useWorkspaceStore.getState();
        const convs = store.workspaces.flatMap((w) =>
          Object.values(w.allTabs)
            .filter((t) => t.type === 'terminal' && !!t.agentSessionId)
            .map((t) => ({
              tabId: t.id,
              sessionId: t.agentSessionId!,
              title: t.title,
              project: w.name,
              cwd: t.cwd ?? w.metadata?.projectPath ?? '',
              working: store.agentStatus[t.agentSessionId!] === 'working',
              unread: !!store.agentUnread[t.agentSessionId!],
              // Until the terminal exists we can't know; Claude asks for it.
              bracketed: peekTerminalEntry(t.id)?.term.modes.bracketedPasteMode ?? true,
            }))
        );
        const reply = await invoke<SyncReply>('remote_sync', { convs });
        if (reply.enabled) delay = ACTIVE_MS;

        for (const sessionId of reply.read) store.setAgentUnread(sessionId, false);

        // A conversation only starts once its tab is shown: show it.
        for (const tabId of reply.open) {
          const w = store.workspaces.find((ws) => ws.allTabs[tabId]);
          const paneId = w ? findPaneIdForTab(w.layout, tabId) : null;
          if (w && paneId) {
            store.setActiveWorkspace(w.id);
            store.setActiveTab(w.id, tabId, paneId);
          }
        }

        // New conversations asked for from the phone: in the project's
        // workspace (created if the project isn't open yet), then shown so
        // Claude actually starts. No app restart, nothing else is touched.
        for (const req of reply.create ?? []) await createConversation(req);

        if (reply.watch) {
          const owner = ownerOf(reply.watch);
          if (owner === 'main') await sendScreen(reply.watch);
          else await emitTo(owner, SCREEN_REQUEST, reply.watch);
        }
      } catch (err) {
        console.error('Phone bridge sync failed:', err);
      }
      if (!stopped) timer = setTimeout(tick, delay);
    };

    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  return null;
}
