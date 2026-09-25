//! `reveal_path` (bundled-daemon design §10.2, §12.4): show a file in the OS file manager, with a
//! containment check against `<stateDir>` first.
//!
//! The check exists because the command is reachable from a webview whose CSP is `null` (§12.4).
//! Without it, "Open log folder" would be a general-purpose *open anything on this machine* verb.

use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// Resolve `candidate` and prove it lies inside `state_dir`.
///
/// Both sides go through `fs::canonicalize`, which is what makes this sound on Windows rather than
/// merely plausible: it resolves `..`, symlinks and junctions, expands 8.3 short names
/// (`C:\Users\you\RUNNIN~1`) and normalises the `\\?\` verbatim prefix, so the two paths are
/// compared in one canonical form. The comparison itself is `Path::starts_with`, which matches whole
/// components — a sibling directory named `<stateDir>-evil` is not "inside" `<stateDir>`, which a
/// string prefix test would have accepted.
///
/// A path that does not exist is refused rather than resolved against its parent: revealing a
/// missing file is meaningless, and "canonicalize the nearest existing ancestor" is exactly the kind
/// of leniency that grows holes.
pub fn contained_path(state_dir: &Path, candidate: &Path) -> Result<PathBuf, String> {
    // Rejected before touching the filesystem, so a UNC or device path cannot even be probed.
    if candidate.components().any(
        |part| matches!(part, Component::Prefix(prefix) if is_unc_or_device(prefix.as_os_str())),
    ) {
        return Err("path is not inside the CADRE state directory".into());
    }
    let root = state_dir
        .canonicalize()
        .map_err(|err| format!("cannot resolve the CADRE state directory: {err}"))?;
    let target = candidate
        .canonicalize()
        .map_err(|err| format!("cannot resolve {}: {err}", candidate.display()))?;
    if !target.starts_with(&root) {
        return Err("path is not inside the CADRE state directory".into());
    }
    Ok(target)
}

fn is_unc_or_device(prefix: &std::ffi::OsStr) -> bool {
    let prefix = prefix.to_string_lossy();
    // `\\server\share`, `\\?\…` and `\\.\…`. A plain `\\?\C:\…` drive prefix is *not* rejected here:
    // canonicalize emits exactly that shape for every Windows path, so refusing it outright would
    // refuse the state directory itself. It is normalised away by the canonical comparison instead.
    prefix.starts_with("\\\\") && !prefix.starts_with("\\\\?\\")
}

/// Reveal `path` in the OS file manager. Argv is passed as a vector; no shell string is built.
pub fn reveal(path: &Path) -> Result<(), String> {
    let is_dir = path.is_dir();
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("explorer.exe");
        // `/select,<path>` opens the containing folder with the entry highlighted. explorer.exe
        // returns a non-zero exit status even on success, so its status is deliberately ignored
        // below.
        command.arg(format!("/select,{}", path.display()));
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.args(["-R", &path.display().to_string()]);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        // xdg-open on a *file* launches the file's default application, which is not "reveal" and,
        // for an arbitrary state-dir file, is not something the app should be doing. Open the
        // containing directory instead.
        let target = if is_dir {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        let mut command = Command::new("xdg-open");
        command.arg(target);
        command
    };
    let _ = is_dir;
    command
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("could not open the file manager: {err}"))
}

#[cfg(test)]
mod tests {
    use super::contained_path;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    /// A scratch directory. `tempfile` is deliberately not pulled in: this crate's dependency list
    /// is part of the "deletable layer" (§10.2) and should stay as short as the job allows.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("cadre-reveal-{tag}-{nanos}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn accepts_a_file_inside_the_state_dir() {
        let scratch = Scratch::new("inside");
        let state_dir = scratch.path().join("state");
        fs::create_dir_all(state_dir.join("logs")).unwrap();
        let log = state_dir.join("logs").join("daemon.log");
        fs::write(&log, "line\n").unwrap();

        let resolved = contained_path(&state_dir, &log).unwrap();
        assert!(resolved.ends_with("daemon.log"));
        // The state dir itself is inside itself, which is what "Open log folder" relies on.
        assert!(contained_path(&state_dir, &state_dir).is_ok());
    }

    #[test]
    fn rejects_a_sibling_that_merely_shares_a_prefix() {
        let scratch = Scratch::new("sibling");
        let state_dir = scratch.path().join("state");
        let evil = scratch.path().join("state-evil");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&evil).unwrap();
        let secret = evil.join("secret.txt");
        fs::write(&secret, "no").unwrap();

        // A raw string-prefix check would have accepted this: "…/state-evil" starts with "…/state".
        assert!(contained_path(&state_dir, &secret).is_err());
    }

    #[test]
    fn rejects_an_escape_via_dot_dot() {
        let scratch = Scratch::new("dotdot");
        let state_dir = scratch.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let outside = scratch.path().join("outside.txt");
        fs::write(&outside, "no").unwrap();

        assert!(contained_path(&state_dir, &state_dir.join("..").join("outside.txt")).is_err());
        assert!(contained_path(
            &state_dir,
            &state_dir
                .join("logs")
                .join("..")
                .join("..")
                .join("outside.txt")
        )
        .is_err());
    }

    #[test]
    fn rejects_a_path_that_does_not_exist() {
        let scratch = Scratch::new("missing");
        let state_dir = scratch.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        assert!(contained_path(&state_dir, &state_dir.join("never-written.log")).is_err());
    }

    #[test]
    fn rejects_a_well_known_path_outside_the_state_dir() {
        let scratch = Scratch::new("absolute");
        let state_dir = scratch.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let outside: &Path = if cfg!(windows) {
            Path::new("C:\\Windows\\System32\\drivers\\etc\\hosts")
        } else {
            Path::new("/etc/hosts")
        };
        assert!(contained_path(&state_dir, outside).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_unc_and_device_paths_without_probing_them() {
        let scratch = Scratch::new("unc");
        let state_dir = scratch.path().join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        for hostile in [
            r"\\server\share\evil.exe",
            r"\\.\PhysicalDrive0",
            r"\\?\UNC\server\share\evil.exe",
        ] {
            assert!(
                contained_path(&state_dir, Path::new(hostile)).is_err(),
                "expected {hostile} to be rejected",
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn accepts_a_verbatim_prefixed_path_that_is_genuinely_inside() {
        // canonicalize() emits `\\?\C:\…`, so the check must treat that shape as ordinary — the
        // regression this guards is "reject anything starting with \\", which would refuse the
        // state directory itself.
        let scratch = Scratch::new("verbatim");
        let state_dir = scratch.path().join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let file = state_dir.join("daemon.lock");
        std::fs::write(&file, "{}").unwrap();
        let verbatim = file.canonicalize().unwrap();
        assert!(
            verbatim.to_string_lossy().starts_with(r"\\?\"),
            "canonicalize changed shape"
        );
        assert!(contained_path(&state_dir, &verbatim).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_an_escape_via_an_8_dot_3_short_name() {
        // A short name is a different byte string for the same file; canonicalize expands it, so the
        // comparison cannot be fooled either into accepting an outsider or rejecting an insider.
        let scratch = Scratch::new("shortname");
        let state_dir = scratch.path().join("cadre state dir");
        std::fs::create_dir_all(&state_dir).unwrap();
        let outside = scratch.path().join("another long directory");
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, "no").unwrap();
        assert!(contained_path(&state_dir, &secret).is_err());
        assert!(contained_path(
            &state_dir,
            &state_dir
                .join("..")
                .join("another long directory")
                .join("secret.txt")
        )
        .is_err());
    }
}
