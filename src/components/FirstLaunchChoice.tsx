'use client';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ShieldCheck, Zap } from 'lucide-react';
import { AGENT_COMMAND_SAFE, AGENT_COMMAND_SKIP_PERMISSIONS, SETTINGS_CHANGED } from '@/lib/settings';

// First launch only (no settings file yet): ask how Claude should start,
// rather than silently defaulting to --dangerously-skip-permissions. The
// choice can be changed later on the Settings page.
export default function FirstLaunchChoice() {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    invoke<boolean>('needs_agent_command_choice')
      .then(setOpen)
      .catch(() => {});
  }, []);

  const choose = async (command: string) => {
    setSaving(true);
    try {
      await invoke('choose_agent_command', { command });
      window.dispatchEvent(new Event(SETTINGS_CHANGED));
      setOpen(false);
    } catch (err) {
      console.error('Saving the Claude command failed:', err);
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  const option =
    'w-full flex items-start gap-4 p-4 bg-white/[0.02] hover:bg-white/10 border border-white/10 hover:border-brand/40 transition-all text-left disabled:opacity-50';

  return (
    <div className="fixed inset-0 z-[500] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="w-full max-w-lg bg-[#18181b] border border-white/10 shadow-2xl p-8">
        <h2 className="text-sm font-bold text-white uppercase tracking-[0.2em] mb-1">Welcome to Equilibrium</h2>
        <p className="text-xs text-white/50 mb-6 leading-relaxed">
          How should Claude Code start in your projects? You can change this any time in Settings.
        </p>

        <div className="flex flex-col gap-2">
          <button disabled={saving} onClick={() => void choose(AGENT_COMMAND_SAFE)} className={option}>
            <ShieldCheck size={20} className="text-alive shrink-0 mt-0.5" />
            <span>
              <span className="block text-xs font-bold text-white/85 uppercase tracking-wider">
                Ask before acting <span className="text-alive normal-case tracking-normal font-semibold">· recommended</span>
              </span>
              <span className="block text-[11px] text-white/45 mt-1 leading-snug">
                Claude asks for your permission before editing files or running commands.
              </span>
              <code className="block text-[10px] text-white/30 mt-1.5 font-mono">{AGENT_COMMAND_SAFE}</code>
            </span>
          </button>

          <button disabled={saving} onClick={() => void choose(AGENT_COMMAND_SKIP_PERMISSIONS)} className={option}>
            <Zap size={20} className="text-amber-400 shrink-0 mt-0.5" />
            <span>
              <span className="block text-xs font-bold text-white/85 uppercase tracking-wider">Skip permission prompts</span>
              <span className="block text-[11px] text-white/45 mt-1 leading-snug">
                Claude acts without asking. Faster, for experienced users who trust what they run.
              </span>
              <code className="block text-[10px] text-white/30 mt-1.5 font-mono">{AGENT_COMMAND_SKIP_PERMISSIONS}</code>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
