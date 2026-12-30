// The user's claude.ai artifacts, as last fetched. The app cannot fetch them
// itself: the artifact list is only reachable from an interactive Claude
// session. The /artefacts command (~/.claude/commands/artefacts.md) asks
// Claude for the list and writes it to <config_dir>/artifacts.json through
// ~/.claude/scripts/artefacts.py; the app only reads that file.

use serde::{Deserialize, Serialize};
use std::fs;
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Artifact {
    #[serde(default)]
    pub slug: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    /// "mine" or "shared".
    #[serde(default)]
    pub rel: String,
    /// ISO time of the last change; only known for the user's own.
    #[serde(default)]
    pub updated_at: String,
    /// Docs, Sheets, page…
    #[serde(default)]
    pub kind: String,
}

#[derive(Serialize, Deserialize, Default)]
pub struct ArtifactList {
    /// When /artefacts last wrote the file; None = never.
    #[serde(default)]
    pub refreshed_ms: Option<u64>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
}

fn parse(text: &str) -> Result<ArtifactList, String> {
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("artifacts.json is unreadable: {e}"))
}

#[tauri::command]
pub fn artifacts_get(app: AppHandle) -> Result<ArtifactList, String> {
    let p = crate::project::config_dir(&app)?.join("artifacts.json");
    match fs::read_to_string(&p) {
        Ok(s) => parse(&s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ArtifactList::default()),
        Err(e) => Err(format!("artifacts.json could not be read: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_and_missing_fields_are_tolerated() {
        let l = parse(r#"{"refreshed_ms":5,"artifacts":[{"title":"A","url":"u","extra":1}]}"#).unwrap();
        assert_eq!(l.refreshed_ms, Some(5));
        assert_eq!(l.artifacts[0].title, "A");
        assert_eq!(l.artifacts[0].rel, "");
        assert!(parse("{}").unwrap().artifacts.is_empty());
        assert!(parse("").is_err());
    }
}
