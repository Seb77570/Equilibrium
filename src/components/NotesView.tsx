'use client';

import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { NotebookPen, FolderOpen } from 'lucide-react';
import { useNoteStore, useNotes, noteHasContent } from '@/app/store/noteStore';
import NoteEditor from './NoteEditor';

interface Project {
  name: string;
  path: string;
}

// Same section config the Dashboard and the To Do rail read, so all three
// group projects identically and wear the same section colors.
interface ProjectSection {
  id: string;
  title: string;
  color: string;
  project_paths: string[];
}

const NEUTRAL = '#6B7280';

export default function NotesView() {
  useNotes();
  const notes = useNoteStore((s) => s.notes);

  const [projects, setProjects] = useState<Project[]>([]);
  const [sections, setSections] = useState<ProjectSection[]>([]);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    invoke<Project[]>('get_projects')
      .then(setProjects)
      .catch((e) => console.error('[NotesView] get_projects failed:', e));
    invoke<{ sections: ProjectSection[] }>('get_dashboard_config')
      .then((cfg) => setSections(cfg.sections ?? []))
      .catch((e) => console.error('[NotesView] get_dashboard_config failed:', e));
  }, []);

  // Sections in their configured order, each listing its projects, then
  // anything unfiled under a neutral heading — mirrors the To Do rail.
  const { grouped, ungrouped } = useMemo(() => {
    const byPath = new Map(projects.map((p) => [p.path, p]));
    const used = new Set<string>();
    const grouped = sections
      .map((s) => ({
        section: s,
        items: s.project_paths
          .map((path) => {
            const p = byPath.get(path);
            if (p) used.add(path);
            return p;
          })
          .filter((p): p is Project => !!p),
      }))
      .filter((g) => g.items.length > 0);
    return { grouped, ungrouped: projects.filter((p) => !used.has(p.path)) };
  }, [projects, sections]);

  // A project removed from the dashboard can leave a stale selection behind.
  useEffect(() => {
    if (selected && !projects.some((p) => p.path === selected)) setSelected(null);
  }, [projects, selected]);

  // Land on the first project that already has something written, so opening
  // the tab shows a note rather than an empty pane.
  useEffect(() => {
    if (selected || projects.length === 0) return;
    const withContent = projects.find((p) => noteHasContent(notes[p.path]?.html ?? ''));
    setSelected((withContent ?? projects[0]).path);
  }, [projects, notes, selected]);

  const projectName = (path: string): string =>
    projects.find((p) => p.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;

  const colorByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sections) for (const path of s.project_paths) map.set(path, s.color);
    return map;
  }, [sections]);

  const written = useMemo(
    () => new Set(Object.values(notes).filter((n) => noteHasContent(n.html)).map((n) => n.project_path)),
    [notes]
  );

  const railItem = (p: Project, color?: string) => (
    <button
      key={p.path}
      onClick={() => setSelected(p.path)}
      title={p.name}
      style={
        selected === p.path && color ? { backgroundColor: `${color}1f`, color: '#F4F6F8' } : undefined
      }
      className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors text-left ${
        selected === p.path ? 'bg-surface-raised text-ink' : 'text-ink-dim hover:bg-surface hover:text-ink'
      }`}
    >
      <span className="flex-1 truncate">{p.name}</span>
      {/* A dot, not a count: a note is either started or it isn't. */}
      {written.has(p.path) && (
        <span
          className="w-1.5 h-1.5 rounded-full flex-shrink-0"
          style={{ backgroundColor: color ?? NEUTRAL }}
        />
      )}
    </button>
  );

  return (
    <div className="max-w-6xl mx-auto animate-in fade-in slide-in-from-bottom-4 duration-700 h-full flex flex-col">
      <header className="mb-8 flex items-end justify-between gap-6 shrink-0">
        <div className="flex items-center gap-4">
          <div className="p-3 bg-brand/10 text-brand rounded-2xl">
            <NotebookPen size={28} />
          </div>
          <div>
            <h1 className="text-4xl font-bold text-white tracking-tight">Notes</h1>
            <p className="text-white/40 text-sm font-medium tracking-wide mt-1">
              One free-form note per project. Saved as you type.
            </p>
          </div>
        </div>
        <button
          onClick={() => invoke('open_config_dir').catch(() => {})}
          title="Your notes live in the app data folder — untouched by updates and uninstalls"
          className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-white/30 hover:text-white/70 font-bold transition-colors whitespace-nowrap"
        >
          <FolderOpen size={13} /> Data folder
        </button>
      </header>

      <div className="flex gap-8 items-start flex-1 min-h-0">
        <nav className="w-56 flex-shrink-0 space-y-1 overflow-y-auto custom-scrollbar max-h-full">
          {grouped.map(({ section, items }) => (
            <div key={section.id} className="pt-4 first:pt-0">
              <div className="flex items-center gap-2 px-3 mb-1.5">
                <span
                  className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                  style={{ backgroundColor: section.color }}
                />
                <span
                  className="flex-1 text-[10px] font-bold uppercase tracking-[0.15em] truncate"
                  style={{ color: section.color }}
                  title={section.title}
                >
                  {section.title}
                </span>
              </div>
              <div
                className="pl-2 ml-[6px] border-l space-y-0.5"
                style={{ borderColor: `${section.color}33` }}
              >
                {items.map((p) => railItem(p, section.color))}
              </div>
            </div>
          ))}

          {ungrouped.length > 0 && (
            <div className="pt-4">
              <div className="flex items-center gap-2 px-3 mb-1.5">
                <span
                  className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                  style={{ backgroundColor: NEUTRAL }}
                />
                <span
                  className="flex-1 text-[10px] font-bold uppercase tracking-[0.15em] truncate"
                  style={{ color: NEUTRAL }}
                >
                  Ungrouped
                </span>
              </div>
              <div
                className="pl-2 ml-[6px] border-l space-y-0.5"
                style={{ borderColor: `${NEUTRAL}33` }}
              >
                {ungrouped.map((p) => railItem(p))}
              </div>
            </div>
          )}
        </nav>

        <section className="flex-1 min-w-0 h-full min-h-0">
          {selected ? (
            <div className="h-full flex flex-col border border-line rounded-2xl bg-surface overflow-hidden">
              <div className="flex items-center gap-2 px-4 py-2.5 border-b border-line shrink-0">
                <span
                  className="w-2 h-2 rounded-full flex-shrink-0"
                  style={{ backgroundColor: colorByPath.get(selected) ?? NEUTRAL }}
                />
                <h2 className="text-sm font-semibold text-white/80 truncate">
                  {projectName(selected)}
                </h2>
              </div>
              {/* Remounting per project resets the editor's uncontrolled DOM
                  cleanly — without the key, switching projects would leave the
                  previous body in place, since it is only seeded once. */}
              <div className="flex-1 min-h-0">
                <NoteEditor key={selected} projectPath={selected} />
              </div>
            </div>
          ) : (
            <div className="border border-dashed border-line rounded-2xl py-20 text-center">
              <p className="text-white/30 text-sm">No project selected.</p>
              <p className="text-white/20 text-xs mt-1">Pick one on the left to start writing.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
