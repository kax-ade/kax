//! The liveness question, as the manager consumes it — the trait only.
//!
//! The *implementation* (`packages/daemon/src/liveness.ts`: reading `~/.claude/sessions/<pid>.json`,
//! the Codex variant, the stop-and-verify sequence) is a separate crate and is deliberately not
//! reproduced here. What the manager needs is three methods and one rule, and the rule is the part
//! worth carrying:
//!
//! **No probe configured is no signal, and no signal reads `dead`.** `dead` is writable, so the
//! cautious-looking alternative — treating absence as "something might be running it" — would make
//! every discovered conversation permanently read-only, which is the old model's defect. What makes
//! `dead`-by-default safe is not the probe but divergence detection (design §6), which is watching
//! either way.

use cadre_protocol::generated::{SessionOccupant, Vendor};

pub use cadre_daemon_support::liveness::StopRefusal;

#[async_trait::async_trait]
pub trait LivenessProbe: Send + Sync {
    /// What is executing this vendor conversation right now, or `None` for "nothing that I can see".
    ///
    /// Synchronous and cached on purpose: state is stamped onto every summary the daemon emits, and
    /// emitting is a synchronous path. [`LivenessProbe::refresh`] is what does the I/O.
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant>;

    /// Re-read the underlying registries. `true` when the answer for anything changed.
    async fn refresh(&self) -> bool;

    /// Stop the process named by a `process` occupant: ask, **wait** so a CLI mid-write finishes its
    /// line, then verify it is gone by pid *and* its start token.
    ///
    /// `None` when it stopped, or a [`StopRefusal`] when it did not. An unstoppable process is a
    /// reason to stop rather than an obstacle to route around, so callers refuse rather than
    /// escalate to a kill - **unless `kill` is set**, which only `session.takeover { kill: true }`
    /// sets, and only a person who was warned the process ends mid-write can send.
    ///
    /// `native_id` is the conversation this stop is *about* — the same id `occupant_of` was asked
    /// with — and it is here because the occupant alone cannot say. A `SessionOccupant` names a pid;
    /// one Codex process holds one lock per thread it is running and can move between threads, so
    /// "stop the pid that held this conversation a moment ago" is only safe once the probe has
    /// re-read its registry and confirmed the pid still holds *this* conversation and no other.
    async fn stop(
        &self,
        vendor: Vendor,
        native_id: &str,
        occupant: SessionOccupant,
        kill: bool,
    ) -> Option<StopRefusal>;
}
