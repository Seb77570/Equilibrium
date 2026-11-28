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
