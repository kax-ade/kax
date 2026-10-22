//! `project.vetFolders`: which of the folders local sessions ran in are worth offering as a project
//! (#1382).
//!
//! The import page lists every folder a Claude or Codex session ran in, and on a real machine that
//! includes the home directory, `C:\Windows\System32`, the temp directory, CADRE's own install folder,
//! Codex's dated scratch folders and folders deleted since. The client can tell none of those apart:
//! it knows neither this machine's home nor its temp directory, and cannot see whether a path still
//! exists. So it asks here, before it ticks anything.
//!
//! Two kinds of answer, and the difference matters:
//!
//! - a **refusal** is a folder `project.add` would refuse ([`over_broad_kind`], #878). The page leaves
//!   it out of the list and says why, rather than offering a tick that can only fail;
//! - a **caution** is a folder that *could* be a project but almost certainly is not meant to be one.
//!   The page lists it unticked, and auto register skips it.
//!
//! Read-only, and nothing here is a security boundary: the refusal that counts is `project.add`'s own.
//! Over a relay it is still owner-only (`crate::models::RelayModelsHost`), because "does this path
//! exist" is a question about the machine's disk that a share should not answer for arbitrary paths.

use std::path::{Component, Path, PathBuf};

use cadre_daemon_support::projects::root_guard::{over_broad_kind, resolve, OverBroad};
use cadre_protocol::generated::{
    DaemonEvent, FolderCaution, FolderRefusal, FolderVerdict, ProjectVetFoldersCmd,
    ProjectVetFoldersResult,
};

/// `ProjectVetFoldersCmd.paths`' `.max(500)`.
const MAX_PATHS: usize = 500;

/// What the verdicts are measured against: this machine's home, temp, install and system folders.
///
/// Injected rather than read inside [`vet`], so a test can point every one of them at a temporary
/// directory.
#[derive(Clone, Debug, Default)]
pub struct VetContext {
    pub home: PathBuf,
    pub temp: Vec<PathBuf>,
    pub install: Vec<PathBuf>,
    pub system: Vec<PathBuf>,
}

impl VetContext {
    /// This process's machine.
    #[must_use]
    pub fn current() -> Self {
        let home = cadre_daemon_support::home::home_dir();
        let holds_home = |dir: &PathBuf| {
            !home.as_os_str().is_empty() && resolve(&home).starts_with(resolve(dir))
        };
        let install = install_dirs()
            .into_iter()
            // An install folder that is itself too broad, or holds the home directory, would mark
            // every project on the machine as "CADRE's own": a binary run from `~` or `/usr/bin` is
            // not an install folder in any sense that helps here.
            .filter(|dir| over_broad_kind(dir, &home).is_none() && !holds_home(dir))
            // A portable binary run from `~/Downloads` or `~/bin`: its folder is the person's own,
            // and calling it CADRE's would untick every project kept beside it.
            .filter(|dir| {
                home.as_os_str().is_empty() || dir.parent().map(resolve) != Some(resolve(&home))
            })
            .collect();
        // The same for a temp directory that holds the home directory -- a throwaway account, or a
        // test daemon -- which would otherwise call every project of that user temporary.
        let temp = temp_dirs()
            .into_iter()
            .filter(|dir| !holds_home(dir))
            .collect();
        Self {
            temp,
            install,
            // Filtered like the two above: a service account whose home is `/var/lib/<svc>`, or a
            // Windows daemon running as LocalSystem, would otherwise call every project a system one.
            system: system_trees(&home)
                .into_iter()
                .filter(|dir| !holds_home(dir))
                .collect(),
            home,
        }
    }
}

/// One folder's verdict. Refusal first (it is the one that cannot be overridden), then the cautions
/// in the order that names the folder most precisely: a deleted folder is "missing" whatever it was.
#[must_use]
pub fn vet(path: &str, ctx: &VetContext) -> FolderVerdict {
    let verdict = |refusal: Option<FolderRefusal>, caution: Option<FolderCaution>| FolderVerdict {
        path: path.to_string(),
        refusal,
        caution,
    };
    let as_asked = Path::new(path);
    if let Some(kind) = over_broad_kind(as_asked, &ctx.home) {
        return verdict(Some(refusal(kind)), None);
    }
    if !is_dir(as_asked) {
        return verdict(None, Some(FolderCaution::Missing));
    }
    let resolved = comparable(&resolve(as_asked));
    let inside = |dirs: &[PathBuf]| {
        dirs.iter()
            .any(|dir| resolved.starts_with(comparable(&resolve(dir))))
    };
    let caution = if inside(&ctx.temp) {
        Some(FolderCaution::Temp)
    } else if inside(&ctx.install) {
        Some(FolderCaution::Install)
    } else if inside(&ctx.system) {
        Some(FolderCaution::System)
    } else if is_scratch(&resolved) {
        Some(FolderCaution::Scratch)
    } else {
        None
    };
    verdict(None, caution)
}

/// The answer to one `project.vetFolders`, measured against [`VetContext::current`].
#[must_use]
pub fn answer(cmd: &ProjectVetFoldersCmd) -> DaemonEvent {
    answer_with(cmd, &VetContext::current())
}

/// [`answer`], against an injected context.
#[must_use]
pub fn answer_with(cmd: &ProjectVetFoldersCmd, ctx: &VetContext) -> DaemonEvent {
    DaemonEvent::ProjectVetFoldersResult(ProjectVetFoldersResult {
        r#type: ProjectVetFoldersResult::TYPE.to_string(),
        request_id: cmd.request_id.clone(),
        machine_id: cmd.machine_id.clone(),
        // The protocol's own ceiling, enforced here too: a peer that skips the schema check must not
        // be able to make one request stat the whole disk.
        folders: cmd
            .paths
            .iter()
            .take(MAX_PATHS)
            .map(|path| vet(path, ctx))
            .collect(),
    })
}

/// One spelling for a path that `canonicalize` reached and one it could not.
///
/// On Windows a canonical path carries the verbatim prefix (`\\?\C:\...`, `\\?\UNC\...`), while a
/// folder this user cannot read keeps its plain `C:\...` spelling, so `starts_with` would miss a system
/// or temp folder whose root canonicalized and whose child did not. The prefix is stripped, and the
/// comparison is case-insensitive there, as the file system is.
fn comparable(path: &Path) -> PathBuf {
    if !cfg!(windows) {
        return path.to_path_buf();
    }
    let text = path.to_string_lossy();
    let plain = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text.into_owned()
    };
    PathBuf::from(plain.to_lowercase())
}

fn refusal(kind: OverBroad) -> FolderRefusal {
    match kind {
        OverBroad::FilesystemRoot => FolderRefusal::FilesystemRoot,
        OverBroad::Home => FolderRefusal::Home,
        OverBroad::ContainsHome => FolderRefusal::ContainsHome,
        OverBroad::System => FolderRefusal::System,
    }
}

/// A folder that is not there, or is not a folder. An unreadable one (permission denied) is *not*
/// missing: it exists, and saying otherwise would untick a real project.
fn is_dir(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_dir(),
        Err(err) => !matches!(
            err.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
        ),
    }
}

/// A folder an agent app made for a chat that had no project: Codex's projectless threads run in
/// `<Documents>/Codex/<YYYY-MM-DD>/<slug>`. Matched by shape — a `Codex` folder holding a dated one —
/// because the root is configurable and the date is the part that does not move.
fn is_scratch(path: &Path) -> bool {
    let names: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    names
        .windows(2)
        .any(|pair| pair[0].eq_ignore_ascii_case("codex") && is_date(&pair[1]))
}

fn is_date(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

/// This machine's temporary directories: the one the OS hands this process, and the fixed ones.
fn temp_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![std::env::temp_dir()];
    if cfg!(windows) {
        for key in ["TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(key).filter(|value| !value.is_empty()) {
                dirs.push(PathBuf::from(value));
            }
        }
        if let Some(root) = std::env::var_os("SystemRoot").filter(|value| !value.is_empty()) {
            dirs.push(PathBuf::from(root).join("Temp"));
        }
    } else {
        dirs.extend(["/tmp", "/var/tmp"].map(PathBuf::from));
        if cfg!(target_os = "macos") {
            // `temp_dir()` is one user's `/var/folders/xx/yyyy/T`; its siblings (`C`, `0`) are the
            // same throwaway tree, and so is every other user's.
            dirs.push(PathBuf::from("/private/var/folders"));
        }
    }
    dirs
}

/// Where CADRE itself is installed: the folder holding this binary, or on macOS the `.app` bundle
/// that folder is inside.
fn install_dirs() -> Vec<PathBuf> {
    let Ok(exe) = std::env::current_exe() else {
        return Vec::new();
    };
    let exe = resolve(&exe);
    if cfg!(target_os = "macos") {
        let mut bundle = PathBuf::new();
        for component in exe.components() {
            bundle.push(component);
            if bundle
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            {
                return vec![bundle];
            }
        }
    }
    exe.parent().map(Path::to_path_buf).into_iter().collect()
}

/// Folders whose *insides* are the operating system's or other programs': a session that ran in
/// `C:\Windows\System32` or `/usr/lib` was not working on a project.
///
/// Wider than `root_guard`'s list on purpose, and only advisory: that list *refuses* the top-level
/// folders exactly, and a project inside one (`/opt/src/app`) is fine. This one merely unticks.
fn system_trees(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if cfg!(windows) {
        for key in [
            "SystemRoot",
            "windir",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "ProgramData",
        ] {
            if let Some(value) = std::env::var_os(key).filter(|value| !value.is_empty()) {
                dirs.push(PathBuf::from(value));
            }
        }
        if !home.as_os_str().is_empty() {
            dirs.push(home.join("AppData"));
        }
    } else {
        dirs.extend(
            [
                "/bin",
                "/boot",
                "/dev",
                "/etc",
                "/lib",
                "/lib64",
                "/nix",
                "/proc",
                "/sbin",
                "/snap",
                "/sys",
                "/usr",
                "/System",
                "/Library",
                "/Applications",
            ]
            .map(PathBuf::from),
        );
        // The system's data and logs under `/var` (`/private/var` on macOS, which `/var` resolves
        // to). Not the whole of `/var`: the per-user temp tree lives there and is already `temp`.
        dirs.extend(
            [
                "/var/db",
                "/var/log",
                "/var/lib",
                "/private/var/db",
                "/private/var/log",
                "/private/etc",
            ]
            .map(PathBuf::from),
        );
        if cfg!(target_os = "macos") && !home.as_os_str().is_empty() {
            dirs.push(home.join("Library"));
        }
    }
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cadre-folder-vet-{name}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or_default()
            ));
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let dir = self.0.join(rel);
            std::fs::create_dir_all(&dir).expect("mkdir");
            dir
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A machine laid out inside one temporary directory, so no verdict depends on the real one.
    /// The real temp directory is deliberately *not* in `temp`: the fixture lives there.
    fn machine(tmp: &Tmp) -> VetContext {
        VetContext {
            home: tmp.dir("home"),
            temp: vec![tmp.dir("scratch-temp")],
            install: vec![tmp.dir("Programs/CADRE")],
            system: vec![tmp.dir("Windows")],
        }
    }

    fn verdict(path: &Path, ctx: &VetContext) -> (Option<FolderRefusal>, Option<FolderCaution>) {
        let verdict = vet(&path.to_string_lossy(), ctx);
        assert_eq!(verdict.path, path.to_string_lossy());
        (verdict.refusal, verdict.caution)
    }

    #[test]
    fn an_ordinary_project_is_offered_as_it_is() {
        let tmp = Tmp::new("ordinary");
        let ctx = machine(&tmp);
        assert_eq!(verdict(&tmp.dir("home/work/game"), &ctx), (None, None));
    }

    #[test]
    fn the_home_directory_and_above_are_refused() {
        let tmp = Tmp::new("home");
        let ctx = machine(&tmp);
        assert_eq!(verdict(&ctx.home, &ctx), (Some(FolderRefusal::Home), None));
        assert_eq!(
            verdict(&tmp.0, &ctx),
            (Some(FolderRefusal::ContainsHome), None)
        );
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        assert_eq!(
            verdict(Path::new(root), &ctx),
            (Some(FolderRefusal::FilesystemRoot), None)
        );
    }

    #[test]
    fn a_deleted_folder_is_missing() {
        let tmp = Tmp::new("missing");
        let ctx = machine(&tmp);
        assert_eq!(
            verdict(&tmp.0.join("home/deleted-long-ago"), &ctx),
            (None, Some(FolderCaution::Missing))
        );
        // A file where the folder was is no folder either.
        let file = tmp.dir("home").join("notes.txt");
        std::fs::write(&file, "x").expect("write");
        assert_eq!(verdict(&file, &ctx), (None, Some(FolderCaution::Missing)));
    }

    #[test]
    fn temp_install_and_system_folders_are_cautioned() {
        let tmp = Tmp::new("cautions");
        let ctx = machine(&tmp);
        assert_eq!(
            verdict(&tmp.dir("scratch-temp/abc123"), &ctx),
            (None, Some(FolderCaution::Temp))
        );
        assert_eq!(
            verdict(&tmp.dir("Programs/CADRE"), &ctx),
            (None, Some(FolderCaution::Install))
        );
        assert_eq!(
            verdict(&tmp.dir("Windows/System32"), &ctx),
            (None, Some(FolderCaution::System))
        );
    }

    #[test]
    fn macos_var_system_data_is_cautioned() {
        if !cfg!(target_os = "macos") {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let ctx = VetContext {
            home: temp.path().to_path_buf(),
            system: system_trees(temp.path()),
            ..VetContext::default()
        };
        assert_eq!(vet("/var/log", &ctx).caution, Some(FolderCaution::System));
        assert_eq!(
            vet("/private/var/db", &ctx).caution,
            Some(FolderCaution::System)
        );
    }

    #[test]
    fn a_codex_dated_folder_is_scratch() {
        let tmp = Tmp::new("scratch");
        let ctx = machine(&tmp);
        assert_eq!(
            verdict(
                &tmp.dir("home/Documents/Codex/2026-10-15/fix-the-tests"),
                &ctx
            ),
            (None, Some(FolderCaution::Scratch))
        );
        // A project merely *named* Codex is not, nor a dated folder elsewhere.
        assert_eq!(verdict(&tmp.dir("home/src/codex"), &ctx), (None, None));
        assert_eq!(
            verdict(&tmp.dir("home/logs/2026-10-15"), &ctx),
            (None, None)
        );
    }

    #[test]
    fn answers_one_verdict_per_path_in_order() {
        let tmp = Tmp::new("answer");
        let ctx = machine(&tmp);
        let game = tmp.dir("home/game");
        let cmd = ProjectVetFoldersCmd {
            r#type: ProjectVetFoldersCmd::TYPE.to_string(),
            machine_id: "m1".into(),
            request_id: "r1".into(),
            paths: vec![
                ctx.home.to_string_lossy().into_owned(),
                game.to_string_lossy().into_owned(),
            ],
        };
        let DaemonEvent::ProjectVetFoldersResult(result) = answer_with(&cmd, &ctx) else {
            panic!("not a vet result");
        };
        assert_eq!(result.request_id, "r1");
        assert_eq!(result.machine_id, "m1");
        let refusals: Vec<_> = result.folders.iter().map(|f| f.refusal.clone()).collect();
        assert_eq!(refusals, vec![Some(FolderRefusal::Home), None]);
    }

    #[test]
    fn the_real_machine_never_calls_its_install_folder_the_whole_home() {
        let ctx = VetContext::current();
        for dir in &ctx.install {
            assert!(
                over_broad_kind(dir, &ctx.home).is_none(),
                "{}",
                dir.display()
            );
        }
    }
}
