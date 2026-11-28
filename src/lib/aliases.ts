import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { useWorkspaceStore, TabConfig } from '@/app/store/workspaceStore';

// A project shortcut, named freely by the user:
//  - folder → opens in Explorer;
//  - file → opens with its default program (Explorer, like a double-click);
//  - command → runs in a terminal tab at the project's root.
// The target keeps its real name on disk.
export interface ProjectAlias {
  id: string;
  name: string;
  /** Target on disk; empty for a command. */
  path: string;
  is_dir: boolean;
  command?: string | null;
}

export type AliasKind = 'folder' | 'file' | 'command';

/** Window event fired after a project's settings are saved, so views showing
 *  its shortcuts (the sidebar) re-read them. */
export const PROJECTS_CHANGED = 'equilibrium:projects-changed';

export function aliasKind(a: ProjectAlias): AliasKind {
  if (a.command != null) return 'command';
  return a.is_dir ? 'folder' : 'file';
}

/** Last segment of a Windows or POSIX path — an alias's default name. */
export function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

/** Let the user pick a folder or a file; null when the picker is cancelled.
 *  The alias is named after the target, renameable later. */
export async function pickPathAlias(isDir: boolean, defaultPath?: string): Promise<ProjectAlias | null> {
  const picked = await openDialog({ directory: isDir, multiple: false, defaultPath: defaultPath || undefined });
  if (typeof picked !== 'string' || !picked) return null;
  return { id: crypto.randomUUID(), name: baseName(picked), path: picked, is_dir: isDir, command: null };
}

/** Save one new alias on the project (nothing else is touched) and tell the
 *  views showing shortcuts to re-read them. */
export async function addProjectAlias(projectPath: string, alias: ProjectAlias): Promise<void> {
  await invoke('add_project_alias', { path: projectPath, alias });
  window.dispatchEvent(new Event(PROJECTS_CHANGED));
}

/** Replace one alias (matched by id) and tell the views to re-read. */
export async function updateProjectAlias(projectPath: string, alias: ProjectAlias): Promise<void> {
  await invoke('update_project_alias', { path: projectPath, alias });
  window.dispatchEvent(new Event(PROJECTS_CHANGED));
}

/** Remove one alias from the project — never the folder or file it points
 *  to — and tell the views showing shortcuts to re-read them. */
export async function removeProjectAlias(projectPath: string, aliasId: string): Promise<void> {
  await invoke('remove_project_alias', { path: projectPath, aliasId });
  window.dispatchEvent(new Event(PROJECTS_CHANGED));
}

/** What hovering an alias shows: its target. */
export function aliasTarget(a: ProjectAlias): string {
  return aliasKind(a) === 'command' ? a.command || '' : a.path;
}

/**
 * Open an alias. A command runs in a new terminal tab of the project's
 * workspace — `workspaceId` when given (opened from the sidebar), otherwise
 * the project's open workspace, created if there is none (opened from the
 * dashboard card).
 */
export async function openAlias(alias: ProjectAlias, projectPath: string, workspaceId?: string): Promise<void> {
  if (aliasKind(alias) !== 'command') {
    await invoke('open_in_explorer', { path: alias.path });
    return;
  }
  const command = (alias.command || '').trim();
  if (!command) return;

  const store = useWorkspaceStore.getState();
  const tab: TabConfig = {
    id: crypto.randomUUID(),
    type: 'terminal',
    title: alias.name || command,
    shell: 'powershell.exe',
    cwd: projectPath,
    initialCommand: command,
  };

  const ws = workspaceId
    ? store.workspaces.find((w) => w.id === workspaceId)
    : store.workspaces.find((w) => w.metadata?.projectPath === projectPath);
  if (ws) {
    store.addTab(ws.id, tab, ws.focusedPaneId ?? undefined);
    store.setActiveWorkspace(ws.id);
    store.setActiveView('workspaces');
    return;
  }

  // No workspace for this project yet: create one holding just the terminal.
  // Name and port come from the project list, the way the sidebar does.
  let name = baseName(projectPath);
  let port: number | undefined;
  try {
    const projects = await invoke<{ name: string; path: string; port?: number | null }[]>('get_projects');
    const p = projects.find((x) => x.path === projectPath);
    if (p) {
      name = p.name;
      port = p.port ?? undefined;
    }
  } catch {
    /* keep the folder name */
  }
  const newId = crypto.randomUUID();
  const paneId = crypto.randomUUID();
  store.addWorkspace({
    id: newId,
    name,
    layout: { id: paneId, type: 'pane', tabIds: [tab.id], activeTabId: tab.id },
    allTabs: { [tab.id]: tab },
    metadata: { projectPath, defaultPort: port },
  });
  store.setActiveWorkspace(newId);
  store.setActiveView('workspaces');
}
