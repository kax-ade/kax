//! Is anything executing a conversation this daemon does not execute itself?
//!
//! Port of `packages/daemon/src/liveness.ts` and `liveness-codex.ts`. The doc comments there are
//! the design argument and are reproduced on the items they belong to; what follows is only what
//! changed in the translation.
//!
//! **The governing rule is that absence of a live process is a default, not a conclusion.** A
//! registry that cannot be read produces `None`, i.e. `dead` — reversing the design's original
//! rule, which made no-signal read `occupied`. Being wrong toward `occupied` blocks a legitimate
//! user with no recourse; being wrong toward `dead` risks a second writer, which divergence
//! detection (design §6) already watches for and which the user can cause anyway by opening a
//! terminal.
//!
//! # What the port changed
//!
//! * **`refresh` takes `&self`.** The TypeScript mutates the probe instance behind whatever
//!   references exist; `&mut self` would push that serialisation onto every caller and change
//!   the contract. The snapshot lives behind a `RwLock` so `occupant_of` stays cheap and
//!   non-blocking on the emit path, which is what `occupantOf`'s "synchronous on purpose"
//!   comment is protecting.
//! * **`bootedAtMs` is computed once per probe rather than per call.** `Date.now() -
//!   os.uptime() * 1000` re-derives a constant and jitters by milliseconds each time, and
//!   `isEntryLive` compares `startedAt >= bootedAtMs` — so an entry recorded within a few ms of
//!   boot can flip between refreshes purely from that jitter. Caching removes a source of
//!   nondeterminism; it cannot introduce one, because the value it caches does not change.
//! * **A non-positive pid is refused rather than signalled.** See [`claude::ClaudeLiveness::stop`];
//!   this is the one place the port declines to reproduce the TypeScript exactly, and the reason
//!   is that reproducing it would send `SIGTERM` to a process *group*.

mod claude;
mod codex;
mod process;

#[cfg(test)]
mod tests;

use std::collections::HashMap;

use cadre_protocol::generated::{SessionOccupant, Vendor};

pub use claude::{ClaudeLiveness, ClaudeLivenessOptions};
pub use codex::{CodexLiveness, CodexLivenessOptions, VendorLiveness};
pub use process::{
    cwd_of, executable_of, is_running, running_executables, start_token, terminate,
    DefaultProcessProbe, ProcessProbe,
};

/// Why a stop did not happen, and whether a **forced** stop could make it happen.
///
/// `forceable` is true only for the refusals `stop_pid` reaches after the process was identified
/// and re-verified: the graceful request could not be delivered (always, on Windows) or was ignored
/// past the deadline. Every other refusal - nothing nameable, a pid the registry now describes
/// differently, a Codex app-server running other conversations - would be refused again by a
/// forced stop, so offering one would only be a second way to read the same sentence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StopRefusal {
    pub message: String,
    pub forceable: bool,
}

impl StopRefusal {
    /// A refusal a forced stop would repeat.
    #[must_use]
    pub fn fixed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            forceable: false,
        }
    }

    /// The process is the right one and would not stop when asked; a forced stop can end it.
    #[must_use]
    pub fn forceable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            forceable: true,
        }
    }
}

/// What is executing a vendor conversation, and how to make it stop.
///
/// `stop` resolves to `None` when the process stopped, or to a [`StopRefusal`] when it did not.
/// An unstoppable process is a reason to refuse rather than an obstacle to route around, **unless
/// the caller passes `kill`** - which only a person who was warned that the process will be ended
/// mid-write can ask for.
#[async_trait::async_trait]
pub trait LivenessProbe: Send + Sync {
    /// What is executing this vendor conversation right now, or `None` for "nothing that I can
    /// see", which the caller reads as `dead`.
    ///
    /// Synchronous and cached on purpose: state is stamped onto every summary the daemon emits,
    /// and emitting is a synchronous path. [`LivenessProbe::refresh`] is what does the I/O.
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant>;

    /// Re-read the underlying registries. Returns true when the answer for anything changed.
    async fn refresh(&self) -> bool;

    /// Stop the process named by a `process` occupant, the way design §5(b) requires: ask,
    /// **wait** so a CLI mid-write finishes its line, then verify it is gone by `pid` *and* its
    /// start token.
    ///
    /// `native_id` is the conversation the stop is about - the id [`LivenessProbe::occupant_of`]
    /// was asked with. The occupant alone names a pid, and a pid is not a conversation: one Codex
    /// process holds one lock per thread it runs and can move between threads, so a probe has to
    /// re-read and confirm the pid still holds *this* one before it signals anything.
    ///
    /// `kill` escalates a graceful stop that failed to a forced one (`TerminateProcess`, `SIGKILL`).
    /// It never skips the re-verification: a forced stop of the wrong pid is the worst outcome
    /// this module can produce.
    async fn stop(
        &self,
        vendor: Vendor,
        native_id: &str,
        occupant: &SessionOccupant,
        kill: bool,
    ) -> Option<StopRefusal>;
}

/// One `~/.claude/sessions/<pid>.json` entry, reduced to the fields that answer liveness.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveSessionEntry {
    pub pid: i64,
    /// The vendor-native session id — what a transcript's stem and a `--resume` argument name.
    pub session_id: String,
    pub cwd: Option<String>,
    /// Wall-clock ms the vendor recorded for the process start.
    pub started_at: Option<i64>,
    /// The vendor's own start-time token, when it publishes one. Opaque: its units are
    /// undocumented and it drifts between CLI versions (measured: 8 of 23 entries carried it), so
    /// it is only ever compared against *itself* across two reads of the registry, never
    /// interpreted.
    pub proc_start: Option<String>,
}

/// What one registry read established.
///
/// `Unknown` is not an error case to be logged and ignored — it is the answer that makes every
/// conversation it covers report **no occupant**, which reads `dead`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistrySnapshot {
    Unknown {
        reason: String,
    },
    Known {
        live: HashMap<String, LiveSessionEntry>,
    },
}

impl RegistrySnapshot {
    fn unknown(reason: impl Into<String>) -> Self {
        Self::Unknown {
            reason: reason.into(),
        }
    }

    fn is_known(&self) -> bool {
        matches!(self, Self::Known { .. })
    }

    /// `sameSnapshot` from `liveness.ts:321`.
    ///
    /// Two unknown snapshots are "the same" whatever their reasons say: the reason is diagnostic
    /// text, and treating a changed message as a state change would make `refresh()` report a
    /// change on every poll of a directory that does not exist.
    fn same_as(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Unknown { .. }, Self::Unknown { .. }) => true,
            (Self::Known { live: a }, Self::Known { live: b }) => {
                if a.len() != b.len() {
                    return false;
                }
                a.iter().all(|(id, entry)| {
                    b.get(id)
                        .is_some_and(|o| o.pid == entry.pid && o.proc_start == entry.proc_start)
                })
            }
            _ => false,
        }
    }
}
