//! Folders that are refused as a project root (#878).
//!
//! A project root is a **write root**: `fs.writeFile` and `fs.mkdir` are allowed anywhere beneath
//! it. Registering `/`, the home directory, or a system directory therefore widens "may write inside
//! a project" into "may write almost anywhere", including the shell start-up files that turn a write
//! into code execution. No real project lives at one of those places, so `project.add` refuses them
//! with a message that says what to pick instead.
//!
//! **This is a guard against an over-broad root, not a security boundary.** A local connection is
//! the machine's owner and can open a shell or spawn an agent that writes wherever this user can;
//! DESIGN.md §10 says so. What the guard buys is that the file-system API's "inside a root"
//! invariant stays meaningful, for a mistaken click as much as for a confused client.
//!
//! Only *new* registrations are checked. A root already in the registry keeps working, because
//! refusing to load a user's existing project list on upgrade would be a worse surprise than the
//! one this closes.

use std::path::{Path, PathBuf};

/// Why `root` is too broad to be a project, or `None` when it is an ordinary folder.
///
/// `home` is injected — the daemon passes the real one, tests a temporary directory — and an empty
/// `home` (no `HOME` in the environment) disables only the home checks.
#[must_use]
pub fn over_broad_root(root: &Path, home: &Path) -> Option<&'static str> {
    let root = resolve(root);
    if root.parent().is_none() {
        return Some("the root of a file system");
    }
    if !home.as_os_str().is_empty() {
        let home = resolve(home);
        if root == home {
            return Some("your home directory");
        }
        if home.starts_with(&root) {
            return Some("a folder that contains your home directory");
        }
    }
    if system_directories().iter().any(|dir| resolve(dir) == root) {
        return Some("a system directory");
    }
    None
}

/// Canonical when the path exists, so `/etc` and `/private/etc` (macOS), a trailing separator, or a
/// `..` segment cannot dress a refused folder up as another; the path as given otherwise.
fn resolve(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Top-level system directories. Exact matches only: a project *inside* one (`/opt/src/app`) is
/// fine, and so is a temp directory under `/var`.
fn system_directories() -> Vec<PathBuf> {
    if cfg!(windows) {
        let mut dirs = Vec::new();
        for key in [
            "SystemRoot",
            "windir",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "ProgramData",
            "PUBLIC",
        ] {
            if let Some(value) = std::env::var_os(key).filter(|value| !value.is_empty()) {
                dirs.push(PathBuf::from(value));
            }
        }
        if let Some(drive) = std::env::var_os("SystemDrive").filter(|value| !value.is_empty()) {
            dirs.push(PathBuf::from(drive).join("\\Users"));
        }
        dirs
    } else {
        [
            "/bin",
            "/boot",
            "/dev",
            "/etc",
            "/home",
            "/lib",
            "/lib64",
            "/opt",
            "/private",
            "/proc",
            "/root",
            "/run",
            "/sbin",
            "/srv",
            "/sys",
            "/tmp",
            "/usr",
            "/var",
            "/Applications",
            "/Library",
            "/System",
            "/Users",
            "/Volumes",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::over_broad_root;
    use crate::testing::TempDir;
    use std::path::Path;

    #[test]
    fn refuses_the_file_system_root() {
        let home = TempDir::new("cadre-root-guard");
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        assert_eq!(
            over_broad_root(Path::new(root), home.path()),
            Some("the root of a file system")
        );
    }

    #[test]
    fn refuses_home_and_every_folder_above_it() {
        let base = TempDir::new("cadre-root-guard");
        let home = base.path().join("users").join("me");
        std::fs::create_dir_all(&home).unwrap();

        assert_eq!(over_broad_root(&home, &home), Some("your home directory"));
        // A `..` detour is the same folder.
        std::fs::create_dir_all(home.join("sub")).unwrap();
        assert_eq!(
            over_broad_root(&home.join("sub").join(".."), &home),
            Some("your home directory")
        );
        assert_eq!(
            over_broad_root(&base.path().join("users"), &home),
            Some("a folder that contains your home directory")
        );
        assert_eq!(
            over_broad_root(base.path(), &home),
            Some("a folder that contains your home directory")
        );
    }

    #[test]
    fn accepts_a_project_inside_home() {
        let home = TempDir::new("cadre-root-guard");
        let project = home.path().join("code").join("app");
        std::fs::create_dir_all(&project).unwrap();
        assert_eq!(over_broad_root(&project, home.path()), None);
    }

    #[test]
    fn a_missing_home_disables_only_the_home_checks() {
        let project = TempDir::new("cadre-root-guard");
        assert_eq!(over_broad_root(project.path(), Path::new("")), None);
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        assert!(over_broad_root(Path::new(root), Path::new("")).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_system_directories_but_not_folders_inside_them() {
        let home = TempDir::new("cadre-root-guard");
        assert_eq!(
            over_broad_root(Path::new("/etc"), home.path()),
            Some("a system directory")
        );
        assert_eq!(
            over_broad_root(Path::new("/usr/"), home.path()),
            Some("a system directory")
        );
        // A temp directory lives under `/var` or `/tmp` and must stay registrable.
        assert_eq!(
            over_broad_root(home.path(), Path::new("/nonexistent-home")),
            None
        );
    }
}
