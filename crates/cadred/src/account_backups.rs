//! Prune older `accounts.bak-*` directories at daemon start (#755 item 6, #649).
//!
//! # What these directories are
//!
//! `accounts.bak-<timestamp>/` is a hand- or operator-made copy of `~/.cadre/accounts/`, and each
//! one holds a full plaintext root key. Nothing in CADRE creates them: they are what a careful
//! person makes before a reinstall or an upgrade, and #649 lists them as simultaneously the best
//! informal recovery route *and* a standing weakness — every copy is another plaintext root on
//! disk, in a place a backup or a synced folder will happily carry away.
//!
//! # Why pruning them is only safe now
//!
//! #649's own rule: the copies may not be removed *before* a formal replacement exists, or the
//! only surviving copy of a root goes away in exchange for a weakness the same user's backups
//! reopen anyway. `cadre accounts export-recovery-key` (and the Account settings button) is that
//! replacement — a file the user deliberately keeps in a password manager — so the newest backup
//! is kept here and every older one is removed.
//!
//! # The rules, and why each one
//!
//! - **Newest only.** One named backup is what the user asked for by making it. Keeping two is
//!   keeping a stale root that a later rotation makes useless *and* dangerous: a stale root is
//!   exactly what `AccountSettings`' `key-mismatch` arm exists to catch, and a copy of a superseded
//!   generation has no use except as a wrong answer.
//! - **Only a bare `accounts.bak-*` directory**, and only directly inside the config dir. The
//!   pattern is anchored and matches one path segment, so `accounts.bak-x` inside a project checkout, a file
//!   called `accounts.bak-20260101.txt`, and `accounts.bak-` (empty suffix) are all left alone.
//! - **Ordered by the numeric suffix**, not by `mtime`: a restore from a backup, a `cp -r` or a
//!   sync can give an older copy a newer mtime, and the timestamp in the name is what the person
//!   meant. A suffix that is not all digits (`…-20260101-2`, `…-latest`) or has a leading zero is
//!   never deleted — a name this code cannot order is one it does not understand, and deleting what
//!   you do not understand is how a prune eats something it should not have.
//! - **Only intact copies count.** A backup with nothing in it holds no secret, so it is neither
//!   deleted nor allowed to be the survivor: an emptied or half-restored copy must not be what
//!   justifies deleting the intact ones behind it. The check is deliberately blunt (any bytes at
//!   all), because a false "there is a survivor" is a destroyed account.
//! - **Only in the config dir.** These live beside `accounts/`, which is read through the config
//!   dir even when `--state-dir` moves the rest (see the call site in `daemon.rs`), so the prune
//!   takes the config dir explicitly and runs once.
//! - **Advisory, never fatal**, the rule [`crate::harden`] applies. A removal that fails is logged
//!   as a warning and the directory simply stays; the kept copy is chosen before any removal, so a
//!   failure can leave an extra copy behind but never zero.

use std::path::{Path, PathBuf};

/// What one prune run did.
#[derive(Debug, Default)]
pub struct PruneReport {
    /// The backup that was kept, if any.
    pub kept: Option<PathBuf>,
    /// The backups that were removed, oldest first.
    pub removed: Vec<PathBuf>,
    /// Everything that could not be done, as a sentence each.
    pub errors: Vec<String>,
}

impl PruneReport {
    /// Whether this run changed anything at all.
    #[must_use]
    pub fn changed_anything(&self) -> bool {
        !self.removed.is_empty()
    }
}

/// Prune `accounts.bak-*` in `config_dir`, keeping the newest.
///
/// Called once per daemon start, beside [`crate::harden::harden_state_dir`]. Logging is the
/// caller's, through [`PruneReport`] — see that function's note.
#[must_use]
pub fn prune_old_account_backups(config_dir: &Path) -> PruneReport {
    let mut report = PruneReport::default();
    if std::fs::symlink_metadata(config_dir).is_err() {
        return report;
    }
    let found = match backup_candidates(config_dir) {
        Ok(found) => found,
        Err(err) => {
            report.errors.push(format!("could not list {} ({err})", config_dir.display()));
            return report;
        }
    };
    // Newest first, so the first intact one is the one kept. Digits-only with no leading zero, so
    // comparing by length and then lexically is comparing numerically, without an integer that a
    // long stamp could overflow.
    let mut ordered = found;
    ordered.sort_by(|a, b| (b.stamp.len(), &b.stamp).cmp(&(a.stamp.len(), &a.stamp)));
    for candidate in ordered {
        // An emptied or half-restored copy holds no secret, so it is neither worth deleting nor
        // allowed to be the survivor that justifies deleting the intact copies behind it.
        if !holds_a_root(&candidate.path) {
            continue;
        }
        if report.kept.is_none() {
            report.kept = Some(candidate.path);
            continue;
        }
        match std::fs::remove_dir_all(&candidate.path) {
            Ok(()) => report.removed.push(candidate.path),
            Err(err) => {
                report.errors.push(format!(
                    "could not remove the stale account backup {} ({err})",
                    candidate.path.display()
                ));
            }
        }
    }
    report.removed.sort();
    report
}

/// [`prune_old_account_backups`]'s log lines: what was kept, what went, what failed.
#[must_use]
pub fn log_lines(report: &PruneReport) -> Vec<crate::harden::HardenLogLine> {
    let mut lines = Vec::new();
    if let Some(kept) = &report.kept {
        if !report.removed.is_empty() {
            lines.push(info(format!(
                "pruned {} older accounts.bak-* director{} of this account's root keys, keeping {}",
                report.removed.len(),
                if report.removed.len() == 1 { "y" } else { "ies" },
                kept.display()
            )));
        }
    }
    for path in &report.removed {
        lines.push(info(format!("removed the older account backup {}", path.display())));
    }
    for error in &report.errors {
        lines.push(crate::harden::HardenLogLine {
            warning: true,
            message: format!("account backup pruning: {error}"),
        });
    }
    lines
}

fn info(message: String) -> crate::harden::HardenLogLine {
    crate::harden::HardenLogLine { warning: false, message }
}

/// One `accounts.bak-<digits>` directory and the number it is ordered by.
struct Candidate {
    path: PathBuf,
    stamp: String,
}

/// Every `accounts.bak-<digits>` directory directly under `config_dir`.
///
/// `file_type()` is `symlink_metadata`'s, so a *symlink* named `accounts.bak-*` is skipped rather
/// than followed: `remove_dir_all` does not follow one either, but a link to the user's real
/// `accounts/` must not be counted as a survivor that then justifies deleting the real backups.
fn backup_candidates(config_dir: &Path) -> std::io::Result<Vec<Candidate>> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(config_dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some(stamp) = name.strip_prefix("accounts.bak-") else {
            continue;
        };
        if stamp.is_empty() || !stamp.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        // A leading zero is not a timestamp anyone wrote, and ordering it as a number would put
        // `accounts.bak-01` *after* `accounts.bak-2`.
        if stamp.len() > 1 && stamp.starts_with('0') {
            continue;
        }
        found.push(Candidate { path: entry.path(), stamp: stamp.to_string() });
    }
    Ok(found)
}

/// Whether a backup actually holds something that looks like a root key.
///
/// Blunt on purpose, and deliberately not a parse of the account schema: this answers one question
/// ("is there anything here at all"), and a copy that has been emptied or half-restored must not
/// be what justifies deleting the copies that are intact. Total size is the proxy — a root is a
/// 64-byte key plus the conversation its record carries, so an intact backup is never empty.
fn holds_a_root(dir: &Path) -> bool {
    let mut bytes = 0u64;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        if let Ok(metadata) = entry.metadata() {
            if metadata.is_file() {
                bytes += metadata.len();
            }
        }
    }
    bytes > 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(_tag: &str) -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    fn backup(root: &Path, name: &str, contents: &str) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).expect("backup dir");
        std::fs::write(dir.join("a.json"), contents).expect("account file");
        dir
    }

    #[test]
    fn all_but_the_newest_backup_go_and_the_newest_is_reported_as_kept() {
        let dir = tempdir("prune");
        let root = dir.path();
        let old = backup(root, "accounts.bak-20260101", "{}");
        let middle = backup(root, "accounts.bak-20260601", "{}");
        let newest = backup(root, "accounts.bak-20260901", "{}");
        // Not backups: a file with the prefix, a directory with no stamp, an empty stamp.
        std::fs::write(root.join("accounts.bak-20260101.txt"), "{}").unwrap();
        std::fs::create_dir(root.join("accounts.bak-")).unwrap();
        std::fs::create_dir(root.join("accounts.bak-latest")).unwrap();
        let real = root.join("accounts");
        std::fs::create_dir(&real).unwrap();

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(newest.as_path()));
        assert!(!old.exists(), "the oldest backup survived");
        assert!(!middle.exists(), "the middle backup survived");
        assert!(newest.exists(), "the newest backup must be kept");
        assert!(real.exists(), "the live accounts dir must never be touched");
        assert!(root.join("accounts.bak-20260101.txt").exists());
        assert!(root.join("accounts.bak-").exists());
        assert!(root.join("accounts.bak-latest").exists());
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        assert!(report.changed_anything());
    }

    /// The naming rule, and the reason it is not `mtime`: a restore gives an *older* copy a newer
    /// mtime, and the number in the name is what the person meant.
    #[test]
    fn the_order_is_the_timestamp_in_the_name_not_the_modification_time() {
        let dir = tempdir("prune-order");
        let root = dir.path();
        let older = backup(root, "accounts.bak-20260101", "{}");
        let newer = backup(root, "accounts.bak-20260901", "{}");
        // The older copy looks *newer* to the filesystem.
        let now = std::time::SystemTime::now();
        filetime_set(&older, now + std::time::Duration::from_secs(3600));

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(newer.as_path()));
        assert!(!older.exists());
    }

    #[cfg(unix)]
    fn filetime_set(path: &Path, when: std::time::SystemTime) {
        let dir = std::fs::File::open(path).expect("open");
        dir.set_modified(when).expect("set mtime");
    }

    #[cfg(not(unix))]
    fn filetime_set(_path: &Path, _when: std::time::SystemTime) {}

    /// Unix seconds and a date stamp sort as numbers, so a ten-digit stamp is not "older" than a
    /// nine-digit one just because `"1" < "9"`.
    #[test]
    fn stamps_are_compared_as_numbers() {
        let dir = tempdir("prune-numeric");
        let root = dir.path();
        let shorter = backup(root, "accounts.bak-999999999", "{}");
        let longer = backup(root, "accounts.bak-1758800000", "{}");
        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(longer.as_path()));
        assert!(!shorter.exists());
    }

    #[test]
    fn a_single_backup_is_kept_and_nothing_is_logged() {
        let dir = tempdir("prune-one");
        let only = backup(dir.path(), "accounts.bak-20260901", "{}");
        let report = prune_old_account_backups(dir.path());
        assert_eq!(report.kept.as_deref(), Some(only.as_path()));
        assert!(report.removed.is_empty());
        assert!(!report.changed_anything());
        assert!(log_lines(&report).is_empty(), "{:?}", log_lines(&report));
        assert!(only.exists());
    }

    /// #649's coupling rule as an assertion: an emptied copy is not a survivor, so the newest
    /// *intact* backup is the one kept, and the empty one is left where it is.
    #[test]
    fn an_empty_backup_is_not_the_survivor_that_justifies_deleting_an_intact_one() {
        let dir = tempdir("prune-empty");
        let root = dir.path();
        let empty = root.join("accounts.bak-20260901");
        std::fs::create_dir(&empty).unwrap();
        let intact = backup(root, "accounts.bak-20260101", "{}");

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(intact.as_path()));
        assert!(report.removed.is_empty(), "removed {:?}", report.removed);
        assert!(intact.exists(), "the only backup holding a root was deleted");
        assert!(empty.exists(), "an empty backup holds no secret and is not this code's to delete");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_named_like_a_backup_is_neither_followed_nor_counted() {
        let dir = tempdir("prune-link");
        let root = dir.path();
        let real = backup(root, "accounts", "the real store");
        let oldest = backup(root, "accounts.bak-20260101", "{}");
        let kept = backup(root, "accounts.bak-20260601", "{}");
        std::os::unix::fs::symlink(&real, root.join("accounts.bak-20260901")).unwrap();

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(kept.as_path()), "the link must not be the survivor");
        assert!(kept.exists());
        assert!(!oldest.exists());
        assert!(real.exists(), "a symlink was followed into the live store");
        assert!(root.join("accounts.bak-20260901").exists(), "the link itself was removed");
    }

    #[test]
    fn a_malformed_suffix_is_left_alone_rather_than_parsed() {
        let dir = tempdir("prune-malformed");
        let root = dir.path();
        backup(root, "accounts.bak-20260901", "{}");
        backup(root, "accounts.bak-20260901-2", "{}");
        backup(root, "accounts.bak-01", "{}");

        let _ = prune_old_account_backups(root);
        assert!(root.join("accounts.bak-20260901-2").exists(), "a collision suffix is not a timestamp");
        assert!(root.join("accounts.bak-01").exists(), "a leading zero is not a timestamp");
    }

    #[test]
    fn the_log_names_what_was_removed_and_what_was_kept() {
        let dir = tempdir("prune-log");
        let root = dir.path();
        backup(root, "accounts.bak-20260101", "{}");
        let newest = backup(root, "accounts.bak-20260901", "{}");

        let lines = log_lines(&prune_old_account_backups(root));
        let text: Vec<&str> = lines.iter().map(|line| line.message.as_str()).collect();
        assert!(lines.iter().all(|line| !line.warning), "{text:?}");
        assert!(text.iter().any(|line| line.contains("accounts.bak-20260101")), "{text:?}");
        assert!(text.iter().any(|line| line.contains(&newest.display().to_string())), "{text:?}");
    }
}
