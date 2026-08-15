//! Liveness from Claude's `~/.claude/sessions/<pid>.json` registry.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use cadre_protocol::generated::{SessionOccupant, SessionOccupantKind, Vendor};

use super::process::{DefaultProcessProbe, ProcessProbe};
use super::{LiveSessionEntry, LivenessProbe, RegistrySnapshot};

pub struct ClaudeLivenessOptions {
    /// Defaults to `~/.claude/sessions`.
    pub dir: Option<PathBuf>,
    pub processes: Option<Arc<dyn ProcessProbe>>,
    /// How long a stop may take before it is refused. Default 5s.
    pub stop_timeout: Duration,
    /// Poll interval while waiting for a stop. Default 100ms.
    pub stop_poll: Duration,
}

impl Default for ClaudeLivenessOptions {
    fn default() -> Self {
        Self {
            dir: None,
            processes: None,
            stop_timeout: Duration::from_millis(5_000),
            stop_poll: Duration::from_millis(100),
        }
    }
}

/// Liveness from Claude's `~/.claude/sessions/<pid>.json` registry.
///
/// One file per running session: `sessionId` to join on, `pid` to test, `procStart` to defeat pid
/// reuse. Measured 2026-08-08: 21 entries, 21 of 21 pids alive — accurate, not stale residue.
/// Undocumented internals, so every failure degrades to [`RegistrySnapshot::Unknown`], which
/// reports **no occupants** and so reads `dead`.
///
/// **Do not reach for file locks here — measured dead end.** Claude Code *appends and closes* its
/// transcripts: two live sessions whose files had been written less than a second earlier both
/// reported no holders under the Windows Restart Manager. `~/.claude/ide/<port>.lock` is an
/// *editor* registration (its `pid` is the IDE's), and `daemon.lock` is one global supervisor
/// entry. The per-pid session JSON is the only thing that answers this question.
pub struct ClaudeLiveness {
    dir: PathBuf,
    processes: Arc<dyn ProcessProbe>,
    stop_timeout: Duration,
    stop_poll: Duration,
    /// Starts unknown, which means everything reads `dead` until the first successful read.
    ///
    /// That is a real window and it is accepted rather than overlooked: `refresh()` is awaited
    /// during discovery before any summary is emitted, and treating the pre-read state as
    /// `occupied` instead would make every session un-awakenable whenever a refresh is merely slow.
    snapshot: RwLock<RegistrySnapshot>,
}

impl ClaudeLiveness {
    #[must_use]
    pub fn new(opts: ClaudeLivenessOptions) -> Self {
        Self {
            dir: opts.dir.unwrap_or_else(|| {
                crate::home::home_dir().join(".claude").join("sessions")
            }),
            processes: opts
                .processes
                .unwrap_or_else(|| Arc::new(DefaultProcessProbe::new())),
            stop_timeout: opts.stop_timeout,
            stop_poll: opts.stop_poll,
            snapshot: RwLock::new(RegistrySnapshot::unknown("registry not read yet")),
        }
    }

    /// The convenience constructor the tests use: a directory and a probe, everything else default.
    #[must_use]
    pub fn with_dir(dir: impl Into<PathBuf>, processes: Arc<dyn ProcessProbe>) -> Self {
        Self::new(ClaudeLivenessOptions {
            dir: Some(dir.into()),
            processes: Some(processes),
            ..ClaudeLivenessOptions::default()
        })
    }

    async fn read(&self) -> RegistrySnapshot {
        let mut names = match tokio::fs::read_dir(&self.dir).await {
            Ok(names) => names,
            Err(err) => {
                return RegistrySnapshot::unknown(format!(
                    "cannot read {}: {err}",
                    self.dir.display()
                ))
            }
        };

        let mut live: HashMap<String, LiveSessionEntry> = HashMap::new();
        loop {
            let entry = match names.next_entry().await {
                Ok(Some(entry)) => entry,
                // A directory that vanishes mid-walk: everything read so far is still signal, and
                // discarding it would report every live session as `dead`. Same argument as the
                // per-file `continue` below.
                Ok(None) | Err(_) => break,
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.ends_with(".json") {
                continue;
            }
            let parsed = match tokio::fs::read_to_string(entry.path()).await {
                Ok(raw) => parse_entry(&raw),
                Err(_) => None,
            };
            // **Skip the bad entry; keep the rest of the read.** Failing the whole registry here
            // was the cautious move under the original rule, where no-signal read `occupied`.
            // Once no-signal became `dead` (see the type doc) that same line inverted into the
            // most permissive outcome available: one corrupt file would report every live Claude
            // session as `dead`, offering to awaken conversations actively being written. The
            // conversation this entry named still reads `dead` — there is genuinely no signal for
            // it — but nothing else loses the signal it has.
            let Some(parsed) = parsed else { continue };
            if !self.is_entry_live(&parsed) {
                continue;
            }
            live.insert(parsed.session_id.clone(), parsed);
        }
        RegistrySnapshot::Known { live }
    }

    /// Is the process this entry describes still that process?
    ///
    /// The pid alone cannot say. `startedAt` before this machine last booted settles it outright:
    /// whatever holds that pid now, it did not start before the kernel did. That bounds pid reuse
    /// to one uptime rather than forever. Reading the OS's start token here instead would be
    /// correct and unaffordable — this runs for every entry on every refresh.
    fn is_entry_live(&self, entry: &LiveSessionEntry) -> bool {
        if !self.processes.is_alive(entry.pid) {
            return false;
        }
        match entry.started_at {
            None => true,
            Some(started_at) => started_at >= self.processes.booted_at_ms(),
        }
    }

    fn snapshot(&self) -> RegistrySnapshot {
        self.snapshot.read().expect("liveness snapshot").clone()
    }
}

#[async_trait::async_trait]
impl LivenessProbe for ClaudeLiveness {
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant> {
        // Not this probe's vendor, or a registry that would not read: no signal, therefore `dead`.
        // `None` here is "nothing seen", never "nothing running" — the difference is what §6 covers.
        if vendor != Vendor::Claude {
            return None;
        }
        let guard = self.snapshot.read().expect("liveness snapshot");
        let RegistrySnapshot::Known { live } = &*guard else {
            return None;
        };
        let entry = live.get(native_id)?;
        Some(SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(entry.pid),
            proc_start: entry.proc_start.clone(),
            cwd: entry.cwd.clone(),
            detail: None,
        })
    }

    async fn refresh(&self) -> bool {
        let next = self.read().await;
        let mut guard = self.snapshot.write().expect("liveness snapshot");
        let changed = !guard.same_as(&next);
        *guard = next;
        changed
    }

    async fn stop(&self, _vendor: Vendor, occupant: &SessionOccupant) -> Option<String> {
        let pid = occupant.pid;
        if occupant.kind != SessionOccupantKind::Process || pid.is_none() {
            return Some(
                "nothing nameable is running this session, so there is nothing to stop".into(),
            );
        }
        let pid = pid.expect("checked above");
        // **Not in the TypeScript, and the reason it is here is a defect in it.** `parseEntry`
        // accepts any `number` as a pid, so a corrupt or hostile `~/.claude/sessions/*.json` can
        // publish `pid: 0` or `pid: -1`. On POSIX those are *group* selectors — `kill(0, SIGTERM)`
        // signals every process in cadred's own process group, `kill(-1, …)` every process the
        // user can signal. Refusing is the only outcome that is not catastrophic, and no test
        // asserts the other one.
        if pid <= 0 {
            return Some(format!(
                "pid {pid} is not a process id; refusing to signal it"
            ));
        }

        // **Re-verified before anything is signalled**, not only afterwards. The occupant was
        // captured from a snapshot that may be seconds old; if that process exited and its pid was
        // reused in the interval, signalling it would end an unrelated program. Re-reading the
        // registry answers it with the vendor's own token, compared against itself — the one
        // comparison that token supports.
        self.refresh().await;
        let current = match self.snapshot() {
            RegistrySnapshot::Known { live } => {
                live.into_values().find(|entry| entry.pid == pid)
            }
            RegistrySnapshot::Unknown { .. } => None,
        };
        let Some(current) = current else {
            return None; // already gone; nothing to stop
        };
        if let (Some(seen), Some(now)) = (occupant.proc_start.as_deref(), current.proc_start.as_deref())
        {
            if seen != now {
                return Some(format!(
                    "pid {pid} is no longer the process CADRE saw; refusing to stop it"
                ));
            }
        }

        // Captured before the signal so the post-stop comparison has something to compare against.
        let before = self.processes.start_token_of(pid).await;
        if !self.processes.is_alive(pid) {
            return None;
        }
        if !self.processes.request_stop(pid) {
            return Some(if cfg!(windows) {
                format!(
                    "CADRE cannot ask pid {pid} to stop gracefully on Windows — the only stop \
                     available there kills it mid-write, which is how transcripts get truncated. \
                     Close that session yourself, then try again"
                )
            } else {
                format!("could not signal pid {pid}; it may belong to another user")
            });
        }

        let deadline = Instant::now() + self.stop_timeout;
        // Waited for, not assumed: a CLI mid-write has to finish its line or the transcript is
        // truncated, which is the corruption this whole design exists to avoid.
        while Instant::now() < deadline {
            tokio::time::sleep(self.stop_poll).await;
            if !self.processes.is_alive(pid) {
                return None;
            }
            let now = self.processes.start_token_of(pid).await;
            // The pid is alive but is a *different* process: the original exited and the number was
            // reused. That counts as stopped, and without this check it would count as unstoppable.
            if let (Some(before), Some(now)) = (before.as_deref(), now.as_deref()) {
                if before != now {
                    return None;
                }
            }
        }
        Some(format!(
            "pid {pid} did not stop within {}ms; refusing to force-kill it",
            self.stop_timeout.as_millis()
        ))
    }
}

/// `parseEntry` from `liveness.ts:307`.
///
/// A row without a numeric `pid` or a non-empty string `sessionId` is not an entry. Everything
/// else is optional and is dropped when it is the wrong type, rather than failing the row —
/// the registry is an undocumented vendor internal and a new field of an unexpected shape must
/// not blind the probe.
fn parse_entry(raw: &str) -> Option<LiveSessionEntry> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    let row = value.as_object()?;
    // `as_i64` where the TypeScript has `typeof === "number"`: a pid is an integer, and a
    // fractional one is corruption rather than a pid to try. The TypeScript would carry `1.5`
    // through to `process.kill`, which throws.
    let pid = row.get("pid")?.as_i64()?;
    let session_id = row.get("sessionId")?.as_str()?;
    if session_id.is_empty() {
        return None;
    }
    Some(LiveSessionEntry {
        pid,
        session_id: session_id.to_string(),
        cwd: row.get("cwd").and_then(|v| v.as_str()).map(str::to_string),
        started_at: row.get("startedAt").and_then(serde_json::Value::as_i64),
        proc_start: row
            .get("procStart")
            .and_then(|v| v.as_str())
            .map(str::to_string),
    })
}

/// Where this probe reads from. Exposed for the composition root's diagnostics.
impl ClaudeLiveness {
    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}
