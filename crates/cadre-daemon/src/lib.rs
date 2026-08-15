//! The session state machine — `packages/daemon/src/manager.ts` (3,486 lines), `session.ts`,
//! `registry.ts` and `contact-channel.ts`.
//!
//! # Ownership: one mutex, an outbox, and no lock across an await
//!
//! The TypeScript is a graph of shared mutable maps mutated from three directions at once — a
//! command handler, an agent's event pump, and a timer callback — and it is correct only because
//! Node runs all three on one thread. Rust has to choose. The two candidates were an actor (one
//! task owns the state, everything else sends messages) and `Arc<Mutex<State>>`. This crate is the
//! second, for a reason that is about *observable behaviour* rather than taste:
//!
//! **Most of the manager's surface is synchronous, and that synchronicity is load-bearing.**
//! `turn.acquire` emits the new holder before `handle` returns; `role.grant` re-emits presence
//! before it returns; `session.list` replies inline. The ~20 test files assert on exactly that —
//! `mgr.handle(...)` followed immediately by an assertion on the collected events. An actor makes
//! every one of those a round trip through a channel, so either every call site learns to await a
//! reply (changing the shape of the code that is being ported) or the answer arrives after the
//! caller has moved on (changing the behaviour). Neither is a port.
//!
//! The mutex is safe because of two rules that are enforced by the *shape* of the code, and both
//! are the reason a lock here is not the deadlock trap it usually is:
//!
//! 1. **The lock is never held across an `.await`.** Every async thing the manager does to an agent
//!    — `send`, `respond_permission`, `stop`, `set_model` — is done through an `Arc<dyn
//!    AgentSession>` *cloned out from under the lock*, with the guard dropped first. There is no
//!    `tokio::sync::Mutex` here because there is nothing to hold one for.
//!
//! 2. **Nothing is emitted while the lock is held.** State mutation pushes onto
//!    [`state::Outbox`]; the public method drops the guard and *then* delivers. This is not
//!    tidiness: in the TypeScript the event handlers re-enter the manager (`RelayForwarder` calls
//!    `listSessionSummaries` from inside an `onEvent`), and a re-entrant `std::sync::Mutex` lock is
//!    a deadlock rather than a re-entrancy bug you can see. The outbox makes re-entrancy free.
//!
//! ## What was inverted rather than locked
//!
//! `crates/cadre-claude-sdk/src/session.rs` records a hand-off race whose resolution was to change
//! *who records* rather than to add a lock. The same shape appears here twice, and is answered the
//! same way both times:
//!
//! - **A session's teardown is recorded by the pump, not by the caller.** In TypeScript,
//!   `SessionManager.stop` deletes the map entry and *then* awaits the agent, so the `onClose` that
//!   emits the ended lifecycle runs against a `Session` the map no longer holds — it works only
//!   because the closure captured the object. Reproduced here by `stop` parking the removed session
//!   in [`state::State::closing`], where `finish_session` (which runs on the pump task, the one
//!   party that knows the stream is really finished) finds it. The alternative — having `stop` emit
//!   the ended lifecycle itself — has an interleaving where the pump emits it too.
//!
//! - **A refused permission decision is rolled back against an epoch, not against an object.**
//!   `unrecordDecision` in TypeScript compares the `Session` it was handed with the one registered
//!   now, to tell "the conversation was rebound" from "the CLI exited". Here each registration
//!   takes a monotonic `epoch`, and the rollback compares numbers. Same verdict, no need for the
//!   dying object to stay reachable.
//!
//! # Injected dependencies
//!
//! Every clock, timer and id generator is injected, exactly as in the TypeScript, and for the same
//! reason: a test that has to wait 30 seconds for an escalation grace period is a test nobody runs.
//! See [`Deps`].
//!
//! # Ported, and not ported
//!
//! This crate is one pass over the manager's arbitration core. It is complete for what it claims
//! and silent about the rest — a stub with the right signature is worse than a missing function,
//! because it reads as done.
//!
//! **Ported:** the adapter registry; the per-session event stream, replay ring and sender
//! attribution; the connection/presence table; roles (per-session grants over machine-level share
//! defaults) and their enforcement at every write gate; the turn lease including take-over; the
//! derived session state (`alive`/`dead`/`occupied`) and the publishable summary; discovered
//! mirrors (deferred registration, materialisation, LRU eviction); write-intent awakening; the
//! permission ledger (pending set, first-wins audit, withdrawal, rollback) and out-of-band
//! escalation through a [`ContactChannel`].
//!
//! **Not ported** — each is a named subsystem with its own test file, and none is stubbed:
//!
//! - `manager.rebind.test.ts` / `manager.binding.test.ts` — T0/T1 rebind, `rebindTier`, the
//!   binding record. Needs `packages/protocol/src/binding.ts` (tier arithmetic, `modeRefusal`,
//!   `reservedCliFlag`, `endpointEnv`, `redactEndpoint`), which the protocol crate does not carry:
//!   it generates types from the JSON Schema artifact, and none of those are types.
//! - `manager.pty.test.ts` / `manager.pty-approval.test.ts` — the terminal channel. `pty/bridge.ts`
//!   is outside the four files this pass covers, and `pty.input`'s §7.2 R3 arbitration is a
//!   *consequence* of the lease rather than a second lease.
//! - `manager.archive.test.ts` — `SessionArchiver`, the key store, epoch-0 grant release.
//! - `manager.durability.test.ts` — the conversation store, the transcript vault, capture/restore,
//!   `live_session` reconciliation and the foreign-PTY refusal.
//! - `manager.fork.test.ts` — archive fork restore.
//! - `manager.spawn-target.test.ts` — project/worktree target resolution.
//! - `manager.mirror.test.ts` is *partially* covered: registration, materialisation, eviction and
//!   `dropMirror` are here; the discovery source that feeds them is `mirror-discovery.ts`.
//!
//! The reserved-flag fences (`reservedCliFlag`, `reservedSpawnArg`) are part of spawn and are
//! **not** implemented, for the same reason as the rebind tier — they live in `binding.ts`. That is
//! a security fence, so it is called out here rather than left to be discovered: a spawn through
//! this crate does not yet refuse `--session-id` smuggled through `cliArgs`.

pub mod adapter;
pub mod contact_channel;
pub mod liveness;
pub mod manager;
pub mod registry;
pub mod testing;

mod ops;
mod session;
mod state;

pub use state::MirrorFactory;

pub use adapter::{
    AdapterAvailability, AdapterCapabilities, AgentAdapter, AgentError, AgentSession, ApprovalScope,
    Decision, EventStream, NormalizedEvent, SpawnOptions, StartedAgent,
};
pub use contact_channel::{ApprovalContext, ChannelDecision, ContactChannel, InMemoryContactChannel};
pub use liveness::LivenessProbe;
pub use manager::{Deps, ReplyContext, SessionManager, Timers};
pub use registry::{AdapterAdvertisement, AdapterRegistry};
