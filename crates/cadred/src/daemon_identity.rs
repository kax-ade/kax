//! Persistent local-first daemon identity (`~/.cadre/daemon.json`, #169 §C / #166).
//!
//! Each daemon owns a locally generated `daemonId` persisted at `<config_dir>/daemon.json`
//! (`0600`, atomic write-fsync-rename matching `fence.rs`), alongside the human-facing machine
//! name and any relay `machineId` aliases it has been enrolled under.
//!
//! Per-relay machine identifiers derived from `daemonId` MUST always go through
//! [`cadre_crypto::derive_relay_machine_id`] (`HKDF(daemonId, relayUrl)`) and never send
//! `daemonId` verbatim across a relay boundary (#169 §C item 2).
//!
//! Note: the F1 writer lease `writerId` in `cadre_archive::fence` intentionally remains fresh
//! random bytes per boot — never derived from `daemonId` (#169 §C acceptance note).

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// On-disk schema of `<config_dir>/daemon.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonIdentity {
    /// Local-first persistent daemon UUID (never sent verbatim to any relay).
    pub daemon_id: String,
    /// Human-facing default machine name (#169 §C item 5).
    pub machine_name: String,
    /// Known relay-assigned `machineId` aliases keyed by normalized relay URL.
    #[serde(default)]
    pub relay_aliases: BTreeMap<String, String>,
}

impl DaemonIdentity {
    /// Path to `daemon.json` inside `config_dir`.
    #[must_use]
    pub fn path(config_dir: &Path) -> PathBuf {
        config_dir.join("daemon.json")
    }

    /// Load `<config_dir>/daemon.json`, or mint and atomically persist a new identity if absent
    /// or unreadable.
    pub fn load_or_create(config_dir: &Path) -> std::io::Result<Self> {
        let path = Self::path(config_dir);
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<Self>(&raw) {
                if !parsed.daemon_id.trim().is_empty() {
                    return Ok(parsed);
                }
            }
        }
        let fresh = Self {
            daemon_id: uuid::Uuid::new_v4().to_string(),
            machine_name: crate::machine_name::hostname_fallback(),
            relay_aliases: BTreeMap::new(),
        };
        fresh.save(config_dir)?;
        Ok(fresh)
    }

    /// Atomically write `<config_dir>/daemon.json` with owner-only permissions (`0600` on Unix)
    /// and fsync before rename.
    pub fn save(&self, config_dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(config_dir)?;
        let path = Self::path(config_dir);
        let tmp = config_dir.join(format!("daemon.json.tmp.{}", uuid::Uuid::new_v4().simple()));
        let bytes = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        let write_result = (|| -> std::io::Result<()> {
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
        if write_result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        write_result
    }

    /// Return the relay-scoped machine identifier for `relay_url`: the recorded alias if this
    /// daemon already holds a relay-issued `machineId` there, otherwise `HKDF(daemonId, relayUrl)`
    /// (#169 §C item 2 — never `daemonId` verbatim).
    #[must_use]
    pub fn relay_machine_id(&self, relay_url: &str) -> String {
        let key = relay_url.trim().trim_end_matches('/').to_ascii_lowercase();
        if let Some(alias) = self.relay_aliases.get(&key) {
            if !alias.trim().is_empty() {
                return alias.clone();
            }
        }
        cadre_crypto::derive_relay_machine_id(&self.daemon_id, relay_url)
    }

    /// Record a relay-issued `machineId` alias for `relay_url` and persist it.
    pub fn record_alias(
        &mut self,
        config_dir: &Path,
        relay_url: &str,
        machine_id: &str,
    ) -> std::io::Result<()> {
        let key = relay_url.trim().trim_end_matches('/').to_ascii_lowercase();
        if self.relay_aliases.get(&key).map(String::as_str) == Some(machine_id) {
            return Ok(());
        }
        self.relay_aliases.insert(key, machine_id.to_owned());
        self.save(config_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_persists_and_derives_unlinkable_relay_ids() {
        let dir = tempfile::tempdir().unwrap();
        let first = DaemonIdentity::load_or_create(dir.path()).unwrap();
        let second = DaemonIdentity::load_or_create(dir.path()).unwrap();
        assert_eq!(first.daemon_id, second.daemon_id);
        assert!(DaemonIdentity::path(dir.path()).exists());

        let r1 = first.relay_machine_id("https://relay-a.example.com");
        let r2 = first.relay_machine_id("https://relay-b.example.com");
        assert_ne!(r1, r2);
        assert!(!r1.contains(&first.daemon_id));

        let mut mutable = first;
        mutable
            .record_alias(dir.path(), "https://relay-a.example.com/", "m-existing")
            .unwrap();
        let reloaded = DaemonIdentity::load_or_create(dir.path()).unwrap();
        assert_eq!(
            reloaded.relay_machine_id("https://relay-a.example.com"),
            "m-existing"
        );
        assert_eq!(reloaded.relay_machine_id("https://relay-b.example.com"), r2);
    }
}
