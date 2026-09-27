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
//!   one whose process is gone can never be renamed into place by anyone and is swept here. The
//!   writers that name theirs `<name>.<uuid>.tmp` carry no pid, so for those age stands in for
//!   liveness: an hour-old one is swept.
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

    /// What to log, one line each: what changed, then what could not be done. Empty when there
    /// was nothing to do.
    #[must_use]
    pub fn log_lines(&self, dir: &Path) -> Vec<HardenLogLine> {
        let info = |message: String| HardenLogLine {
            warning: false,
            message,
        };
        let mut lines = Vec::new();
        if self.acl_applied {
            lines.push(info(format!(
                "applied an owner-only access-control list to {}",
                dir.display()
            )));
        }
        for (path, old, new) in self.tightened.iter().take(LOGGED_PATHS) {
            lines.push(info(format!(
                "tightened {} from {old:o} to {new:o}",
                path.display()
            )));
        }
        if self.tightened.len() > LOGGED_PATHS {
            lines.push(info(format!(
                "...and tightened {} more entries under {}",
                self.tightened.len() - LOGGED_PATHS,
                dir.display()
            )));
        }
        for path in &self.swept {
            lines.push(info(format!(
                "removed a temp file left by an exited process: {}",
                path.display()
            )));
        }
        for error in &self.errors {
            lines.push(HardenLogLine {
                warning: true,
                message: format!("state dir hardening: {error}"),
            });
        }
        lines
    }
}

/// One line of [`HardenReport::log_lines`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HardenLogLine {
    /// Something could not be done, as opposed to something that was.
    pub warning: bool,
    pub message: String,
}

/// Harden `dir` against the real process table.
///
/// Call once per daemon start, after [`crate::paths::ensure_state_dir`]. **Logging is the
/// caller's**, through [`HardenReport::log_lines`]: `eprintln!` here would reach nobody, because
/// a detached daemon's stderr is the null device and only `cadre up`'s log sink reaches
/// `logs/daemon.log`.
pub fn harden_state_dir(dir: &Path) -> HardenReport {
    use cadre_daemon_support::liveness::ProcessProbe as _;
    let probe = cadre_daemon_support::liveness::DefaultProcessProbe::new();
    harden_state_dir_with(dir, &|pid| probe.is_alive(pid))
}

/// [`harden_state_dir`] with the liveness question injected.
pub fn harden_state_dir_with(dir: &Path, is_alive: &dyn Fn(i64) -> bool) -> HardenReport {
    let mut report = HardenReport::default();
    // A config dir no login has created yet is not an error; there is simply nothing to protect.
    if std::fs::symlink_metadata(dir).is_err() {
        return report;
    }
    if let Some(reason) = refused(dir, &cadre_daemon_support::home::home_dir()) {
        report.errors.push(reason);
        return report;
    }
    platform::apply_acl(dir, &mut report);
    platform::tighten(dir, &mut report);
    walk(dir, true, is_alive, &mut report);
    report
}

/// A directory this must never walk, whatever `CADRE_CONFIG_DIR` or `--state-dir` says.
///
/// Both are free-form, and pointing one at the wrong folder is a typo away. The walk strips group
/// and other bits from everything below it and deletes files whose names look like CADRE's temp
/// files, so it must only ever run over a directory CADRE owns (#882). Refused:
///
/// - **a filesystem root, the home directory, or any folder containing it** (`/Users`, `/home`),
///   which is every checkout and document the user has;
/// - **a non-empty directory that carries no CADRE marker** — `CADRE_CONFIG_DIR=~/src` is not
///   CADRE's state however it was typed. A marker is the agent notice
///   [`crate::paths::ensure_state_dir`] writes (and that function only writes it into a directory
///   this same rule admits, so a foreign folder never acquires one by being started in), or an
///   account or machine binding that parses — a directory holding those is where CADRE's keys are,
///   which is what hardening exists to protect. The default `~/.cadre` is admitted unmarked,
///   because an install older than the notice has none.
///
/// Deliberately *not* a marker: `daemon.lock` and `cadre.db`. The daemon creates both in whatever
/// directory it was pointed at, so the second start in a mistyped folder would find them and walk
/// it.
pub(crate) fn refused(dir: &Path, home: &Path) -> Option<String> {
    let raw_home = home;
    let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if resolved.parent().is_none() || home.starts_with(&resolved) {
        return Some(format!(
            "refused to harden {}: it is a filesystem root, the home directory or a folder \
             containing it, not a CADRE state directory",
            dir.display()
        ));
    }
    // Raw as well as resolved: a `~/.cadre` that is a symlink to elsewhere resolves to its target.
    let is_default = resolved == home.join(".cadre") || dir == raw_home.join(".cadre");
    if !is_default
        && !is_empty_dir(&resolved)
        && !crate::paths::has_state_dir_marker(&resolved)
        && crate::paths::read_accounts(&resolved).is_empty()
        && crate::paths::read_bindings(&resolved).is_empty()
    {
        return Some(format!(
            "refused to harden {}: it already holds files and carries no CADRE state-directory \
             notice, so it is not treated as CADRE's to tighten or sweep. Point CADRE at an empty \
             or new directory instead",
            dir.display()
        ));
    }
    None
}

/// Nothing in it at all. A directory that cannot be listed is not empty, so it is not admitted on
/// this ground.
fn is_empty_dir(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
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
            let stale = name.to_str().is_some_and(|name| {
                if let Some(pid) = stale_temp_pid(name) {
                    pid != i64::from(std::process::id()) && !is_alive(pid)
                } else {
                    is_uuid_temp(name) && older_than(&entry, UUID_TEMP_MAX_AGE)
                }
            });
            if stale {
                match std::fs::remove_file(&path) {
                    Ok(()) => report.swept.push(path),
                    Err(err) => report
                        .errors
                        .push(format!("{} could not be removed: {err}", path.display())),
                }
                continue;
            }
            platform::tighten(&path, report);
        } else if kind.is_dir() {
            platform::tighten(&path, report);
            walk(&path, false, is_alive, report);
        }
    }
}

/// How old a UUID-named temp file must be before the sweep treats its writer as gone.
///
/// Those names carry no pid, so liveness cannot be asked; age is the only signal. Every writer of
/// one renames it into place within the same call that created it, so an hour is many orders of
/// magnitude beyond any real write and still short enough that a restart the next day cleans up.
const UUID_TEMP_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// `<anything>.<uuid>.tmp`, the shape of the writers that name temp files by a random UUID rather
/// than by pid: `cadre-cli`'s `.daemon.error.<uuid>.tmp`, and `gear_zero_sync::save`'s
/// `<stem>.<uuid>.tmp`. Hyphenated or simple, lower-case hex, as `uuid` renders them.
fn is_uuid_temp(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".tmp") else {
        return false;
    };
    let Some((before, id)) = stem.rsplit_once('.') else {
        return false;
    };
    if before.is_empty() {
        return false;
    }
    let hex = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    match id.len() {
        32 => hex(id),
        36 => {
            let groups: Vec<&str> = id.split('-').collect();
            groups.iter().map(|g| g.len()).eq([8, 4, 4, 4, 12]) && groups.iter().all(|g| hex(g))
        }
        _ => false,
    }
}

fn older_than(entry: &std::fs::DirEntry, age: std::time::Duration) -> bool {
    entry
        .metadata()
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|elapsed| elapsed > age)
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

    /// Mark `dir` as a CADRE state directory the way [`crate::paths::ensure_state_dir`] does, with
    /// an owner-only notice so it does not itself count as something the walk tightened.
    pub(super) fn mark(dir: &Path) {
        let notice = dir.join("CLAUDE.md");
        std::fs::write(&notice, format!("{}\n", crate::paths::AGENT_NOTICE_HEADER))
            .expect("notice");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&notice, std::fs::Permissions::from_mode(0o600))
                .expect("chmod");
        }
    }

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

    #[test]
    fn uuid_named_temp_files_are_recognised() {
        assert!(is_uuid_temp(
            ".daemon.error.0123456789abcdef0123456789abcdef.tmp"
        ));
        assert!(is_uuid_temp(
            "state.3f2b1c4d-0000-4a1b-8c2d-0123456789ab.tmp"
        ));
        for name in [
            "0123456789abcdef0123456789abcdef.tmp",
            "notes.tmp",
            "state.3f2b1c4d.tmp",
            "state.0123456789ABCDEF0123456789ABCDEF.tmp",
            "state.3f2b1c4d-0000-4a1b-8c2d-0123456789ab",
        ] {
            assert!(!is_uuid_temp(name), "{name}");
        }
    }

    /// A UUID-named temp file has no pid to ask about, so only age can retire it: a fresh one may be
    /// mid-write and is kept, an hour-old one is not.
    #[test]
    fn a_uuid_temp_file_is_swept_only_once_it_is_old() {
        let dir = tempfile::tempdir().expect("tempdir");
        mark(dir.path());
        let old = dir
            .path()
            .join(".daemon.error.0123456789abcdef0123456789abcdef.tmp");
        let fresh = dir
            .path()
            .join(".daemon.error.fedcba9876543210fedcba9876543210.tmp");
        std::fs::write(&old, "{}").expect("write");
        std::fs::write(&fresh, "{}").expect("write");
        let two_hours_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(7200);
        std::fs::File::options()
            .write(true)
            .open(&old)
            .and_then(|file| file.set_modified(two_hours_ago))
            .expect("backdate");

        harden_state_dir_with(dir.path(), &|_| true);

        assert!(!old.exists(), "an hour-old UUID temp file survived");
        assert!(
            fresh.exists(),
            "a fresh one may be mid-write and must be kept"
        );
    }

    #[test]
    fn a_missing_directory_is_nothing_to_do() {
        let dir = tempfile::tempdir().expect("tempdir");
        let report = harden_state_dir_with(&dir.path().join("never-created"), &|_| false);
        assert!(
            !report.changed_anything() && report.errors.is_empty(),
            "{report:?}"
        );
    }

    /// `CADRE_CONFIG_DIR=~` is a typo away, and must not strip group bits from a whole home.
    /// Asked of [`refused`] with a stand-in home, so that a regression here fails a test rather
    /// than chmodding the real home directory of whoever runs it.
    #[test]
    fn the_home_directory_and_a_root_are_refused() {
        let home = tempfile::tempdir().expect("tempdir");
        assert!(refused(home.path(), home.path()).is_some());
        assert!(refused(Path::new("/"), home.path()).is_some());
        let state = home.path().join(".cadre");
        std::fs::create_dir(&state).expect("state");
        assert!(refused(&state, home.path()).is_none());
    }

    /// `--state-dir /Users` walks every account's checkouts: any folder that *contains* home is
    /// refused, not only home itself (#882).
    #[test]
    fn a_folder_containing_the_home_directory_is_refused() {
        let base = tempfile::tempdir().expect("tempdir");
        let home = base.path().join("users/dee");
        std::fs::create_dir_all(&home).expect("home");
        // Marked, so only the ancestry can be what refuses them.
        mark(base.path());
        mark(&base.path().join("users"));
        assert!(refused(base.path(), &home).is_some());
        assert!(refused(&base.path().join("users"), &home).is_some());
    }

    /// `CADRE_CONFIG_DIR=~/src` is a folder of the user's own files: without CADRE's marker a
    /// non-empty folder is not walked, while an empty one, a marked one and the default
    /// `~/.cadre` are (#882).
    #[test]
    fn a_non_empty_folder_without_a_cadre_marker_is_refused() {
        let home = tempfile::tempdir().expect("tempdir");
        let src = home.path().join("src");
        std::fs::create_dir_all(src.join("app")).expect("src");
        std::fs::write(src.join("app/build.json.111.tmp"), "{}").expect("write");
        // What a daemon started there would already have created: not a marker.
        std::fs::write(src.join("daemon.lock"), "{}").expect("lock");
        std::fs::write(src.join("cadre.db"), "").expect("db");
        assert!(refused(&src, home.path()).is_some());

        let report = harden_state_dir_with(&src, &|_| false);
        assert!(
            src.join("app/build.json.111.tmp").exists(),
            "a refused folder was swept: {report:?}"
        );
        assert_eq!(report.errors.len(), 1, "{report:?}");

        let empty = home.path().join("fresh");
        std::fs::create_dir(&empty).expect("fresh");
        assert!(refused(&empty, home.path()).is_none());

        let legacy = home.path().join(".cadre");
        std::fs::create_dir(&legacy).expect("legacy");
        std::fs::write(legacy.join("cadre.db"), "").expect("db");
        assert!(
            refused(&legacy, home.path()).is_none(),
            "the default state dir predates the notice and is CADRE's by its name"
        );

        mark(&src);
        assert!(refused(&src, home.path()).is_none());

        // A config dir `cadre accounts upsert` populated before any daemon start holds keys, and
        // is admitted on them.
        let accounts_only = home.path().join("custom");
        let account = crate::paths::Account {
            account_id: crate::paths::account_id_for("https://relay.test", "dee"),
            relay_url: "https://relay.test".into(),
            user_id: "dee".into(),
            public_key: "pk".into(),
            secret_key: "sk".into(),
            ..Default::default()
        };
        crate::paths::append_account(&accounts_only, &account).expect("account");
        assert!(refused(&accounts_only, home.path()).is_none());
    }

    /// A `~/.cadre` that is a link to a folder elsewhere is still the default state dir.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_default_state_dir_is_admitted() {
        let home = tempfile::tempdir().expect("tempdir");
        let target = tempfile::tempdir().expect("tempdir");
        std::fs::write(target.path().join("cadre.db"), "").expect("db");
        std::os::unix::fs::symlink(target.path(), home.path().join(".cadre")).expect("symlink");
        assert!(refused(&home.path().join(".cadre"), home.path()).is_none());
    }

    /// A notice whose first line is not CADRE's, or one that is a link, is not a marker.
    #[test]
    fn only_cadre_s_own_notice_is_a_marker() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("README.md"), "# my project\n").expect("readme");
        assert!(!crate::paths::has_state_dir_marker(dir.path()));
        #[cfg(unix)]
        {
            let elsewhere = tempfile::tempdir().expect("tempdir");
            mark(elsewhere.path());
            std::os::unix::fs::symlink(
                elsewhere.path().join("CLAUDE.md"),
                dir.path().join("CLAUDE.md"),
            )
            .expect("symlink");
            assert!(!crate::paths::has_state_dir_marker(dir.path()));
            std::fs::remove_file(dir.path().join("CLAUDE.md")).expect("unlink");
        }
        mark(dir.path());
        assert!(crate::paths::has_state_dir_marker(dir.path()));
    }

    #[test]
    fn the_log_lines_say_what_changed() {
        let report = HardenReport {
            tightened: vec![(PathBuf::from("/s/cadre.db"), 0o644, 0o600)],
            swept: vec![PathBuf::from("/s/fence.json.9.tmp")],
            errors: vec!["x could not be read".into()],
            acl_applied: true,
        };
        let lines = report.log_lines(Path::new("/s"));
        assert_eq!(lines.len(), 4, "{lines:?}");
        assert!(lines[1].message.contains("from 644 to 600"), "{lines:?}");
        let warnings: Vec<bool> = lines.iter().map(|l| l.warning).collect();
        assert_eq!(warnings, [false, false, false, true], "{lines:?}");
        assert!(HardenReport::default()
            .log_lines(Path::new("/s"))
            .is_empty());
    }

    /// Acceptance: "No `*.tmp` survives a daemon restart" — for a writer that is gone. One whose
    /// writer is still running is mid-write, and deleting it would fail that write's rename.
    #[test]
    fn a_temp_file_from_an_exited_process_is_swept_and_a_live_ones_is_kept() {
        let dir = tempfile::tempdir().expect("tempdir");
        mark(dir.path());
        std::fs::write(dir.path().join("fence.json.111.tmp"), "{}").expect("write");
        std::fs::create_dir(dir.path().join("accounts")).expect("accounts");
        std::fs::write(dir.path().join("accounts/a.json.111.3.tmp"), "{}").expect("write");
        std::fs::write(dir.path().join("fence.json.222.tmp"), "{}").expect("write");
        std::fs::write(dir.path().join("notes.tmp"), "mine").expect("write");

        let report = harden_state_dir_with(dir.path(), &|pid| pid == 222);

        assert!(!dir.path().join("fence.json.111.tmp").exists());
        assert!(!dir.path().join("accounts/a.json.111.3.tmp").exists());
        assert!(
            dir.path().join("fence.json.222.tmp").exists(),
            "a live writer's file"
        );
        assert!(
            dir.path().join("notes.tmp").exists(),
            "not a shape this daemon writes"
        );
        assert_eq!(report.swept.len(), 2, "{report:?}");
    }

    #[test]
    fn worktrees_and_symlinks_are_not_touched() {
        let dir = tempfile::tempdir().expect("tempdir");
        mark(dir.path());
        std::fs::create_dir_all(dir.path().join("worktrees/p")).expect("worktrees");
        std::fs::write(dir.path().join("worktrees/p/fence.json.111.tmp"), "{}").expect("write");
        harden_state_dir_with(dir.path(), &|_| false);
        assert!(dir.path().join("worktrees/p/fence.json.111.tmp").exists());
    }

    #[cfg(unix)]
    mod unix {
        use std::os::unix::fs::PermissionsExt as _;

        use super::super::*;
        use super::mark;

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
            mark(&root);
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
            set(&node, 0o755);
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
            assert!(
                !again.changed_anything(),
                "a second start changes nothing: {again:?}"
            );
        }

        #[test]
        fn a_symlink_out_of_the_state_dir_is_not_followed() {
            let dir = tempfile::tempdir().expect("tempdir");
            let outside = dir.path().join("outside.txt");
            std::fs::write(&outside, "").expect("outside");
            set(&outside, 0o644);
            let root = dir.path().join("state");
            std::fs::create_dir(&root).expect("root");
            mark(&root);
            std::os::unix::fs::symlink(&outside, root.join("link")).expect("symlink");

            harden_state_dir_with(&root, &|_| true);

            assert_eq!(mode(&outside), 0o644);
        }

        #[test]
        fn worktrees_keep_their_modes() {
            let dir = tempfile::tempdir().expect("tempdir");
            mark(dir.path());
            let file = dir.path().join("worktrees/p/script.sh");
            std::fs::create_dir_all(file.parent().unwrap()).expect("mkdir");
            std::fs::write(&file, "").expect("write");
            set(&file, 0o755);
            harden_state_dir_with(dir.path(), &|_| true);
            assert_eq!(mode(&file), 0o755);
        }
    }
}
