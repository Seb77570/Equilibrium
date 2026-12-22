// Listening-TCP-port inventory for the workspace dashboard.
//
// Two jobs:
//   1. tell the UI which ports are currently listening, and which program owns
//      each one, so a project's declared addresses can light up green;
//   2. switch one off — including a server Equilibrium did not start.
//
// The port table comes from `netstat -ano` rather than the IpHelper API: one
// process spawn per poll is cheap next to the 4s cadence the UI uses, and the
// parsing is obvious. It runs with CREATE_NO_WINDOW so no console flashes on
// screen. Process names and the process *tree* come from a single Win32
// ToolHelp snapshot — no second spawn, and `tasklist` gives no parent pid.

use serde::Serialize;
use std::collections::HashMap;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// What kind of program holds a port. Drives what the UI is allowed to offer:
/// only `dev` ports get a kill switch.
#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PortKind {
    /// A user program: node, python, dotnet, cargo… Safe to stop.
    Dev,
    /// Held by Docker/WSL plumbing. The real server lives inside a container,
    /// so killing this proxy would break Docker instead of the project.
    Docker,
    /// Windows itself, or a privileged service. Never offered for killing,
    /// never listed as a "lost" port.
    System,
    /// Equilibrium's own static server (release builds serve the UI from
    /// http://localhost:<random port>). Hidden everywhere.
    Own,
}

#[derive(Debug, Serialize, Clone)]
pub struct ListeningPort {
    pub port: u16,
    pub pid: u32,
    /// The owner's ancestors, closest first. Lets the UI tell "this port was
    /// opened by the dev server I started in tab X" from "this port was
    /// already there": a server launched through a terminal tab is a
    /// grandchild of that tab's shell, never the shell itself.
    pub ancestors: Vec<u32>,
    /// Executable name, e.g. "node.exe". Empty when the pid vanished between
    /// the netstat call and the process snapshot.
    pub process: String,
    pub kind: PortKind,
    /// Working folder of the owning process, when we could read it. This is
    /// what ties a port to a project: a dev server started in
    /// `<project>/apps/api` belongs to the project rooted at `<project>`.
    pub cwd: Option<String>,
    /// The owner's full command line. Fallback attribution for launchers that
    /// run from elsewhere but still reference the project's folder (a
    /// monorepo's `node_modules` lives at its root).
    pub cmdline: Option<String>,
    /// True when this looks like a development server rather than some app
    /// that happens to listen: a known runtime, on a port people actually
    /// configure. Only these are offered in the "lost ports" list — otherwise
    /// it would fill up with Chrome, VS Code and Slack helpers, which are
    /// listening quite legitimately and must not be offered a kill switch.
    pub dev_like: bool,
}

// Docker Desktop / WSL port plumbing. A port held by one of these is really a
// container's port forwarded to the host.
const DOCKER_PROCESSES: &[&str] = &[
    "com.docker.backend.exe",
    "com.docker.proxy.exe",
    "com.docker.service",
    "docker.exe",
    "dockerd.exe",
    "vpnkit.exe",
    "wslrelay.exe",
    "wslhost.exe",
    "wslservice.exe",
    "vmmem",
    "vmmemwsl",
];

// Processes that are Windows plumbing. `System` / `Registry` have no
// extension, which is how the snapshot reports them too.
const SYSTEM_PROCESSES: &[&str] = &[
    "system",
    "system idle process",
    "svchost.exe",
    "services.exe",
    "lsass.exe",
    "wininit.exe",
    "winlogon.exe",
    "csrss.exe",
    "smss.exe",
    "spoolsv.exe",
    "searchindexer.exe",
    "sqlservr.exe",
    "mssqlserver.exe",
    "tailscaled.exe",
    "tailscale-ipn.exe",
    "msmpeng.exe",
    "nvcontainer.exe",
    "nvidia web helper.exe",
];

// Runtimes a local dev server actually runs under. Deliberately short: a name
// that isn't here just means the port never shows up as "lost" — a declared
// address still lights up and can still be switched off.
const DEV_RUNTIMES: &[&str] = &[
    "node.exe",
    "bun.exe",
    "deno.exe",
    "python.exe",
    "python3.exe",
    "pythonw.exe",
    "ruby.exe",
    "php.exe",
    "dotnet.exe",
    "java.exe",
    "cargo.exe",
    "rustc.exe",
    "go.exe",
    "air.exe",
    "uvicorn.exe",
    "gunicorn.exe",
    "next.exe",
    "vite.exe",
    "esbuild.exe",
    "webpack.exe",
    "ng.exe",
    "flask.exe",
    "rails.exe",
    "nginx.exe",
];

/// Dev servers sit on ports people choose: 3000, 4200, 5173, 8080, 8081…
/// Above 10000 you mostly find things that picked a number for themselves —
/// Windows' ephemeral range, desktop apps, and the language servers and build
/// workers a project spawns while you work in it. Those must not be offered as
/// a project's address or as a "lost" server, so the ceiling sits below them.
/// An address the user declares by hand still works at any port: only the
/// automatic side of this uses the ceiling.
const DEV_PORT_CEILING: u16 = 10000;

fn is_dev_runtime(process: &str, port: u16, kind: &PortKind) -> bool {
    if *kind != PortKind::Dev || port >= DEV_PORT_CEILING {
        return false;
    }
    let lower = process.to_ascii_lowercase();
    DEV_RUNTIMES.iter().any(|d| lower == *d)
}

// Words that appear in the command line of an actual dev server. A port whose
// owner mentions none of them is only accepted on a port people configure by
// hand (see PLAIN_DEV_PORTS) — which is what keeps the editors, agents and
// language servers that live inside a project folder from being mistaken for
// the project's website.
const DEV_TOOL_MARKERS: &[&str] = &[
    "next", "vite", "expo", "nuxt", "astro", "remix", "nest", "tsx", "webpack", "metro", "parcel",
    "storybook", "docusaurus", "vitepress", "sveltekit", "turbo", "nodemon", "ts-node", "rails",
    "django", "manage.py", "flask", "uvicorn", "gunicorn", "php", "ng serve", "serve", "dev-server",
    "http-server", "live-server", "tauri",
];

// Tools that run from a project folder and open a port for their own purposes.
// They are never that project's address, whatever port they land on.
const NOT_A_SERVER_MARKERS: &[&str] = &[
    "claude", "cursor", "windsurf", "copilot", "language-server", "languageserver", "lsp",
    "eslint_d", "prettier", "typescript/lib", "tsserver", "jest", "vitest", "playwright",
    "chrome-devtools", "devtools",
];

/// Ports a person picks on purpose. Anything else has to prove itself through
/// its command line.
pub fn is_plain_dev_port(port: u16) -> bool {
    matches!(port,
        1420 | 3000..=3010 | 4000..=4010 | 4200 | 4321 | 5000..=5010 | 5173..=5180
        | 6006 | 7000..=7010 | 8000..=8010 | 8080..=8090 | 9000..=9010
    )
}

/// Second pass, once the owner's command line is known: is this really a dev
/// server, or just a program that happens to listen from inside the folder?
fn looks_like_dev_server(cmdline: Option<&str>, port: u16) -> bool {
    let lower = cmdline.unwrap_or_default().to_ascii_lowercase();
    if NOT_A_SERVER_MARKERS.iter().any(|m| lower.contains(m)) {
        return false;
    }
    if is_plain_dev_port(port) {
        return true;
    }
    // Whole words only. A substring match would read "server" in "some-server"
    // as the `serve` tool, and half the words here are short enough to turn up
    // inside an unrelated path.
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '.')
        .filter(|w| !w.is_empty())
        .collect();
    DEV_TOOL_MARKERS.iter().any(|marker| {
        if marker.contains(' ') || marker.contains('-') {
            lower.contains(marker)
        } else {
            words.contains(marker)
        }
    })
}

fn classify(process: &str, port: u16, pid: u32, own_pid: u32) -> PortKind {
    if pid == own_pid {
        return PortKind::Own;
    }
    let lower = process.to_ascii_lowercase();
    if DOCKER_PROCESSES.iter().any(|d| lower == *d) {
        return PortKind::Docker;
    }
    // pid 0 = Idle, pid 4 = System: kernel-owned sockets.
    if pid <= 4 || SYSTEM_PROCESSES.iter().any(|s| lower == *s) {
        return PortKind::System;
    }
    // Ports below 1024 are reserved services; nothing a dev server should own,
    // and a kill switch there is more dangerous than useful.
    if port < 1024 {
        return PortKind::System;
    }
    PortKind::Dev
}

/// Every live process: pid → (executable name, parent pid), from one ToolHelp
/// snapshot. Microseconds, and no process spawn — which is why the name lookup
/// doesn't go through `tasklist`, at a poll every few seconds.
#[cfg(target_os = "windows")]
fn process_table() -> HashMap<u32, (String, u32)> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut map = HashMap::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return map;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                // szExeFile is a fixed-size buffer padded with NULs.
                let name = String::from_utf16_lossy(
                    &entry.szExeFile[..entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len())],
                );
                map.insert(entry.th32ProcessID, (name, entry.th32ParentProcessID));
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }
    map
}

#[cfg(not(target_os = "windows"))]
fn process_table() -> HashMap<u32, (String, u32)> {
    HashMap::new()
}

/// Walk up the process tree from `pid`. Depth-capped and cycle-guarded: a
/// recycled pid could otherwise point back into its own chain.
fn ancestors_of(pid: u32, table: &HashMap<u32, (String, u32)>) -> Vec<u32> {
    let mut out = Vec::new();
    let mut current = pid;
    for _ in 0..12 {
        let Some((_, parent)) = table.get(&current) else { break };
        let parent = *parent;
        if parent == 0 || parent == current || out.contains(&parent) {
            break;
        }
        out.push(parent);
        current = parent;
    }
    out
}

// ── Where a process is running from ─────────────────────────────────────────
//
// A dev server's port is often written nowhere: `next dev` defaults to 3000,
// `expo start` to 8081, and a monorepo starts four of them at once. So the
// port table alone can't say which project a server belongs to — but the
// process can: its working folder sits inside the project, and its command
// line goes through the project's own node_modules.
//
// Windows exposes neither through a cheap API, so we read them out of the
// process's own memory (PEB → RTL_USER_PROCESS_PARAMETERS), the same thing
// Process Explorer does. It needs no elevation for processes the user owns,
// takes well under a millisecond, and is cached per pid — we only ever ask
// about the handful of ports that look like dev servers.

#[cfg(target_os = "windows")]
fn process_origin(pid: u32) -> (Option<String>, Option<String>) {
    use windows::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    // x64 layout of the structures we walk. Stable since Windows XP; the
    // publicly-documented fields around them (ImagePathName at 0x60) are what
    // the self-read test in this file checks against.
    const PEB_PROCESS_PARAMETERS: usize = 0x20;
    const PARAMS_CURRENT_DIRECTORY: usize = 0x38; // UNICODE_STRING (Buffer at +0x08)
    const PARAMS_COMMAND_LINE: usize = 0x70;

    unsafe {
        let Ok(handle) = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            false,
            pid,
        ) else {
            return (None, None);
        };

        let read = |addr: usize, len: usize| -> Option<Vec<u8>> {
            if addr == 0 || len == 0 {
                return None;
            }
            let mut buf = vec![0u8; len];
            let mut got = 0usize;
            ReadProcessMemory(
                handle,
                addr as *const _,
                buf.as_mut_ptr() as *mut _,
                len,
                Some(&mut got),
            )
            .ok()?;
            if got < len {
                return None;
            }
            Some(buf)
        };

        // A UNICODE_STRING is { Length: u16, MaximumLength: u16, _pad, Buffer: *u16 }.
        let read_unicode = |base: &[u8], offset: usize| -> Option<String> {
            let len = u16::from_le_bytes(base.get(offset..offset + 2)?.try_into().ok()?) as usize;
            let ptr = u64::from_le_bytes(base.get(offset + 8..offset + 16)?.try_into().ok()?) as usize;
            if len == 0 || len > 32 * 1024 {
                return None;
            }
            let bytes = read(ptr, len)?;
            let wide: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            Some(String::from_utf16_lossy(&wide))
        };

        let mut pbi = PROCESS_BASIC_INFORMATION::default();
        let status = NtQueryInformationProcess(
            handle,
            ProcessBasicInformation,
            &mut pbi as *mut _ as *mut _,
            std::mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            std::ptr::null_mut(),
        );

        let result = if status.is_ok() && !pbi.PebBaseAddress.is_null() {
            let peb = pbi.PebBaseAddress as usize;
            read(peb + PEB_PROCESS_PARAMETERS, 8)
                .and_then(|b| b.try_into().ok().map(u64::from_le_bytes))
                .and_then(|params| read(params as usize, 0x80))
                .map(|block| {
                    (
                        read_unicode(&block, PARAMS_CURRENT_DIRECTORY),
                        read_unicode(&block, PARAMS_COMMAND_LINE),
                    )
                })
                .unwrap_or((None, None))
        } else {
            (None, None)
        };

        let _ = CloseHandle(handle);
        result
    }
}

#[cfg(not(target_os = "windows"))]
fn process_origin(_pid: u32) -> (Option<String>, Option<String>) {
    (None, None)
}

/// pid → (folder, command line), remembered for as long as the process lives.
/// Reading a process's memory is cheap but not free, and these never change
/// once the process is up.
fn origin_cache() -> &'static Mutex<HashMap<u32, (Option<String>, Option<String>)>> {
    static CACHE: OnceLock<Mutex<HashMap<u32, (Option<String>, Option<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_origin(pid: u32) -> (Option<String>, Option<String>) {
    if let Ok(cache) = origin_cache().lock() {
        if let Some(hit) = cache.get(&pid) {
            return hit.clone();
        }
    }
    let fresh = process_origin(pid);
    if let Ok(mut cache) = origin_cache().lock() {
        // Nothing here is worth unbounded growth; pids die and come back.
        if cache.len() > 512 {
            cache.clear();
        }
        cache.insert(pid, fresh.clone());
    }
    fresh
}

/// Parse the local-address column's port. Handles both `0.0.0.0:3000` and
/// `[::]:3000` — the port is always after the last colon.
fn port_of(addr: &str) -> Option<u16> {
    addr.rsplit(':').next()?.parse::<u16>().ok()
}

/// One `netstat -ano` row → (port, pid) when it is a TCP socket in LISTENING
/// state, IPv4 or IPv6. UDP rows (no state column) and connections are skipped.
fn parse_listening_line(line: &str) -> Option<(u16, u32)> {
    let fields: Vec<&str> = line.split_whitespace().collect();
    // TCP  <local>  <remote>  LISTENING  <pid>
    if fields.len() < 5 {
        return None;
    }
    let proto = fields[0];
    if !proto.eq_ignore_ascii_case("TCP") && !proto.eq_ignore_ascii_case("TCPv6") {
        return None;
    }
    if !fields[3].eq_ignore_ascii_case("LISTENING") {
        return None;
    }
    Some((port_of(fields[1])?, fields[4].parse::<u32>().ok()?))
}

/// Every TCP port in LISTENING state, one entry per port (a server bound to
/// both IPv4 and IPv6 shows up once).
#[tauri::command]
pub fn list_listening_ports() -> Result<Vec<ListeningPort>, String> {
    let mut cmd = Command::new("netstat");
    // No `-p TCP`: on Windows it lists IPv4 only, so a server bound to [::1]
    // alone (Vite on "localhost") never showed up and its address stayed grey.
    cmd.args(["-ano"]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| format!("netstat failed: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);

    let table = process_table();
    let own_pid = std::process::id();

    // Keyed by port so the v4 and v6 rows of one server collapse into one.
    let mut found: HashMap<u16, ListeningPort> = HashMap::new();
    for line in text.lines() {
        let Some((port, pid)) = parse_listening_line(line) else { continue };
        let process = table.get(&pid).map(|(name, _)| name.clone()).unwrap_or_default();
        let kind = classify(&process, port, pid, own_pid);
        // Two passes: a cheap one on the process name and the port, then — only
        // for those that pass it — the command line, which is what separates a
        // dev server from an editor or an agent running in the same folder.
        let candidate = is_dev_runtime(&process, port, &kind);
        let (cwd, cmdline) = if candidate { cached_origin(pid) } else { (None, None) };
        let dev_like = candidate && looks_like_dev_server(cmdline.as_deref(), port);
        found
            .entry(port)
            .or_insert_with(|| ListeningPort {
                port,
                pid,
                ancestors: ancestors_of(pid, &table),
                process,
                kind,
                cwd,
                cmdline,
                dev_like,
            });
    }

    let mut list: Vec<ListeningPort> = found.into_values().collect();
    list.sort_by_key(|p| p.port);
    Ok(list)
}

/// Where a hidden server's output goes, one file per address.
fn server_log_path(label: &str, port: u16) -> Result<std::path::PathBuf, String> {
    let dir = std::env::temp_dir().join("equilibrium-servers");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = label
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Ok(dir.join(format!("{safe}-{port}.log")))
}

#[derive(Debug, Serialize, Clone)]
pub struct StartedServer {
    pub pid: u32,
    pub log_path: String,
}

/// Read `KEY=VALUE` pairs out of an env file, the way a project's own start
/// script does. Ignores comments, blank lines and `export ` prefixes, and
/// strips one layer of surrounding quotes.
fn read_env_file(path: &std::path::Path) -> Vec<(String, String)> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    content
        .lines()
        .filter_map(|line| {
            let line = line.trim().strip_prefix("export ").unwrap_or(line.trim());
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let (key, value) = line.split_once('=')?;
            let key = key.trim();
            if key.is_empty() {
                return None;
            }
            let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
            Some((key.to_string(), value.to_string()))
        })
        .collect()
}

/// Start a dev server without a console.
///
/// The user asked for a switch, not a terminal: flipping an address on should
/// leave the workspace as it was. So the command runs in a hidden PowerShell
/// whose output goes to a log file — there when the server fails to start,
/// invisible when it works.
#[tauri::command]
pub fn start_server(
    cwd: String,
    command: String,
    port: Option<u16>,
    label: String,
    project_root: Option<String>,
) -> Result<StartedServer, String> {
    let log_path = server_log_path(&label, port.unwrap_or(0))?;
    let file = std::fs::File::create(&log_path).map_err(|e| e.to_string())?;
    let errors = file.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NoLogo", "-Command", &command])
        .current_dir(&cwd);

    // A project's env files, loaded the way its own start script would: the
    // root's first, then the app folder's, each overriding the last. Without
    // this a server started from here is missing the database URLs and keys
    // its terminal-launched twin gets, and dies on startup for no visible
    // reason.
    let env_dirs: Vec<std::path::PathBuf> = project_root
        .as_deref()
        .map(|root| std::path::PathBuf::from(root))
        .into_iter()
        .chain(std::iter::once(std::path::PathBuf::from(&cwd)))
        .collect();
    for dir in env_dirs {
        for name in [".env", ".env.local", ".env.development"] {
            for (key, value) in read_env_file(&dir.join(name)) {
                cmd.env(key, value);
            }
        }
    }

    // Set AFTER the env files on purpose: a port the user chose is an
    // instruction, and must win over whatever PORT the project carries in its
    // .env. No port means the caller is only guessing — the project's own
    // configuration is then the better authority.
    if let Some(port) = port {
        cmd.env("PORT", port.to_string());
    }

    cmd.stdout(std::process::Stdio::from(file))
        .stderr(std::process::Stdio::from(errors))
        .stdin(std::process::Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().map_err(|e| format!("Could not start: {e}"))?;
    Ok(StartedServer {
        pid: child.id(),
        log_path: log_path.to_string_lossy().to_string(),
    })
}

/// The tail of a hidden server's log, for showing why it didn't come up.
#[tauri::command]
pub fn read_server_log(log_path: String, lines: usize) -> Result<String, String> {
    let content = std::fs::read_to_string(&log_path).map_err(|e| e.to_string())?;
    let all: Vec<&str> = content.lines().collect();
    let start = all.len().saturating_sub(lines.clamp(1, 500));
    Ok(all[start..].join("
"))
}

/// Stop whatever is listening on `port`, with its child processes (a dev server
/// started through npm is a child of the shell that launched it).
///
/// Refuses anything that isn't a plain user program: the caller gets an error
/// naming the owner instead, which the UI shows as-is.
#[tauri::command]
pub fn kill_port(port: u16) -> Result<String, String> {
    let target = list_listening_ports()?
        .into_iter()
        .find(|p| p.port == port)
        .ok_or_else(|| format!("Nothing is listening on port {port}"))?;

    match target.kind {
        PortKind::Docker => {
            return Err(format!(
                "Port {port} is held by Docker ({}). Stop the container instead.",
                target.process
            ))
        }
        PortKind::System => {
            return Err(format!(
                "Port {port} belongs to Windows ({}). Equilibrium won't stop it.",
                target.process
            ))
        }
        PortKind::Own => return Err(format!("Port {port} is Equilibrium's own server.")),
        PortKind::Dev => {}
    }

    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &target.pid.to_string(), "/T", "/F"]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().map_err(|e| format!("taskkill failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("Could not stop {} (pid {})", target.process, target.pid)
        } else {
            err
        });
    }
    Ok(target.process)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ipv4_and_ipv6_local_addresses() {
        assert_eq!(port_of("0.0.0.0:3000"), Some(3000));
        assert_eq!(port_of("[::]:5173"), Some(5173));
        assert_eq!(port_of("127.0.0.1:8000"), Some(8000));
        assert_eq!(port_of("not-an-address"), None);
    }

    #[test]
    fn reads_listening_rows_ipv4_and_ipv6_only() {
        // A server bound to [::1] only (Vite on "localhost").
        assert_eq!(parse_listening_line("  TCP    [::1]:8082             [::]:0                 LISTENING       1234"), Some((8082, 1234)));
        assert_eq!(parse_listening_line("  TCPv6  [::1]:8082             [::]:0                 LISTENING       1234"), Some((8082, 1234)));
        assert_eq!(parse_listening_line("  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       42"), Some((3000, 42)));
        // Connections, UDP rows and headers are not listeners.
        assert_eq!(parse_listening_line("  TCP    127.0.0.1:3000         127.0.0.1:50000        ESTABLISHED     42"), None);
        assert_eq!(parse_listening_line("  UDP    [::1]:5353             *:*                                    1234"), None);
        assert_eq!(parse_listening_line("  Proto  Local Address          Foreign Address        State           PID"), None);
    }

    #[test]
    fn classifies_owners() {
        assert_eq!(classify("node.exe", 3000, 1234, 99), PortKind::Dev);
        assert_eq!(classify("com.docker.backend.exe", 8080, 1234, 99), PortKind::Docker);
        assert_eq!(classify("svchost.exe", 5040, 1234, 99), PortKind::System);
        // Reserved ports are never ours to stop, whoever holds them.
        assert_eq!(classify("node.exe", 80, 1234, 99), PortKind::System);
        assert_eq!(classify("anything.exe", 3000, 99, 99), PortKind::Own);
    }

    #[test]
    fn only_real_dev_servers_can_be_lost() {
        assert!(is_dev_runtime("node.exe", 3000, &PortKind::Dev));
        // A desktop app that happens to listen is not a lost dev server…
        assert!(!is_dev_runtime("chrome.exe", 3000, &PortKind::Dev));
        // …and neither is a dev runtime on a port it picked for itself: a
        // language server or build worker inside the project folder.
        assert!(!is_dev_runtime("node.exe", 26650, &PortKind::Dev));
        assert!(!is_dev_runtime("node.exe", 51234, &PortKind::Dev));
        assert!(!is_dev_runtime("node.exe", 8080, &PortKind::Docker));
    }

    #[test]
    fn an_agent_in_the_project_folder_is_not_its_server() {
        // The real thing: a dev server, named by its command line.
        assert!(looks_like_dev_server(
            Some("node C:/p/node_modules/next/dist/bin/next dev"),
            4386
        ));
        // Claude Code, running from the same folder, on a port it chose itself.
        assert!(!looks_like_dev_server(
            Some("node C:/p/node_modules/@anthropic/claude/cli.js"),
            4386
        ));
        // A tool with no recognisable name is accepted only on a port a person
        // would have chosen.
        assert!(looks_like_dev_server(Some("some-server --quiet"), 3000));
        assert!(!looks_like_dev_server(Some("some-server --quiet"), 4386));
        // …and a recognisable agent is refused even on a classic port.
        assert!(!looks_like_dev_server(Some("claude --resume"), 3000));
    }

    #[test]
    fn walks_the_process_tree_without_looping() {
        let mut table = HashMap::new();
        table.insert(10, ("server.exe".into(), 5));
        table.insert(5, ("powershell.exe".into(), 1));
        table.insert(1, ("explorer.exe".into(), 0));
        assert_eq!(ancestors_of(10, &table), vec![5, 1]);

        // A pid whose parent chain loops back must still terminate.
        let mut cyclic = HashMap::new();
        cyclic.insert(10, ("a.exe".into(), 11));
        cyclic.insert(11, ("b.exe".into(), 10));
        assert_eq!(ancestors_of(10, &cyclic), vec![11, 10]);
    }

    /// The offsets we walk in another process's memory are only correct if
    /// they're correct for *this* process too — and here we know the answers.
    #[test]
    fn reads_its_own_folder_and_command_line() {
        let (cwd, cmdline) = process_origin(std::process::id());
        let cwd = cwd.expect("should read our own working directory");
        let cmdline = cmdline.expect("should read our own command line");
        let expected = std::env::current_dir().unwrap();
        assert_eq!(
            cwd.trim_end_matches('\\').to_lowercase(),
            expected.to_string_lossy().trim_end_matches('\\').to_lowercase()
        );
        assert!(
            cmdline.to_lowercase().contains("equilibrium"),
            "unexpected command line: {cmdline}"
        );
    }

    /// Smoke test against the real machine: a Windows box always has something
    /// listening, and every entry must carry an owner we could classify.
    #[test]
    fn reads_the_live_port_table() {
        let ports = list_listening_ports().expect("netstat should run");
        assert!(!ports.is_empty(), "no listening ports at all is implausible");
        let mut seen = std::collections::HashSet::new();
        for p in &ports {
            assert!(seen.insert(p.port), "port {} listed twice", p.port);
        }
        println!("{} listening ports", ports.len());
        for p in ports.iter().filter(|p| p.dev_like) {
            println!(
                "  dev-like: {} ← {} (pid {})
      cwd: {:?}
      cmd: {:.120?}",
                p.port, p.process, p.pid, p.cwd, p.cmdline
            );
        }
    }
}
