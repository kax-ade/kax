//! The session state machine — `packages/daemon/src/manager.ts` (3,486 lines), `session.ts`,
//! `registry.ts` and `contact-channel.ts`, plus the manager's half of `archive/` and
//! `conversation/` ([`archive`], [`durability`]).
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
//! escalation through a [`ContactChannel`]; the conversation/binding split (§2) with T0 and T1
//! rebinding, the `binding_changed` event and the durable binding lineage; project/worktree
//! spawn-target resolution; encrypted archiving ([`archive`]) including the key store, the
//! epoch-0 grant release, `session.rotate-key` and archive fork restore; and transcript durability
//! ([`durability`]) — the vault capture loop, restore-before-resume, `live_session` and the
//! foreign-PTY refusal.
//!
//! **Not ported** — one named subsystem, and it is not stubbed:
//!
//! - **The terminal channel** (`pty/ring.ts`, `pty/bridge.ts`, and the `pty.*` half of
//!   `manager.pty.test.ts` / `manager.pty-approval.test.ts`). What is here is everything a PTY
//!   binding needs *outside* the byte stream: [`adapter::PtyChannel`] carries the allocated size and
//!   the child's pid, a `pty` binding records the size the PTY actually allocated rather than the
//!   one requested, a T1 hands the adapter a `transcriptPath`, and `live_session` records and reaps
//!   the processes this daemon owns. What is absent is the byte stream itself and everything built
//!   on it: the snapshot ring and its boundary scanner, the coalescing/backpressure bridge,
//!   `pty.attach` / `pty.input` / `pty.resize` (still unanswered by [`SessionManager::handle`]), the
//!   `pty.activity` broadcast, and §7.2 R2's no-optimistic-rendering rule.
//!
//!   **§7.2 R3 keystroke arbitration therefore has no `claim_turn`, and that absence is
//!   deliberate.** R3 is a *consequence* of the existing lease rather than a second lease: the
//!   difference between it and [`SessionManager::acquire_turn`] is that a keystroke *takes* the
//!   lease when it is free and renews it silently when it is held, where an explicit acquire
//!   announces every arming. A `claim_turn` with nothing calling it would be a stub with the right
//!   signature, which this crate's header says is worse than a missing function; it lands with
//!   `pty.input`.
//!
//! `manager.mirror.test.ts` is *partially* covered: registration, materialisation, eviction and
//! `dropMirror` are here; the discovery source that feeds them is `mirror-discovery.ts`.
//!
//! The reserved-flag fences (`reservedCliFlag`, `reservedSpawnArg`) **are** implemented at **both**
//! gates, and the scope of that claim is worth stating precisely because each half used to be a
//! hole. `session.spawn` refuses a caller-supplied identity or approval-gate flag in `args.cliArgs`
//! — including the spellings a whole-token comparison misses (`--resume=x`, `-r<uuid>`, a `-pc`
//! cluster, a bare `--`) — and refuses `args.persistSession: false`, before it resolves an adapter.
//! A **T1 rebind re-checks the same two tables against the conversation's stored args** before it
//! stops anything, because the rule is about launching a process rather than about one command: a
//! conversation whose args predate the reservation would otherwise have its identity flags reach
//! the CLI on the next restart, last on the command line and therefore winning. The tables and the
//! scanner live in `cadre_protocol::binding`; `tests/spawn_fence.rs` is the port of
//! `manager.pty.test.ts`'s "the daemon owns the identity-flag namespace" block.
//!
//! **The second gate has no test, and that is stated rather than papered over.** It is still
//! unreachable through the public surface: `conversation_of` is written by `start_managed`, whose
//! three callers are `spawn` (gated), `awaken` and `handle_session_fork` — and the last two build
//! `args` out of daemon-owned fields only, which
//! `builds_the_fork_command_line_from_daemon_owned_keys_only` pins. It is kept because the path that
//! would reach it, a conversation whose args predate the reservation and are read back from the
//! durable store, is the one the store is growing towards.

//! # Two ownership decisions rebinding forced, recorded here because they are crate-wide
//!
//! 1. **A T1's suppression of `finish_session` is an explicit set, not the epoch match.** Eviction
//!    is silent because `evict_mirror` de-registers the session *before* stopping the agent, so the
//!    pump's `finish_session` finds no registration. A T1 cannot copy that: it must emit the
//!    `rebound` withdrawals into the outgoing session's own stream, and read that session's seq and
//!    replay ring afterwards, so the registration has to outlive the stop. Hence
//!    `State::rebinding` — checked first in `finish_session`, exactly as the TypeScript checks its
//!    own `rebinding` set.
//! 2. **A pump is waited on through a `Semaphore` registered when the pump starts.** The previous
//!    shape (a `Notify` minted by whoever waited) could not distinguish "not finished" from
//!    "already finished", and `Notify` only wakes for notifications created after the waiter's
//!    future is — so `stop` on a session whose agent had already exited parked forever. Measured,
//!    and pinned by `stopping_a_session_whose_agent_already_exited_returns`.

pub mod adapter;
pub mod archive;
pub mod contact_channel;
pub mod durability;
pub mod liveness;
pub mod manager;
pub mod registry;
pub mod testing;

mod ops;
mod rebind;
mod session;
mod state;

pub use state::MirrorFactory;

pub use adapter::{
    AdapterAvailability, AdapterCapabilities, AgentAdapter, AgentError, AgentSession, ApprovalScope,
    Decision, EventStream, NormalizedEvent, PtyChannel, SpawnOptions, StartedAgent,
};
pub use archive::{
    ArchiveEnvironment, ArchiveForkRestorer, ForkContext, ForkRestoreDeps, ForkRestorer,
    KeyRotationFn, LocateTranscript, SessionKeyStore,
};
pub use durability::VendorTranscriptPath;
pub use contact_channel::{ApprovalContext, ChannelDecision, ContactChannel, InMemoryContactChannel};
pub use liveness::LivenessProbe;
pub use manager::{
    Deps, ReplyContext, ResolvedTarget, SessionManager, SpawnTargetResolver, Timers,
};
pub use registry::{AdapterAdvertisement, AdapterRegistry};
