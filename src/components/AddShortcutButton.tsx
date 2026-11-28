'use client';
import { useState } from 'react';
import { Plus, Folder, FileText, SquareTerminal } from 'lucide-react';
import { addProjectAlias, pickPathAlias } from '@/lib/aliases';

// The "+" closing the sidebar's shortcut row: pick a folder or a file, or
// type a command, and it is saved on the project straight away (the same
// shortcuts as on its dashboard card).
export default function AddShortcutButton({ projectPath, className }: { projectPath: string; className: string }) {
  const [menu, setMenu] = useState<{ top: number; left: number } | null>(null);
  // The command form replaces the menu's three choices.
  const [commandForm, setCommandForm] = useState<{ name: string; command: string } | null>(null);
  const close = () => {
    setMenu(null);
    setCommandForm(null);
  };

  const addPath = async (isDir: boolean) => {
    close();
    try {
      const alias = await pickPathAlias(isDir, projectPath);
      if (alias) await addProjectAlias(projectPath, alias);
    } catch (err) {
      console.error('Add shortcut failed:', err);
    }
  };

  const addCommand = async () => {
    const command = commandForm?.command.trim();
    if (!command) return;
    const name = commandForm?.name.trim() || command;
    close();
    try {
      await addProjectAlias(projectPath, { id: crypto.randomUUID(), name, path: '', is_dir: false, command });
    } catch (err) {
      console.error('Add shortcut failed:', err);
    }
  };

  const item = 'w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-white/70 hover:text-white hover:bg-white/5 transition-colors';
  const field = 'w-full bg-white/5 border border-white/10 px-2 py-1 text-xs text-white/80 focus:outline-none focus:border-brand/50';

  return (
    <>
      <button
        onClick={(e) => {
          if (menu) return close();
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ top: r.bottom + 4, left: r.left });
        }}
        title="Add a shortcut"
        className={className}
      >
        <Plus size={12} />
      </button>
      {menu && (
        <>
          <div
            className="fixed inset-0 z-[150]"
            onClick={(e) => {
              e.stopPropagation();
              close();
            }}
          />
          <div
            onClick={(e) => e.stopPropagation()}
            className="fixed bg-[#18181b] border border-white/10 shadow-2xl z-[200] w-[220px] py-1"
            style={{ top: menu.top, left: menu.left }}
          >
            {commandForm ? (
              <div
                className="flex flex-col gap-1.5 px-3 py-2"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') close();
                  if (e.key === 'Enter') void addCommand();
                }}
              >
                <input
                  autoFocus
                  value={commandForm.command}
                  onChange={(e) => setCommandForm({ ...commandForm, command: e.target.value })}
                  placeholder="Command (e.g. npm run build)"
                  className={`${field} font-mono`}
                />
                <input
                  value={commandForm.name}
                  onChange={(e) => setCommandForm({ ...commandForm, name: e.target.value })}
                  placeholder="Name (optional)"
                  className={field}
                />
                <button
                  onClick={() => void addCommand()}
                  disabled={!commandForm.command.trim()}
                  className="mt-0.5 py-1 bg-brand text-white text-[10px] font-bold uppercase tracking-wider hover:bg-brand-dark disabled:opacity-40 transition-colors"
                >
                  Add
                </button>
              </div>
            ) : (
              <>
                <button onClick={() => void addPath(true)} className={item}>
                  <Folder size={13} className="text-white/40 shrink-0" /> Folder…
                </button>
                <button onClick={() => void addPath(false)} className={item}>
                  <FileText size={13} className="text-white/40 shrink-0" /> File…
                </button>
                <button onClick={() => setCommandForm({ name: '', command: '' })} className={item}>
                  <SquareTerminal size={13} className="text-white/40 shrink-0" /> Command…
                </button>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
}
