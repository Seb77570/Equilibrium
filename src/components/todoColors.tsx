'use client';

import { createPortal } from 'react-dom';
import { TODO_COLOR_ORDER, TodoColor } from '@/app/store/todoStore';

// Per-colour classes for a task's checkbox — the same hues as the tab swatches
// (TabPane COLOR_SWATCHES). Written out in full so Tailwind's scanner sees
// every class; this file lives under components/ for the same reason.
//   box     → empty box: coloured outline
//   checked → ticked box: coloured fill
//   tick    → check mark colour readable on that fill
//   text    → the label, while the task waits to be reported (a shade lighter
//             than the box so it reads on the dark background)
const TODO_COLOR_CLASSES: Record<TodoColor, { box: string; checked: string; tick: string; dot: string; text: string }> = {
  green:  { box: 'border-emerald-500/80 hover:border-emerald-400', checked: 'bg-emerald-500 border-emerald-500', tick: 'text-black', dot: 'bg-emerald-500', text: 'text-emerald-400' },
  red:    { box: 'border-rose-500/80 hover:border-rose-400',       checked: 'bg-rose-500 border-rose-500',       tick: 'text-white', dot: 'bg-rose-500', text: 'text-rose-400' },
  pink:   { box: 'border-pink-400/80 hover:border-pink-300',       checked: 'bg-pink-400 border-pink-400',       tick: 'text-black', dot: 'bg-pink-400', text: 'text-pink-300' },
  blue:   { box: 'border-blue-500/80 hover:border-blue-400',       checked: 'bg-blue-500 border-blue-500',       tick: 'text-white', dot: 'bg-blue-500', text: 'text-blue-400' },
  orange: { box: 'border-orange-500/80 hover:border-orange-400',   checked: 'bg-orange-500 border-orange-500',   tick: 'text-black', dot: 'bg-orange-500', text: 'text-orange-400' },
  purple: { box: 'border-violet-500/80 hover:border-violet-400',   checked: 'bg-violet-500 border-violet-500',   tick: 'text-white', dot: 'bg-violet-500', text: 'text-violet-400' },
  cyan:   { box: 'border-cyan-500/80 hover:border-cyan-400',       checked: 'bg-cyan-500 border-cyan-500',       tick: 'text-black', dot: 'bg-cyan-500', text: 'text-cyan-400' },
};

const LABELS: Record<TodoColor, string> = {
  green: 'Green',
  red: 'Red',
  pink: 'Pink',
  blue: 'Blue',
  orange: 'Orange',
  purple: 'Purple',
  cyan: 'Cyan',
};

/** Checkbox classes for a task: its colour when it has one, otherwise the
 *  original look (grey outline, green once ticked). The colour sits on the
 *  box, except while the task waits to be reported (see todoTextClass). */
export function checkboxClasses(color: TodoColor | null | undefined, checked: boolean): string {
  if (color) {
    const c = TODO_COLOR_CLASSES[color];
    return checked ? `${c.checked} ${c.tick}` : `${c.box} text-transparent`;
  }
  return checked
    ? 'bg-alive border-alive text-black'
    : 'border-white/25 hover:border-alive text-transparent hover:text-alive/40';
}

/** Label colour while a task waits to be reported. The box then shows the
 *  plain green "done" tick and the colour moves to the text, so the task's
 *  group stays visible. Once reported, the colour goes back to the box.
 *  '' when the task has no colour. */
export function todoTextClass(color: TodoColor | null | undefined): string {
  return color ? TODO_COLOR_CLASSES[color].text : '';
}

/** Right-click menu on a task's checkbox: pick its colour, or none. Portaled
 *  to <body>: rows live in drag-and-drop lists whose transformed ancestors
 *  would otherwise drag a `position: fixed` menu along with them. */
export function TodoColorMenu({
  top,
  left,
  current,
  onPick,
  onClose,
}: {
  top: number;
  left: number;
  current: TodoColor | null | undefined;
  onPick: (color: TodoColor | null) => void;
  onClose: () => void;
}) {
  const ring = 'ring-2 ring-white/70 ring-offset-1 ring-offset-[#18181b]';
  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[290]"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        className="fixed z-[300] flex items-center gap-1 bg-[#18181b] border border-white/10 shadow-2xl p-1.5"
        style={{ top, left }}
      >
        <button
          title="No colour"
          onClick={() => {
            onPick(null);
            onClose();
          }}
          className={`w-5 h-5 rounded-full bg-white/15 transition-transform hover:scale-110 ${!current ? ring : ''}`}
        />
        {TODO_COLOR_ORDER.map((c) => (
          <button
            key={c}
            title={LABELS[c]}
            onClick={() => {
              onPick(c);
              onClose();
            }}
            className={`w-5 h-5 rounded-full ${TODO_COLOR_CLASSES[c].dot} transition-transform hover:scale-110 ${
              current === c ? ring : ''
            }`}
          />
        ))}
      </div>
    </>,
    document.body
  );
}
