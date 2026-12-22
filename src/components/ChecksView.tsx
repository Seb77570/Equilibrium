'use client';

import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { SearchCheck } from 'lucide-react';
import { Check, isDue, sortChecks, useChecks, useCheckStore } from '@/app/store/checkStore';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import { CheckForm, CheckRow } from './CheckItems';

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

  const { due, later, free } = useMemo(() => {
    const sorted = sortChecks(checks);
    return {
      due: sorted.filter((c) => isDue(c, now)),
      later: sorted.filter((c) => c.every !== 'none' && !isDue(c, now)),
      free: sorted.filter((c) => c.every === 'none'),
    };
  }, [checks, now]);

  const nameOf = (path: string) =>
    !path ? 'General' : projects.find((p) => p.path === path)?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path;

  const group = (title: string, list: Check[], accent = 'text-white/30') =>
    list.length > 0 && (
      <section className="mb-8">
        <h2 className={`mb-2 px-1 text-[11px] font-bold uppercase tracking-[0.18em] ${accent}`}>
          {title} <span className="tabular-nums opacity-60">{list.length}</span>
        </h2>
        <div className="border border-line rounded-2xl bg-surface divide-y divide-line-soft">
          {list.map((c) => (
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
    );

  return (
    <div className="max-w-4xl mx-auto">
      <header className="mb-8 flex items-center gap-4">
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

      <div className="mb-8 border border-line rounded-2xl bg-surface p-4">
        <CheckForm
          initial={{ project_path: '', text: '', url: '', every: 'week' }}
          projects={projects}
          submitLabel="Add"
          onSubmit={add}
        />
      </div>

      {group('To check now', due, 'text-amber-400')}
      {group('Later', later)}
      {group('No reminder', free)}
      {loaded && !error && checks.length === 0 && (
        <div className="border border-dashed border-line rounded-2xl py-16 text-center">
          <p className="text-white/30 text-sm">Nothing to check yet.</p>
          <p className="text-white/20 text-xs mt-1">Add the first one above.</p>
        </div>
      )}
    </div>
  );
}
