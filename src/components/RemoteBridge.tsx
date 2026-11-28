'use client';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore, type LayoutNode } from '@/app/store/workspaceStore';
import { peekTerminalEntry } from '@/lib/terminalRegistry';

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
          const text = screenText(reply.watch);
          if (text !== null) await invoke('remote_screen', { tabId: reply.watch, text });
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
