//! Pin-on-first-use (TOFU) store for workspace org recovery public keys (#881 / #169 §A).
//!
//! Persisted at `<config_dir>/org-recovery-pins.json` (`0600`, atomic write-fsync-rename). On
//! first observation of a workspace's `orgRecoveryPublicKey`, the key is pinned locally; on
//! subsequent archives in that workspace the advertised key must match the pin. Any change is
//! refused (returning `false`) and logged loudly as a security alert so a compromised relay cannot
//! silently substitute its own org recovery key.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Thread-safe TOFU pin store for workspace org recovery public keys.
pub struct OrgRecoveryPinStore {
    config_dir: PathBuf,
    pins: Mutex<BTreeMap<String, String>>,
    /// True when an existing pin file could not be read or parsed; verification fails closed so a
    /// corrupted/unreadable pin file never silently resets TOFU pins.
    corrupted: bool,
}

/// Verdict of verifying an advertised org recovery public key against the local pin store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrgPinVerdict {
    /// First time seeing an org recovery key for this workspace; pinned locally.
    PinnedFirstUse,
    /// Matches the locally pinned key.
    Matched,
    /// Disagrees with the locally pinned key — refused and alerted.
    Mismatch { pinned: String, advertised: String },
}

impl OrgRecoveryPinStore {
    /// Load existing pins from `<config_dir>/org-recovery-pins.json`, or start empty when absent.
    /// If the file exists but cannot be read or parsed, marks the store corrupted so verification
    /// fails closed instead of silently resetting pins.
    #[must_use]
    pub fn open(config_dir: PathBuf) -> Self {
        let path = Self::path(&config_dir);
        let (loaded, corrupted) = match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<BTreeMap<String, String>>(&raw) {
                Ok(map) => (map, false),
                Err(err) => {
                    eprintln!(
                        "[cadred:security] ALERT: org-recovery-pins.json is malformed ({err}); \
                         failing closed instead of resetting TOFU pins"
                    );
                    (BTreeMap::new(), true)
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => (BTreeMap::new(), false),
            Err(err) => {
                eprintln!(
                    "[cadred:security] ALERT: failed to read org-recovery-pins.json ({err}); \
                     failing closed instead of resetting TOFU pins"
                );
                (BTreeMap::new(), true)
            }
        };
        Self {
            config_dir,
            pins: Mutex::new(loaded),
            corrupted,
        }
    }

    /// Path to `org-recovery-pins.json`.
    #[must_use]
    pub fn path(config_dir: &Path) -> PathBuf {
        config_dir.join("org-recovery-pins.json")
    }

    /// Return the currently pinned org recovery key for `workspace_id`, if any.
    #[must_use]
    pub fn pinned_for(&self, workspace_id: &str) -> Option<String> {
        self.pins
            .lock()
            .expect("org recovery pin store poisoned")
            .get(workspace_id)
            .cloned()
    }

    /// Verify `advertised` for `workspace_id`, pinning on first use and refusing on mismatch.
    pub fn verify_or_pin(&self, workspace_id: &str, advertised: &str) -> OrgPinVerdict {
        let workspace_id = workspace_id.trim();
        let advertised = advertised.trim();
        if workspace_id.is_empty() || advertised.is_empty() {
            return OrgPinVerdict::Mismatch {
                pinned: String::new(),
                advertised: advertised.to_owned(),
            };
        }
        if self.corrupted {
            eprintln!(
                "[cadred:security] ALERT: refusing org recovery key verification for workspace \
                 {workspace_id} because org-recovery-pins.json failed to load"
            );
            return OrgPinVerdict::Mismatch {
                pinned: String::new(),
                advertised: advertised.to_owned(),
            };
        }
        let mut pins = self.pins.lock().expect("org recovery pin store poisoned");
        if let Some(existing) = pins.get(workspace_id) {
            if keys_equal(existing, advertised) {
                return OrgPinVerdict::Matched;
            }
            let pinned = existing.clone();
            eprintln!(
                "[cadred:security] ALERT: workspace {workspace_id} advertised an org recovery \
                 public key that disagrees with the locally pinned key (#881 TOFU). Refusing to \
                 seal archive session keys to the changed org key."
            );
            return OrgPinVerdict::Mismatch {
                pinned,
                advertised: advertised.to_owned(),
            };
        }
        pins.insert(workspace_id.to_owned(), advertised.to_owned());
        if let Err(err) = persist_pins(&self.config_dir, &pins) {
            eprintln!(
                "[cadred:security] failed to persist org recovery key pin for workspace \
                 {workspace_id}: {err}; refusing to trust unpersisted pin"
            );
            pins.remove(workspace_id);
            return OrgPinVerdict::Mismatch {
                pinned: String::new(),
                advertised: advertised.to_owned(),
            };
        }
        OrgPinVerdict::PinnedFirstUse
    }
}

fn keys_equal(a: &str, b: &str) -> bool {
    a == b
        || matches!(
            (cadre_crypto::b64_decode(a), cadre_crypto::b64_decode(b)),
            (Ok(da), Ok(db)) if da == db
        )
}

fn persist_pins(config_dir: &Path, pins: &BTreeMap<String, String>) -> std::io::Result<()> {
    std::fs::create_dir_all(config_dir)?;
    let path = OrgRecoveryPinStore::path(config_dir);
    let tmp = config_dir.join(format!(
        "org-recovery-pins.json.tmp.{}",
        uuid::Uuid::new_v4().simple()
    ));
    let bytes = serde_json::to_vec_pretty(pins).map_err(std::io::Error::other)?;
    let res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(&bytes)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, &path)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_on_first_use_matches_on_repeat_and_refuses_on_change() {
        let dir = tempfile::tempdir().unwrap();
        let store = OrgRecoveryPinStore::open(dir.path().to_path_buf());
        let k1 = cadre_crypto::generate_signing_key_pair().public_key;
        let k2 = cadre_crypto::generate_signing_key_pair().public_key;

        assert_eq!(
            store.verify_or_pin("ws-1", &k1),
            OrgPinVerdict::PinnedFirstUse
        );
        assert_eq!(store.verify_or_pin("ws-1", &k1), OrgPinVerdict::Matched);
        assert!(matches!(
            store.verify_or_pin("ws-1", &k2),
            OrgPinVerdict::Mismatch { .. }
        ));

        // Persisted across restarts.
        let reloaded = OrgRecoveryPinStore::open(dir.path().to_path_buf());
        assert_eq!(reloaded.pinned_for("ws-1").as_deref(), Some(k1.as_str()));
        assert!(matches!(
            reloaded.verify_or_pin("ws-1", &k2),
            OrgPinVerdict::Mismatch { .. }
        ));
    }

    #[test]
    fn malformed_pin_file_fails_closed_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = OrgRecoveryPinStore::path(dir.path());
        std::fs::write(&path, b"{not valid json").unwrap();

        let store = OrgRecoveryPinStore::open(dir.path().to_path_buf());
        let k1 = cadre_crypto::generate_signing_key_pair().public_key;
        assert!(matches!(
            store.verify_or_pin("ws-1", &k1),
            OrgPinVerdict::Mismatch { .. }
        ));
        assert_eq!(std::fs::read(&path).unwrap(), b"{not valid json");
    }
}
