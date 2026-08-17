//! Liveness for Codex, and the vendor dispatcher.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use cadre_protocol::generated::{SessionOccupant, SessionOccupantKind, Vendor};

use super::{LiveSessionEntry, LivenessProbe, RegistrySnapshot};

/// Liveness for Codex, from `~/.codex/thread-writer-locks/<threadId>.lock`.
///
/// **This exists because "Codex publishes nothing" turned out to be false, and the consequence of
/// believing it was severe**: with no signal, every Codex conversation reads `occupied` forever
/// under the cautious rule, so none is ever awakenable — strictly worse than the read-only mirror
/// it replaced. Cautious-on-unknown is right for a *transient* gap and wrong as a permanent state.
///
/// Measured on `codex-cli 0.147.0`, 2026-08-12, by running one `codex exec` and sampling the
/// directory every 3s:
///
/// - two lock files at rest, against **730** rollout files in `~/.codex/sessions` — so they are
///   not accumulated residue, they are cleaned up;
/// - a third appeared within 3s of the run starting, and was **gone by 9s**, before the process
///   itself exited (4 processes at 9s, 3 at 12s);
/// - the surviving pair are real: one is dated to the minute a still-running `codex.exe` started.
///
/// So the file's *existence* means a writer holds that thread. Two limits follow, and both are
/// reported rather than smoothed over:
///
/// 1. **It names no pid**, so an occupant here is `unnamed`: CADRE can say something is running
///    the conversation and cannot offer to stop it by name. (Codex's own command lines carry no
///    thread id either — measured: `codex mcp-server -c …` — so process enumeration cannot supply
///    one.)
/// 2. **The lock covers the writing window, not the process lifetime.** `codex exec` released it
///    while still alive. Interactive sessions appear to hold it throughout, but this is an
///    undocumented internal and absence stays a *default* rather than a conclusion.
///
/// The file-lock route was tried first and measured dead: the `.lock` files hold no OS lock this
/// can observe — they open `r+` and even rename successfully while their session is live — so
/// presence, not lock acquisition, is the signal.
pub struct CodexLiveness {
    dir: PathBuf,
    /// Starts unknown, so nothing reads `dead`-with-signal before the first successful read.
    snapshot: RwLock<RegistrySnapshot>,
}

impl CodexLiveness {
    #[must_use]
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self {
            dir: dir.unwrap_or_else(|| {
                crate::home::home_dir()
                    .join(".codex")
                    .join("thread-writer-locks")
            }),
            snapshot: RwLock::new(RegistrySnapshot::unknown(
                "thread-writer locks not read yet",
            )),
        }
    }

    #[must_use]
    pub fn with_dir(dir: impl Into<PathBuf>) -> Self {
        Self::new(Some(dir.into()))
    }
}

#[async_trait::async_trait]
impl LivenessProbe for CodexLiveness {
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant> {
        // A directory that would not read is *no signal*, which is `dead` — not a cautious
        // `occupied`.
        if vendor != Vendor::Codex {
            return None;
        }
        let guard = self.snapshot.read().expect("codex snapshot");
        let RegistrySnapshot::Known { live } = &*guard else {
            return None;
        };
        if !live.contains_key(native_id) {
            return None;
        }
        Some(SessionOccupant {
            // **Found**, and unnameable — not "cannot tell". The lock proves a writer holds this
            // thread; what is missing is only which process, and the copy has to keep those apart.
            kind: SessionOccupantKind::Unnamed,
            detail: Some(
                "a codex process holds this conversation's writer lock, though CADRE cannot see \
                 which one"
                    .into(),
            ),
            pid: None,
            proc_start: None,
            cwd: None,
        })
    }

    async fn refresh(&self) -> bool {
        let mut names = match tokio::fs::read_dir(&self.dir).await {
            Ok(names) => names,
            Err(err) => {
                let mut guard = self.snapshot.write().expect("codex snapshot");
                let changed = guard.is_known();
                *guard =
                    RegistrySnapshot::unknown(format!("cannot read {}: {err}", self.dir.display()));
                return changed;
            }
        };

        let mut live: HashMap<String, LiveSessionEntry> = HashMap::new();
        while let Ok(Some(entry)) = names.next_entry().await {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // `.coordination.lock` is the directory's own guard, not a thread. A dotfile can never
            // be a thread id, so this excludes it without hard-coding the name.
            if !name.ends_with(".lock") || name.starts_with('.') {
                continue;
            }
            let thread_id = name[..name.len() - ".lock".len()].to_string();
            live.insert(
                thread_id.clone(),
                LiveSessionEntry {
                    // `pid` is a required field of the shared snapshot shape and Codex publishes
                    // none. 0 is used rather than a real-looking number so nothing can mistake it
                    // for something to signal; the occupant this produces is `unnamed` and carries
                    // no pid at all.
                    pid: 0,
                    session_id: thread_id,
                    cwd: None,
                    started_at: None,
                    proc_start: None,
                },
            );
        }

        let mut guard = self.snapshot.write().expect("codex snapshot");
        let changed = match &*guard {
            RegistrySnapshot::Unknown { .. } => true,
            RegistrySnapshot::Known { live: before } => {
                // Equal sizes plus "every new id was already known" implies the sets are equal;
                // the TypeScript relies on the same argument.
                before.len() != live.len() || live.keys().any(|id| !before.contains_key(id))
            }
        };
        *guard = RegistrySnapshot::Known { live };
        changed
    }

    async fn stop(&self, _vendor: Vendor, _occupant: &SessionOccupant) -> Option<String> {
        // Deliberately refuses rather than guessing. Stopping requires naming, and every
        // `codex.exe` command line measured carries no thread id — so the only way to "stop it"
        // would be to kill a process picked by vendor name, which could be any of the user's other
        // sessions.
        Some(
            "CADRE can see that a codex process holds this conversation but cannot tell which \
             one, so it will not stop it for you — close that codex session and try again"
                .into(),
        )
    }
}

/// Dispatch to the probe that owns a vendor. Refreshes all of them; the roster spans vendors.
#[derive(Default)]
pub struct VendorLiveness {
    probes: HashMap<Vendor, Arc<dyn LivenessProbe>>,
}

impl VendorLiveness {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn with(mut self, vendor: Vendor, probe: Arc<dyn LivenessProbe>) -> Self {
        self.probes.insert(vendor, probe);
        self
    }
}

#[async_trait::async_trait]
impl LivenessProbe for VendorLiveness {
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant> {
        // No probe for a vendor is no signal, which is `dead`. Blocking every session of an
        // unprobed vendor forever would be caution with no recourse, and §6 is what covers the
        // risk.
        self.probes
            .get(&vendor)?
            .occupant_of(vendor, native_id)
    }

    async fn refresh(&self) -> bool {
        // `Promise.all` — concurrent, not sequential. Two probes reading two directories have no
        // reason to wait for each other, and `refresh` is on the discovery interval's critical
        // path.
        let results =
            futures::future::join_all(self.probes.values().map(|probe| probe.refresh())).await;
        results.into_iter().any(|changed| changed)
    }

    async fn stop(&self, vendor: Vendor, occupant: &SessionOccupant) -> Option<String> {
        match self.probes.get(&vendor) {
            None => Some(format!(
                "this daemon cannot stop a {} process",
                vendor_name(vendor)
            )),
            Some(probe) => probe.stop(vendor, occupant).await,
        }
    }
}

/// The wire spelling of a vendor, for the one message that interpolates it.
///
/// The protocol's table, not a local `match`. A liveness probe exists per vendor and this string
/// only ever reaches a refusal sentence, so a drifted spelling here would be invisible until
/// somebody read "this daemon cannot stop a Gemini process" and went looking for a vendor by that
/// name.
fn vendor_name(vendor: Vendor) -> &'static str {
    cadre_protocol::binding::vendor_wire_name(vendor)
}
