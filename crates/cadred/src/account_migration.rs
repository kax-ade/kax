//! Resumable migration of legacy root stores (`cadre.db`, `transcripts/`, `state.json`) into
//! per-account roots under `<state_dir>/accounts/<bucket>/` (#203 §B, decisions 7 & 8).
//!
//! # Target bucket rule
//!
//! - First run [`crate::paths::migrate_user_config`] so a pre-multi-account `user.json` becomes
//!   `accounts/<accountId>.json`.
//! - If `config_dir` holds **exactly one** account (`accounts/*.json`), all legacy root state
//!   belongs to that account (decision 7): `accounts/<accountId>/`.
//! - If `config_dir` holds **zero** accounts (a machine nobody ever signed into) or **more than
//!   one** account already, legacy root state lands in the unattributed local bucket (decision 8):
//!   `accounts/_local/`.
//!
//! # Resumability after interruption
//!
//! Before moving any file, the chosen `targetBucket` is persisted atomically in
//! `<state_dir>/.account-store-migration.json`. Each file is copied to `<dest>.migrating`, renamed
//! atomically into `<dest>` (preserving any destination already completed before a crash), and only
//! then removed from the legacy root. When every legacy item is gone, the marker file is deleted.
//! Re-running after an interruption at any point finishes moving the remaining files into the
//! *same* target bucket without losing or duplicating data.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::account_stores::{account_data_dir_by_bucket, LOCAL_BUCKET};

const MARKER_FILE: &str = ".account-store-migration.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MigrationOutcome {
    /// No legacy root files and no in-progress marker existed.
    NothingToMigrate,
    /// Legacy root files were migrated (or an interrupted migration was resumed) into this bucket.
    Migrated {
        target_bucket: String,
        resumed: bool,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrationMarker {
    target_bucket: String,
}

/// Migrate legacy root `state.json`, `cadre.db` (including `-wal`/`-shm`), and `transcripts/` into
/// `<state_dir>/accounts/<bucket>/`. Safe to call on every daemon boot and after any mid-way crash.
///
/// Precondition: the caller holds the exclusive state-directory lock (`daemon.lock`, acquired in
/// `start_daemon` before this runs).
pub fn migrate_legacy_stores(state_dir: &Path, config_dir: &Path) -> io::Result<MigrationOutcome> {
    let marker_path = state_dir.join(MARKER_FILE);
    let legacy_state = state_dir.join("state.json");
    let legacy_db = state_dir.join("cadre.db");
    let legacy_wal = state_dir.join("cadre.db-wal");
    let legacy_shm = state_dir.join("cadre.db-shm");
    let legacy_transcripts = state_dir.join("transcripts");

    let has_legacy = legacy_state.exists()
        || legacy_db.exists()
        || legacy_wal.exists()
        || legacy_shm.exists()
        || legacy_transcripts.exists();
    let marker_exists = marker_path.exists();

    if !has_legacy && !marker_exists {
        return Ok(MigrationOutcome::NothingToMigrate);
    }

    let (target_bucket, resumed) = if marker_exists {
        let raw = std::fs::read_to_string(&marker_path)?;
        let marker: MigrationMarker = serde_json::from_str(&raw).map_err(|err| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("corrupt migration marker {}: {err}", marker_path.display()),
            )
        })?;
        if !is_safe_bucket(&marker.target_bucket) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "unsafe targetBucket {:?} in migration marker {}",
                    marker.target_bucket,
                    marker_path.display()
                ),
            ));
        }
        (marker.target_bucket, true)
    } else {
        let chosen = choose_target_bucket(config_dir);
        write_marker(&marker_path, &chosen)?;
        (chosen, false)
    };

    let target_root = account_data_dir_by_bucket(state_dir, &target_bucket);
    std::fs::create_dir_all(&target_root)?;

    // 1. state.json
    if legacy_state.exists() {
        move_file_resumable(&legacy_state, &target_root.join("state.json"))?;
    }

    // 2. cadre.db + WAL/SHM sidecars
    if legacy_db.exists() {
        move_file_resumable(&legacy_db, &target_root.join("cadre.db"))?;
    }
    if legacy_wal.exists() {
        move_file_resumable(&legacy_wal, &target_root.join("cadre.db-wal"))?;
    }
    if legacy_shm.exists() {
        move_file_resumable(&legacy_shm, &target_root.join("cadre.db-shm"))?;
    }

    // 3. transcripts/
    if legacy_transcripts.is_dir() {
        move_dir_resumable(&legacy_transcripts, &target_root.join("transcripts"))?;
    }

    // 4. All legacy items moved — remove the migration marker.
    if marker_path.exists() {
        std::fs::remove_file(&marker_path)?;
    }

    Ok(MigrationOutcome::Migrated {
        target_bucket,
        resumed,
    })
}

fn choose_target_bucket(config_dir: &Path) -> String {
    // Ensure a legacy `user.json` is migrated into `accounts/<accountId>.json` before counting.
    let _ = crate::paths::migrate_user_config(config_dir);
    let accounts = crate::paths::read_accounts(config_dir);
    if accounts.len() == 1 && is_safe_bucket(&accounts[0].account_id) {
        return accounts[0].account_id.clone();
    }
    LOCAL_BUCKET.to_owned()
}

fn is_safe_bucket(bucket: &str) -> bool {
    !bucket.is_empty()
        && bucket != "."
        && bucket != ".."
        && !bucket.contains('/')
        && !bucket.contains('\\')
}

fn write_marker(marker_path: &Path, target_bucket: &str) -> io::Result<()> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_string_pretty(&MigrationMarker {
        target_bucket: target_bucket.to_owned(),
    })
    .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    let tmp = marker_path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, marker_path)?;
    Ok(())
}

/// Copy `src` to `dst` via a PID-qualified `.migrating` staging file and atomic rename, then
/// remove `src`.
///
/// If `dst` already exists:
/// - When `src` and `dst` are byte-identical (prior interrupted run finished the rename before
///   removing `src`), `src` is safely removed.
/// - When `src` and `dst` differ (pre-existing destination data), `src` is preserved beside `dst`
///   as `<name>.pre-migration.bak` instead of being deleted, so no data is ever silently lost.
fn move_file_resumable(src: &Path, dst: &Path) -> io::Result<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let staging_name = format!(
        "{}.{}.migrating",
        dst.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    );
    let staging: PathBuf = dst.with_file_name(staging_name);
    let legacy_staging_name = format!(
        "{}.migrating",
        dst.file_name().unwrap_or_default().to_string_lossy()
    );
    let legacy_staging: PathBuf = dst.with_file_name(legacy_staging_name);

    if !dst.exists() {
        std::fs::copy(src, &staging)?;
        std::fs::rename(&staging, dst)?;
    } else if !files_equal(src, dst)? {
        let backup_name = format!(
            "{}.pre-migration.bak",
            dst.file_name().unwrap_or_default().to_string_lossy()
        );
        let backup = dst.with_file_name(backup_name);
        if !backup.exists() {
            std::fs::copy(src, &staging)?;
            std::fs::rename(&staging, &backup)?;
        }
    }
    if staging.exists() {
        let _ = std::fs::remove_file(&staging);
    }
    if legacy_staging.exists() {
        let _ = std::fs::remove_file(&legacy_staging);
    }
    if src.exists() {
        std::fs::remove_file(src)?;
    }
    Ok(())
}

fn files_equal(a: &Path, b: &Path) -> io::Result<bool> {
    let meta_a = std::fs::metadata(a)?;
    let meta_b = std::fs::metadata(b)?;
    if meta_a.len() != meta_b.len() {
        return Ok(false);
    }
    use std::io::Read as _;
    let mut fa = std::fs::File::open(a)?;
    let mut fb = std::fs::File::open(b)?;
    let mut buf_a = [0u8; 8192];
    let mut buf_b = [0u8; 8192];
    loop {
        let na = fa.read(&mut buf_a)?;
        if na == 0 {
            return Ok(true);
        }
        fb.read_exact(&mut buf_b[..na])?;
        if buf_a[..na] != buf_b[..na] {
            return Ok(false);
        }
    }
}

fn move_dir_resumable(src_dir: &Path, dst_dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dst_dir)?;
    for entry in std::fs::read_dir(src_dir)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst_dir.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            move_dir_resumable(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            move_file_resumable(&src_path, &dst_path)?;
        }
    }
    // Remove `src_dir` once empty (all files moved).
    let _ = std::fs::remove_dir(src_dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-acct-mig-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn seed_legacy_root(state_dir: &Path) {
        std::fs::write(state_dir.join("state.json"), r#"{"projects":[]}"#).unwrap();
        std::fs::write(state_dir.join("cadre.db"), b"sqlite-bytes").unwrap();
        let claude = state_dir.join("transcripts").join("claude");
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::write(claude.join("s1.jsonl"), b"{\"line\":1}\n").unwrap();
        std::fs::write(claude.join("s2.jsonl"), b"{\"line\":2}\n").unwrap();
    }

    fn seed_legacy_user_json(config_dir: &Path, relay_url: &str, user_id: &str) -> String {
        let body = serde_json::json!({
            "relayUrl": relay_url,
            "userId": user_id,
            "publicKey": "pk-test",
            "secretKey": "sk-test",
            "displayName": "Alice"
        });
        std::fs::write(config_dir.join("user.json"), body.to_string()).unwrap();
        crate::paths::account_id_for(relay_url, user_id)
    }

    #[test]
    fn migrates_legacy_root_stores_and_user_json_to_single_account_bucket() {
        let dir = temp_dir("single-account");
        let acc_id = seed_legacy_user_json(&dir, "https://relay.example", "u-alice");
        seed_legacy_root(&dir);

        let outcome = migrate_legacy_stores(&dir, &dir).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                target_bucket: acc_id.clone(),
                resumed: false,
            }
        );

        let target = dir.join("accounts").join(&acc_id);
        assert_eq!(
            std::fs::read_to_string(target.join("state.json")).unwrap(),
            r#"{"projects":[]}"#
        );
        assert_eq!(
            std::fs::read(target.join("cadre.db")).unwrap(),
            b"sqlite-bytes"
        );
        assert_eq!(
            std::fs::read(target.join("transcripts/claude/s1.jsonl")).unwrap(),
            b"{\"line\":1}\n"
        );
        assert_eq!(
            std::fs::read(target.join("transcripts/claude/s2.jsonl")).unwrap(),
            b"{\"line\":2}\n"
        );
        assert!(!dir.join("state.json").exists());
        assert!(!dir.join("cadre.db").exists());
        assert!(!dir.join("transcripts").exists());
        assert!(!dir.join(MARKER_FILE).exists());

        // Re-running is a clean no-op.
        assert_eq!(
            migrate_legacy_stores(&dir, &dir).unwrap(),
            MigrationOutcome::NothingToMigrate
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn migrates_to_local_bucket_when_no_account_exists() {
        let dir = temp_dir("no-account");
        seed_legacy_root(&dir);

        let outcome = migrate_legacy_stores(&dir, &dir).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                target_bucket: LOCAL_BUCKET.to_owned(),
                resumed: false,
            }
        );
        assert!(dir.join("accounts/_local/cadre.db").exists());
        assert!(dir.join("accounts/_local/state.json").exists());
        assert!(dir
            .join("accounts/_local/transcripts/claude/s1.jsonl")
            .exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn resumes_interrupted_migration_into_same_bucket_without_losing_data() {
        let dir = temp_dir("interrupted");
        let acc_id = seed_legacy_user_json(&dir, "https://relay.example", "u-alice");
        seed_legacy_root(&dir);

        // Simulate a crash mid-migration: marker written for `acc_id`, `state.json` already
        // moved, `s1.jsonl` already copied to destination (with a leftover `.migrating` temp),
        // `cadre.db` and `s2.jsonl` still at legacy root — AND a second account enrolled before
        // restart (which must NOT divert the resumed migration into `_local`).
        write_marker(&dir.join(MARKER_FILE), &acc_id).unwrap();
        let target = dir.join("accounts").join(&acc_id);
        std::fs::create_dir_all(target.join("transcripts/claude")).unwrap();
        std::fs::rename(dir.join("state.json"), target.join("state.json")).unwrap();
        std::fs::copy(
            dir.join("transcripts/claude/s1.jsonl"),
            target.join("transcripts/claude/s1.jsonl"),
        )
        .unwrap();
        std::fs::write(
            target.join("transcripts/claude/s1.jsonl.migrating"),
            b"partial",
        )
        .unwrap();

        // Add a second account before resume.
        let bob_id = crate::paths::account_id_for("https://relay.example", "u-bob");
        std::fs::write(
            dir.join("accounts").join(format!("{bob_id}.json")),
            serde_json::json!({
                "accountId": bob_id,
                "relayUrl": "https://relay.example",
                "userId": "u-bob",
                "displayName": "Bob",
                "publicKey": "pk-bob",
                "secretKey": "sk-bob",
            })
            .to_string(),
        )
        .unwrap();

        let outcome = migrate_legacy_stores(&dir, &dir).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::Migrated {
                target_bucket: acc_id.clone(),
                resumed: true,
            }
        );

        assert!(target.join("state.json").exists());
        assert_eq!(
            std::fs::read(target.join("cadre.db")).unwrap(),
            b"sqlite-bytes"
        );
        assert_eq!(
            std::fs::read(target.join("transcripts/claude/s1.jsonl")).unwrap(),
            b"{\"line\":1}\n"
        );
        assert_eq!(
            std::fs::read(target.join("transcripts/claude/s2.jsonl")).unwrap(),
            b"{\"line\":2}\n"
        );
        assert!(!target
            .join("transcripts/claude/s1.jsonl.migrating")
            .exists());
        assert!(!dir.join("cadre.db").exists());
        assert!(!dir.join("transcripts").exists());
        assert!(!dir.join(MARKER_FILE).exists());
        assert!(!dir.join("accounts/_local").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn preserves_non_identical_source_as_backup_instead_of_deleting_it() {
        let dir = temp_dir("diff-dst");
        let acc_id = seed_legacy_user_json(&dir, "https://relay.example", "u-alice");
        std::fs::write(dir.join("cadre.db"), b"legacy-db-contents").unwrap();
        let target = dir.join("accounts").join(&acc_id);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("cadre.db"), b"pre-existing-different-db").unwrap();

        migrate_legacy_stores(&dir, &dir).unwrap();

        assert_eq!(
            std::fs::read(target.join("cadre.db")).unwrap(),
            b"pre-existing-different-db"
        );
        assert_eq!(
            std::fs::read(target.join("cadre.db.pre-migration.bak")).unwrap(),
            b"legacy-db-contents"
        );
        assert!(!dir.join("cadre.db").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn refuses_corrupt_migration_marker_instead_of_splitting_buckets() {
        let dir = temp_dir("corrupt-marker");
        std::fs::write(dir.join("cadre.db"), b"legacy-db").unwrap();
        std::fs::write(dir.join(MARKER_FILE), "{not valid json").unwrap();

        let err = migrate_legacy_stores(&dir, &dir).expect_err("corrupt marker must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(
            dir.join("cadre.db").exists(),
            "legacy file must stay intact"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
