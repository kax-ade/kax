//! `harden_state_dir` — make `~/.cadre` owner-only on every daemon start, not only at creation (#755).
//!
//! Three things were each true only *sometimes* before this ran:
//!
//! - **Windows had no ACL at all.** [`crate::paths::ensure_state_dir`] set `0o700` under
//!   `#[cfg(unix)]` and nothing on Windows, so the directory inherited whatever `%USERPROFILE%`
//!   carried. Here it gets an explicit, *protected* DACL — the current user and `SYSTEM`, full
//!   control, inherited by everything below — so the Unix claim is true on both platforms.
//! - **Unix modes were applied at creation only.** A file written by an older build, by SQLite
//!   (`cadre.db` is created `0o644`), by a plain `fs::write`, or restored from a backup kept its
//!   mode forever. Here every entry has its group and other bits stripped on each start. The
//!   *owner* bits are kept, not forced to `0o600`: the downloaded `node` runtime lives here and
//!   its executables must stay executable.
//! - **Crashed writers left `*.tmp` debris.** `fence.json.<pid>.tmp` and the
//!   `<name>.json.<pid>.<seq>.tmp` scratch files are named after the process that wrote them, so
//!   one whose process is gone can never be renamed into place by anyone and is swept here.
//!
//! **Advisory, never fatal.** Every failure is collected into the report and logged; none stops
//! the daemon. A daemon that refused to start over a permission it could not tighten would be a
//! daemon nobody could log into to fix it — the same rule `paths.rs` applies to every reader.
//!
//! **What is not walked.** `worktrees/` holds users' git checkouts, which are theirs, can be
//! enormous, and are not CADRE's state; and symbolic links are never followed or changed, so a
//! link planted in the state dir cannot turn this into a `chmod` of something outside it.

use std::path::{Path, PathBuf};

/// The top-level entries the walk leaves alone. See the module docs.
const SKIPPED_TOP_LEVEL: &[&str] = &["worktrees"];

/// How many individual paths are logged before the rest are summarised as a count. A first run
/// on an old install can tighten thousands of transcript files, and a log line each is noise.
const LOGGED_PATHS: usize = 20;

/// What one [`harden_state_dir`] run changed.
#[derive(Debug, Default)]
pub struct HardenReport {
    /// Entries whose Unix mode was tightened: `(path, old mode, new mode)`, permission bits only.
    pub tightened: Vec<(PathBuf, u32, u32)>,
    /// Whether the owner-only ACL had to be (re)applied to the state dir. Always `false` on Unix.
    pub acl_applied: bool,
    /// Stale temp files removed.
    pub swept: Vec<PathBuf>,
    /// Everything that could not be done, as a sentence each.
    pub errors: Vec<String>,
}

impl HardenReport {
    /// Whether this run changed anything at all.
    #[must_use]
    pub fn changed_anything(&self) -> bool {
        self.acl_applied || !self.tightened.is_empty() || !self.swept.is_empty()
    }
}

/// Harden `dir` against the real process table, and log what changed.
///
/// Call once per daemon start, after [`crate::paths::ensure_state_dir`].
pub fn harden_state_dir(dir: &Path) -> HardenReport {
    use cadre_daemon_support::liveness::ProcessProbe as _;
    let probe = cadre_daemon_support::liveness::DefaultProcessProbe::new();
    let report = harden_state_dir_with(dir, &|pid| probe.is_alive(pid));
    log_report(dir, &report);
    report
}

/// [`harden_state_dir`] with the liveness question injected, and without logging.
pub fn harden_state_dir_with(dir: &Path, is_alive: &dyn Fn(i64) -> bool) -> HardenReport {
    let mut report = HardenReport::default();
    platform::apply_acl(dir, &mut report);
    platform::tighten(dir, &mut report);
    walk(dir, true, is_alive, &mut report);
    report
}

fn walk(dir: &Path, top_level: bool, is_alive: &dyn Fn(i64) -> bool, report: &mut HardenReport) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => {
            report
                .errors
                .push(format!("{} could not be listed: {err}", dir.display()));
            return;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if top_level && SKIPPED_TOP_LEVEL.iter().any(|skip| name == *skip) {
            continue;
        }
        // `file_type` does not follow links: a symlink reads as a symlink, and is left alone.
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_file() {
            if let Some(pid) = name.to_str().and_then(stale_temp_pid) {
                if pid != i64::from(std::process::id()) && !is_alive(pid) {
                    match std::fs::remove_file(&path) {
                        Ok(()) => report.swept.push(path),
                        Err(err) => report
                            .errors
                            .push(format!("{} could not be removed: {err}", path.display())),
                    }
                    continue;
                }
            }
            platform::tighten(&path, report);
        } else if kind.is_dir() {
            platform::tighten(&path, report);
            walk(&path, false, is_alive, report);
        }
    }
}

/// The writer's pid, when `name` is one of the two temp-file shapes this daemon writes.
///
/// - `fence.json.<pid>.tmp` — `cadre_archive::fence::write_epoch`.
/// - `<stem>.json.<pid>.<seq>.tmp` — `paths::scratch_path`.
///
/// Anything else ending `.tmp` is not ours to delete and reads as `None`. The segment before the
/// number(s) must be `json`, which is what keeps a user's `backup.2024.tmp` out of this.
fn stale_temp_pid(name: &str) -> Option<i64> {
    let stem = name.strip_suffix(".tmp")?;
    let mut parts = stem.rsplit('.');
    let last = parts.next()?;
    let before = parts.next()?;
    let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !numeric(last) {
        return None;
    }
    let (pid, tag) = if numeric(before) {
        (before, parts.next()?)
    } else {
        (last, before)
    };
    if tag != "json" {
        return None;
    }
    // Something must precede `.json`: a file called `json.123.tmp` is not one this daemon wrote.
    parts.next()?;
    pid.parse().ok().filter(|pid| *pid > 0)
}

fn log_report(dir: &Path, report: &HardenReport) {
    if report.acl_applied {
        eprintln!(
            "[cadred] applied an owner-only access-control list to {}",
            dir.display()
        );
    }
    for (path, old, new) in report.tightened.iter().take(LOGGED_PATHS) {
        eprintln!(
            "[cadred] tightened {} from {old:o} to {new:o}",
            path.display()
        );
    }
    if report.tightened.len() > LOGGED_PATHS {
        eprintln!(
            "[cadred] ...and tightened {} more entries under {}",
            report.tightened.len() - LOGGED_PATHS,
            dir.display()
        );
    }
    for path in &report.swept {
        eprintln!(
            "[cadred] removed a temp file left by an exited process: {}",
            path.display()
        );
    }
    for error in &report.errors {
        eprintln!("[cadred] state dir hardening: {error}");
    }
}

#[cfg(unix)]
mod platform {
    use std::os::unix::fs::PermissionsExt as _;
    use std::path::Path;

    use super::HardenReport;

    pub(super) fn apply_acl(_dir: &Path, _report: &mut HardenReport) {}

    /// Strip group and other bits; a directory also gets `u+rwx`, which it needs to be usable.
    pub(super) fn tighten(path: &Path, report: &mut HardenReport) {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(err) => {
                report
                    .errors
                    .push(format!("{} could not be read: {err}", path.display()));
                return;
            }
        };
        if meta.file_type().is_symlink() {
            return;
        }
        let old = meta.permissions().mode() & 0o7777;
        let mut new = old & !0o077;
        if meta.is_dir() {
            new |= 0o700;
        }
        if new == old {
            return;
        }
        match std::fs::set_permissions(path, std::fs::Permissions::from_mode(new)) {
            Ok(()) => report.tightened.push((path.to_path_buf(), old, new)),
            Err(err) => report.errors.push(format!(
                "{} could not be tightened from {old:o}: {err}",
                path.display()
            )),
        }
    }
}

#[cfg(windows)]
mod platform {
    //! The owner-only DACL, through [`cadre_daemon_support::owner_only`]: this crate is
    //! `#![forbid(unsafe_code)]`, and that crate already holds the workspace's Win32 calls.

    use std::path::Path;

    use super::HardenReport;

    /// Nothing to do per entry: the ACL on the root is inherited.
    pub(super) fn tighten(_path: &Path, _report: &mut HardenReport) {}

    pub(super) fn apply_acl(dir: &Path, report: &mut HardenReport) {
        match cadre_daemon_support::owner_only::apply_owner_only_acl(dir) {
            Ok(applied) => report.acl_applied = applied,
            Err(err) => report.errors.push(format!(
                "the owner-only access-control list could not be applied to {}: {err}",
                dir.display()
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_two_temp_shapes_this_daemon_writes_are_recognised() {
        assert_eq!(stale_temp_pid("fence.json.26048.tmp"), Some(26048));
        assert_eq!(stale_temp_pid("config.json.1234.7.tmp"), Some(1234));
        assert_eq!(stale_temp_pid("plugins.json.99.0.tmp"), Some(99));
    }

    #[test]
    fn a_tmp_file_that_is_not_ours_is_left_alone() {
        for name in [
            "backup.2024.tmp",
            "fence.json.tmp",
            "json.123.tmp",
            "fence.json.abc.tmp",
            "fence.json.0.tmp",
            "fence.json.123",
            "notes.tmp",
        ] {
            assert_eq!(stale_temp_pid(name), None, "{name}");
        }
    }

    /// Acceptance: "No `*.tmp` survives a daemon restart" — for a writer that is gone. One whose
    /// writer is still running is mid-write, and deleting it would fail that write's rename.
    #[test]
    fn a_temp_file_from_an_exited_process_is_swept_and_a_live_ones_is_kept() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("fence.json.111.tmp"), "{}").expect("write");
        std::fs::create_dir(dir.path().join("accounts")).expect("accounts");
        std::fs::write(dir.path().join("accounts/a.json.111.3.tmp"), "{}").expect("write");
        std::fs::write(dir.path().join("fence.json.222.tmp"), "{}").expect("write");
        std::fs::write(dir.path().join("notes.tmp"), "mine").expect("write");

        let report = harden_state_dir_with(dir.path(), &|pid| pid == 222);

        assert!(!dir.path().join("fence.json.111.tmp").exists());
        assert!(!dir.path().join("accounts/a.json.111.3.tmp").exists());
        assert!(dir.path().join("fence.json.222.tmp").exists(), "a live writer's file");
        assert!(dir.path().join("notes.tmp").exists(), "not a shape this daemon writes");
        assert_eq!(report.swept.len(), 2, "{report:?}");
    }

    #[test]
    fn worktrees_and_symlinks_are_not_touched() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("worktrees/p")).expect("worktrees");
        std::fs::write(dir.path().join("worktrees/p/fence.json.111.tmp"), "{}").expect("write");
        harden_state_dir_with(dir.path(), &|_| false);
        assert!(dir.path().join("worktrees/p/fence.json.111.tmp").exists());
    }

    #[cfg(unix)]
    mod unix {
        use std::os::unix::fs::PermissionsExt as _;

        use super::super::*;

        fn mode(path: &Path) -> u32 {
            std::fs::symlink_metadata(path)
                .expect("stat")
                .permissions()
                .mode()
                & 0o7777
        }

        fn set(path: &Path, mode: u32) {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("chmod");
        }

        /// Acceptance: "A file pre-created at `0644` is `0600` after one daemon start."
        #[test]
        fn existing_entries_lose_their_group_and_other_bits() {
            let dir = tempfile::tempdir().expect("tempdir");
            let root = dir.path().join("state");
            std::fs::create_dir(&root).expect("root");
            set(&root, 0o755);
            let db = root.join("cadre.db");
            std::fs::write(&db, "").expect("db");
            set(&db, 0o644);
            let accounts = root.join("accounts.bak-20260924");
            std::fs::create_dir(&accounts).expect("bak");
            set(&accounts, 0o755);
            let usk = accounts.join("a.json");
            std::fs::write(&usk, "{}").expect("usk");
            set(&usk, 0o664);
            let node = root.join("node");
            std::fs::create_dir(&node).expect("node");
            let exe = node.join("node");
            std::fs::write(&exe, "").expect("exe");
            set(&exe, 0o755);

            let report = harden_state_dir_with(&root, &|_| true);

            assert_eq!(mode(&root), 0o700);
            assert_eq!(mode(&db), 0o600);
            assert_eq!(mode(&accounts), 0o700);
            assert_eq!(mode(&usk), 0o600);
            assert_eq!(mode(&exe), 0o700, "the owner's execute bit is kept");
            assert!(report.errors.is_empty(), "{:?}", report.errors);
            assert_eq!(report.tightened.len(), 6, "{:?}", report.tightened);

            let again = harden_state_dir_with(&root, &|_| true);
            assert!(!again.changed_anything(), "a second start changes nothing: {again:?}");
        }

        #[test]
        fn a_symlink_out_of_the_state_dir_is_not_followed() {
            let dir = tempfile::tempdir().expect("tempdir");
            let outside = dir.path().join("outside.txt");
            std::fs::write(&outside, "").expect("outside");
            set(&outside, 0o644);
            let root = dir.path().join("state");
            std::fs::create_dir(&root).expect("root");
            std::os::unix::fs::symlink(&outside, root.join("link")).expect("symlink");

            harden_state_dir_with(&root, &|_| true);

            assert_eq!(mode(&outside), 0o644);
        }

        #[test]
        fn worktrees_keep_their_modes() {
            let dir = tempfile::tempdir().expect("tempdir");
            let file = dir.path().join("worktrees/p/script.sh");
            std::fs::create_dir_all(file.parent().unwrap()).expect("mkdir");
            std::fs::write(&file, "").expect("write");
            set(&file, 0o755);
            harden_state_dir_with(dir.path(), &|_| true);
            assert_eq!(mode(&file), 0o755);
        }
    }
}
