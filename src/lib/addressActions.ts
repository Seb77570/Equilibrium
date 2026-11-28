import { invoke } from '@tauri-apps/api/core';
import { ask, message } from '@tauri-apps/plugin-dialog';
import { useWorkspaceStore, Workspace, LayoutNode, TabConfig } from '@/app/store/workspaceStore';
import { usePortStore, ProjectAddress, AddressStatus } from '@/app/store/portStore';

// Actions behind the workspace dashboard's address list and the sidebar's
// address rows. Both surfaces do the same things — start a server, open it in
// a browser tab, stop it, rename it — so the behaviour lives here once.

/** Leftmost pane of a layout: where a tab goes when no pane is focused. */
export function firstPaneId(node: LayoutNode): string {
  return node.type === 'pane' ? node.id : firstPaneId(node.children[0]);
}

function targetPane(w: Workspace): string {
  return w.focusedPaneId ?? firstPaneId(w.layout);
}

/**
 * The command an address starts with, and where it runs.
 *
 * A command of its own runs from the project root: that is where a workspace
 * repo's scripts live (`pnpm dev:api`), and it is how the project's own people
 * start that app. Without one, the app's folder runs its own dev script.
 */
function launchPlan(projectPath: string, address: ProjectAddress) {
  const { devCommands, packageManagers } = usePortStore.getState();
  const manager = packageManagers[projectPath] || 'npm';
  const run = (script: string) => (manager === 'npm' ? `npm run ${script}` : `${manager} ${script}`);

  const own = address.command?.trim();
  if (own) return { command: own, cwd: projectPath };

  if (address.folder) {
    return {
      command: run('dev'),
      cwd: `${projectPath}\\${address.folder.replace(/\//g, '\\')}`,
    };
  }
  return { command: devCommands[projectPath] || run('dev'), cwd: projectPath };
}

/**
 * Start an address's server, with no window.
 *
 * A switch should behave like a switch: no terminal opens, nothing steals the
 * view. The server runs hidden and its output goes to a log file, which is
 * only ever surfaced if the server fails to come up. The port appearing in the
 * scan is what turns the row green.
 */
export async function startAddress(w: Workspace, status: AddressStatus): Promise<void> {
  const projectPath = w.metadata?.projectPath;
  if (!projectPath) return;
  const { address } = status;

  // Refused rather than attempted: the port is already serving something else,
  // and starting anyway would either fail in a log nobody reads or quietly
  // move the server somewhere the user never asked for.
  if (status.takenBy) {
    await message(
      `Port ${address.port} is already in use by ${status.takenBy}.\n\n` +
        `Stop that one first, or give this address another port (the pencil).`,
      { title: `Can't start ${address.name}`, kind: 'warning' }
    );
    return;
  }

  const { command, cwd } = launchPlan(projectPath, address);
  const store = usePortStore.getState();
  // Only impose a port the user actually chose. While it is still our guess
  // (a framework default), forcing it would start the server on a number the
  // project never agreed to — and, worse, on one that may already be busy.
  // Left alone, the project uses its own configuration and the scan records
  // wherever it really landed.
  const port = address.auto_port === false ? address.port : null;

  // Flip the switch first: the user's click is the instruction, and the scan
  // that confirms it is up to 4s away.
  store.setPending(projectPath, address.id, 'starting');
  try {
    const started = await invoke<{ pid: number; log_path: string }>('start_server', {
      cwd,
      command,
      port,
      label: address.name,
      // The project root, so its .env files are loaded before the server runs
      // — the same variables a terminal launch would have inherited.
      projectRoot: projectPath,
    });
    store.setPending(projectPath, address.id, 'starting', started.log_path);
  } catch (e) {
    store.clearPending(projectPath, address.id);
    await message(String(e), { title: `Could not start ${address.name}`, kind: 'error' });
  }
}

/** Show `http://localhost:<port>` in a browser tab, reusing one if it's open. */
export function openAddress(w: Workspace, port: number): void {
  const url = `http://localhost:${port}`;
  const store = useWorkspaceStore.getState();
  const existing = Object.values(w.allTabs).find((t) => t.type === 'browser' && t.url === url);
  if (existing) {
    store.setActiveTab(w.id, existing.id, targetPane(w));
    return;
  }
  store.addTab(
    w.id,
    { id: crypto.randomUUID(), type: 'browser', title: `localhost:${port}`, url },
    targetPane(w)
  );
}

/**
 * Stop the server behind an address. No confirmation: the address says which
 * server it is, the switch says what will happen, and the user asked for it.
 * Only a *lost* port — one belonging to no project here — is worth a question.
 */
export async function stopAddress(projectPath: string, status: AddressStatus): Promise<boolean> {
  const listening = status.listening;
  if (!listening) return false;
  const store = usePortStore.getState();
  store.setPending(projectPath, status.address.id, 'stopping');
  try {
    await store.killPort(listening.port);
    return true;
  } catch (e) {
    store.clearPending(projectPath, status.address.id);
    await message(String(e), { title: 'Could not stop it', kind: 'error' });
    return false;
  }
}

/** Open a failed start's output in a terminal tab, so the error is readable. */
export function showServerLog(w: Workspace, logPath: string): void {
  useWorkspaceStore.getState().addTab(
    w.id,
    {
      id: crypto.randomUUID(),
      type: 'terminal',
      title: 'Server output',
      shell: 'powershell.exe',
      initialCommand: `Get-Content -Path '${logPath}' -Tail 200`,
    } as TabConfig,
    targetPane(w)
  );
}

/**
 * Save an edited address. Renaming or re-pointing a row REPLACES it — there is
 * no path here that adds a second one.
 *
 * Changing the port of a running server restarts it on the new number, because
 * a port you can't reach isn't a setting, it's a lie.
 */
export async function commitAddressEdit(params: {
  workspace: Workspace | undefined;
  projectPath: string;
  addresses: ProjectAddress[];
  status: AddressStatus;
  name: string;
  port: string;
  command?: string;
}): Promise<void> {
  const { workspace, projectPath, addresses, status } = params;
  const { address } = status;

  const name = params.name.trim() || address.name;
  const parsed = parseInt(params.port, 10);
  // Below 1024 is reserved territory and the backend refuses to touch it, so a
  // switch there could never work — keep the old value rather than store a
  // port the user can never turn off.
  const port = Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : address.port;

  // An empty command means "no command of your own": back to the default.
  const command = params.command === undefined ? address.command : params.command.trim() || undefined;

  const renamed = name !== address.name;
  const moved = port !== address.port;
  const commandChanged = command !== address.command;
  if (!renamed && !moved && !commandChanged) return;

  const next: ProjectAddress = {
    ...address,
    name,
    port,
    command,
    // What the user typed is theirs: a running server may no longer rename the
    // row, nor move it back to where it happens to listen.
    auto_name: renamed ? false : address.auto_name,
    auto_port: moved ? false : address.auto_port,
  };
  await usePortStore
    .getState()
    .saveAddresses(projectPath, addresses.map((a) => (a.id === address.id ? next : a)));

  if (!moved || !status.listening || !workspace) return;
  const stopped = await stopAddress(projectPath, status);
  if (stopped) await startAddress(workspace, { ...status, address: next, listening: null });
}

/** Same as stopAddress, for a port that belongs to no project — hence the ask. */
export async function stopLostPort(port: number, process: string): Promise<boolean> {
  const ok = await ask(
    `Port ${port} is held by ${process || 'an unknown program'} and belongs to no project here.` +
      `\n\nStop it?`,
    { title: 'Stop this server?', kind: 'warning' }
  );
  if (!ok) return false;
  try {
    await usePortStore.getState().killPort(port);
    return true;
  } catch (e) {
    await message(String(e), { title: 'Could not stop it', kind: 'error' });
    return false;
  }
}
