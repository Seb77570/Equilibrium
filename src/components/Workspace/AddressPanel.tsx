'use client';
import { useMemo, useState } from 'react';
import { Globe, Plus, ExternalLink, Trash2, AlertTriangle, Pencil, Check, X, Square } from 'lucide-react';
import { useWorkspaceStore } from '@/app/store/workspaceStore';
import {
  usePortStore,
  useProjectAddresses,
  resolveAddress,
  lostPorts,
  ProjectAddress,
  AddressStatus,
} from '@/app/store/portStore';
import {
  startAddress,
  openAddress,
  stopAddress,
  stopLostPort,
  commitAddressEdit,
  showServerLog,
} from '@/lib/addressActions';

// The "Addresses" half of the workspace dashboard: every localhost address of
// this project, whether it's up, and one switch to start or stop it. Below it,
// and only when there are any, the dev ports running on this machine that no
// project here claims.

interface AddressPanelProps {
  workspaceId: string;
  projectPath: string;
}

/** The row being edited, with both fields in flight at once. */
type EditDraft = { id: string; name: string; port: string; command: string } | null;

export default function AddressPanel({ workspaceId, projectPath }: AddressPanelProps) {
  const addresses = useProjectAddresses(projectPath);
  const listening = usePortStore((s) => s.listening);
  const projectPaths = usePortStore((s) => s.projectPaths);
  const pending = usePortStore((s) => s.pending);
  const failedLogs = usePortStore((s) => s.failedLogs);
  const allAddresses = usePortStore((s) => s.addresses);
  const saveAddresses = usePortStore((s) => s.saveAddresses);
  const workspace = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === workspaceId));

  const [editing, setEditing] = useState<EditDraft>(null);

  const statuses = useMemo(
    () =>
      addresses.map((a) =>
        resolveAddress(a, projectPath, { listening, projectPaths, pending, failedLogs })
      ),
    [addresses, projectPath, listening, projectPaths, pending, failedLogs]
  );

  const lost = useMemo(() => lostPorts(listening, allAddresses), [listening, allAddresses]);

  const startEdit = (address: ProjectAddress) =>
    setEditing({
      id: address.id,
      name: address.name,
      port: String(address.port),
      command: address.command ?? '',
    });

  const commitEdit = async (status: AddressStatus) => {
    const draft = editing;
    setEditing(null);
    if (!draft) return;
    await commitAddressEdit({
      workspace,
      projectPath,
      addresses,
      status,
      name: draft.name,
      port: draft.port,
      command: draft.command,
    });
  };

  const addRow = () => {
    const used = new Set(addresses.map((a) => a.port));
    let port = 3000;
    while (used.has(port)) port += 1;
    const created: ProjectAddress = {
      id: crypto.randomUUID(),
      name: 'New address',
      port,
      // Placeholder name and port: a server found here may improve both.
      auto_name: true,
      auto_port: true,
    };
    saveAddresses(projectPath, [...addresses, created]);
    startEdit(created);
  };

  const removeRow = (address: ProjectAddress) =>
    saveAddresses(projectPath, addresses.filter((a) => a.id !== address.id));

  const fieldClass =
    'bg-black/50 border border-brand-light/40 rounded px-2 py-0.5 text-sm text-white focus:outline-none';

  return (
    <div className="mt-8">
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <Globe size={14} className="text-white/30" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-white/40">Addresses</h2>
        </div>
        <button
          onClick={addRow}
          title="Add an address"
          className="p-1.5 rounded-lg bg-white/5 text-white/40 hover:text-white hover:bg-white/10 transition-colors"
        >
          <Plus size={14} />
        </button>
      </div>

      {addresses.length === 0 ? (
        <div className="text-center text-white/25 text-xs py-6 border border-dashed border-white/10 rounded-xl">
          No address found in this project. Add one with “+”.
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {statuses.map((status) => {
            const { address } = status;
            const up = !!status.listening;
            // What the switch shows: the click wins until the scan confirms it.
            const on = status.pending ? status.pending === 'starting' : up;
            const editingThis = editing?.id === address.id;
            return (
              <div
                key={address.id}
                className={`group flex items-center gap-3 px-4 py-2.5 rounded-xl border transition-all ${
                  up
                    ? 'bg-emerald-500/[0.07] border-emerald-500/20'
                    : status.takenBy
                      ? 'bg-amber-500/[0.05] border-amber-500/20'
                      : 'bg-white/[0.03] border-white/5 hover:border-white/10'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    up
                      ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.6)]'
                      : status.takenBy
                        ? 'bg-amber-400/70'
                        : 'bg-white/15'
                  }`}
                />

                {/* Name and port. Editing opens both at once, under the
                    pencil: they're one setting, and changing the port without
                    seeing the name it belongs to would be guesswork. */}
                {editingThis && editing ? (
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        autoFocus
                        value={editing.name}
                        onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitEdit(status);
                          else if (e.key === 'Escape') setEditing(null);
                        }}
                        placeholder="Name"
                        className={`flex-1 min-w-0 ${fieldClass}`}
                      />
                      <input
                        value={editing.port}
                        onChange={(e) => setEditing({ ...editing, port: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitEdit(status);
                          else if (e.key === 'Escape') setEditing(null);
                        }}
                        inputMode="numeric"
                        placeholder="Port"
                        className={`w-20 shrink-0 font-mono ${fieldClass}`}
                      />
                    </div>
                    {/* The exact command, for a project that starts this app
                        its own way. It runs from the project root — which is
                        where a workspace repo keeps its scripts. Empty = the
                        default. */}
                    <input
                      value={editing.command}
                      onChange={(e) => setEditing({ ...editing, command: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEdit(status);
                        else if (e.key === 'Escape') setEditing(null);
                      }}
                      placeholder="Start command (optional, runs from the project root)"
                      className={`w-full font-mono text-xs ${fieldClass}`}
                    />
                  </div>
                ) : (
                  <>
                    <div className="flex-1 min-w-0">
                      <span className="text-sm font-medium truncate">{address.name}</span>
                      {status.takenBy && (
                        <span className="ml-2 text-[10px] text-amber-300/80">
                          port taken by {status.takenBy}
                        </span>
                      )}
                    </div>

                    {/* When the server landed on a different port, that live
                        one is shown and the preference stays behind it,
                        struck through. */}
                    <div className="flex items-center gap-2 shrink-0">
                      {status.overridden && (
                        <span className="text-[11px] font-mono text-white/25 line-through">{address.port}</span>
                      )}
                      <span
                        className={`text-sm font-mono ${
                          status.overridden || status.takenBy
                            ? 'text-amber-300'
                            : up
                              ? 'text-emerald-300'
                              : 'text-white/40'
                        }`}
                      >
                        {status.port}
                      </span>
                    </div>
                  </>
                )}

                {/* Actions */}
                <div className="flex items-center gap-1 shrink-0">
                  {editingThis ? (
                    <>
                      <button
                        onClick={() => commitEdit(status)}
                        title="Save"
                        className="p-1.5 rounded-md text-emerald-400 hover:bg-white/10"
                      >
                        <Check size={14} />
                      </button>
                      <button
                        onClick={() => setEditing(null)}
                        title="Cancel"
                        className="p-1.5 rounded-md text-white/40 hover:bg-white/10"
                      >
                        <X size={14} />
                      </button>
                    </>
                  ) : (
                    <>
                      {status.failedLog && workspace && (
                        <button
                          onClick={() => showServerLog(workspace, status.failedLog!)}
                          title="It didn't start — show the output"
                          className="p-1.5 rounded-md text-red-400/80 hover:text-red-300 hover:bg-red-500/10 transition-colors"
                        >
                          <AlertTriangle size={14} />
                        </button>
                      )}
                      {up && (
                        <button
                          onClick={() => workspace && openAddress(workspace, status.port)}
                          title="Open in a browser tab"
                          className="p-1.5 rounded-md text-white/30 hover:text-white hover:bg-white/10 transition-colors"
                        >
                          <ExternalLink size={14} />
                        </button>
                      )}
                      <button
                        onClick={() => startEdit(address)}
                        title="Rename or change the port"
                        className="p-1.5 rounded-md text-white/30 hover:text-white hover:bg-white/10 transition-colors"
                      >
                        <Pencil size={13} />
                      </button>
                      {/* Switch, not a play button: it flips on click and
                          animates across, then the scan confirms it. Dimmed
                          while the server is still coming up or going down. */}
                      <button
                        onClick={() => {
                          if (!workspace || status.pending) return;
                          if (up) stopAddress(projectPath, status);
                          else startAddress(workspace, status);
                        }}
                        disabled={!!status.takenBy}
                        title={
                          status.takenBy
                            ? `Port ${address.port} is already in use by ${status.takenBy}`
                            : status.pending === 'starting'
                              ? 'Starting…'
                              : status.pending === 'stopping'
                                ? 'Stopping…'
                                : on
                                  ? 'Stop'
                                  : 'Start'
                        }
                        className={`relative w-9 h-5 rounded-full transition-colors duration-200 ${
                          on ? 'bg-emerald-500/80' : 'bg-white/15 hover:bg-white/25'
                        } ${status.pending ? 'opacity-60' : ''} ${
                          status.takenBy ? 'opacity-40 cursor-not-allowed hover:bg-white/15' : ''
                        }`}
                      >
                        <span
                          className={`absolute top-1 w-3 h-3 rounded-full bg-white transition-all duration-200 ease-out ${
                            on ? 'left-5' : 'left-1'
                          }`}
                        />
                      </button>
                      <button
                        onClick={() => removeRow(address)}
                        title="Remove this address"
                        className="p-1.5 rounded-md text-white/15 hover:text-red-300 hover:bg-white/10 opacity-0 group-hover:opacity-100 transition-all"
                      >
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Lost ports — only when some dev server is running that no project here
          claims. Docker and Windows services never show up (see ports.rs). */}
      {lost.length > 0 && (
        <div className="mt-8">
          <div className="flex items-center gap-2 mb-3">
            <AlertTriangle size={14} className="text-amber-400/60" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-white/40">Lost ports</h2>
            <span className="text-[10px] text-white/25">running, but no project here owns them</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {lost.map((p) => (
              <div
                key={p.port}
                className="flex items-center gap-3 px-4 py-2 rounded-xl bg-amber-500/[0.05] border border-amber-500/15"
              >
                <span className="w-2 h-2 rounded-full bg-amber-400/70 shrink-0" />
                <span className="text-sm font-mono text-amber-200/80 w-16 shrink-0">{p.port}</span>
                <span className="flex-1 min-w-0 text-xs text-white/40 truncate">{p.process}</span>
                <button
                  onClick={() => stopLostPort(p.port, p.process)}
                  title="Stop it"
                  className="p-1.5 rounded-md text-white/30 hover:text-red-300 hover:bg-red-500/10 transition-colors shrink-0"
                >
                  <Square size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
