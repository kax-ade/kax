//! The vendor half of `session.commands` when no agent has spoken: read from disk, briefly cached.
//!
//! See `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §3.3. The read walks
//! every enabled plugin's directory, so it is never done under the state lock and never more than
//! once per `(vendor, cwd)` per [`TTL`]. Only claude has anything on disk
//! (`cadre_daemon_support::claude_commands`); the other vendors answer empty, which the merge turns
//! into CADRE's commands alone.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use cadre_protocol::generated::{SlashCommand, Vendor};

/// How long one read stands. Long enough that a burst of attaches — a reconnect resubscribing
/// every open pane — reads once; short enough that a command file saved while a session sits
/// idle shows up on the next attach without a restart.
const TTL: Duration = Duration::from_secs(30);

/// One read: when it was taken, and what it found.
type Entry = (Instant, Vec<SlashCommand>);

pub struct DiskCommandCache {
    home: PathBuf,
    entries: Mutex<HashMap<(Vendor, String), Entry>>,
}

impl DiskCommandCache {
    #[must_use]
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// The list, reading disk on a blocking thread when the cache is cold or stale.
    pub async fn get(&self, vendor: Vendor, cwd: &str) -> Vec<SlashCommand> {
        if let Some(list) = self.fresh(vendor, cwd) {
            return list;
        }
        let list = if vendor == Vendor::Claude {
            let home = self.home.clone();
            let dir = PathBuf::from(cwd);
            tokio::task::spawn_blocking(move || read_claude(&home, &dir))
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.insert((vendor, cwd.to_string()), (Instant::now(), list.clone()));
        list
    }

    fn fresh(&self, vendor: Vendor, cwd: &str) -> Option<Vec<SlashCommand>> {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        entries
            .get(&(vendor, cwd.to_string()))
            .filter(|(at, _)| at.elapsed() < TTL)
            .map(|(_, list)| list.clone())
    }
}

fn read_claude(home: &Path, cwd: &Path) -> Vec<SlashCommand> {
    cadre_daemon_support::claude_commands::harvest(home, cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The second ask for one `(vendor, cwd)` is answered from memory: a command file written
    /// between the two is not seen until the entry ages out. That is the trade the TTL makes, and
    /// it is asserted so a future "always fresh" change is a decision rather than a drift.
    #[tokio::test]
    async fn a_second_read_inside_the_ttl_is_served_from_memory() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let cache = DiskCommandCache::new(home.path().to_path_buf());
        let first = cache
            .get(Vendor::Claude, &cwd.path().to_string_lossy())
            .await;
        std::fs::create_dir_all(cwd.path().join(".claude/commands")).unwrap();
        std::fs::write(cwd.path().join(".claude/commands/late.md"), "").unwrap();
        let second = cache
            .get(Vendor::Claude, &cwd.path().to_string_lossy())
            .await;
        assert_eq!(first.len(), second.len());
        assert!(!second.iter().any(|c| c.name == "late"));
    }

    /// Nothing on disk speaks for codex or gemini, and the answer says so rather than guessing.
    #[tokio::test]
    async fn only_claude_has_a_disk_list() {
        let home = tempfile::tempdir().unwrap();
        let cache = DiskCommandCache::new(home.path().to_path_buf());
        assert!(cache.get(Vendor::Codex, "/x").await.is_empty());
        assert!(cache.get(Vendor::Gemini, "/x").await.is_empty());
        assert!(
            !cache.get(Vendor::Claude, "/x").await.is_empty(),
            "the built-ins are always there"
        );
    }
}
