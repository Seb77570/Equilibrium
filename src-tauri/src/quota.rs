// Claude quota snapshot for the top-right pill (QuotaPill.tsx).
//
// Equilibrium does not call Anthropic itself: the scheduled task
// `claude-quota-alert` (C:\Scripts\ClaudeQuota\claude-quota-alert.ps1) already
// polls the usage endpoint every 5 minutes for the ntfy alerts, and that
// endpoint answers 429 when hit more than a few times a minute. The script
// writes its last reading to latest.json; we only read that file.

const SNAPSHOT: &str = r"C:\Scripts\ClaudeQuota\latest.json";

/// Raw JSON text of the last snapshot, or None when the file is missing
/// (task not installed, or never succeeded yet).
#[tauri::command]
pub fn claude_quota_read() -> Result<Option<String>, String> {
    match std::fs::read_to_string(SNAPSHOT) {
        // PowerShell 5.1 writes UTF-8 with a BOM, which JSON.parse rejects.
        Ok(s) => Ok(Some(s.trim_start_matches('\u{feff}').to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
