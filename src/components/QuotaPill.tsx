'use client';

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/**
 * Tiny always-visible Claude quota pill, pinned top-right just left of the
 * window FullscreenToggle (fixed top-2 right-2). Shows the fullest of the
 * plan limits (5-hour session, week, per-model week such as Fable); hover for
 * all of them. Click opens the claude.ai usage page.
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

function limitName(l: Limit, short: boolean): string {
  if (l.kind === 'session') return short ? '5 h' : 'Session 5 h';
  if (l.kind === 'weekly_all') return short ? 'Sem.' : 'Semaine (tous modèles)';
  if (l.model) return short ? l.model : `Semaine ${l.model}`;
  return l.kind;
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
  const time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return sameDay ? `aujourd'hui ${time}` : `${d.toLocaleDateString('fr-FR', { weekday: 'long' })} ${time}`;
}

export default function QuotaPill() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());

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

  const rows = snap.limits.map(l => ({ l, pct: effectivePercent(l, now) }));
  const top = rows.reduce((a, b) => (b.pct > a.pct ? b : a));
  const pct = Math.floor(top.pct);
  const ageMin = (now - Date.parse(snap.fetched_at)) / 60_000;
  const stale = !(ageMin < STALE_MIN);
  const spend = snap.spend_used_minor > 0;

  const tone = stale
    ? 'text-white/25 border-white/10'
    : pct >= 95 || spend
      ? 'text-red-400 border-red-500/40 bg-red-500/10'
      : pct >= 80
        ? 'text-amber-400 border-amber-500/40 bg-amber-500/10'
        : 'text-white/45 border-white/10';

  const title = [
    'Quotas Claude',
    ...rows.map(({ l, pct: p }) => {
      const reset = formatReset(l.resets_at);
      return `${limitName(l, false)} : ${Math.floor(p)} %${reset ? ` — remise à zéro ${reset}` : ''}`;
    }),
    `Crédits payants ce mois : ${(snap.spend_used_minor / 100).toFixed(2)} $`,
    stale
      ? `⚠ Pas à jour depuis ${Number.isFinite(ageMin) ? Math.round(ageMin) : '?'} min (tâche claude-quota-alert)`
      : `Mis à jour il y a ${Math.max(0, Math.round(ageMin))} min`,
    'Clic : ouvrir la page Usage',
  ].join('\n');

  return (
    <button
      onClick={() => invoke('open_url', { url: 'https://claude.ai/settings/usage' }).catch(() => {})}
      title={title}
      className={`fixed top-2 right-[42px] z-[400] w-[72px] h-[29px] px-1.5 rounded-md border bg-white/5 hover:bg-white/10 transition-colors flex items-center justify-center gap-1 text-[10px] font-semibold tabular-nums whitespace-nowrap overflow-hidden ${tone}`}
    >
      {spend && !stale && <span>$</span>}
      <span className="truncate">{limitName(top.l, true)}</span>
      <span>{pct}%</span>
    </button>
  );
}
