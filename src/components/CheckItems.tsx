'use client';

import { useEffect, useState } from 'react';
import { Check as Tick, ExternalLink, Pencil, Plus, Trash2, Undo2 } from 'lucide-react';
import {
  Check,
  CheckDraft,
  CheckEvery,
  EVERY_LABEL,
  EVERY_ORDER,
  EVERY_SHORT,
  dueLabel,
  isDue,
  lastLabel,
  useCheckStore,
} from '@/app/store/checkStore';
import { LinkTarget, openInDefaultBrowser } from '@/lib/links';
import { LinkText } from './LinkText';

// The form and the row shared by the Checks page (wide: one table line per
// check) and the workspace panel (compact: the same line with fewer columns).

/** Columns of the page's table; its heading line uses the same ones.
 *  tick · check · project · every · last · next · actions */
export const TABLE_COLUMNS =
  'grid items-center gap-x-3 px-3 grid-cols-[14px_minmax(120px,1fr)_130px_100px_84px_56px_64px]';
// tick · check · link · every · next
const PANEL_COLUMNS = 'grid items-start gap-x-1.5 px-3 grid-cols-[12px_minmax(0,1fr)_12px_18px_44px]';

const FIELD = 'bg-transparent text-white/80 placeholder:text-white/25 outline-none min-w-0';
const SELECT = `${FIELD} text-white/50 hover:text-white cursor-pointer [&>option]:bg-[#18181b]`;

/** One line. In the panel a second one (link, rhythm) unfolds while it is in
 *  use. Without `projects`, the project is fixed. */
export function CheckForm({
  initial,
  projects,
  compact,
  onSubmit,
  onCancel,
}: {
  initial: CheckDraft;
  projects?: { name: string; path: string }[];
  compact?: boolean;
  /** Resolves to false when nothing was saved: the form then keeps its text. */
  onSubmit: (draft: CheckDraft) => Promise<boolean>;
  /** Given when editing an existing check. */
  onCancel?: () => void;
}) {
  const editing = !!onCancel;
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const change = (c: Partial<CheckDraft>) => setDraft((d) => ({ ...d, ...c }));
  const ready = !busy && !!draft.text.trim();

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    const ok = await onSubmit(draft);
    setBusy(false);
    // Project and rhythm stay: several checks are often added in a row.
    if (ok) change({ text: '', url: '' });
  };

  const text = (
    <input
      value={draft.text}
      onChange={(e) => change({ text: e.target.value })}
      autoFocus={editing}
      placeholder="Add a check…"
      aria-label="What to check"
      className={`${FIELD} flex-1`}
    />
  );
  const options = (
    <>
      <input
        value={draft.url}
        onChange={(e) => change({ url: e.target.value })}
        placeholder="Link (optional)"
        aria-label="Link"
        className={`${FIELD} ${compact ? 'flex-1' : 'w-40'}`}
      />
      {projects && (
        <select
          value={draft.project_path}
          onChange={(e) => change({ project_path: e.target.value })}
          aria-label="Project"
          className={`${SELECT} w-32`}
        >
          <option value="">General</option>
          {projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}
        </select>
      )}
      <select
        value={draft.every}
        onChange={(e) => change({ every: e.target.value as CheckEvery })}
        aria-label="How often"
        className={SELECT}
      >
        {EVERY_ORDER.map((k) => <option key={k} value={k}>{EVERY_LABEL[k]}</option>)}
      </select>
      <button
        type="submit"
        disabled={!ready}
        className="shrink-0 font-semibold text-brand hover:text-brand-light transition-colors disabled:text-white/20"
      >
        {editing ? 'Save' : 'Add'}
      </button>
    </>
  );

  const box = 'bg-white/[0.03] border border-white/5 rounded-md focus-within:border-brand/40 transition-colors';
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        if (onCancel) onCancel();
        else change({ text: '', url: '' });
      }}
      onFocus={() => setFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
    >
      {compact ? (
        <div className={`${box} text-[11px]`}>
          <div className="flex items-center gap-2 px-2 py-1.5">
            {!editing && <Plus size={12} className="text-white/25 shrink-0" />}
            {text}
          </div>
          {(editing || focused || !!draft.text || !!draft.url) && (
            <div className="flex items-center gap-2 px-2 py-1.5 border-t border-white/5">{options}</div>
          )}
        </div>
      ) : (
        <div className={`${box} flex items-center gap-3 px-3 py-2 text-[13px]`}>
          {!editing && <Plus size={14} className="text-white/25 shrink-0" />}
          {text}
          {options}
        </div>
      )}
    </form>
  );
}

export function CheckRow({
  check,
  projects,
  projectName,
  target,
  compact,
}: {
  check: Check;
  projects?: { name: string; path: string }[];
  /** The page's Project column. */
  projectName?: string;
  target: LinkTarget;
  compact?: boolean;
}) {
  const { edit, remove } = useCheckStore.getState();
  const now = useCheckStore((s) => s.now);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 3000);
    return () => clearTimeout(t);
  }, [confirming]);

  if (editing) {
    return (
      <div className={compact ? 'px-2 py-1' : 'p-1'}>
        <CheckForm
          initial={check}
          projects={projects}
          compact={compact}
          onSubmit={async (d) => {
            const ok = await edit(check.id, d);
            if (ok) setEditing(false);
            return ok;
          }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  const due = isDue(check, now);
  const icon = compact ? 11 : 13;
  const every = EVERY_LABEL[check.every] ?? check.every;
  const next = (
    <span className={`text-right tabular-nums whitespace-nowrap ${due ? 'text-amber-400' : 'text-white/35'}`}>
      {dueLabel(check, now)}
    </span>
  );
  const open = check.url ? (
    // The user's own browser: that is where these accounts are signed in.
    <button
      onClick={() => void openInDefaultBrowser(check.url).catch((e) => useCheckStore.setState({ error: String(e) }))}
      title={`Open ${check.url}`}
      className="text-white/40 hover:text-brand transition-colors"
    >
      <ExternalLink size={icon} />
    </button>
  ) : <span />;
  const actions = (
    <>
      {!confirming && (
        <button onClick={() => setEditing(true)} title="Edit" className="text-white/40 hover:text-white transition-colors">
          <Pencil size={icon} />
        </button>
      )}
      <button
        onClick={() => (confirming ? void remove(check.id) : setConfirming(true))}
        title={confirming ? 'Click again to delete' : 'Delete'}
        className={confirming ? 'text-[10px] font-semibold text-red-400' : 'text-white/40 hover:text-red-400 transition-colors'}
      >
        {confirming ? 'Delete?' : <Trash2 size={icon} />}
      </button>
    </>
  );
  // Out of sight until the row is pointed at (or reached with the keyboard).
  const onHover = confirming
    ? ''
    : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto';

  if (compact) {
    return (
      <div
        title={`${every} · last checked: ${lastLabel(check, now).toLowerCase()}`}
        className={`group relative ${PANEL_COLUMNS} py-1 text-[11px] leading-4 hover:bg-[#1b1c21]`}
      >
        <TickBox check={check} due={due} size={12} />
        <span className={`line-clamp-2 break-words ${due ? 'text-white/85' : 'text-white/50'}`}>
          <LinkText text={check.text} target={target} />
        </span>
        <span className="mt-[2px] flex">{open}</span>
        <span className="text-right text-white/30">{EVERY_SHORT[check.every] ?? ''}</span>
        {next}
        {/* Over the last two columns, so nothing moves on hover. */}
        <span className={`absolute right-3 top-0 h-6 pl-2 flex items-center gap-2 bg-[#1b1c21] ${onHover}`}>{actions}</span>
      </div>
    );
  }
  return (
    <div className={`group ${TABLE_COLUMNS} min-h-[32px] py-1 text-[13px] hover:bg-white/[0.03]`}>
      <TickBox check={check} due={due} size={14} />
      <span className={`break-words ${due ? 'text-white/90' : 'text-white/55'}`}>
        <LinkText text={check.text} target={target} />
      </span>
      <span className="truncate text-xs text-white/45" title={projectName}>{projectName}</span>
      <span className="truncate text-xs text-white/35">{every}</span>
      <span className="truncate text-xs text-white/35">{lastLabel(check, now)}</span>
      <span className="text-xs text-right">{next}</span>
      <span className="flex items-center justify-end gap-2.5">
        {!confirming && open}
        <span className={`flex items-center gap-2.5 ${onHover}`}>{actions}</span>
      </span>
    </div>
  );
}

// Ticking moves the row to another group, which remounts it: the previous date
// is kept here, outside the component, so the undo survives the move.
const previous = new Map<string, { before: number | null; at: number }>();
const UNDO_MS = 8000;

/** Tick = "I just checked it". For a few seconds the box is an undo. */
function TickBox({ check, due, size }: { check: Check; due: boolean; size: number }) {
  const { setChecked } = useCheckStore.getState();
  const [, refresh] = useState(0);
  const last = previous.get(check.id);
  const left = last && last.at === check.last_checked_ms ? last.at + UNDO_MS - Date.now() : 0;
  const undoable = left > 0;
  useEffect(() => {
    if (!undoable) return;
    const t = setTimeout(() => refresh((n) => n + 1), left);
    return () => clearTimeout(t);
  }, [undoable, left]);

  if (undoable && last) {
    return (
      <button
        onClick={() => { previous.delete(check.id); void setChecked(check.id, last.before); }}
        title="Undo"
        aria-label="Undo"
        className="mt-px self-center text-emerald-400 hover:text-white transition-colors"
      >
        <Undo2 size={size} />
      </button>
    );
  }
  return (
    <button
      onClick={() => {
        const at = Date.now();
        previous.set(check.id, { before: check.last_checked_ms, at });
        void setChecked(check.id, at);
      }}
      title="Checked: restart the countdown"
      aria-label="Checked"
      style={{ width: size, height: size }}
      className={`group/tick mt-[2px] flex items-center justify-center rounded-[3px] border transition-colors hover:border-emerald-400 hover:bg-emerald-500/20 ${
        due ? 'border-amber-400/70' : 'border-white/20'
      }`}
    >
      <Tick size={size - 3} strokeWidth={3} className="text-emerald-300 opacity-0 group-hover/tick:opacity-100" />
    </button>
  );
}
