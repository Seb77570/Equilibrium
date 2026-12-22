import { Circle, CircleDot, FlaskConical, Megaphone, ChevronUp, ChevronDown, Check } from 'lucide-react';
import { nextStatus, previousStatus, STATUS_LABEL } from '@/app/store/todoStore';
import type { TodoStatus, TodoColor } from '@/app/store/todoStore';
import { todoTextClass } from './todoColors';
import { create } from 'zustand';

// Steps folded by the user (Pending, Currently working…). One shared memory
// for the To Do tab and the workspace panel, kept on this machine.
const FOLDED_KEY = 'eq.todoFoldedSteps';
function loadFolded(): TodoStatus[] {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDED_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
export const useFoldedSteps = create<{ folded: TodoStatus[]; toggle: (s: TodoStatus) => void }>((set) => ({
  folded: typeof window === 'undefined' ? [] : loadFolded(),
  toggle: (s) =>
    set((st) => {
      const folded = st.folded.includes(s) ? st.folded.filter((x) => x !== s) : [...st.folded, s];
      try { localStorage.setItem(FOLDED_KEY, JSON.stringify(folded)); } catch { /* not kept, fine */ }
      return { folded };
    }),
}));

// The look of a task's step, shared by the workspace panel and the To Do tab
// so a column called "Currently testing" is the same violet in both.

/** The steps a task moves through while it is still live work. `reported` is
 *  deliberately absent: it is the archive, not a column. */
export const STATUS_STEPS: TodoStatus[] = ['todo', 'doing', 'testing', 'done'];

interface StatusAccent {
  /** Classes tinting a row that sits in this step. */
  row: string;
  icon: JSX.Element;
}

/**
 * Every step heading is the same grey.
 *
 * Tasks already carry colours of the user's own choosing, and giving the steps
 * a second colour scheme on top turned the list into a rainbow where nothing
 * stood out. The steps are told apart by their name, their icon and their
 * order — none of which needs a hue.
 */
export const STEP_HEADING = 'text-white/35';

const ACCENTS: Record<TodoStatus, StatusAccent> = {
  todo: {
    // Pending gets a tint of its own — a cool grey. Leaving it bare made it
    // read as "not a step", while every other column had a colour.
    row: 'bg-slate-300/[0.05] hover:bg-slate-300/[0.09]',
    icon: <Circle size={10} />,
  },
  doing: {
    row: 'bg-brand/[0.06] hover:bg-brand/[0.1]',
    icon: <CircleDot size={10} />,
  },
  testing: {
    row: 'bg-violet-500/[0.07] hover:bg-violet-500/[0.12]',
    icon: <FlaskConical size={10} />,
  },
  done: {
    row: 'bg-amber-500/[0.05] hover:bg-amber-500/[0.09]',
    icon: <Megaphone size={10} />,
  },
  reported: {
    row: 'hover:bg-white/[0.03]',
    icon: <Megaphone size={10} />,
  },
};

export function statusAccent(status: TodoStatus): StatusAccent {
  return ACCENTS[status];
}

/**
 * The pair of arrows that walks a task through its steps.
 *
 * Two buttons rather than one: a single box could only advance, and undoing a
 * mis-click meant knowing about a modifier key. Up and down say what they do.
 * Either one right-clicks to the colour menu, where the old checkbox had it.
 */
export function StepArrows({
  status,
  color,
  compact,
  onStep,
  onColorMenu,
  toPush,
  onToggleToPush,
}: {
  status: TodoStatus;
  color?: TodoColor | null;
  /** Smaller pair, for the workspace panel. */
  compact?: boolean;
  onStep: (direction: 1 | -1) => void;
  onColorMenu: (position: { top: number; left: number }) => void;
  /** "To push" box under the arrows, in To report only. */
  toPush?: boolean;
  onToggleToPush?: () => void;
}) {
  const back = previousStatus(status);
  const forward = nextStatus(status);
  const box = compact ? 'w-[13px] h-[13px]' : 'w-[17px] h-[17px]';
  const icon = compact ? 10 : 12;
  const tint = todoTextClass(color) || 'text-white/40';

  const button = (direction: 1 | -1, target: TodoStatus | null) => (
    <button
      disabled={!target}
      onClick={() => target && onStep(direction)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onColorMenu({ top: e.clientY + 4, left: e.clientX });
      }}
      title={
        target
          ? `${direction === 1 ? 'Next' : 'Back'}: ${STATUS_LABEL[target]} (right-click: colour)`
          : direction === 1
            ? 'Last step'
            : 'First step'
      }
      className={`${box} shrink-0 rounded border flex items-center justify-center transition-colors ${
        target
          ? `border-white/20 ${tint} hover:border-white/60 hover:text-white`
          : 'border-white/5 text-white/10 cursor-default'
      }`}
    >
      {direction === 1 ? <ChevronDown size={icon} strokeWidth={3} /> : <ChevronUp size={icon} strokeWidth={3} />}
    </button>
  );

  const arrows = (
    // Compact (the workspace panel): one above the other, to spare width.
    <div className={`flex items-center gap-0.5 shrink-0 ${compact ? 'flex-col mt-[2px]' : ''}`}>
      {button(-1, back)}
      {button(1, forward)}
    </div>
  );
  if (status !== 'done' || !onToggleToPush) return arrows;

  // To report only: ticked = still to push; unticked = pushed.
  return (
    <div className="flex flex-col items-center gap-0.5 shrink-0">
      {arrows}
      <button
        onClick={onToggleToPush}
        title={toPush ? 'To push (click when pushed)' : 'Pushed (click to mark: to push)'}
        className={`${box} shrink-0 rounded border flex items-center justify-center transition-colors ${
          toPush ? 'border-amber-400/80 bg-amber-400/20 text-amber-300' : 'border-white/20 text-transparent hover:border-white/60'
        }`}
      >
        <Check size={icon} strokeWidth={3} />
      </button>
    </div>
  );
}
