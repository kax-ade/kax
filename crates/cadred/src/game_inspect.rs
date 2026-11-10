//! Read-only game adoption preview. No project hooks, installs, Git conversion or registration.
use std::path::{Path, PathBuf};

use cadre_daemon_support::projects::ProjectManager;
use cadre_protocol::generated::{DaemonEvent, ProjectInspectCmd, ProjectInspectResult};
use serde_json::{json, Value};

const MAX_ENTRIES: usize = 4000;
const MAX_CHILDREN: usize = 100;
const MAX_DEPTH: usize = 6;
const IGNORED: &[&str] = &[
    ".git",
    ".godot",
    "node_modules",
    "target",
    "dist",
    ".cache",
    ".venv",
];

pub(crate) async fn answer(projects: &ProjectManager, cmd: &ProjectInspectCmd) -> DaemonEvent {
    let result = inspect(projects, &cmd.path).await;
    let (inspection, error) = match result {
        Ok(value) => match serde_json::from_value(value) {
            Ok(value) => (Some(value), None),
            Err(error) => (
                None,
                Some(format!("Inspection could not be encoded: {error}")),
            ),
        },
        Err(error) => (None, Some(error)),
    };
    DaemonEvent::ProjectInspectResult(ProjectInspectResult {
        r#type: ProjectInspectResult::TYPE.to_string(),
        request_id: cmd.request_id.clone(),
        machine_id: cmd.machine_id.clone(),
        inspection,
        error,
    })
}

async fn inspect(projects: &ProjectManager, path: &str) -> Result<Value, String> {
    let path = std::fs::canonicalize(path).map_err(|e| format!("Cannot inspect folder: {e}"))?;
    if !path.is_dir() {
        return Err("Choose an existing directory.".to_string());
    }
    let detection = projects
        .inspect_root(&path.to_string_lossy())
        .await
        .map_err(|e| e.to_string())?;
    let warnings = detection
        .errors
        .iter()
        .map(|(provider, error)| format!("{provider}: {error}"))
        .collect::<Vec<_>>();
    let root = detection.detect.root;
    let vcs = detection.provider.kind().to_string();
    tokio::task::spawn_blocking(move || {
        let mut value = scan(&path, &root, &vcs);
        value["warnings"] = json!(warnings);
        value
    })
    .await
    .map_err(|e| format!("Inspection interrupted: {e}"))
}

fn children(path: &Path, remaining: &mut usize, incomplete: &mut bool) -> Vec<std::fs::DirEntry> {
    let Ok(entries) = std::fs::read_dir(path) else {
        *incomplete = true;
        return vec![];
    };
    let mut found = Vec::new();
    for entry in entries {
        if *remaining == 0 {
            *incomplete = true;
            break;
        }
        *remaining -= 1;
        match entry {
            Ok(entry) => found.push(entry),
            Err(_) => *incomplete = true,
        }
    }
    found.sort_by_key(std::fs::DirEntry::file_name);
    found
}

fn candidate(path: &Path) -> Value {
    let markers: Vec<&str> = [
        "project.godot",
        "package.json",
        "index.html",
        ".cadre-game.json",
    ]
    .into_iter()
    .filter(|name| path.join(name).is_file())
    .collect();
    let engine = if markers.contains(&"project.godot") {
        "godot"
    } else if markers.contains(&"package.json") || markers.contains(&"index.html") {
        "web"
    } else {
        "unknown"
    };
    json!({"path": path.to_string_lossy(), "engine": engine, "markers": markers})
}

fn scan(path: &Path, root: &Path, vcs: &str) -> Value {
    scan_with_file_type(path, root, vcs, std::fs::DirEntry::file_type)
}

fn scan_with_file_type(
    path: &Path,
    root: &Path,
    vcs: &str,
    file_type: impl Fn(&std::fs::DirEntry) -> std::io::Result<std::fs::FileType>,
) -> Value {
    let mut remaining = MAX_ENTRIES;
    let mut incomplete = false;
    let mut candidates = vec![candidate(path)];
    let first = children(path, &mut remaining, &mut incomplete);
    let mut child_count = 0;
    for entry in first {
        let kind = match file_type(&entry) {
            Ok(kind) => kind,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        if !kind.is_dir()
            || kind.is_symlink()
            || IGNORED.iter().any(|name| entry.file_name() == *name)
        {
            continue;
        }
        child_count += 1;
        if child_count > MAX_CHILDREN {
            incomplete = true;
            break;
        }
        let value = candidate(&entry.path());
        if value["engine"] != "unknown"
            || value["markers"].as_array().is_some_and(|m| !m.is_empty())
        {
            candidates.push(value);
        }
    }
    let mut nested = Vec::<PathBuf>::new();
    let mut configs = Vec::<PathBuf>::new();
    let mut stack = vec![(path.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        for entry in children(&dir, &mut remaining, &mut incomplete) {
            let kind = match file_type(&entry) {
                Ok(kind) => kind,
                Err(_) => {
                    incomplete = true;
                    continue;
                }
            };
            let name = entry.file_name();
            if name == ".git" && dir != path {
                nested.push(dir.clone());
            }
            if name == ".claude" || name == ".codex" {
                configs.push(entry.path());
            }
            if !kind.is_dir() || kind.is_symlink() || IGNORED.iter().any(|ignore| name == *ignore) {
                continue;
            }
            if depth >= MAX_DEPTH {
                incomplete = true;
            } else {
                stack.push((entry.path(), depth + 1));
            }
        }
        if remaining == 0 {
            break;
        }
    }
    // Linked worktrees can register a root outside the selected directory's ancestors.
    for start in [path, root] {
        for ancestor in start.ancestors().take(128) {
            for name in [".claude", ".codex"] {
                let configuration = ancestor.join(name);
                match configuration.try_exists() {
                    Ok(true) => configs.push(configuration),
                    Ok(false) => {}
                    Err(_) => incomplete = true,
                }
            }
        }
    }
    nested.sort();
    nested.dedup();
    configs.sort();
    configs.dedup();
    if nested.len() > 1000 || configs.len() > 1000 {
        incomplete = true;
        nested.truncate(1000);
        configs.truncate(1000);
    }
    json!({"path": path.to_string_lossy(), "registrationRoot": root.to_string_lossy(), "vcs": vcs,
        "candidates": candidates, "nestedRepositories": nested.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>(),
        "configurationPaths": configs.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>(), "incomplete": incomplete, "warnings": []})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_only_scan_finds_game_roots_nested_repositories_and_configuration() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::create_dir_all(root.join("game/nested/.git")).unwrap();
        std::fs::create_dir_all(root.join(".claude")).unwrap();
        std::fs::write(root.join("game/project.godot"), "original").unwrap();
        let before = std::fs::read(root.join("game/project.godot")).unwrap();
        let found = scan(root, root, "git");
        assert_eq!(found["candidates"][1]["engine"], "godot");
        assert_eq!(found["nestedRepositories"].as_array().unwrap().len(), 1);
        assert!(found["configurationPaths"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p.as_str().unwrap().ends_with(".claude")));
        assert_eq!(
            std::fs::read(root.join("game/project.godot")).unwrap(),
            before
        );
        assert!(!root.join(".cadre-game.json").exists());
    }
    #[cfg(unix)]
    #[test]
    fn scan_does_not_descend_into_symlinked_directories() {
        let temp = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(other.path().join("hidden/.git")).unwrap();
        std::os::unix::fs::symlink(other.path(), temp.path().join("linked")).unwrap();
        let found = scan(temp.path(), temp.path(), "none");
        assert!(found["nestedRepositories"].as_array().unwrap().is_empty());
        assert_eq!(found["candidates"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn child_metadata_failure_reports_incomplete_and_keeps_other_candidates() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("unavailable")).unwrap();
        std::fs::create_dir(temp.path().join("game")).unwrap();
        std::fs::write(temp.path().join("game/project.godot"), "original").unwrap();
        let failed_once = std::cell::Cell::new(false);
        let found = scan_with_file_type(temp.path(), temp.path(), "none", |entry| {
            if entry.file_name() == "unavailable" && !failed_once.replace(true) {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "fixture",
                ))
            } else {
                entry.file_type()
            }
        });
        assert_eq!(found["incomplete"], true);
        assert_eq!(found["candidates"][1]["engine"], "godot");
    }
    #[test]
    fn deep_scan_explicitly_reports_incomplete() {
        let temp = tempfile::tempdir().unwrap();
        let mut path = temp.path().to_path_buf();
        for _ in 0..9 {
            path.push("child");
        }
        std::fs::create_dir_all(path).unwrap();
        assert_eq!(scan(temp.path(), temp.path(), "none")["incomplete"], true);
    }
}
