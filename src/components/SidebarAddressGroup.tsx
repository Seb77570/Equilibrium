'use client';
import { useState } from 'react';
import { Pencil, Check, X, Trash2, AlertTriangle, AppWindow, ExternalLink } from 'lucide-react';
import { Workspace } from '@/app/store/workspaceStore';
import {
  usePortStore,
  useProjectAddresses,
  resolveAddress,
  ProjectAddress,
  AddressStatus,
} from '@/app/store/portStore';
import { startAddress, stopAddress, openAddress, commitAddressEdit, showServerLog } from '@/lib/addressActions';
import { openInDefaultBrowser } from '@/lib/links';

// The sidebar's "Addresses" group: one permanent row per localhost address of
// the workspace's project. Unlike the tab groups above it, these rows are not
// closable — an address exists whether or not anything is running on it. The
// switch starts and stops the server (no window, no confirmation); the pencil
// renames it, moves it to another port, or deletes it.

interface SidebarAddressGroupProps {
  workspace: Workspace;
}

type EditDraft = { id: string; name: string; port: string } | null;

export default function SidebarAddressGroup({ workspace }: SidebarAddressGroupProps) {
  const projectPath = workspace.metadata?.projectPath;
  const addresses = useProjectAddresses(projectPath);
  const listening = usePortStore((s) => s.listening);
  const projectPaths = usePortStore((s) => s.projectPaths);
  const pending = usePortStore((s) => s.pending);
  const failedLogs = usePortStore((s) => s.failedLogs);
  const saveAddresses = usePortStore((s) => s.saveAddresses);

  const [editing, setEditing] = useState<EditDraft>(null);

  if (!projectPath || addresses.length === 0) return null;

  const startEdit = (address: ProjectAddress) =>
    setEditing({ id: address.id, name: address.name, port: String(address.port) });

  const toggle = (status: AddressStatus) => {
    if (status.pending) return; // already on its way
    if (status.listening) stopAddress(projectPath, status);
    else startAddress(workspace, status);
  };

  // Two lines rather than two fields side by side: at this width, a name
  // squeezed next to a port number is unreadable and unusable.
  const inputClass =
    'w-full bg-black/60 border border-brand-light/40 rounded px-1.5 py-0.5 text-[11px] text-white focus:outline-none';

  return (
    <>
      {addresses.map((address) => {
        const status = resolveAddress(address, projectPath, {
          listening,
          projectPaths,
          pending,
          failedLogs,
        });
        // What the switch shows: the click wins until the scan confirms it.
        const on = status.pending ? status.pending === 'starting' : !!status.listening;

        if (editing?.id === address.id) {
          const commit = async () => {
            const draft = editing;
            setEditing(null);
            await commitAddressEdit({
              workspace,
              projectPath,
              addresses,
              status,
              name: draft.name,
              port: draft.port,
            });
          };
          const onKey = (e: React.KeyboardEvent) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setEditing(null);
          };
          return (
            <div key={address.id} className="px-2 py-1 space-y-1">
              <input
                autoFocus
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                onKeyDown={onKey}
                placeholder="Name"
                className={inputClass}
              />
              <div className="flex items-center gap-1">
                <input
                  value={editing.port}
                  onChange={(e) => setEditing({ ...editing, port: e.target.value })}
                  onKeyDown={onKey}
                  inputMode="numeric"
                  placeholder="Port"
                  className={`${inputClass} font-mono flex-1`}
                />
                <button onClick={commit} title="Save" className="p-1 rounded text-emerald-400 hover:bg-white/10">
                  <Check size={12} />
                </button>
                <button
                  onClick={() => setEditing(null)}
                  title="Cancel"
                  className="p-1 rounded text-white/40 hover:bg-white/10"
                >
                  <X size={12} />
                </button>
                {/* Deleting lives here rather than on the row: an address is
                    removed on purpose, never by brushing past a stray icon. */}
                <button
                  onClick={() => {
                    setEditing(null);
                    saveAddresses(projectPath, addresses.filter((a) => a.id !== address.id));
                  }}
                  title="Remove this address"
                  className="p-1 rounded text-white/30 hover:text-red-300 hover:bg-white/10"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          );
        }

        return (
          <div
            key={address.id}
            title={
              status.failedLog
                ? `${address.name} — failed to start, click the warning for the output`
                : status.listening
                  ? `http://localhost:${status.port}${status.overridden ? ` (asked for ${address.port})` : ''}`
                  : status.takenBy
                    ? `Not running — port ${address.port} is taken by ${status.takenBy}`
                    : `${address.name} — not running`
            }
            className={`group/addr flex items-center gap-1.5 px-2 py-1 text-[11px] font-normal transition-colors ${
              status.listening ? 'text-white/70' : 'text-white/30'
            }`}
          >
            <span className="truncate flex-1">{address.name}</span>
            {status.failedLog && (
              <button
                onClick={() => showServerLog(workspace, status.failedLog!)}
                title="It didn't start — show the output"
                className="shrink-0 text-red-400/80 hover:text-red-300"
              >
                <AlertTriangle size={11} />
              </button>
            )}
            {/* The pencil's slot is always reserved, even while invisible:
                appearing on hover must not shove the port under the cursor. */}
            <button
              onClick={() => startEdit(address)}
              title="Rename, change the port, or remove"
              className="w-3.5 shrink-0 flex items-center justify-center text-white/40 hover:text-white opacity-0 group-hover/addr:opacity-100 transition-opacity"
            >
              <Pencil size={11} />
            </button>
            {/* Open it: in a browser tab of this workspace, or in the real
                browser. Both slots stay reserved when the address is down —
                there is nothing to open then, and the row must not reflow. */}
            <span className="w-3.5 shrink-0 flex items-center justify-center">
              {status.listening && (
                <button
                  onClick={() => openAddress(workspace, status.port)}
                  title={`Open localhost:${status.port} in a browser tab here`}
                  className="text-white/35 hover:text-white transition-colors"
                >
                  <AppWindow size={11} />
                </button>
              )}
            </span>
            <span className="w-3.5 shrink-0 flex items-center justify-center">
              {status.listening && (
                <button
                  onClick={() => void openInDefaultBrowser(`http://localhost:${status.port}`)}
                  title={`Open localhost:${status.port} in your browser`}
                  className="text-white/35 hover:text-white transition-colors"
                >
                  <ExternalLink size={11} />
                </button>
              )}
            </span>
            <span
              className={`font-mono text-[10px] shrink-0 ${
                status.overridden || status.takenBy ? 'text-amber-300/80' : 'text-white/30'
              }`}
            >
              {status.port}
            </span>
            {/* Switch: flips on click and animates across, then the scan
                confirms it. Half-lit while the server is still coming up, and
                dead while another project holds the port — there is nothing to
                start, and the row already says who has it. */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                toggle(status);
              }}
              disabled={!!status.takenBy}
              title={
                status.takenBy
                  ? `Port ${address.port} is already in use by ${status.takenBy}`
                  : on
                    ? 'Stop'
                    : 'Start'
              }
              className={`relative w-6 h-3.5 rounded-full shrink-0 transition-colors duration-200 ${
                on ? 'bg-emerald-500/70' : 'bg-white/15 hover:bg-white/25'
              } ${status.pending ? 'opacity-60' : ''} ${
                status.takenBy ? 'opacity-40 cursor-not-allowed hover:bg-white/15' : ''
              }`}
            >
              <span
                className={`absolute top-0.5 w-2.5 h-2.5 rounded-full bg-white transition-all duration-200 ease-out ${
                  on ? 'left-3' : 'left-0.5'
                }`}
              />
            </button>
          </div>
        );
      })}
    </>
  );
}
