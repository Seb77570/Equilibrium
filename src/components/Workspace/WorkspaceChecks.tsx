'use client';

import { SearchCheck, X } from 'lucide-react';
import { groupChecks, isDue, useChecks, useCheckStore } from '@/app/store/checkStore';
import { CheckForm, CheckRow } from '../CheckItems';

// This project's checks, docked beside the terminal like the to-do list.
export default function WorkspaceChecks({
  projectPath,
  workspaceId,
  onClose,
}: {
  projectPath: string;
  workspaceId: string;
  onClose: () => void;
}) {
  useChecks();
  const checks = useCheckStore((s) => s.checks);
  const error = useCheckStore((s) => s.error);
  const now = useCheckStore((s) => s.now);
  const add = useCheckStore((s) => s.add);
  const mine = checks.filter((c) => c.project_path === projectPath);
  const due = mine.filter((c) => isDue(c, now)).length;
  const projectName = projectPath.split(/[\\/]/).filter(Boolean).pop() ?? 'Project';

  return (
    <div className="h-full w-full bg-[#141519] border-l border-white/10 flex flex-col">
      <div className="flex items-center justify-between pl-3 pr-2 py-2 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <SearchCheck size={13} className="text-brand shrink-0" />
          <span className="text-[11px] font-bold uppercase tracking-widest text-white/60 truncate">{projectName}</span>
        </div>
        <button onClick={onClose} title="Close" className="p-1 text-white/30 hover:text-white rounded shrink-0">
          <X size={13} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="p-2 border-b border-white/5">
          <CheckForm
            key={projectPath}
            initial={{ project_path: projectPath, text: '', url: '', every: 'week' }}
            compact
            onSubmit={add}
          />
        </div>
        {error && <p className="px-3 py-2 text-[11px] text-red-400 break-words">{error}</p>}
        {groupChecks(mine, now).map((g) => (
          <section key={g.title} className="pb-1">
            <h3 className={`px-3 pt-2 pb-1 text-[9px] font-bold uppercase tracking-[0.18em] ${g.due ? 'text-amber-400' : 'text-white/35'}`}>
              {g.title} <span className="tabular-nums opacity-60">{g.items.length}</span>
            </h3>
            {g.items.map((c) => <CheckRow key={c.id} check={c} target={{ workspaceId }} compact />)}
          </section>
        ))}
        {mine.length === 0 && (
          <p className="px-3 py-4 text-[11px] text-white/25">Nothing to check for this project yet.</p>
        )}
      </div>

      <div className="px-3 py-1.5 border-t border-white/10 text-[10px] text-white/25 shrink-0">
        {due > 0 ? <span className="text-amber-400/80">{due} to check</span> : 'Nothing due'} · all projects in the Checks tab
      </div>
    </div>
  );
}
