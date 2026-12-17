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
//! 3. **Delivery is in the order the events were computed, across every thread.** Rule 2 alone was
//!    not enough, and the gap was a live bug (#371): with delivery outside the lock, two threads
//!    could compute two snapshots in one order and put them on the wire in the other. For anything
//!    the client stores last-write-wins — `presence`, `turn` — that is a roster left permanently
//!    wrong rather than a transient. The outbox is therefore **one shared queue**, appended to under
//!    the state lock, and drained by whichever thread wins a `try_lock` turn; see `Inner::drain` in
//!    [`manager`] for why a `try_lock` hand-off rather than a lock around delivery,
//!    and for the one property this costs — under concurrency a `handle` can return before its own
//!    events are delivered, which no single-threaded caller can observe.
//!
//! ## What was inverted rather than locked
//!
//! `crates/kax-claude-sdk/src/session.rs` (deleted in #1182, readable in git history) recorded a
//! hand-off race whose resolution was to change *who records* rather than to add a lock. The same
//! shape appears here twice, and is answered the same way both times:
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
//! foreign-PTY refusal; and **the terminal channel** ([`pty`]) — the snapshot ring and its boundary
//! scanner, the coalescing/backpressure bridge and **both of its target kinds**
//! ([`pty::PtyTarget`]), `pty.attach` / `pty.detach` / `pty.input` / `pty.resize`, the
//! `pty.activity` broadcast and its replay on `session.attach`, §7.2 R3's keystroke arbitration, and
//! §7.2 R2's no-optimistic-rendering rule (a `pty`-mode `session.input` parks its sender rather than
//! emitting a turn the transcript tail will report anyway).
//!
//! **Not ported** — nothing named, and nothing stubbed.
//!
//! The one entry that used to stand here was the shell terminal's bridge kind, and it is gone:
//! [`pty::PtyBridge`] takes the kinded target its TypeScript original always had, so a `shell.*`
//! binding keyed by `terminalId` is spelled by this crate rather than rewritten above it, and spec
//! §3's rule that the kind is *structural* — a shell can never enter session bookkeeping — is a
//! property of the enum. The shell **subsystem** (`packages/daemon/src/shell/`: who may open a
//! terminal, the caps, the crash registry) is `kax-shell`'s, which is a different crate rather
//! than a gap here; `kaxd::shell` composes the two. The ring's age bound
//! ([`pty::DEFAULT_SHELL_RING_AGE_MS`]) has always lived here, because it belongs to the ring, and
//! no agent binding switches on it.
//!
//! # §7.2 R3: what the terminal channel's `claim_turn` adds over `turn.acquire`
//!
//! Exactly one thing, and the rest is the lease that was already here — `arm_turn`, its idle timer,
//! `release_turn_of`, and the observer gate the caller applies first. The difference is that a
//! keystroke **takes** a free lease and **renews a held one silently**, where an explicit acquire
//! announces every arming: a `turn` broadcast per keystroke would put the whole viewer roster on the
//! wire at typing speed. The holder is announced when it *changes*, which is the only thing a
//! viewer's "keyboard" indicator reflects; the expiry is refreshed underneath and re-read on the next
//! attach. Both halves are fenced — `announces_the_holder_once_not_once_per_keystroke` for the
//! silence, `renewing_the_lease_silently_still_pushes_the_expiry_out` for the renewal actually
//! happening, because quiet must not mean inert.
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
//! scanner live in `kax_protocol::binding`; `tests/spawn_fence.rs` is the port of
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
pub mod automation;
mod automation_ops;
pub mod branch;
pub mod contact_channel;
pub mod durability;
pub mod input_provenance;
pub mod liveness;
pub mod manager;
pub mod peer;
pub mod plugin_prompts;
pub mod pty;
pub mod reattach;
pub mod registry;
mod roster;
pub mod testing;
pub mod writer_fence;

mod commands_registry;
mod disk_commands;
mod mentions;
mod ops;
mod pty_ops;
mod queue;
mod rebind;
mod reply_language;
mod rewind;
mod session;
mod state;

pub use ops::{MirrorParent, MirrorSpawnOrigin};
pub use state::{
    fs_write_root_refusal, fs_write_root_refusal_with, MirrorFactory, FS_WRITES_DISABLED_PHASE,
};

pub use adapter::{
    AdapterAvailability, AdapterCapabilities, AgentAdapter, AgentError, AgentSession,
    ApprovalScope, Decision, EventStream, NormalizedEvent, PtyChannel, PtyDataListener,
    PtySubscription, QuestionAnswer, QuestionAnswerItem, SpawnOptions, StartedAgent,
};
pub use archive::{
    ArchiveEnvironment, ArchiveForkRestorer, ForkContext, ForkRestoreDeps, ForkRestorer,
    KeyRotationFn, LocateTranscript, SessionKeyStore,
};
pub use contact_channel::{
    ApprovalContext, ChannelDecision, ContactChannel, InMemoryContactChannel,
};
pub use durability::VendorTranscriptPath;
pub use liveness::{LivenessProbe, StopRefusal};
pub use manager::{
    ConnectionChannel, Deps, PtyTuning, ReplyContext, ResolvedTarget, SessionManager,
    SpawnTargetResolver, Timers, WeakSessionManager,
};
pub use peer::{PeerSendOutcome, PeerTargetSummary, MAX_SESSION_PEER_HOPS};
pub use plugin_prompts::PluginPrompts;
pub use registry::{AdapterAdvertisement, AdapterRegistry};

mod context_controls;
/// File checkpoints are supplied by the machine composition root.
pub mod rewind_files;
