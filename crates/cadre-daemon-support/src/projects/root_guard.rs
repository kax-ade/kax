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
//! One residual the guard does not close, needing write access this user already has: a registered
//! root can later be replaced by a symlink (the authorizer resolves roots when it uses them).
//!
//! A **session's working directory** is a root too, and the same check applies to it (#893): the
//! daemon's `fs_write_root_refusal` calls [`over_broad_root`], and a session in such a folder runs
//! with no write root (DESIGN.md §10).
//!
//! Only *new* registrations are checked. A root already in the registry keeps working, because
//! refusing to load a user's existing project list on upgrade would be a worse surprise than the
//! one this closes.

use std::path::{Path, PathBuf};

/// Which way a folder is too broad to be a project. [`Self::describe`] is the phrase
/// [`over_broad_root`] has always returned; the variant is what a caller that has to say it in
/// another language, or decide by it (`project.vetFolders`, #1382), matches on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverBroad {
    /// `/`, a drive root, or a mounted volume's own root.
    FilesystemRoot,
    /// The home directory itself.
    Home,
    /// A folder the home directory is inside.
    ContainsHome,
    /// One of the top-level system directories, exactly.
    System,
}

impl OverBroad {
    /// The phrase `project.add`'s refusal completes "`<path>` is ..." with.
    #[must_use]
    pub fn describe(self) -> &'static str {
        match self {
            Self::FilesystemRoot => "the root of a file system",
            Self::Home => "your home directory",
            Self::ContainsHome => "a folder that contains your home directory",
            Self::System => "a system directory",
        }
    }
}

/// Why `root` is too broad to be a project, or `None` when it is an ordinary folder.
///
/// `home` is injected — the daemon passes the real one, tests a temporary directory — and an empty
/// `home` (no `HOME` in the environment) disables only the home checks.
#[must_use]
pub fn over_broad_root(root: &Path, home: &Path) -> Option<&'static str> {
    over_broad_kind(root, home).map(OverBroad::describe)
}

/// [`over_broad_root`], as the variant rather than the phrase.
#[must_use]
pub fn over_broad_kind(root: &Path, home: &Path) -> Option<OverBroad> {
    RootGuard::new(home).kind(root)
}

/// [`over_broad_kind`] with the folders it compares against resolved **once**, for a caller that
/// judges many roots in a row.
///
/// Every judgement resolves the home directory and each system directory, and resolving is a
/// `canonicalize` — a file-system call, and on Windows not a cheap one. The daemon judges every
/// session's working directory on each `fs.*` request, so with a thousand sessions the free
/// function spent ten thousand of them per `fs.stat` re-resolving the same few folders, on the
/// async workers every other reply waits for. The answer is the same as long as those folders stay
/// put for the length of the batch; a home or system directory replaced by a link after the guard
/// was built is not noticed until the next one. That is the same order of window the per-judgement
/// resolution had (a verdict is used after it is reached), and why a guard is meant to live for
/// one batch of judgements, not to be kept.
#[derive(Clone, Debug)]
pub struct RootGuard {
    /// `None` when there is no home to compare against, which disables only the home checks.
    home: Option<PathBuf>,
    system: Vec<PathBuf>,
}

impl RootGuard {
    #[must_use]
    pub fn new(home: &Path) -> Self {
        Self {
            home: (!home.as_os_str().is_empty()).then(|| resolve(home)),
            system: system_directories()
                .iter()
                .map(|dir| resolve(dir))
                .collect(),
        }
    }

    /// [`over_broad_kind`] against the folders this guard resolved.
    #[must_use]
    pub fn kind(&self, root: &Path) -> Option<OverBroad> {
        let root = resolve(root);
        if root.parent().is_none() {
            return Some(OverBroad::FilesystemRoot);
        }
        // A mounted volume's own root is a drive root in all but name.
        if cfg!(target_os = "macos") && root.parent() == Some(Path::new("/Volumes")) {
            return Some(OverBroad::FilesystemRoot);
        }
        if let Some(home) = &self.home {
            if root == *home {
                return Some(OverBroad::Home);
            }
            if home.starts_with(&root) {
                return Some(OverBroad::ContainsHome);
            }
        }
        if self.system.contains(&root) {
            return Some(OverBroad::System);
        }
        None
    }

    /// [`over_broad_root`] against the folders this guard resolved.
    #[must_use]
    pub fn refusal(&self, root: &Path) -> Option<&'static str> {
        self.kind(root).map(OverBroad::describe)
    }
}

/// `.` and `..` collapsed lexically first, then canonical when the result exists — so `/etc` and
/// `/private/etc` (macOS), a trailing separator, a symlink, or a `..` segment cannot dress a
/// refused folder up as another.
///
/// The lexical step is not redundant with `canonicalize`: that fails on a path that does not exist,
/// and `/nonexistent/..` would then be compared as spelled while the file-system authorizer, which
/// resolves grants lexically, would treat it as `/`.
pub fn resolve(path: &Path) -> PathBuf {
    let lexical = lexical(path);
    std::fs::canonicalize(&lexical).unwrap_or(lexical)
}

fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            // `pop` stops at the root or prefix: `/..` is `/`, as the OS has it.
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component);
                }
            }
            other => out.push(other),
        }
    }
    out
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
        // The leading separator is the point: on Windows, joining a rooted path without a prefix
        // keeps the drive prefix, so `C:` + `\Users` is `C:\Users`. The fix clippy suggests,
        // `join("Users")`, would build the drive-relative `C:Users` instead.
        #[allow(clippy::join_absolute_paths)]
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
            "/media",
            "/mnt",
            "/nix",
            "/opt",
            "/opt/homebrew",
            "/private",
            "/proc",
            "/root",
            "/run",
            "/sbin",
            "/snap",
            "/srv",
            "/sys",
            "/tmp",
            "/usr",
            "/usr/local",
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
    use super::{over_broad_root, resolve, system_directories, OverBroad, RootGuard};
    use crate::testing::TempDir;
    use std::path::{Path, PathBuf};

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

    /// `canonicalize` fails on a path that does not exist, so `..` has to be collapsed lexically
    /// first — the file-system authorizer would resolve `/nonexistent/..` to `/`.
    #[test]
    fn a_dot_dot_through_a_missing_folder_is_still_collapsed() {
        let base = TempDir::new("cadre-root-guard");
        let home = base.path().join("me");
        std::fs::create_dir_all(&home).unwrap();
        let root = if cfg!(windows) {
            "C:\\nope-cadre\\.."
        } else {
            "/nope-cadre/.."
        };
        assert_eq!(
            over_broad_root(Path::new(root), &home),
            Some("the root of a file system")
        );
        assert_eq!(
            over_broad_root(&home.join("nope").join(".."), &home),
            Some("your home directory")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_refused_folder_is_refused() {
        let base = TempDir::new("cadre-root-guard");
        let link = base.path().join("to-root");
        std::os::unix::fs::symlink("/", &link).unwrap();
        assert_eq!(
            over_broad_root(&link, Path::new("/nonexistent-home")),
            Some("the root of a file system")
        );
        // `/tmp` is itself a symlink on macOS (to `/private/tmp`); either way it is refused.
        assert_eq!(
            over_broad_root(Path::new("/tmp"), Path::new("/nonexistent-home")),
            Some("a system directory")
        );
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

    /// `over_broad_kind` exactly as it was before [`RootGuard`] existed, resolving the home and
    /// system directories per judgement. Kept verbatim as the reference the guard is held to:
    /// comparing the guard with today's `over_broad_kind` would compare it with itself.
    fn reference_kind(root: &Path, home: &Path) -> Option<OverBroad> {
        let root = resolve(root);
        if root.parent().is_none() {
            return Some(OverBroad::FilesystemRoot);
        }
        if cfg!(target_os = "macos") && root.parent() == Some(Path::new("/Volumes")) {
            return Some(OverBroad::FilesystemRoot);
        }
        if !home.as_os_str().is_empty() {
            let home = resolve(home);
            if root == home {
                return Some(OverBroad::Home);
            }
            if home.starts_with(&root) {
                return Some(OverBroad::ContainsHome);
            }
        }
        if system_directories().iter().any(|dir| resolve(dir) == root) {
            return Some(OverBroad::System);
        }
        None
    }

    /// One guard judging many roots in a row answers what the per-judgement original answered for
    /// each - the daemon reuses one across every session's cwd on each `fs.*` request.
    #[test]
    fn a_reused_guard_answers_as_the_original_did() {
        let base = TempDir::new("cadre-root-guard");
        let home = base.path().join("users").join("me");
        let project = home.join("code").join("app");
        std::fs::create_dir_all(&project).unwrap();
        let drive = PathBuf::from(if cfg!(windows) { "C:\\" } else { "/" });
        // A system directory as this machine has it, not as it usually is.
        let system = system_directories()
            .into_iter()
            .next()
            .expect("a system directory");
        let roots = [
            project.clone(),
            home.clone(),
            home.join("sub").join(".."),
            home.join("missing").join(".."),
            base.path().join("users"),
            base.path().to_path_buf(),
            drive.clone(),
            system.clone(),
            system.join("inside"),
            project.clone(),
        ];
        for home in [home.as_path(), Path::new("")] {
            let guard = RootGuard::new(home);
            for root in &roots {
                assert_eq!(
                    guard.kind(root),
                    reference_kind(root, home),
                    "{} with home {:?}",
                    root.display(),
                    home
                );
            }
        }
        let guard = RootGuard::new(&home);
        assert_eq!(guard.kind(&home), Some(OverBroad::Home));
        assert_eq!(guard.kind(&system), Some(OverBroad::System));
        assert_eq!(guard.kind(&project), None);
        assert_eq!(RootGuard::new(Path::new("")).kind(&home), None);
    }
}
