import { create } from 'zustand';
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

// ── Local addresses of a project ────────────────────────────────────────────
//
// A project can serve several localhost addresses (a web app, an API, a mobile
// bundler…). An address is identified by the FOLDER it is served from, not by
// its port: the port is a preference the user sets, and the server may well be
// listening somewhere else (its own .env wins over ours, or the port was
// taken). Matching on the folder is what keeps one address one row instead of
// spawning a second one every time a server lands elsewhere.

export type PortKind = 'dev' | 'docker' | 'system' | 'own';

export interface ListeningPort {
  port: number;
  pid: number;
  /** Owner's parent chain, closest first — see ports.rs. */
  ancestors: number[];
  process: string;
  kind: PortKind;
  /** Folder the owning process runs from — how a port gets tied to a project. */
  cwd: string | null;
  /** The owner's full command line, used when the folder can't be read. */
  cmdline: string | null;
  /** Looks like a dev server (known runtime, configurable port range) rather
   *  than an app that happens to listen — see ports.rs. */
  dev_like: boolean;
}

export interface ProjectAddress {
  id: string;
  name: string;
  port: number;
  /** Overrides the project's dev command for this address only. */
  command?: string;
  /** Folder this address is served from, relative to the project root
   *  ("apps/console"). Absent means the project root. */
  folder?: string;
  /** True while the port is Equilibrium's own guess (a framework default, a
   *  config file). The first server that runs corrects it; a port the user
   *  typed is final. */
  auto_port?: boolean;
  /** True while the name is Equilibrium's own guess — a running server may
   *  then replace it with something better. False once the user renames. */
  auto_name?: boolean;
}

/** What the switch is waiting for, so it can flip before the server reacts. */
export type PendingState = 'starting' | 'stopping';

/** An address plus everything we know about its current state. */
export interface AddressStatus {
  address: ProjectAddress;
  /** The port to use right now: the live one when the server landed somewhere
   *  other than the preference, else the preference itself. */
  port: number;
  /** True when `port` is where the server actually is, not what was asked. */
  overridden: boolean;
  listening: ListeningPort | null;
  /** Who is sitting on this address's port, when it isn't this address's own
   *  server: another project, or another app of this one. The address then
   *  counts as down — the port is busy, but not with the right server. */
  takenBy: string | null;
  /** Set while a start or stop is in flight: the switch shows the outcome
   *  immediately and this says which way it is heading. */
  pending: PendingState | null;
  /** Where the last start wrote its output, when it didn't come up. */
  failedLog: string | null;
}

const SCAN_MS = 4000;
/** How long a port stays ignored after we stopped whatever held it. */
const STOPPING_GRACE_MS = 15000;
/** How long a start has to produce a listening port before it counts as
 *  failed. Generous on purpose: a Nest API measured here took past 40s to
 *  bind, and calling that a failure would be worse than waiting. */
const START_TIMEOUT_MS = 120000;
/** How long a port must have been up before it is adopted as an address. A dev
 *  server stays; a build step that briefly binds something does not. */
const ADOPT_MIN_AGE_MS = 10000;

interface PortState {
  listening: ListeningPort[];
  /** project path → the user's curated (or detected) address list. */
  addresses: Record<string, ProjectAddress[]>;
  /** project path → dev command from the registry, used when an address has none. */
  devCommands: Record<string, string>;
  /** Every registered project path, for attributing a running port to one. */
  projectPaths: string[];
  /** project path → pnpm / yarn / bun / npm, for the "Start" command. */
  packageManagers: Record<string, string>;
  /** `${projectPath}::${addressId}` → a start/stop in flight, with when it began. */
  pending: Record<string, { state: PendingState; since: number; logPath?: string }>;
  /** `${projectPath}::${addressId}` → log of a start that never came up. */
  failedLogs: Record<string, string>;
  /** port → when it was first seen listening, so a passing process isn't
   *  mistaken for a server worth remembering. */
  firstSeen: Record<number, number>;
  /** port → when we asked it to stop. A dying server keeps its socket for a
   *  moment, and adoption must not re-add the port the user just moved away
   *  from as a brand new address. */
  stopping: Record<number, number>;
  scanError: string | null;

  refresh: () => Promise<void>;
  adoptRunningPorts: () => Promise<void>;
  loadAddresses: (projectPath: string) => Promise<void>;
  saveAddresses: (projectPath: string, list: ProjectAddress[]) => Promise<void>;
  killPort: (port: number) => Promise<void>;
  setPending: (projectPath: string, addressId: string, state: PendingState, logPath?: string) => void;
  clearPending: (projectPath: string, addressId: string) => void;
}

export const addressKey = (projectPath: string, addressId: string) => `${projectPath}::${addressId}`;

export const usePortStore = create<PortState>((set, get) => ({
  listening: [],
  addresses: {},
  devCommands: {},
  projectPaths: [],
  packageManagers: {},
  pending: {},
  failedLogs: {},
  firstSeen: {},
  stopping: {},
  scanError: null,

  refresh: async () => {
    try {
      const listening = await invoke<ListeningPort[]>('list_listening_ports');
      // Age the ports: entries for ports that went away are dropped, so a port
      // that comes back later starts its clock again.
      const now = Date.now();
      const previous = get().firstSeen;
      const firstSeen: Record<number, number> = {};
      for (const p of listening) firstSeen[p.port] = previous[p.port] ?? now;
      set({ listening, firstSeen, scanError: null });
      settlePending();
      // A server that's up but belonging to no address yet gets one, so the
      // list converges on what the project actually runs. Ports nobody can
      // claim stay out of it and surface as "lost" instead.
      await get().adoptRunningPorts();
    } catch (e) {
      set({ scanError: String(e) });
    }
  },

  adoptRunningPorts: async () => {
    const { listening, addresses, projectPaths, stopping, firstSeen } = get();
    const changes: Record<string, ProjectAddress[]> = {};

    for (const port of listening) {
      if (!port.dev_like) continue;
      const askedToStop = stopping[port.port];
      if (askedToStop && Date.now() - askedToStop < STOPPING_GRACE_MS) continue;
      const since = firstSeen[port.port];
      if (!since || Date.now() - since < ADOPT_MIN_AGE_MS) continue;
      const projectPath = projectForPort(port, projectPaths);
      if (!projectPath) continue;
      // Never write a list we haven't read: that would wipe the saved one.
      const current = changes[projectPath] ?? addresses[projectPath];
      if (!current) continue;

      // Already someone's? Then this is not a new address. An address claims
      // the port it prefers, and any port coming out of its own folder — which
      // is how a server that moved (or that the user re-pointed) stays one row
      // instead of breeding a second.
      const claimed = current.find((a) => claims(a, port, projectPath));
      if (claimed) {
        // While we're here: a name we invented can be improved by the folder
        // the server actually runs from, and a folder we never knew is worth
        // recording. A name the user typed is never touched.
        const folder = relativeFolder(port, projectPath) ?? claimed.folder;
        const guess = addressNameFor(port, projectPath);
        const name =
          claimed.auto_name && !current.some((a) => a.id !== claimed.id && a.name === guess)
            ? guess
            : claimed.name;
        // A guessed port (a framework default, a number read from a config
        // file) gives way to where the server actually listens. A port the
        // user typed stands, and the row shows the live one beside it instead.
        const takesPort = claimed.auto_port && port.port !== claimed.port;
        const nextPort = takesPort ? port.port : claimed.port;
        if (
          name === claimed.name &&
          nextPort === claimed.port &&
          (folder ?? '') === (claimed.folder ?? '')
        ) {
          continue;
        }
        changes[projectPath] = current.map((a) =>
          a.id === claimed.id ? { ...a, name, folder, port: nextPort } : a
        );
        continue;
      }

      const guess = addressNameFor(port, projectPath);
      const name = current.some((a) => a.name === guess) ? `${guess} ${port.port}` : guess;
      changes[projectPath] = [
        ...current,
        {
          // A fresh id every time: ids derived from the port collided as soon
          // as an address moved off one, and two rows sharing an id edit and
          // delete as one.
          id: crypto.randomUUID(),
          name,
          port: port.port,
          folder: relativeFolder(port, projectPath),
          auto_name: true,
          auto_port: true,
        },
      ];
    }

    for (const [projectPath, list] of Object.entries(changes)) {
      await get().saveAddresses(projectPath, list);
    }
  },

  loadAddresses: async (projectPath) => {
    if (!projectPath) return;
    try {
      const list = await invoke<ProjectAddress[]>('project_addresses_get', { path: projectPath });
      set((s) => ({ addresses: { ...s.addresses, [projectPath]: list } }));
    } catch (e) {
      console.error('project_addresses_get failed:', e);
    }
  },

  saveAddresses: async (projectPath, list) => {
    // Optimistic: the row the user just renamed shouldn't wait on the disk.
    set((s) => ({ addresses: { ...s.addresses, [projectPath]: list } }));
    try {
      await invoke('project_addresses_save', { path: projectPath, addresses: list });
    } catch (e) {
      console.error('project_addresses_save failed:', e);
    }
  },

  killPort: async (port) => {
    set((s) => ({ stopping: { ...s.stopping, [port]: Date.now() } }));
    await invoke('kill_port', { port });
    await get().refresh();
  },

  setPending: (projectPath, addressId, state, logPath) =>
    set((s) => {
      const key = addressKey(projectPath, addressId);
      const failedLogs = { ...s.failedLogs };
      delete failedLogs[key];
      return {
        pending: { ...s.pending, [key]: { state, since: Date.now(), logPath } },
        failedLogs,
      };
    }),

  clearPending: (projectPath, addressId) =>
    set((s) => {
      const next = { ...s.pending };
      delete next[addressKey(projectPath, addressId)];
      return { pending: next };
    }),
}));

/**
 * Resolve every in-flight start/stop against the port table that just landed.
 *
 * A switch flips the moment it is clicked, so something has to decide when the
 * wait is over: the port appearing (start), the port going away (stop), or the
 * timeout — after which a start is reported as failed, with its log.
 */
function settlePending(): void {
  const { pending, listening, addresses, projectPaths } = usePortStore.getState();
  if (!Object.keys(pending).length) return;

  const stillPending: PortState['pending'] = {};
  const failedLogs = { ...usePortStore.getState().failedLogs };
  let changed = false;

  for (const [key, entry] of Object.entries(pending)) {
    const [projectPath, addressId] = key.split('::');
    const address = addresses[projectPath]?.find((a) => a.id === addressId);
    if (!address) {
      changed = true;
      continue; // the address is gone; nothing left to wait for
    }
    // Ask the same question the row asks, or the two disagree: an address
    // whose port is a guess would count someone else's server on that port as
    // its own, settle a start that never happened, and flip the switch back a
    // second after it was clicked.
    const up = !!resolveAddress(address, projectPath, {
      listening,
      projectPaths,
      pending: {},
      failedLogs: {},
    }).listening;
    const settled = entry.state === 'starting' ? up : !up;
    if (settled) {
      changed = true;
      continue;
    }
    if (Date.now() - entry.since > START_TIMEOUT_MS) {
      changed = true;
      if (entry.state === 'starting' && entry.logPath) failedLogs[key] = entry.logPath;
      continue;
    }
    stillPending[key] = entry;
  }

  if (changed) usePortStore.setState({ pending: stillPending, failedLogs });
}

/** Mount once (app root): keeps the listening-port table fresh. */
export function usePortScan(): void {
  const refresh = usePortStore((s) => s.refresh);
  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, SCAN_MS);
    return () => clearInterval(iv);
  }, [refresh]);
}

/**
 * Load, once at startup, what the registry knows about every project: the dev
 * command, the package manager, and the address list.
 *
 * The addresses matter even for projects with no workspace open: "lost ports"
 * means "no project here claims it", and a project whose list was never loaded
 * would make its own running server look lost.
 */
export function useProjectIndex(): void {
  useEffect(() => {
    // Before reading any list: clear out the addresses an earlier version
    // invented from editors and agents listening inside project folders. It
    // runs once ever, and says how many it dropped.
    invoke<number>('sweep_invented_addresses')
      .then((removed) => {
        if (removed > 0) console.info(`[addresses] removed ${removed} invented address(es)`);
      })
      .catch(() => {})
      .then(() => invoke<any[]>('get_projects'))
      .then(async (projects) => {
        const map: Record<string, string> = {};
        for (const p of projects ?? []) {
          if (p?.path && p?.dev_command) map[p.path] = p.dev_command;
        }
        usePortStore.setState({
          devCommands: map,
          projectPaths: (projects ?? []).map((p) => p?.path).filter(Boolean),
        });
        const { loadAddresses } = usePortStore.getState();
        const paths = (projects ?? []).filter((p) => p?.path).map((p) => p.path as string);
        // One at a time on purpose. Each of these reads the project registry
        // and may write it back; seventeen at once is how the file got torn.
        for (const path of paths) await loadAddresses(path);
        const managers: Record<string, string> = {};
        for (const path of paths) {
          managers[path] = await invoke<string>('project_package_manager', { path }).catch(() => 'npm');
        }
        usePortStore.setState({ packageManagers: managers });
      })
      .catch(() => {});
  }, []);
}

/** Load a project's addresses the first time something asks for them. */
export function useProjectAddresses(projectPath: string | undefined): ProjectAddress[] {
  const list = usePortStore((s) => (projectPath ? s.addresses[projectPath] : undefined));
  const loadAddresses = usePortStore((s) => s.loadAddresses);
  useEffect(() => {
    if (projectPath && list === undefined) loadAddresses(projectPath);
  }, [projectPath, list, loadAddresses]);
  return list ?? [];
}

/** Windows paths compare badly: separators and case both vary. */
const normalizePath = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Which registered project a running server belongs to.
 *
 * The process's working folder decides it: a server started in
 * `<project>/apps/api` belongs to the project rooted at `<project>`. When the
 * folder can't be read, the command line is a decent stand-in — a monorepo's
 * tooling is loaded out of the project's own node_modules. The deepest
 * matching project wins, so a project nested inside another still gets its
 * own ports.
 */
export function projectForPort(port: ListeningPort, projectPaths: string[]): string | null {
  const cwd = port.cwd ? normalizePath(port.cwd) : null;
  const cmdline = port.cmdline ? normalizePath(port.cmdline) : null;
  let best: string | null = null;
  let bestLength = 0;

  for (const projectPath of projectPaths) {
    const candidate = normalizePath(projectPath);
    if (!candidate) continue;
    const matches = cwd
      ? cwd === candidate || cwd.startsWith(`${candidate}/`)
      : !!cmdline?.includes(candidate);
    if (matches && candidate.length > bestLength) {
      best = projectPath;
      bestLength = candidate.length;
    }
  }
  return best;
}

/** True when this running server is this project's (or belongs to nobody we know). */
function isOurs(port: ListeningPort, projectPath: string, projectPaths: string[]): boolean {
  const owner = projectForPort(port, projectPaths);
  return !owner || normalizePath(owner) === normalizePath(projectPath);
}

/**
 * Does `address` account for this running server?
 *
 * Either it is on the port the address asks for, or it comes out of the
 * address's own folder — a server whose .env picked a different port is still
 * that address's server, not a new one.
 */
export function claims(address: ProjectAddress, port: ListeningPort, projectPath: string): boolean {
  if (port.port === address.port) return true;
  if (!port.dev_like || !port.cwd) return false;
  const inProject = normalizePath(port.cwd).startsWith(normalizePath(projectPath));
  if (!inProject) return false;
  // Same folder = same address. A server at the project root can only stand
  // for an address that has no folder of its own.
  return (relativeFolder(port, projectPath) ?? '') === (address.folder ?? '');
}

/**
 * Where a running server sits inside its project ("apps/console"), or
 * undefined when it runs from the project root.
 */
export function relativeFolder(port: ListeningPort, projectPath: string): string | undefined {
  if (!port.cwd) return undefined;
  const cwd = normalizePath(port.cwd);
  const root = normalizePath(projectPath);
  if (!cwd.startsWith(root)) return undefined;
  const relative = cwd.slice(root.length).replace(/^\/+/, '');
  return relative || undefined;
}

/**
 * A name for a newly-adopted address. In a monorepo the folder the server runs
 * from is the app's own (`apps/console` → "Console"), which is exactly what
 * the user would have typed. A project with a single app runs from its own
 * root, and is best named after itself.
 */
export function addressNameFor(port: ListeningPort, projectPath: string): string {
  const cwd = port.cwd ? normalizePath(port.cwd) : '';
  const root = normalizePath(projectPath);
  const relative = cwd.startsWith(root) ? cwd.slice(root.length).replace(/^\/+/, '') : '';
  const leaf = relative.split('/').filter(Boolean).pop() ?? root.split('/').filter(Boolean).pop();
  if (!leaf) return `Port ${port.port}`;
  return leaf.charAt(0).toUpperCase() + leaf.slice(1);
}

/** Folder name of a project path, for showing who took a port. */
export function projectLabel(projectPath: string): string {
  return projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || projectPath;
}

/**
 * Resolve one address against the live port table.
 *
 * Its own port first. If that is busy with another project's server, the
 * address is down and says who has it. If it is free but a server from this
 * address's folder is listening elsewhere, that live port stands in — the
 * stored preference is untouched and comes back when the server stops.
 */
export function resolveAddress(
  address: ProjectAddress,
  projectPath: string,
  state: Pick<PortState, 'listening' | 'projectPaths' | 'pending' | 'failedLogs'>
): AddressStatus {
  const key = addressKey(projectPath, address.id);
  const base = {
    address,
    pending: state.pending[key]?.state ?? null,
    failedLog: state.failedLogs[key] ?? null,
  };

  // Who ELSE holds this address's preferred port — under a name the user would
  // recognise, and null when the server on it is this address's own.
  const onPreferred = state.listening.find((p) => p.port === address.port) ?? null;
  const holder = (): string | null => {
    if (!onPreferred) return null;
    const owner = projectForPort(onPreferred, state.projectPaths);
    if (!owner) return null;
    if (normalizePath(owner) !== normalizePath(projectPath)) return projectLabel(owner);

    // Same project. An address without a folder of its own stands for the
    // project itself, so its project's server IS its server — saying it was
    // "taken by LCS" while looking at LCS is nonsense, and it left a running
    // server showing as stopped.
    if (!address.folder) return null;

    const folder = relativeFolder(onPreferred, projectPath);
    if (!folder) return projectLabel(owner);
    const leaf = projectLabel(folder);
    return leaf.charAt(0).toUpperCase() + leaf.slice(1);
  };

  // An address that belongs to a folder is answered by THAT folder's server,
  // whatever port it ended up on — and by nothing else. Without this rule the
  // apps of one project whose ports are still guesses (all "3000" until they
  // first run) would all light up on the one app that is actually running.
  if (address.folder) {
    const own = state.listening.find(
      (p) =>
        isOurs(p, projectPath, state.projectPaths) &&
        relativeFolder(p, projectPath) === address.folder
    );
    if (own) {
      return {
        ...base,
        port: own.port,
        overridden: own.port !== address.port,
        listening: own,
        takenBy: null,
      };
    }
    return { ...base, port: address.port, overridden: false, listening: null, takenBy: holder() };
  }

  if (onPreferred) {
    const taken = holder();
    // A server we can't attribute to anyone (holder() is null) is taken as
    // this address's own: it is on its port, and nothing says otherwise.
    if (taken) {
      return { ...base, port: address.port, overridden: false, listening: null, takenBy: taken };
    }
    return { ...base, port: address.port, overridden: false, listening: onPreferred, takenBy: null };
  }

  const elsewhere = state.listening.find(
    (p) => claims(address, p, projectPath) && isOurs(p, projectPath, state.projectPaths)
  );
  if (elsewhere) {
    return { ...base, port: elsewhere.port, overridden: true, listening: elsewhere, takenBy: null };
  }

  return { ...base, port: address.port, overridden: false, listening: null, takenBy: null };
}

/**
 * Listening dev servers no project claims — left over from a project
 * Equilibrium doesn't know about, or one whose address list never got the
 * port. Docker, Windows services, Equilibrium itself and anything that isn't
 * recognisably a dev server are excluded upstream (ports.rs), so the list
 * stays short and everything in it is safe to offer stopping.
 */
export function lostPorts(
  listening: ListeningPort[],
  addresses: Record<string, ProjectAddress[]>
): ListeningPort[] {
  const claimed = new Set<number>();
  for (const [projectPath, list] of Object.entries(addresses)) {
    for (const a of list) {
      claimed.add(a.port);
      for (const p of listening) if (claims(a, p, projectPath)) claimed.add(p.port);
    }
  }
  return listening.filter((p) => p.dev_like && !claimed.has(p.port));
}
