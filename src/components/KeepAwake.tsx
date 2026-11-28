'use client';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '@/app/store/workspaceStore';

// Keeps the PC out of sleep while any Claude is working, so a task left
// running doesn't freeze until the user comes back. The screen may still
// turn off; once every agent is done, normal sleep resumes.
export default function KeepAwake() {
  useEffect(() => {
    let awake = false;
    const sync = (status: Record<string, string>) => {
      const working = Object.values(status).some((s) => s === 'working');
      if (working === awake) return;
      awake = working;
      invoke('set_keep_awake', { on: working }).catch((err) => console.error('Keep awake failed:', err));
    };
    sync(useWorkspaceStore.getState().agentStatus);
    const unsubscribe = useWorkspaceStore.subscribe((state, prev) => {
      if (state.agentStatus !== prev.agentStatus) sync(state.agentStatus);
    });
    return () => {
      unsubscribe();
      if (awake) invoke('set_keep_awake', { on: false }).catch(() => {});
    };
  }, []);

  return null;
}
