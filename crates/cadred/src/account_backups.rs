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
//! - **Newest kept, older ones only when nothing is lost.** One named backup is what the user asked
//!   for by making it, so the newest intact one is always kept. An older one is removed only when
//!   **every root in it is covered** by the kept backup, the live `accounts/`, or an older backup
//!   already kept: covered means *the same root* is held there. A newer copy of the same account
//!   holding a *different* root does not cover it (#882): archives sealed before a root
//!   replacement open only with the older root, so "this account has a newer key" is not evidence
//!   the older one is worthless. A backup is a whole store, and an older one can hold an account
//!   the user has since removed everywhere else; that backup is kept and the log says why. So is one holding any file this code cannot read as an account record (OS debris like
//!   `.DS_Store` aside): it might hold a root in a form this does not parse.
//! - **Only a bare `accounts.bak-*` directory**, and only directly inside the config dir. The
//!   pattern is anchored and matches one path segment, so `accounts.bak-x` inside a project checkout, a file
//!   called `accounts.bak-20260101.txt`, and `accounts.bak-` (empty suffix) are all left alone.
//! - **Ordered by the numeric suffix**, not by `mtime`: a restore from a backup, a `cp -r` or a
//!   sync can give an older copy a newer mtime, and the timestamp in the name is what the person
//!   meant. A suffix that is not all digits (`…-20260101-2`, `…-latest`) or has a leading zero is
//!   never deleted — a name this code cannot order is one it does not understand, and deleting what
//!   you do not understand is how a prune eats something it should not have.
//! - **Only real roots count.** A backup is intact when it holds at least one account record
//!   (`*.json`) with a non-empty `usk` or `recoverySecretKey`; anything else in it — a `.DS_Store`
//!   Finder dropped into an emptied folder, a half-restored copy — is not a root, and such a folder
//!   is neither deleted nor allowed to be the survivor that justifies deleting the intact ones.
//! - **Only in the config dir.** These live beside `accounts/`, which is read through the config
//!   dir even when `--state-dir` moves the rest (see the call site in `daemon.rs`), so the prune
//!   takes the config dir explicitly and runs once.
//! - **Advisory, never fatal**, the rule [`crate::harden`] applies. A removal that fails is logged
//!   as a warning and the directory simply stays; the kept copy is chosen before any removal, and a
//!   removal happens only for roots already accounted for elsewhere, so a failure can leave an extra
//!   copy behind but never lose a root.

use std::path::{Path, PathBuf};

/// What one prune run did.
#[derive(Debug, Default)]
pub struct PruneReport {
    /// The newest intact backup, which is always kept.
    pub kept: Option<PathBuf>,
    /// Older backups kept anyway, because they hold a root found nowhere else.
    pub retained: Vec<PathBuf>,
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
            report
                .errors
                .push(format!("could not list {} ({err})", config_dir.display()));
            return report;
        }
    };
    // Newest first, so the first intact one is the one kept. Digits-only with no leading zero, so
    // comparing by length and then lexically is comparing numerically, without an integer that a
    // long stamp could overflow.
    let mut ordered = found;
    ordered.sort_by(|a, b| (b.stamp.len(), &b.stamp).cmp(&(a.stamp.len(), &a.stamp)));
    // What is safe somewhere other than an older backup -- the live store, then each backup as it is
    // kept: the roots themselves. Only an identical root covers another; see the module docs for
    // why a newer root for the same account does not.
    let mut covered = Covered::default();
    covered.absorb(&scan(&config_dir.join("accounts")));
    for candidate in ordered {
        let found = scan(&candidate.path);
        // Holds no root: nothing secret to remove, and not a survivor either.
        if found.records.is_empty() {
            continue;
        }
        if report.kept.is_none() {
            covered.absorb(&found);
            report.kept = Some(candidate.path);
            continue;
        }
        // Kept when anything in it is not accounted for: a root whose account appears nowhere newer,
        // or a file this code could not read at all -- which might be exactly such a root.
        if found.unaccounted || !found.records.iter().all(|record| covered.covers(record)) {
            covered.absorb(&found);
            report.retained.push(candidate.path);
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
                if report.removed.len() == 1 {
                    "y"
                } else {
                    "ies"
                },
                kept.display()
            )));
        }
    }
    for path in &report.removed {
        lines.push(info(format!(
            "removed the older account backup {}",
            path.display()
        )));
    }
    for path in &report.retained {
        lines.push(info(format!(
            "kept the older account backup {}: it holds a root key found in no newer backup and not \
             in accounts/, or a file that could not be read as an account record",
            path.display()
        )));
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
    crate::harden::HardenLogLine {
        warning: false,
        message,
    }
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
        found.push(Candidate {
            path: entry.path(),
            stamp: stamp.to_string(),
        });
    }
    Ok(found)
}

/// One account record's root.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct RootRecord {
    root: String,
}

/// What [`scan`] found in one directory.
#[derive(Debug, Default)]
struct Scan {
    records: Vec<RootRecord>,
    /// Something is there that this code could not account for: a file that is not a readable JSON
    /// record, or a subdirectory. Such a backup is never deleted -- it might hold a root in a form
    /// this does not parse.
    unaccounted: bool,
}

/// Roots already safe elsewhere.
#[derive(Debug, Default)]
struct Covered {
    roots: std::collections::BTreeSet<String>,
}

impl Covered {
    fn absorb(&mut self, scan: &Scan) {
        for record in &scan.records {
            self.roots.insert(record.root.clone());
        }
    }

    /// The same root is held elsewhere. Not "the same account holds some root": see the module docs.
    fn covers(&self, record: &RootRecord) -> bool {
        self.roots.contains(&record.root)
    }
}

/// Files an operating system drops into any folder a person opens. Not records, not roots, and not a
/// reason to keep a backup.
const OS_DEBRIS: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini", "._.DS_Store"];

/// The account roots recorded in the `*.json` files directly under `dir`: every non-empty `usk`
/// and `recoverySecretKey`, with the account each belongs to. Empty for a missing or unreadable
/// directory.
///
/// Parsed rather than sized, because "any bytes at all" counts a `.DS_Store` as a root. A file that
/// does not parse is not a root for choosing the survivor, but it marks the folder `unaccounted`, so
/// it is never the reason a folder is deleted either.
fn scan(dir: &Path) -> Scan {
    let mut found = Scan::default();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if OS_DEBRIS.iter().any(|debris| name == *debris) {
            continue;
        }
        let is_file = entry.file_type().is_ok_and(|kind| kind.is_file());
        let value = if is_file && path.extension().and_then(|ext| ext.to_str()) == Some("json") {
            std::fs::read_to_string(&path)
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        } else {
            None
        };
        let Some(value) = value else {
            found.unaccounted = true;
            continue;
        };
        let text = |field: &str| {
            value
                .get(field)
                .and_then(serde_json::Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        for field in ["usk", "recoverySecretKey"] {
            if let Some(root) = text(field) {
                let record = RootRecord { root };
                if !found.records.contains(&record) {
                    found.records.push(record);
                }
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(_tag: &str) -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    /// A backup directory holding one account record whose root is `root_key`, for an account named
    /// after the root -- so two backups share an account only when a test says so.
    fn backup(root: &Path, name: &str, root_key: &str) -> PathBuf {
        backup_for(root, name, root_key, &format!("u-{root_key}"))
    }

    fn backup_for(root: &Path, name: &str, root_key: &str, user: &str) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).expect("backup dir");
        std::fs::write(
            dir.join(format!("{user}.json")),
            serde_json::json!({
                "relayUrl": "https://relay.test",
                "userId": user,
                "usk": root_key,
                "recoverySecretKey": root_key,
            })
            .to_string(),
        )
        .expect("account file");
        dir
    }

    #[test]
    fn all_but_the_newest_backup_go_and_the_newest_is_reported_as_kept() {
        let dir = tempdir("prune");
        let root = dir.path();
        let old = backup(root, "accounts.bak-20260101", "root-1");
        let middle = backup(root, "accounts.bak-20260601", "root-1");
        let newest = backup(root, "accounts.bak-20260901", "root-1");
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
        let older = backup(root, "accounts.bak-20260101", "root-1");
        let newer = backup(root, "accounts.bak-20260901", "root-1");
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
        let shorter = backup(root, "accounts.bak-999999999", "root-1");
        let longer = backup(root, "accounts.bak-1758800000", "root-1");
        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(longer.as_path()));
        assert!(!shorter.exists());
    }

    #[test]
    fn a_single_backup_is_kept_and_nothing_is_logged() {
        let dir = tempdir("prune-one");
        let only = backup(dir.path(), "accounts.bak-20260901", "root-1");
        let report = prune_old_account_backups(dir.path());
        assert_eq!(report.kept.as_deref(), Some(only.as_path()));
        assert!(report.removed.is_empty());
        assert!(!report.changed_anything());
        assert!(log_lines(&report).is_empty(), "{:?}", log_lines(&report));
        assert!(only.exists());
    }

    /// #649's coupling rule as an assertion: a folder holding no root -- empty, or holding only the
    /// `.DS_Store` Finder drops into a folder you open -- is not a survivor, so the newest backup that
    /// *does* hold a root is the one kept, and the junk folder is left where it is.
    #[test]
    fn a_backup_holding_no_root_is_not_the_survivor_that_justifies_deleting_an_intact_one() {
        let dir = tempdir("prune-empty");
        let root = dir.path();
        let empty = root.join("accounts.bak-20260901");
        std::fs::create_dir(&empty).unwrap();
        let junk = root.join("accounts.bak-20260801");
        std::fs::create_dir(&junk).unwrap();
        std::fs::write(junk.join(".DS_Store"), [0u8; 6148]).unwrap();
        std::fs::write(junk.join("broken.json"), "{ not json").unwrap();
        let intact = backup(root, "accounts.bak-20260101", "root-1");

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(intact.as_path()));
        assert!(report.removed.is_empty(), "removed {:?}", report.removed);
        assert!(
            intact.exists(),
            "the only backup holding a root was deleted"
        );
        assert!(
            empty.exists(),
            "a folder with no root holds no secret and is not this code's to delete"
        );
        assert!(junk.exists());
    }

    /// A backup is a whole store. An older one can hold an account the user has since removed from
    /// the newest backup and from `accounts/`, and then it is the only copy of that root: it stays.
    #[test]
    fn an_older_backup_holding_a_root_found_nowhere_else_is_kept_and_logged() {
        let dir = tempdir("prune-unique");
        let root = dir.path();
        let unique = backup(root, "accounts.bak-20260101", "root-removed-account");
        let duplicate = backup(root, "accounts.bak-20260301", "root-1");
        let newest = backup(root, "accounts.bak-20260901", "root-1");

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(newest.as_path()));
        assert_eq!(report.retained, vec![unique.clone()]);
        assert_eq!(report.removed, vec![duplicate.clone()]);
        assert!(unique.exists(), "the only copy of a root was deleted");
        assert!(!duplicate.exists());
        let text: Vec<String> = log_lines(&report)
            .into_iter()
            .map(|line| line.message)
            .collect();
        assert!(
            text.iter()
                .any(|line| line.contains("20260101") && line.contains("found in no newer backup")),
            "{text:?}"
        );
    }

    /// A root replacement: the newest copy holds root B for the same account an older backup holds
    /// root A for. Archives sealed before the replacement open only with A, and a root can be
    /// replaced on a relay's say-so, so A is kept and logged rather than pruned as superseded (#882).
    #[test]
    fn an_older_root_for_the_same_account_is_kept() {
        let dir = tempdir("prune-rotated");
        let root = dir.path();
        let before_reset = backup_for(root, "accounts.bak-20260101", "root-A", "u-dee");
        let newest = backup_for(root, "accounts.bak-20260901", "root-B", "u-dee");

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(newest.as_path()));
        assert_eq!(report.retained, vec![before_reset.clone()]);
        assert!(report.removed.is_empty(), "removed {:?}", report.removed);
        assert!(before_reset.exists(), "the only copy of root A was deleted");
    }

    /// The live store holding a different root for the account does not cover an older one either.
    #[test]
    fn a_different_live_root_does_not_cover_an_older_backup() {
        let dir = tempdir("prune-live-rotated");
        let root = dir.path();
        backup_for(root, "accounts", "root-C", "u-dee");
        let older = backup_for(root, "accounts.bak-20260101", "root-A", "u-dee");
        let newest = backup_for(root, "accounts.bak-20260901", "root-B", "u-dee");

        let report = prune_old_account_backups(root);
        assert_eq!(report.kept.as_deref(), Some(newest.as_path()));
        assert!(older.exists());
        assert!(report.removed.is_empty(), "removed {:?}", report.removed);
    }

    /// A file that does not read as an account record might be one this code cannot parse -- a
    /// hand-edited trailing comma, a different encoding -- so it keeps its folder. OS debris does not.
    #[test]
    fn an_older_backup_with_an_unreadable_record_is_kept_but_os_debris_is_not_a_reason() {
        let dir = tempdir("prune-unreadable");
        let root = dir.path();
        let unreadable = backup(root, "accounts.bak-20260101", "root-1");
        std::fs::write(unreadable.join("b.json"), "{ \"usk\": \"root-x\", }").unwrap();
        let debris_only = backup(root, "accounts.bak-20260201", "root-1");
        std::fs::write(debris_only.join(".DS_Store"), [0u8; 64]).unwrap();
        backup(root, "accounts.bak-20260901", "root-1");

        let report = prune_old_account_backups(root);
        assert!(
            unreadable.exists(),
            "a backup holding an unreadable record was deleted"
        );
        assert_eq!(report.retained, vec![unreadable]);
        assert!(
            !debris_only.exists(),
            "a .DS_Store must not keep an otherwise covered backup"
        );
    }

    /// The live store counts as "elsewhere": a root that is in `accounts/` is safe even when the
    /// newest backup does not hold it.
    #[test]
    fn a_root_that_lives_in_accounts_is_covered() {
        let dir = tempdir("prune-live");
        let root = dir.path();
        backup(root, "accounts", "root-live");
        let old = backup(root, "accounts.bak-20260101", "root-live");
        backup(root, "accounts.bak-20260901", "root-1");

        let report = prune_old_account_backups(root);
        assert!(
            !old.exists(),
            "a root held by accounts/ is not lost by removing its old copy"
        );
        assert!(report.retained.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_named_like_a_backup_is_neither_followed_nor_counted() {
        let dir = tempdir("prune-link");
        let root = dir.path();
        let real = backup(root, "accounts", "root-live");
        let oldest = backup(root, "accounts.bak-20260101", "root-1");
        let kept = backup(root, "accounts.bak-20260601", "root-1");
        std::os::unix::fs::symlink(&real, root.join("accounts.bak-20260901")).unwrap();

        let report = prune_old_account_backups(root);
        assert_eq!(
            report.kept.as_deref(),
            Some(kept.as_path()),
            "the link must not be the survivor"
        );
        assert!(kept.exists());
        assert!(!oldest.exists());
        assert!(real.exists(), "a symlink was followed into the live store");
        assert!(
            root.join("accounts.bak-20260901").exists(),
            "the link itself was removed"
        );
    }

    #[test]
    fn a_malformed_suffix_is_left_alone_rather_than_parsed() {
        let dir = tempdir("prune-malformed");
        let root = dir.path();
        backup(root, "accounts.bak-20260901", "root-1");
        backup(root, "accounts.bak-20260901-2", "root-1");
        backup(root, "accounts.bak-01", "root-1");

        let _ = prune_old_account_backups(root);
        assert!(
            root.join("accounts.bak-20260901-2").exists(),
            "a collision suffix is not a timestamp"
        );
        assert!(
            root.join("accounts.bak-01").exists(),
            "a leading zero is not a timestamp"
        );
    }

    #[test]
    fn the_log_names_what_was_removed_and_what_was_kept() {
        let dir = tempdir("prune-log");
        let root = dir.path();
        backup(root, "accounts.bak-20260101", "root-1");
        let newest = backup(root, "accounts.bak-20260901", "root-1");

        let lines = log_lines(&prune_old_account_backups(root));
        let text: Vec<&str> = lines.iter().map(|line| line.message.as_str()).collect();
        assert!(lines.iter().all(|line| !line.warning), "{text:?}");
        assert!(
            text.iter()
                .any(|line| line.contains("accounts.bak-20260101")),
            "{text:?}"
        );
        assert!(
            text.iter()
                .any(|line| line.contains(&newest.display().to_string())),
            "{text:?}"
        );
    }
}
