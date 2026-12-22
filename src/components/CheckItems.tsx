'use client';

import { useEffect, useState } from 'react';
import { Check as Tick, ExternalLink, Pencil, Trash2, Undo2 } from 'lucide-react';
import {
  Check,
  CheckDraft,
  CheckEvery,
  EVERY_LABEL,
  EVERY_ORDER,
  dueLabel,
  isDue,
  lastLabel,
  useCheckStore,
} from '@/app/store/checkStore';
import { LinkTarget, openInDefaultBrowser } from '@/lib/links';
import { LinkText } from './LinkText';

// The form and the row shared by the Checks page and the workspace panel.

const FIELD =
  'bg-white/[0.04] border border-white/10 rounded-lg px-3 py-2 text-white/85 placeholder:text-white/25 outline-none focus:border-brand/50 transition-colors min-w-0';

/** Without `projects`, the project is fixed (the workspace panel). */
export function CheckForm({
  initial,
  projects,
  compact,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial: CheckDraft;
  projects?: { name: string; path: string }[];
  compact?: boolean;
  submitLabel: string;
  /** Resolves to false when nothing was saved: the form then keeps its text. */
  onSubmit: (draft: CheckDraft) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const change = (c: Partial<CheckDraft>) => setDraft((d) => ({ ...d, ...c }));

  const submit = async () => {
    if (busy || !draft.text.trim()) return;
    setBusy(true);
    const ok = await onSubmit(draft);
    setBusy(false);
    // Project and rhythm stay: several checks are often added in a row.
    if (ok) change({ text: '', url: '' });
  };

  const size = compact ? 'text-[11px]' : 'text-sm';
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') onCancel?.(); }}
      className={`flex flex-col gap-2 w-full ${size}`}
    >
      <input
        value={draft.text}
        onChange={(e) => change({ text: e.target.value })}
        placeholder="What to check, e.g. Supabase bill and errors"
        aria-label="What to check"
        className={FIELD}
      />
      <input
        value={draft.url}
        onChange={(e) => change({ url: e.target.value })}
        placeholder="Link to the page (optional)"
        aria-label="Link"
        className={FIELD}
      />
      <div className="flex flex-wrap items-center gap-2">
        {projects && (
          <select
            value={draft.project_path}
            onChange={(e) => change({ project_path: e.target.value })}
            aria-label="Project"
            className={`${FIELD} flex-1 [&>option]:bg-[#18181b]`}
          >
            <option value="">General</option>
            {projects.map((p) => <option key={p.path} value={p.path}>{p.name}</option>)}
          </select>
        )}
        <select
          value={draft.every}
          onChange={(e) => change({ every: e.target.value as CheckEvery })}
          aria-label="How often"
          className={`${FIELD} flex-1 [&>option]:bg-[#18181b]`}
        >
          {EVERY_ORDER.map((k) => <option key={k} value={k}>{EVERY_LABEL[k]}</option>)}
        </select>
        {onCancel && (
          <button type="button" onClick={onCancel} className="px-3 py-2 text-white/40 hover:text-white transition-colors">
            Cancel
          </button>
        )}
        <button
          type="submit"
          disabled={busy || !draft.text.trim()}
          className="px-4 py-2 rounded-lg bg-brand/20 hover:bg-brand/30 border border-brand/40 text-brand-light font-semibold transition-colors disabled:opacity-40 disabled:pointer-events-none"
        >
          {submitLabel}
        </button>
      </div>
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
  /** Shown on the row when the list mixes projects. */
  projectName?: string;
  target: LinkTarget;
  compact?: boolean;
}) {
  const { edit, setChecked, remove } = useCheckStore.getState();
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
      <div className={compact ? 'p-2' : 'p-4'}>
        <CheckForm
          initial={check}
          projects={projects}
          compact={compact}
          submitLabel="Save"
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
  const icon = compact ? 12 : 14;
  const dueText = dueLabel(check, now);
  const quiet = 'p-1 text-white/25 hover:text-white transition-colors';

  return (
    <div className={`group flex gap-3 ${compact ? 'flex-col px-3 py-2.5 gap-2' : 'items-center px-4 py-3'}`}>
      <div className="flex-1 min-w-0">
        <div className={`flex items-start gap-2 text-white/85 ${compact ? 'text-[11px]' : 'text-sm'}`}>
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${compact ? 'mt-[5px]' : 'mt-[7px]'} ${due ? 'bg-amber-400' : 'bg-white/15'}`} />
          <span className="min-w-0 break-words"><LinkText text={check.text} target={target} /></span>
        </div>
        <div className={`mt-1 pl-3.5 text-white/40 ${compact ? 'text-[10px]' : 'text-xs'}`}>
          {projectName && <>{projectName} · </>}
          {EVERY_LABEL[check.every] ?? check.every} · {lastLabel(check, now)}
          {dueText && <> · <span className={due ? 'text-amber-400' : ''}>{dueText}</span></>}
        </div>
      </div>
      <div className={`flex items-center gap-1.5 shrink-0 ${compact ? 'pl-3.5 text-[10px]' : 'text-xs'}`}>
        {check.url && (
          // The user's own browser: that is where these accounts are signed in.
          <button
            onClick={() => void openInDefaultBrowser(check.url).catch((e) => useCheckStore.setState({ error: String(e) }))}
            title={check.url}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 hover:text-white transition-colors"
          >
            <ExternalLink size={icon} /> Open
          </button>
        )}
        <CheckedButton check={check} due={due} icon={icon} setChecked={setChecked} />
        <button onClick={() => setEditing(true)} title="Edit" className={quiet}><Pencil size={icon} /></button>
        <button
          onClick={() => (confirming ? void remove(check.id) : setConfirming(true))}
          title={confirming ? 'Click again to delete' : 'Delete'}
          className={confirming ? 'px-1.5 py-1 text-red-400 font-semibold' : `${quiet} hover:text-red-400`}
        >
          {confirming ? 'Delete?' : <Trash2 size={icon} />}
        </button>
      </div>
    </div>
  );
}

// Ticking moves the row to another group, which remounts it: the previous date
// is kept here, outside the component, so "Undo" survives the move.
const previous = new Map<string, { before: number | null; at: number }>();
const UNDO_MS = 8000;

function CheckedButton({
  check, due, icon, setChecked,
}: {
  check: Check;
  due: boolean;
  icon: number;
  setChecked: (id: string, at: number | null) => Promise<boolean>;
}) {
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
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-white/10 text-white/60 hover:text-white transition-colors"
      >
        <Undo2 size={icon} /> Undo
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
      title="I just checked it: restart the countdown"
      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border transition-colors ${
        due
          ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
          : 'bg-white/5 hover:bg-white/10 border-white/10 text-white/50 hover:text-white'
      }`}
    >
      <Tick size={icon} /> Checked
    </button>
  );
}
