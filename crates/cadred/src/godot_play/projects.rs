use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::process::Command;

use crate::asset_studio::{StudioError, StudioResult};

pub fn contained(root: &Path, relative: &str) -> StudioResult<PathBuf> {
    let relative = relative.strip_prefix("res://").unwrap_or(relative);
    if relative.is_empty()
        || relative.contains('\\')
        || relative.contains(':')
        || Path::new(relative).components().any(|p| {
            matches!(
                p,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(StudioError::new(
            "INVALID_PATH",
            "Choose a path inside this project.",
        ));
    }
    let root = root.canonicalize().map_err(io_error)?;
    let path = root.join(relative).canonicalize().map_err(io_error)?;
    if !path.starts_with(&root) {
        return Err(StudioError::new(
            "INVALID_PATH",
            "The path leaves the authorized project.",
        ));
    }
    Ok(path)
}

fn io_error(error: std::io::Error) -> StudioError {
    StudioError::recoverable("PROJECT_IO", error.to_string())
}

pub fn resolve_directory(root: &Path, path: &str) -> StudioResult<Value> {
    let root = root.canonicalize().map_err(io_error)?;
    let selected = Path::new(path);
    if !selected.is_absolute() {
        return Err(StudioError::new(
            "INVALID_PATH",
            "Select an absolute directory.",
        ));
    }
    let selected = selected.canonicalize().map_err(io_error)?;
    if !selected.starts_with(root) || !selected.is_dir() {
        return Err(StudioError::new(
            "INVALID_PATH",
            "Choose a directory inside the registered project.",
        ));
    }
    Ok(json!({"path":selected}))
}

fn read_project_config(project: &Path) -> StudioResult<String> {
    let config = contained(project, "project.godot")?;
    let metadata = std::fs::metadata(&config).map_err(io_error)?;
    if !metadata.is_file() || metadata.len() > 1024 * 1024 {
        return Err(StudioError::new(
            "INVALID_PROJECT",
            "project.godot must be a regular file smaller than 1 MiB.",
        ));
    }
    std::fs::read_to_string(config).map_err(io_error)
}

fn setting(source: &str, key: &str) -> Option<String> {
    source.lines().find_map(|line| {
        let (name, value) = line.trim().split_once('=')?;
        (name.trim() == key)
            .then(|| serde_json::from_str::<String>(value.trim()).ok())
            .flatten()
    })
}

pub fn list_projects(root: &Path) -> StudioResult<Value> {
    let root = root.canonicalize().map_err(io_error)?;
    let mut projects = Vec::new();
    let mut queue = vec![(root.clone(), 0)];
    let mut visited = 0;
    while let Some((dir, depth)) = queue.pop() {
        visited += 1;
        if visited > 5_000 {
            break;
        }
        let config = dir.join("project.godot");
        if config.is_file() {
            let source = read_project_config(&dir)?;
            let relative = dir.strip_prefix(&root).unwrap().to_string_lossy();
            let id = if relative.is_empty() { "." } else { &relative };
            projects.push(json!({"id":id,"relativePath":id,
                "name":setting(&source,"config/name").unwrap_or_else(|| dir.file_name().unwrap_or_default().to_string_lossy().into()),
                "mainScene":setting(&source,"run/main_scene")}));
            continue;
        }
        if depth < 3 {
            for entry in std::fs::read_dir(&dir).map_err(io_error)?.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with('.')
                    || matches!(name.as_ref(), "node_modules" | "target" | "vendor")
                {
                    continue;
                }
                // Do not traverse directory symlinks, including cycles within the workspace.
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    queue.push((entry.path(), depth + 1));
                }
            }
        }
    }
    projects.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(json!({"projects":projects}))
}

pub fn project(root: &Path, id: &str) -> StudioResult<PathBuf> {
    let path = contained(root, id)?;
    let config = contained(&path, "project.godot")?;
    if !config.is_file() {
        return Err(StudioError::new(
            "PROJECT_REQUIRED",
            "This directory has no project.godot.",
        ));
    }
    Ok(path)
}

pub fn list_scenes(root: &Path, project_id: &str) -> StudioResult<Value> {
    let project = project(root, project_id)?;
    let config = read_project_config(&project)?;
    let main = setting(&config, "run/main_scene");
    let mut scenes = Vec::new();
    let mut queue = vec![(project.clone(), 0)];
    let mut visited = 0;
    while let Some((dir, depth)) = queue.pop() {
        for entry in std::fs::read_dir(dir).map_err(io_error)?.flatten() {
            visited += 1;
            if visited > 50_000 || scenes.len() >= 5_000 {
                return Err(StudioError::new(
                    "PROJECT_TOO_LARGE",
                    "Scene discovery exceeded its file limit.",
                ));
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.')
                || matches!(name.as_str(), "node_modules" | "target" | "vendor")
            {
                continue;
            }
            let kind = entry.file_type().map_err(io_error)?;
            if kind.is_dir() && depth < 32 {
                queue.push((entry.path(), depth + 1));
            }
            if kind.is_file()
                && matches!(
                    entry.path().extension().and_then(|s| s.to_str()),
                    Some("tscn" | "scn")
                )
            {
                let relative = format!(
                    "res://{}",
                    entry
                        .path()
                        .strip_prefix(&project)
                        .unwrap()
                        .to_string_lossy()
                );
                scenes.push(
                    json!({"path":relative,"name":name,"isMain":main.as_deref()==Some(&relative)}),
                );
            }
        }
    }
    scenes.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(json!({"scenes":scenes}))
}

pub async fn engine(configured: Option<&str>) -> StudioResult<(PathBuf, String)> {
    let mut paths = Vec::new();
    if let Some(path) = configured.filter(|p| !p.trim().is_empty()) {
        paths.push(PathBuf::from(path));
    } else {
        if let Some(path) = std::env::var_os("GODOT_BIN") {
            paths.push(path.into());
        }
        for name in ["godot", "godot4"] {
            for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
                paths.push(dir.join(name));
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            paths.push(PathBuf::from(&home).join(".local/bin/godot"));
            paths.push(PathBuf::from(home).join("Applications/Godot.app"));
        }
        paths.push("/Applications/Godot.app".into());
    }
    for mut path in paths {
        if path.extension().is_some_and(|ext| ext == "app") {
            path = path.join("Contents/MacOS/Godot");
        }
        if !path.is_file() {
            continue;
        }
        // Import and play change cwd to the project. Resolve once so a relative
        // configured path or PATH entry cannot select a different executable there.
        let Ok(path) = path.canonicalize() else {
            continue;
        };
        let mut cmd = Command::new(&path);
        cmd.args(["--headless", "--version"]).kill_on_drop(true);
        if let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            if output.status.success() && supported_version(&version) {
                let mut help = Command::new(&path);
                help.args(["--headless", "--help"]).kill_on_drop(true);
                if let Ok(Ok(output)) =
                    tokio::time::timeout(Duration::from_secs(5), help.output()).await
                {
                    // Export templates also list editor-only options in their help.
                    // The 4.7 build legend explicitly identifies the current binary.
                    if output.status.success()
                        && String::from_utf8_lossy(&output.stdout).contains("(this build = editor)")
                    {
                        return Ok((path, version));
                    }
                }
            }
            if configured.is_some_and(|p| !p.trim().is_empty()) {
                return Err(StudioError::recoverable(
                    "GODOT_VERSION",
                    format!("Godot Play requires an official stable Godot 4.7 editor binary; found {version}."),
                ));
            }
        }
    }
    Err(StudioError::recoverable(
        "GODOT_MISSING",
        "Install a Godot 4.7 editor binary or set its path in Godot Play settings.",
    ))
}

fn supported_version(version: &str) -> bool {
    version.starts_with("4.7.") && version.contains(".stable.official.")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn resolves_selected_aliases_without_leaving_the_registered_root() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let nested = root.path().join("games/猫咪");
        std::fs::create_dir_all(&nested).unwrap();
        let alias = outside.path().join("alias");
        std::os::unix::fs::symlink(root.path(), &alias).unwrap();
        assert_eq!(
            resolve_directory(root.path(), alias.join("games/猫咪").to_str().unwrap()).unwrap()
                ["path"],
            nested.canonicalize().unwrap().to_str().unwrap()
        );
        assert!(resolve_directory(root.path(), outside.path().to_str().unwrap()).is_err());
        assert!(resolve_directory(root.path(), ".").is_err());
        std::fs::write(root.path().join("file"), "").unwrap();
        assert!(
            resolve_directory(root.path(), root.path().join("file").to_str().unwrap()).is_err()
        );
    }
    #[test]
    fn accepts_only_the_supported_official_stable_series() {
        assert!(supported_version("4.7.stable.official.5b4e0cb0f"));
        assert!(supported_version("4.7.1.stable.official.abcdefghi"));
        for version in [
            "4.6.stable.official.abc",
            "4.8.stable.official.abc",
            "4.7.dev.official.abc",
            "4.7.stable.custom_build.abc",
        ] {
            assert!(!supported_version(version), "{version}");
        }
    }
    #[test]
    fn discovers_projects_without_writing_metadata_and_lists_scenes() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("game")).unwrap();
        std::fs::write(
            root.path().join("game/project.godot"),
            "config/name=\"Test\"\nrun/main_scene=\"res://main.tscn\"",
        )
        .unwrap();
        std::fs::write(root.path().join("game/main.tscn"), "[gd_scene]").unwrap();
        assert_eq!(
            list_projects(root.path()).unwrap()["projects"][0]["id"],
            "game"
        );
        assert_eq!(
            list_scenes(root.path(), "game").unwrap()["scenes"][0]["isMain"],
            true
        );
        assert!(!root.path().join("game/.ui-studio").exists());
    }
    #[test]
    fn rejects_traversal_absolute_paths_and_symlink_escapes() {
        let root = tempfile::tempdir().unwrap();
        for path in ["../game", "/tmp", "C:\\game", "res://../game", ""] {
            assert!(contained(root.path(), path).is_err(), "{path}");
        }
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
            assert!(contained(root.path(), "escape").is_err());
        }
    }
}
