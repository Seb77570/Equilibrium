'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { SearchCheck } from 'lucide-react';
import { groupChecks, useChecks, useCheckStore } from '@/app/store/checkStore';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { CheckForm, CheckRow, TABLE_COLUMNS } from './CheckItems';

interface Project {
  name: string;
  path: string;
}

// Every project's reminders to go and look at something, the due ones on top.
export default function ChecksView() {
  useChecks();
  const checks = useCheckStore((s) => s.checks);
  const loaded = useCheckStore((s) => s.loaded);
  const error = useCheckStore((s) => s.error);
  const now = useCheckStore((s) => s.now);
  const add = useCheckStore((s) => s.add);

  // Views stay mounted: re-read the projects each time the page is shown, so
  // one added since the launch is in the list.
  const visible = useWorkspaceStore((s) => s.activeView === 'checks');
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    if (!visible) return;
    invoke<Project[]>('get_projects')
      .then(setProjects)
      .catch((e) => console.error('[ChecksView] get_projects failed:', e));
    // Removing a project turns its checks into general ones.
    void useCheckStore.getState().load();
  }, [visible]);

  const groups = groupChecks(checks, now);

  const nameOf = (path: string) =>
    !path ? 'General' : projects.find((p) => p.path === path)?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path;

  return (
    <div className="max-w-5xl mx-auto">
      <header className="mb-6 flex items-center gap-4">
        <div className="p-3 bg-brand/10 text-brand rounded-2xl">
          <SearchCheck size={28} />
        </div>
        <div>
          <h1 className="text-4xl font-bold text-white tracking-tight">Checks</h1>
          <p className="text-white/40 text-sm font-medium tracking-wide mt-1">
            Things to go and look at from time to time: bills, usage, errors.
          </p>
        </div>
      </header>

      {error && <p className="mb-4 text-sm text-red-400 break-words">{error}</p>}

      <div className="border border-line rounded-xl bg-surface overflow-hidden">
        <div className="p-2 border-b border-line">
          <CheckForm
            initial={{ project_path: '', text: '', url: '', every: 'week' }}
            projects={projects}
            onSubmit={add}
          />
        </div>
        {groups.length > 0 && (
          <div className={`${TABLE_COLUMNS} py-1.5 text-[10px] font-bold uppercase tracking-[0.14em] text-white/25`}>
            <span />
            <span>Check</span>
            <span>Project</span>
            <span>How often</span>
            <span>Last</span>
            <span className="text-right">Next</span>
            <span />
          </div>
        )}
        {groups.map((g) => (
          <section key={g.title}>
            <h2 className={`px-3 py-1 border-y border-line-soft bg-white/[0.02] text-[10px] font-bold uppercase tracking-[0.14em] ${g.due ? 'text-amber-400' : 'text-white/35'}`}>
              {g.title} <span className="tabular-nums opacity-60">{g.items.length}</span>
            </h2>
            <div className="divide-y divide-line-soft">
              {g.items.map((c) => (
                <CheckRow
                  key={c.id}
                  check={c}
                  projects={projects}
                  projectName={nameOf(c.project_path)}
                  target={{ projectPath: c.project_path }}
                />
              ))}
            </div>
          </section>
        ))}
        {loaded && !error && checks.length === 0 && (
          <p className="py-10 text-center text-sm text-white/30">Nothing to check yet.</p>
        )}
      </div>
    </div>
  );
}
