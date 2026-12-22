'use client';

import { useState, useEffect } from "react";
import { invoke } from '@tauri-apps/api/core';
import { Save, Folder, Info, FolderOpen, Smartphone } from "lucide-react";
import { SETTINGS_CHANGED } from '@/lib/settings';

interface AppSettings {
  default_agent_command?: string;
}

interface RemoteStatus {
  enabled: boolean;
  hasPassword: boolean;
  url: string | null;
  urlIp: string | null;
  error: string | null;
  phones: number;
}

// Phone access: its own section with its own button, because turning it on
// and changing the password take effect at once (they are not part of
// settings.json and don't wait for "Save Settings").
function PhoneAccess() {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    invoke<RemoteStatus>('remote_status').then(setStatus).catch((e) => setNote({ ok: false, text: String(e) }));
  }, []);

  const apply = async (enabled: boolean) => {
    setBusy(true);
    setNote(null);
    try {
      const next = await invoke<RemoteStatus>('remote_configure', { enabled, password: password || null });
      setStatus(next);
      setNote({
        ok: true,
        text: !enabled ? 'Phone access is off.' : password ? 'Password saved. Phones must log in again.' : 'Phone access is on.',
      });
      setPassword('');
    } catch (e) {
      setNote({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };

  const on = !!status?.enabled;
  return (
    <section className="bg-white/[0.02] border border-white/5 rounded-3xl p-8 space-y-5">
      <div className="flex items-center gap-3">
        <div className="p-2 bg-brand/10 text-brand rounded-xl">
          <Smartphone size={20} />
        </div>
        <h2 className="text-xl font-semibold text-white">Phone Access</h2>
        <span className={`ml-auto text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-md ${on ? 'bg-emerald-500/20 text-emerald-400' : 'bg-white/5 text-white/30'}`}>
          {on ? 'On' : 'Off'}
        </span>
      </div>
      <p className="text-xs text-white/40 leading-relaxed">
        Read and answer your open Claude conversations from your phone. The page is only reachable
        through your private Tailscale network, and asks for this password. This PC must stay on with
        Equilibrium running.
      </p>

      <div className="flex flex-col gap-2">
        <label className="text-xs uppercase tracking-widest text-white/30 font-bold ml-1">
          {status?.hasPassword ? 'New password (leave empty to keep the current one)' : 'Password'}
        </label>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="At least 6 characters"
          autoComplete="new-password"
          className="bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm text-white focus:outline-none focus:border-brand/40 transition-colors"
        />
      </div>

      {on && (status?.urlIp || status?.url) && (
        <div className="text-sm text-white/70 space-y-1">
          <div>
            Open on your phone (Tailscale on):{' '}
            <span className="font-mono text-emerald-400 select-all">{status.urlIp ?? status.url}</span>
          </div>
          {status.urlIp && status.url && (
            <div className="text-xs text-white/40">
              Also: <span className="font-mono select-all">{status.url}</span>
            </div>
          )}
          <div className="text-xs text-white/30">
            {status.phones} phone{status.phones === 1 ? '' : 's'} logged in
          </div>
        </div>
      )}
      {on && status?.error && <div className="text-sm text-red-400">{status.error}</div>}

      <div className="flex items-center gap-3">
        <button
          onClick={() => apply(true)}
          disabled={busy || (!status?.hasPassword && !password)}
          className="px-5 py-2.5 bg-brand hover:bg-brand-light text-white text-sm font-bold rounded-xl transition-colors disabled:opacity-40"
        >
          {on ? (password ? 'Change password' : 'Refresh') : 'Turn on'}
        </button>
        {on && (
          <button
            onClick={() => apply(false)}
            disabled={busy}
            className="px-5 py-2.5 bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 text-sm font-medium rounded-xl transition-colors disabled:opacity-40"
          >
            Turn off
          </button>
        )}
        {note && <span className={`text-sm ${note.ok ? 'text-emerald-400' : 'text-red-400'}`}>{note.text}</span>}
      </div>
    </section>
  );
}

// Always start with an editable empty object so the form is usable even if
// `get_settings` throws (used to leave the inputs uneditable forever).
const EMPTY_SETTINGS: AppSettings = { default_agent_command: '' };

export default function SettingsView() {
  const [settings, setSettings] = useState<AppSettings>(EMPTY_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const s = await invoke<AppSettings>('get_settings');
        setSettings(s);
      } catch (err) {
        console.error('Failed to fetch settings:', err);
        setMessage({ type: 'error', text: `Could not load settings: ${err}. Edit and save to create a fresh config.` });
      } finally {
        setLoading(false);
      }
    };
    fetchSettings();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);
    try {
      await invoke('save_settings', { settings });
      // New conversations pick the command up straight away.
      window.dispatchEvent(new Event(SETTINGS_CHANGED));
      setMessage({ type: 'success', text: 'Settings saved. New conversations use the new command.' });
    } catch (err) {
      console.error('Failed to save settings:', err);
      setMessage({ type: 'error', text: 'Failed to save settings. Check permissions.' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="py-20 text-center text-white/30 italic animate-pulse">
        Loading settings...
      </div>
    );
  }

  return (
    <div className="max-w-4xl space-y-12 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <header>
        <h1 className="text-4xl font-bold text-white mb-2 tracking-tight">Settings</h1>
        <p className="text-white/40 font-medium tracking-wide">Configure your Equilibrium experience.</p>
      </header>

      <div className="space-y-8">
        <section className="bg-white/[0.02] border border-white/5 rounded-3xl p-8 space-y-6">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-brand/10 text-brand rounded-xl">
              <Folder size={20} />
            </div>
            <h2 className="text-xl font-semibold text-white">Workspace Configuration</h2>
          </div>

          <div className="space-y-4">
            <div className="flex flex-col gap-2">
              <label className="text-xs uppercase tracking-widest text-white/30 font-bold ml-1">Default Agent Command</label>
              <div className="flex gap-3">
                <input 
                  type="text"
                  value={settings.default_agent_command || ""}
                  onChange={(e) => setSettings(s => ({ ...s, default_agent_command: e.target.value }))}
                  placeholder="claude --dangerously-skip-permissions"
                  className="flex-1 bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm text-white focus:outline-none focus:border-brand/40 transition-colors font-mono"
                />
              </div>
              <p className="text-[10px] text-white/20 ml-1 italic">
                The command pre-typed in new project terminals.
              </p>
            </div>
          </div>
        </section>

        <PhoneAccess />

        <section className="bg-brand/5 border border-brand/10 rounded-3xl p-6 flex gap-4 items-start">
          <div className="p-2 bg-brand/20 text-brand rounded-lg mt-0.5">
            <Info size={16} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-white/80">Data Transparency</h3>
            <p className="text-xs text-white/40 leading-relaxed">
              Equilibrium is designed to be portable and transparent. Your configuration is stored in JSON files:
              <br />• <strong>settings.json</strong>: Application preferences.
              <br />• <strong>projects.json</strong>: Your added projects and their metadata.
              <br />• <strong>dashboard.json</strong>: Section names, colors, and project order.
              <br />• <strong>todos.json</strong>: Your per-project to-do lists.
              <br />• <strong>checks.json</strong>: Your reminders of things to check.
            </p>
            <p className="text-xs text-white/40 leading-relaxed pt-1">
              They live in your user data folder — outside the install directory — so
              updating or uninstalling Equilibrium never touches them.
            </p>
            <button
              onClick={() => invoke('open_config_dir').catch(() => {})}
              className="mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/5 text-xs font-medium text-white/70 hover:text-white transition-colors"
            >
              <FolderOpen size={13} /> Open data folder
            </button>
          </div>
        </section>

        <div className="flex items-center justify-between pt-4">
          {message && (
            <div className={`text-sm font-medium ${message.type === 'success' ? 'text-emerald-400' : 'text-red-400'} animate-in fade-in slide-in-from-left-2`}>
              {message.text}
            </div>
          )}
          <div className="flex-1" />
          <button 
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-2 px-8 py-3 bg-brand hover:bg-brand-light text-white font-bold rounded-xl transition-all shadow-lg shadow-brand/20 hover:scale-105 active:scale-95 disabled:opacity-50 disabled:hover:scale-100"
          >
            {saving ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Save size={18} />}
            <span>{saving ? 'Saving...' : 'Save Settings'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
