'use client';

import { NotebookPen, X } from 'lucide-react';
import NoteEditor from '../NoteEditor';

// Retractable note overlay, pinned to the right edge of the workspace next to
// the file explorer and the to-do panel. Same slot, so only one is open at a
// time.
//
// Wider than its two neighbours on purpose: those are lists of short rows,
// this is prose. At 288px a sentence wraps every few words and the note
// becomes unreadable. It costs terminal width while open — an acceptable
// trade for a panel you close again once you've written what you came for.
export default function WorkspaceNotes({
  projectPath,
  workspaceId,
  onClose,
}: {
  projectPath: string;
  workspaceId?: string;
  onClose: () => void;
}) {
  const projectName = projectPath.split(/[\\/]/).filter(Boolean).pop() ?? 'Project';

  return (
    <div className="h-full w-full bg-[#141519] border-l border-white/10 flex flex-col">
      {/* No right reserve for the fullscreen toggle: the panel column starts
          below the strip that toggle floats over (WorkspaceView). */}
      <div className="flex items-center justify-between pl-3 pr-2 py-2 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <NotebookPen size={13} className="text-brand shrink-0" />
          <span className="text-[11px] font-bold uppercase tracking-widest text-white/60 truncate">
            {projectName}
          </span>
        </div>
        <button
          onClick={onClose}
          title="Close"
          className="p-1 text-white/30 hover:text-white rounded shrink-0"
        >
          <X size={13} />
        </button>
      </div>

      <div className="flex-1 min-h-0">
        <NoteEditor
          key={projectPath}
          projectPath={projectPath}
          workspaceId={workspaceId}
          compact
          placeholder="Notes for this project…"
        />
      </div>

      <div className="px-3 py-1.5 border-t border-white/10 text-[10px] text-white/25 shrink-0">
        Saved automatically · full editor in the Notes tab
      </div>
    </div>
  );
}
