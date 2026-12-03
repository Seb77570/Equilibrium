'use client';

import { useEffect, useRef, useState } from 'react';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { ask } from '@tauri-apps/plugin-dialog';
import { Download, X } from 'lucide-react';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { flushPendingNotes } from '@/app/store/noteStore';

// New versions are published as GitHub releases (scripts/release.js). The
// main window looks for one at start, every ten minutes, and when it comes
// back to the front (at most every two minutes), so a new version shows up
// soon after it is published; it is offered in a small pill at the top. Installing closes the app (a Windows installer can't
// replace a running app), installs with a progress bar, and starts the app
// again: the windows and tabs come back, but a Claude that was working is
// stopped — hence the warning.

const FIRST_CHECK_MS = 15_000;
const EVERY_MS = 10 * 60 * 1000;
const ON_FOCUS_MIN_GAP_MS = 2 * 60 * 1000;

export default function UpdateBanner() {
  const [update, setUpdate] = useState<Update | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    // `tauri dev` is not an installed app: nothing to update.
    if (process.env.NODE_ENV !== 'production') return;
    let lastLook = 0;
    const look = () => {
      if (busy.current) return;
      lastLook = Date.now();
      check()
        .then((u) => setUpdate(u))
        .catch((e) => console.warn('[update] check failed:', e));
    };
    const first = setTimeout(look, FIRST_CHECK_MS);
    const every = setInterval(look, EVERY_MS);
    const onFocus = () => {
      if (Date.now() - lastLook > ON_FOCUS_MIN_GAP_MS) look();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(first);
      clearInterval(every);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  if (!update || dismissed === update.version) return null;

  const install = async () => {
    if (busy.current) return;
    const working = Object.values(useWorkspaceStore.getState().agentStatus).filter((s) => s === 'working').length;
    const warning = working
      ? `${working === 1 ? 'A Claude is' : `${working} Claudes are`} working right now. Updating closes Equilibrium and stops ${working === 1 ? 'it' : 'them'}.\n\nUpdate anyway?`
      : 'Equilibrium will close, update, and open again with your windows and tabs.';
    const ok = await ask(warning, {
      title: `Update to ${update.version}`,
      kind: working ? 'warning' : 'info',
      okLabel: 'Update now',
      cancelLabel: 'Later',
    });
    if (!ok) return;
    busy.current = true;
    setError(null);
    setProgress(0);
    try {
      await flushPendingNotes();
      let total = 0;
      let got = 0;
      await update.downloadAndInstall((ev) => {
        if (ev.event === 'Started') total = ev.data.contentLength ?? 0;
        else if (ev.event === 'Progress') {
          got += ev.data.chunkLength;
          if (total) setProgress(Math.min(99, Math.round((got / total) * 100)));
        } else if (ev.event === 'Finished') setProgress(100);
      });
      // Windows: the installer has taken over and the app is closing.
    } catch (e) {
      busy.current = false;
      setProgress(null);
      setError(String(e));
    }
  };

  return (
    <div className="fixed top-2 left-1/2 -translate-x-1/2 z-[400] flex items-center gap-2 pl-3 pr-1 py-1 rounded-md bg-[#18181b] border border-brand/40 shadow-2xl text-[11px] text-white/80">
      <Download size={13} className="text-brand shrink-0" />
      {progress === null ? (
        <>
          <span>
            Version <span className="font-semibold text-white">{update.version}</span> is available
            {error && <span className="text-red-400"> · failed, try again</span>}
          </span>
          <button
            onClick={() => void install()}
            className="px-2 py-0.5 rounded bg-brand/20 hover:bg-brand/30 text-brand font-semibold transition-colors"
            title={error ?? undefined}
          >
            Update
          </button>
          <button
            onClick={() => setDismissed(update.version)}
            className="p-1 text-white/30 hover:text-white/70 transition-colors"
            title="Later"
          >
            <X size={12} />
          </button>
        </>
      ) : (
        <span className="pr-2">Downloading {update.version}… {progress}%</span>
      )}
    </div>
  );
}
