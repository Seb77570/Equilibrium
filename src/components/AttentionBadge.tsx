'use client';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useWorkspaceStore } from '@/app/store/workspaceStore';

// WhatsApp-style dot on the taskbar button: a Claude conversation finished
// while the app was in the background. Cleared as soon as the app comes back
// to the front. Uses Tauri's window focus, not the page's: clicking into a
// browser tab (an iframe) blurs the page while the app is still in front.
export default function AttentionBadge() {
  useEffect(() => {
    let focused = true;
    let shown = false;
    const setBadge = (on: boolean) => {
      if (on === shown) return;
      shown = on;
      invoke('set_attention_badge', { on }).catch(() => {});
    };

    const win = getCurrentWindow();
    win.isFocused().then((f) => { focused = f; }).catch(() => {});
    const unlistenFocus = win.onFocusChanged(({ payload }) => {
      focused = payload;
      if (payload) setBadge(false);
    });

    // A conversation that just turned "finished, unread".
    const unsubscribe = useWorkspaceStore.subscribe((state, prev) => {
      if (focused) return;
      const finished = Object.keys(state.agentUnread).some(
        (id) => state.agentUnread[id] && !prev.agentUnread[id]
      );
      if (finished) setBadge(true);
    });

    return () => {
      unsubscribe();
      unlistenFocus.then((un) => un()).catch(() => {});
      setBadge(false);
    };
  }, []);

  return null;
}
