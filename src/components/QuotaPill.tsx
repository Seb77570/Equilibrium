'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/**
 * Tiny always-visible Claude quota pill, pinned top-right just left of the
 * window FullscreenToggle (fixed top-2 right-2). One small bar per plan limit
 * (5-hour session, week, per-model week such as Fable) plus the fullest one's
 * percentage; hover for a labelled panel. Click opens the claude.ai usage page.
 *
 * Data comes from latest.json written by the `claude-quota-alert` scheduled
 * task (see src-tauri/src/quota.rs) — the app never calls Anthropic itself.
 * Hidden when that file doesn't exist.
 *
 * Width and position are fixed (right 42px, 72px wide) because
 * WorkspaceView's toggles (right-[118px]) and TabPane's right padding reserve
 * exactly this much room; keep them in sync.
 */

interface Limit { kind: string; model: string | null; percent: number; resets_at: string | null }
interface Snapshot { fetched_at: string; limits: Limit[]; spend_used_minor: number }

const POLL_MS = 60_000;
const STALE_MIN = 20; // the task runs every 5 min; 20 = several missed runs

function limitName(l: Limit): string {
  if (l.kind === 'session') return 'Current session';
  if (l.kind === 'weekly_all') return 'This week';
  if (l.model) return `${l.model} this week`;
  return l.kind;
}

/** Session first, then the week, then the per-model weeks. */
function rank(l: Limit): number {
  return l.kind === 'session' ? 0 : l.kind === 'weekly_all' ? 1 : 2;
}

function barColor(pct: number, stale: boolean): string {
  if (stale) return 'bg-white/25';
  return pct >= 95 ? 'bg-red-400' : pct >= 80 ? 'bg-amber-400' : 'bg-emerald-400';
}

/** A limit whose reset time has passed is back to zero, whatever was read. */
function effectivePercent(l: Limit, now: number): number {
  if (l.resets_at && Date.parse(l.resets_at) <= now) return 0;
  return Number.isFinite(l.percent) ? l.percent : 0;
}

function formatReset(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(Date.parse(iso) + 30_000); // 12:59:59 reads as 13:00
  if (isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return sameDay ? `at ${time}` : `${d.toLocaleDateString('en-GB', { weekday: 'long' })} at ${time}`;
}

export default function QuotaPill() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const raw = await invoke<string | null>('claude_quota_read');
        if (!alive) return;
        const parsed = raw ? (JSON.parse(raw) as Snapshot) : null;
        setSnap(parsed && Array.isArray(parsed.limits) ? parsed : null);
      } catch {
        // Unreadable or mid-write file: keep the last good reading.
      }
      if (alive) setNow(Date.now());
    };
    load();
    const id = window.setInterval(load, POLL_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, []);

  if (!snap || snap.limits.length === 0) return null;

  const rows = snap.limits
    .map(l => ({ l, pct: Math.min(100, Math.max(0, Math.floor(effectivePercent(l, now)))) }))
    .sort((a, b) => rank(a.l) - rank(b.l));
  const pct = rows.reduce((m, r) => Math.max(m, r.pct), 0);
  const ageMin = (now - Date.parse(snap.fetched_at)) / 60_000;
  const stale = !(ageMin < STALE_MIN);
  const spend = snap.spend_used_minor > 0;

  const tone = stale
    ? 'text-white/30 border-white/10'
    : pct >= 95 || spend
      ? 'text-red-400 border-red-500/40 bg-red-500/10'
      : pct >= 80
        ? 'text-amber-400 border-amber-500/40 bg-amber-500/10'
        : 'text-white/60 border-white/10';

  return (
    <div
      className="fixed top-2 right-[42px] z-[400]"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        onClick={() => invoke('open_url', { url: 'https://claude.ai/settings/usage' }).catch(() => {})}
        aria-label="Claude usage"
        className={`w-[72px] h-[29px] px-2 rounded-md border bg-white/5 hover:bg-white/10 transition-colors flex items-center gap-1.5 text-[10px] font-semibold tabular-nums ${tone}`}
      >
        {/* One small bar per limit: session, week, per-model week. */}
        <span className="flex-1 flex flex-col justify-center gap-[3px]">
          {rows.map(({ l, pct: p }) => (
            <span key={l.kind + (l.model ?? '')} className="block h-[3px] rounded-full bg-white/10 overflow-hidden">
              <span className={`block h-full rounded-full ${barColor(p, stale)}`} style={{ width: `${Math.max(p, 6)}%` }} />
            </span>
          ))}
        </span>
        <span>{spend && !stale ? '$' : `${pct}%`}</span>
      </button>

      {open && (
        <div className="absolute right-0 top-full pt-1.5">
          <div className="w-[260px] rounded-xl border border-white/10 bg-[#16171b] shadow-2xl p-3.5 text-left">
            <div className="text-[12px] font-semibold text-white/90 mb-3">Your Claude usage</div>
            {rows.map(({ l, pct: p }) => {
              const reset = formatReset(l.resets_at);
              return (
                <div key={l.kind + (l.model ?? '')} className="mb-3">
                  <div className="flex items-baseline justify-between text-[11px]">
                    <span className="text-white/75">{limitName(l)}</span>
                    <span className="font-semibold tabular-nums text-white/90">{p}%</span>
                  </div>
                  <div className="mt-1 h-[5px] rounded-full bg-white/10 overflow-hidden">
                    <div className={`h-full rounded-full ${barColor(p, stale)}`} style={{ width: `${Math.max(p, 2)}%` }} />
                  </div>
                  {reset && <div className="mt-1 text-[10px] text-white/40">Resets {reset}</div>}
                </div>
              );
            })}
            <div className={`text-[11px] ${spend ? 'text-red-400 font-semibold' : 'text-white/55'}`}>
              {spend
                ? `Paid extra usage this month: $${(snap.spend_used_minor / 100).toFixed(2)}`
                : 'No paid extra usage this month'}
            </div>
            <div className={`mt-2.5 pt-2.5 border-t border-white/10 text-[10px] ${stale ? 'text-amber-400' : 'text-white/35'}`}>
              {stale
                ? `Figures not updated for ${Number.isFinite(ageMin) ? Math.round(ageMin) : '?'} min`
                : `Updated ${Math.max(0, Math.round(ageMin))} min ago`}
              <span className="text-white/35"> · click for details</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
