//! Liveness for Codex, and the vendor dispatcher.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use cadre_protocol::generated::{SessionOccupant, SessionOccupantKind, Vendor};

use super::process::{stop_pid, DefaultProcessProbe, ProcessProbe};
use super::StopRefusal;
use super::{LiveSessionEntry, LivenessProbe, RegistrySnapshot};

pub struct CodexLivenessOptions {
    /// Defaults to `~/.codex/thread-writer-locks`.
    pub dir: Option<PathBuf>,
    pub processes: Option<Arc<dyn ProcessProbe>>,
    /// How long a stop may take before it is refused. Default 5s.
    pub stop_timeout: Duration,
    /// Poll interval while waiting for a stop. Default 100ms.
    pub stop_poll: Duration,
}

impl Default for CodexLivenessOptions {
    fn default() -> Self {
        Self {
            dir: None,
            processes: None,
            stop_timeout: Duration::from_millis(5_000),
            stop_poll: Duration::from_millis(100),
        }
    }
}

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
/// 1. **It names no pid in its name or its contents** (the file is zero bytes), and Codex's own
///    command lines carry no thread id either — measured: `codex mcp-server -c …`, and the
///    desktop app's `codex.exe app-server …` — so neither the file nor process enumeration can
///    supply one. **The handle can.** The writer keeps the lock file *open* for as long as it
///    holds the thread (measured 2026-09-02: an exclusive open of a live lock fails with a
///    sharing violation, and the Windows Restart Manager names `codex.exe` as the holder), so
///    [`ProcessProbe::holders_of`] is asked on every refresh. One holder makes the occupant a
///    `process` with a pid; no answer, or an ambiguous one, leaves it `unnamed` as before.
/// 2. **The lock covers the writing window, not the process lifetime.** `codex exec` released it
///    while still alive. Interactive sessions appear to hold it throughout, but this is an
///    undocumented internal and absence stays a *default* rather than a conclusion.
///
/// The file-*lock* route was tried first and measured dead: the `.lock` files hold no OS lock this
/// can observe — they open `r+` and even rename successfully while their session is live (Windows
/// `FILE_SHARE_DELETE`) — so presence plus the open handle, not lock acquisition, is the signal.
pub struct CodexLiveness {
    dir: PathBuf,
    processes: Arc<dyn ProcessProbe>,
    stop_timeout: Duration,
    stop_poll: Duration,
    /// Starts unknown, so nothing reads `dead`-with-signal before the first successful read.
    snapshot: RwLock<RegistrySnapshot>,
}

impl CodexLiveness {
    #[must_use]
    pub fn new(opts: CodexLivenessOptions) -> Self {
        Self {
            dir: opts.dir.unwrap_or_else(|| {
                crate::home::home_dir()
                    .join(".codex")
                    .join("thread-writer-locks")
            }),
            processes: opts
                .processes
                .unwrap_or_else(|| Arc::new(DefaultProcessProbe::new())),
            stop_timeout: opts.stop_timeout,
            stop_poll: opts.stop_poll,
            snapshot: RwLock::new(RegistrySnapshot::unknown(
                "thread-writer locks not read yet",
            )),
        }
    }

    /// The convenience constructor the tests use: a directory and a probe, everything else default.
    #[must_use]
    pub fn with_dir(dir: impl Into<PathBuf>, processes: Arc<dyn ProcessProbe>) -> Self {
        Self::new(CodexLivenessOptions {
            dir: Some(dir.into()),
            processes: Some(processes),
            ..CodexLivenessOptions::default()
        })
    }

    fn snapshot(&self) -> RegistrySnapshot {
        self.snapshot.read().expect("codex snapshot").clone()
    }

    /// The threads this pid holds the lock for, or `None` when the directory could not be read.
    ///
    /// `None` and an empty list are different answers and `stop` treats them differently: an
    /// empty list is "released, nothing to stop", and an unreadable directory is "cannot say",
    /// which is a reason to refuse rather than to report success.
    fn threads_held_by(&self, pid: i64) -> Option<Vec<String>> {
        match self.snapshot() {
            RegistrySnapshot::Known { live } => {
                let mut held: Vec<String> = live
                    .values()
                    .filter(|entry| entry.pid == pid)
                    .map(|entry| entry.session_id.clone())
                    .collect();
                held.sort();
                Some(held)
            }
            RegistrySnapshot::Unknown { .. } => None,
        }
    }
}

/// The occupant a Codex lock resolves to, given whoever the OS said holds it.
///
/// Exactly one holder names the process. Zero is *not* `dead` here — on purpose, and not from
/// caution about the API: a lock nobody holds is most likely a crash's residue, but "the OS
/// could see no holder" and "no process holds it" are the same answer on a platform where the
/// walk was silently incomplete, and reading either as awakenable would be the second-writer
/// risk §6 exists to catch. It stays `unnamed`, which is what it was before the question was
/// asked. More than one holder is ambiguous and stays `unnamed` for the same reason: offering to
/// stop one of two processes is offering to stop the wrong one half the time.
fn pid_from_holders(holders: Option<Vec<i64>>) -> i64 {
    match holders.as_deref() {
        Some([pid]) if *pid > 0 => *pid,
        _ => 0,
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
        let entry = live.get(native_id)?;
        if entry.pid > 0 {
            return Some(SessionOccupant {
                kind: SessionOccupantKind::Process,
                pid: Some(entry.pid),
                // Codex publishes neither. The pid came from the OS, which knows the process's
                // cwd too, but reading another process's working directory is a PEB walk on
                // Windows and nothing this question is worth.
                proc_start: None,
                cwd: None,
                // The one thing the OS *will* say cheaply — which, for a lock the Restart Manager
                // attributed to `codex.exe`, is the name the warning wants.
                process_name: self.processes.name_of(entry.pid),
                detail: None,
            });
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
            process_name: None,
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

        let mut lock_entries: Vec<(String, PathBuf)> = Vec::new();
        while let Ok(Some(entry)) = names.next_entry().await {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // `.coordination.lock` is the directory's own guard, not a thread. A dotfile can never
            // be a thread id, so this excludes it without hard-coding the name.
            if !name.ends_with(".lock") || name.starts_with('.') {
                continue;
            }
            let thread_id = name[..name.len() - ".lock".len()].to_string();
            lock_entries.push((thread_id, entry.path()));
        }

        // Asked every refresh rather than cached from the last one, batched across all lock files
        // in the directory so stale locks do not multiply OS handle walks. A lock file is created
        // by its holder and removed when released, so its holder cannot change while it exists —
        // but the same thread can be released and re-taken by a different process between two
        // sweeps, and a cached pid would then name a process that has moved on.
        let paths: Vec<PathBuf> = lock_entries.iter().map(|(_, p)| p.clone()).collect();
        let holders_batch = self.processes.holders_of_batch(&paths).await;
        let mut prepared_pids = std::collections::HashSet::new();
        let mut live: HashMap<String, LiveSessionEntry> =
            HashMap::with_capacity(lock_entries.len());
        for ((thread_id, _), holders) in lock_entries.into_iter().zip(holders_batch) {
            let pid = pid_from_holders(holders);
            if pid > 0 && prepared_pids.insert(pid) {
                self.processes.prepare_name(pid).await;
            }
            live.insert(
                thread_id.clone(),
                LiveSessionEntry {
                    // 0 when the OS could not name a single holder: the shared snapshot shape
                    // requires a pid, and 0 is used rather than a real-looking number so nothing
                    // can mistake it for something to signal. `occupant_of` renders it `unnamed`.
                    pid,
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
                // Equal sizes plus "every new id was already known *with the same pid*" implies
                // the maps are equal. The pid is part of the answer now: a lock whose holder
                // became nameable between two sweeps changes what the client is told.
                before.len() != live.len()
                    || live
                        .iter()
                        .any(|(id, entry)| before.get(id).is_none_or(|b| b.pid != entry.pid))
            }
        };
        *guard = RegistrySnapshot::Known { live };
        changed
    }

    async fn stop(
        &self,
        _vendor: Vendor,
        native_id: &str,
        occupant: &SessionOccupant,
        kill: bool,
    ) -> Option<StopRefusal> {
        let pid =
            match (occupant.kind, occupant.pid) {
                (SessionOccupantKind::Process, Some(pid)) => pid,
                // Deliberately refuses rather than guessing. Stopping requires naming, and every
                // `codex.exe` command line measured carries no thread id — so the only way to "stop
                // it" would be to kill a process picked by vendor name, which could be any of the
                // user's other sessions.
                _ => return Some(StopRefusal::fixed(
                    "CADRE can see that a codex process holds this conversation but cannot tell \
                     which one, so it will not stop it for you — close that codex session and try \
                     again",
                )),
            };
        if pid <= 0 {
            return Some(StopRefusal::fixed(format!(
                "pid {pid} is not a process id; refusing to signal it"
            )));
        }

        // **Re-verified before anything is signalled, against the thread and not just the pid.**
        // The occupant names a pid, and a pid is not a conversation: re-read the locks, then
        // require the pid to still hold *this* thread's:
        //
        // - the lock released and nothing new taken: nothing to stop, and nothing is signalled;
        // - the same process moved on to another thread (an interactive `codex` after `/new`):
        //   this conversation is free, and stopping the pid would end the *other* one;
        // - the pid reused by an unrelated program: it holds no codex lock at all, so it is
        //   never signalled - which is the check `procStart` does for Claude, done with the lock.
        //
        // Asked by id rather than inferred from the previous snapshot, because a refresh can land
        // between the caller reading the occupant and this method reading the snapshot, and an
        // inference from "what the pid held last time" would then be about the wrong time.
        self.refresh().await;
        let Some(held) = self.threads_held_by(pid) else {
            // An unreadable directory is *no answer*, not an empty one. Reporting success here
            // would let the take-over proceed to a second writer on the strength of a read that
            // failed, so it is refused - the one place `Unknown` is not read as `dead`.
            return Some(StopRefusal::fixed(format!(
                "CADRE could not read codex's lock directory ({}) to confirm what pid {pid} is \
                 running, so it will not stop it — check the directory and try again",
                self.dir.display()
            )));
        };
        if !held.iter().any(|thread| thread == native_id) {
            return None; // released; whatever the pid runs now, it is not this conversation
        }
        // **One process, many conversations — the Codex desktop app.** Its `app-server` holds
        // every open thread's lock (measured: pid 101676 held the lock this feature was written
        // against, and is the app). Stopping it would end all of them to free one, which is not
        // what the reader asked for and not something to do on their behalf.
        if held.len() > 1 {
            return Some(StopRefusal::fixed(holds_others(pid, held.len())));
        }

        stop_pid(
            self.processes.as_ref(),
            pid,
            self.stop_timeout,
            self.stop_poll,
            kill,
        )
        .await
    }
}

/// The refusal for a pid that holds `held` thread locks, `held >= 2`.
fn holds_others(pid: i64, held: usize) -> String {
    let others = held - 1;
    format!(
        "pid {pid} is running {others} other codex conversation{} as well as this one, so \
         stopping it would end those too — close this conversation in that codex instead, then \
         try again",
        if others == 1 { "" } else { "s" }
    )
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
        self.probes.get(&vendor)?.occupant_of(vendor, native_id)
    }

    async fn refresh(&self) -> bool {
        // `Promise.all` — concurrent, not sequential. Two probes reading two directories have no
        // reason to wait for each other, and `refresh` is on the discovery interval's critical
        // path.
        let results =
            futures::future::join_all(self.probes.values().map(|probe| probe.refresh())).await;
        results.into_iter().any(|changed| changed)
    }

    async fn stop(
        &self,
        vendor: Vendor,
        native_id: &str,
        occupant: &SessionOccupant,
        kill: bool,
    ) -> Option<StopRefusal> {
        match self.probes.get(&vendor) {
            None => Some(StopRefusal::fixed(format!(
                "this daemon cannot stop a {} process",
                vendor_name(vendor)
            ))),
            Some(probe) => probe.stop(vendor, native_id, occupant, kill).await,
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
