'use client';
import { useState } from 'react';
import { Pencil } from 'lucide-react';
import { ProjectAlias, aliasKind, pickPathAlias, updateProjectAlias } from '@/lib/aliases';

// The pencil in a sidebar shortcut's top-left corner: edit just its target —
// the path of a folder or file (typed, or picked with Browse…), or the
// command. The name stays as it is.
export default function EditShortcutButton({ projectPath, alias }: { projectPath: string; alias: ProjectAlias }) {
  const kind = aliasKind(alias);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [value, setValue] = useState('');

  const open = (r: DOMRect) => {
    setValue(kind === 'command' ? alias.command || '' : alias.path);
    setPos({ top: r.bottom + 4, left: r.left });
  };

  const save = async (next = value) => {
    const target = next.trim();
    setPos(null);
    if (!target) return;
    const updated: ProjectAlias = kind === 'command' ? { ...alias, command: target } : { ...alias, path: target };
    try {
      await updateProjectAlias(projectPath, updated);
    } catch (err) {
      console.error('Edit shortcut failed:', err);
    }
  };

  const browse = async () => {
    try {
      const picked = await pickPathAlias(kind === 'folder', alias.path || projectPath);
      if (picked) await save(picked.path);
    } catch (err) {
      console.error('Shortcut picker failed:', err);
    }
  };

  return (
    <>
      <button
        onClick={(e) => (pos ? setPos(null) : open(e.currentTarget.getBoundingClientRect()))}
        title={kind === 'command' ? 'Edit command' : 'Edit path'}
        className="absolute top-0 left-0 p-px text-white/50 hover:text-brand opacity-0 group-hover/sc:opacity-100 transition-opacity"
      >
        <Pencil size={9} strokeWidth={3} />
      </button>
      {pos && (
        <>
          <div
            className="fixed inset-0 z-[150]"
            onClick={(e) => {
              e.stopPropagation();
              setPos(null);
            }}
          />
          <div
            onClick={(e) => e.stopPropagation()}
            className="fixed bg-[#18181b] border border-white/10 shadow-2xl z-[200] w-[280px] p-2.5 flex flex-col gap-1.5"
            style={{ top: pos.top, left: pos.left }}
          >
            <div className="text-[9px] font-bold uppercase tracking-widest text-white/30 truncate">
              {alias.name} · {kind === 'command' ? 'command' : 'path'}
            </div>
            <input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save();
                if (e.key === 'Escape') setPos(null);
              }}
              placeholder={kind === 'command' ? 'npm run build' : 'C:\\path\\to\\target'}
              className="w-full bg-white/5 border border-white/10 px-2 py-1 text-[11px] font-mono text-white/80 focus:outline-none focus:border-brand/50"
            />
            <div className="flex justify-end gap-1.5">
              {kind !== 'command' && (
                <button
                  onClick={() => void browse()}
                  className="px-2.5 py-1 bg-white/5 text-white/60 hover:bg-white/10 hover:text-white text-[10px] font-bold uppercase tracking-wider transition-colors"
                >
                  Browse…
                </button>
              )}
              <button
                onClick={() => void save()}
                disabled={!value.trim()}
                className="px-2.5 py-1 bg-brand text-white hover:bg-brand-dark disabled:opacity-40 text-[10px] font-bold uppercase tracking-wider transition-colors"
              >
                Save
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
