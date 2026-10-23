//! §3b's session lifecycle: the state machine that replaces CADRE's turn-timing heuristics.
//!
//! # The gap this closes
//!
//! CADRE could not tell **"this turn settled"** from **"the session is idle"**. The vocabulary had
//! a `status` event whose `phase` was whatever the vendor called it — `result` for Claude,
//! `turn/completed` for Codex — so every reader had to know both spellings, and neither says
//! anything when a vendor stops talking. What stood in for the missing signal was a ten-second
//! transcript-silence timer (`cadre_adapter::pty::DEFAULT_TRANSCRIPT_SILENCE_MS`), armed by a
//! *send* rather than by output so that it would not fire on a user scrolling a TUI: a heuristic
//! guarding a heuristic.
//!
//! The gap is not CADRE's alone. ACP v1 has it as an open issue (#554: no protocol-level signal
//! that all `session_update` notifications for a turn have been delivered), the Claude ACP bridge
//! hit it as #864, and the deferred-settle turn hold it answered with produced real deadlocks
//! (#851, #876, #976) once background subagents outlived their turn. **ACP v2 is where the
//! ecosystem fixed it**, and §3b takes v2's answer as CADRE-native.
//!
//! # Per session, not per turn
//!
//! Three independent reasons, in the order they were established.
//!
//! 1. **v2 moved it off the turn deliberately, and the schema records why.** In v1 the settle
//!    signal *was* the `session/prompt` response's `stopReason`, so an agent had to hold that
//!    response open until everything settled — which is exactly the hold the Claude bridge
//!    deadlocked on. v2's `PromptResponse` carries no `stopReason` at all; its description says
//!    the response "does not indicate that the agent has finished processing. Processing and
//!    completion are reported through `state_update` session updates." Read directly from
//!    `schema/v2/schema.json`, blob `de043e9…` at repo HEAD `7b160ae…`.
//! 2. **CADRE has a reason v2 does not: a session has many senders.** "Whose turn is running" is
//!    already a lease question (`Turn.holder`), and a lease is deliberately not a state — it is a
//!    property of *(viewer, session)* where a state is a property of the session. Putting a second
//!    meaning on the word is precisely how `SessionClass` went wrong; see `SessionState`'s own
//!    comment in `packages/protocol/src/events.ts`.
//! 3. **The one vendor that publishes a lifecycle publishes it per thread.** Measured against
//!    `codex app-server generate-json-schema` at codex-cli 0.147.0: `thread/status/changed` carries
//!    a `ThreadStatus` of `notLoaded` | `idle` | `systemError` | `active { activeFlags }`, where
//!    `ThreadActiveFlag` is `waitingOnApproval` | `waitingOnUserInput`. That is this state machine's
//!    three states, at thread granularity, *beside* a separate per-turn `TurnStatus`. The
//!    thread-level one is the one that still has an answer between turns — which is what a client
//!    attaching mid-session needs.
//!
//!    **Evidence for the granularity, not an input.** CADRE does not consume
//!    `thread/status/changed`: it is one of the ~150 methods `codex_app_server` does not model, so
//!    there is no normalized event carrying it and nothing here reads one. Two consequences worth
//!    knowing before this reads as more than it is. `waitingOnUserInput` has **no CADRE event at
//!    all** — an agent question that is not a permission request is unrepresented in the
//!    vocabulary — so `requires_action` today means exactly "a `permission_request` is
//!    outstanding" and a Codex turn blocked on anything else reads `running`. And `systemError`
//!    is likewise invisible, so a thread that died without emitting `error` or exiting is not
//!    settled by this machine. Both close by normalizing the notification, which is adapter work
//!    and is not done here.
//!
//! A fourth, negative reason: a per-turn state would need a turn identity, and CADRE mints none.
//! Inventing one here would be building the resumption cursor §3b explicitly defers.
//!
//! # The transition table
//!
//! Every input is first **classified** into one of six [`Trigger`]s, and the table is then over
//! `(state, trigger)` — three rows by six columns, **total**: every pair has an answer, so no
//! input can arrive in a state nobody considered. Total is not the same as reachable, and two
//! cells are not: an `Unblock` needs the pending set to have just emptied, which can only be true
//! in `requires_action`, so `(idle, Unblock)` and `(running, Unblock)` are specified and unvisited.
//! They are in the table anyway because a cell nobody wrote down is a cell nobody reviewed.
//!
//! [`TRANSITIONS`] is that table as data; [`Lifecycle::apply`] is a hand-written match, and
//! `the_table_and_the_reducer_agree` cross-checks the two. They are written from the same
//! specification and not from each other, which is the only reason the cross-check is worth
//! anything — and the cross-check is a *floor*, not the suite: it drives one input per cell and
//! checks the state, the edge and the pending set, and the tests after it are what reach the
//! sequences one input cannot.
//!
//! | from ⟍ trigger | `Start` | `Block` | `Unblock` | `StillBlocked` | `Settle(r)` | `Ignore` |
//! |---|---|---|---|---|---|---|
//! | **`idle`** | **`running`** | **`requires_action`** | `idle` | `idle` | `idle` | `idle` |
//! | **`running`** | `running` | **`requires_action`** | `running` | `running` | **`idle`**(r) | `running` |
//! | **`requires_action`** | `requires_action` | `requires_action` | **`running`** | `requires_action` | **`idle`**(r) | `requires_action` |
//!
//! Two cells carry the whole design and are worth reading twice:
//!
//! - **(`requires_action`, `Start`) stays blocked.** Output does not answer a question. A tool
//!   result for a *different* call, a thought chunk, even a second person's message all arrive
//!   while a permission is pending, and treating any of them as evidence that the block cleared
//!   would report the session as working while a human is still being waited on. Only an answer, a
//!   withdrawal or a settle leaves `requires_action`.
//! - **(`idle`, `Start`) resumes.** See "late notifications" below: CADRE cannot adopt v2's rule
//!   that background updates leave the state alone, so post-idle output moves the session back.
//!
//! ## What is illegal
//!
//! Three things, each fenced by a test rather than by prose:
//!
//! - **A `state_update` whose state equals the current state.** The reducer is edge-triggered;
//!   `apply` returns `None` for every cell where the state does not change. A stream of duplicate
//!   `running`s would make a reader's "has anything happened" question unanswerable again.
//! - **An `idle` without a `stopReason`.** v2 makes it optional because an agent may go idle
//!   spontaneously; CADRE only ever produces an idle edge from a *named* trigger, so there is
//!   always a reason and emitting one without it would be losing information we hold.
//! - **A `stopReason` on `running` or `requires_action`.** Neither is a stop.
//!
//! ## What the caller must not do
//!
//! **Do not feed replayed history.** The inputs are live facts; a mirror backfilling a week-old
//! transcript would drive the machine to `running` on a message from last Tuesday and leave it
//! there, because a transcript file has no "and then it finished" record. This is the same rule
//! the daemon already applies with its `alive` guard before touching the permission ledger, and
//! it cannot be enforced from inside a pure reducer — an event carries no mark saying whether it
//! is happening or being re-read. In production that guard is `State::on_emitted`'s `alive` test,
//! which is what keeps a mirror from being fed at all.
//!
//! **Do not keep one per turn.** There is one per session, which is why nothing here takes a turn
//! id.
//!
//! # The six questions §3b asks, answered
//!
//! **Pending approvals.** [`Lifecycle`] holds the outstanding request ids as a *set*, not a flag,
//! because several tool calls can be waiting at once — Codex issues them concurrently. The set
//! emptying is what produces `Unblock`; an answer or withdrawal that leaves others pending is
//! `StillBlocked`. A `permission_request` whose `requestId` is missing or not a string is
//! **ignored rather than blocking**: the daemon's own ledger keys on `requestId` and cannot track
//! one either, so blocking on it would strand the session in `requires_action` behind a question
//! nothing could ever answer. And **a settle empties the set**, whether or not each question was
//! withdrawn individually — a question cannot outlive the work it belonged to, and one that did
//! would strand the next block rather than its own. v2 says the same from the client's side: on
//! cancellation, answer every outstanding permission request with the `cancelled` outcome.
//!
//! **Answered, withdrawn, expired, rebound, cancelled.** An answer (`approval_resolved`, or the
//! `respond_permission` operation) retires the id. A withdrawal retires it too, but its `cause`
//! decides whether the session merely unblocks or settles: `expired` unblocks — the gate has
//! already told the CLI no and the turn continues — while `session_ended`, `rebound` and
//! `cancelled` settle, because the work the question belonged to has stopped. The first two
//! spellings both matter, because a `pty` gate withdraws on its way down with `session_ended` even
//! when the daemon's reason was a rebind (documented on `PermissionWithdrawalCause`), so the settle
//! must not depend on getting `rebound`. `cancelled` is the odd one: the process is still there and
//! only the *turn* stopped, and it carries the same `cancelled` reason as the `Interrupt` operation
//! so the two can arrive in either order without producing two edges.
//!
//! **A cause this build cannot read unblocks rather than settling.** The enum is open, so a newer
//! peer may name something this build has never heard of; retiring a question is recoverable and
//! declaring a session over is not.
//!
//! **Interrupt, cancellation, process exit.** `Interrupt` settles with v2's `cancelled`, which is
//! v2's own instruction for a successful cancel. An interrupt while `idle` is a no-op — "there is
//! nothing running" is the outcome the caller asked for, which is the same answer
//! `cadre_adapter::contract` already gives. `stop` settles with `_stopped`; a `status` of
//! `phase: exited` settles with `_exited`; `binding_changed` settles with `_rebound`.
//!
//! **Late notifications.** v2 permits background activity to keep emitting while the agent reports
//! `idle`, and says those notifications do not change the state. **CADRE does not adopt that
//! rule**, and the reason is a capability gap rather than a preference: v2's agent *knows* which
//! of its work is foreground, and CADRE receives a normalized event stream with no such mark —
//! no vendor CADRE drives labels an event background. Given that, the choice is between
//! over-reporting `running` (post-idle output resumes) and under-reporting `idle` (post-idle
//! output is ignored). Over-reporting is corrected by the next settle signal; under-reporting is
//! corrected by nothing, and it is the failure mode the whole spec exists to remove. So CADRE
//! resumes.
//!
//! **The cost, stated without the softener it had in the first draft.** A background subagent
//! emitting after a real `end_turn` moves the session to `running`, and it stays there until the
//! next settle — **which may never come**, because a settle is produced by foreground work
//! finishing and this session's foreground work already finished. "It self-corrects" was too
//! generous and an independent review said so. What is true is narrower and is the actual reason
//! for the choice: a session wrongly `running` is *visibly* wrong to the person watching it and
//! recovers the moment they send anything, while a session wrongly `idle` looks correct and is
//! not recoverable at all. Note that neither reproduces the ACP bridge's deadlock class:
//! `running` is a label, and nothing is being held open behind it.
//!
//! **Concurrent requests.** Two kinds, and they resolve differently. Concurrent *permission*
//! requests are the pending set above. Concurrent *sends* — two people writing at once, which
//! CADRE permits and ACP has no concept of — are **not** counted: there is one lifecycle per
//! session and a vendor gives one settle signal for whatever it merged, so the first
//! `turn/completed` settles the session even if a second send's work is still in flight. The loss
//! is real and unbounded in the same direction as the one above: the session reads `idle` for the
//! whole interval before the second send produces output, and for ever if it produces none.
//! Counting sends instead was considered and is worse — a vendor that merges two sends into one
//! turn emits one settle, so a counter would leave the session `running` permanently, trading a
//! recoverable wrong answer for an unrecoverable one.
//!
//! # What became of the silence watchdog
//!
//! `DEFAULT_TRANSCRIPT_SILENCE_MS` is **kept**, and it is kept *deliberately* rather than by
//! omission — the analysis below is the decision, and the same one is recorded at the constant
//! itself so a reader arriving from either direction finds it.
//!
//! **This machine subsumes none of its five failure modes**, and an earlier draft of this table
//! claimed two and a half. The correction is not a re-reading; it is a consequence of where the
//! instance ended up. That draft assumed a *driver-owned* `Lifecycle`, so the `pty` watchdog could
//! consult one. The instance lives on `cadre_daemon::session::Session` instead — an adapter is per
//! *binding* and a T1 rebind replaces it, half the inputs are daemon-authored and reach no adapter,
//! and only the daemon holds the replayed-history guard above — and a driver cannot reach into the
//! daemon. So:
//!
//! | | failure mode | subsumed by this machine? |
//! |---|---|---|
//! | 1 | the transcript is never written at all, so the chat view stays empty beside a healthy terminal | **no** — detecting an absence needs a clock, and a state machine has none |
//! | 2 | it fires only while *no line has ever been read*, so a transcript that stops mid-session is never reported | **no** — fixed in the driver, with a local counter of normalized events |
//! | 3 | it fires *once* per session (`warned_silent`), so a recovered-then-silent channel is not reported again | **no** — fixed in the driver, by clearing the flag on the retraction |
//! | 4 | it is armed by a send, so a human-driven turn is never checked | **no** — the arming is kept as it is; a send is the only evidence that is not also produced by somebody scrolling a TUI |
//! | 5 | it reports a `status` aside rather than a state | **no, and it should not** — "the structure channel looks dead" is a claim about a file and `state_update` is a claim about the work; collapsing them is the `SessionClass` mistake again |
//!
//! What this machine did contribute is the **shape** of the fix, which was worth having: the
//! argument for [`Lifecycle::observations`] being a counter rather than a latch is the argument the
//! driver's own check now runs on, and "a question CADRE asked is not a dead transcript" is
//! `requires_action` re-derived from the driver's outstanding-approval set. Neither needs a
//! reducer; both needed somebody to write the predicate down. The timer, the send-arming and the
//! wording are unchanged, and `cadre_adapter::pty::DEFAULT_TRANSCRIPT_SILENCE_MS` carries the
//! reasons.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::generated::{
    EventKind, PermissionWithdrawalCause, SessionActivityState, StateUpdateData, StopReason,
};

/// A daemon → agent operation, as far as the lifecycle is concerned.
///
/// Declared here rather than taken from `cadre_adapter::contract::AgentOperation` because the
/// dependency runs the other way: `cadre-adapter` depends on this crate, and `cadre-daemon`
/// depends on neither adapter nor driver by design. Both can therefore map their own operation
/// type onto this one, and neither has to own the reducer.
///
/// **Only operations the agent accepted.** A refused `send` never happened, and feeding one would
/// arm a watchdog for a turn that was never submitted.
///
/// **The rule binds this input and cannot bind the observed one**, which is worth knowing before
/// reading a session that looks wrong. In `sdk` mode the daemon writes the `user_message` into the
/// numbered stream *before* it calls `send`, so the observation has already produced a `Start` by
/// the time a refusal is known, and no operation can undo it: only an accepted one is fed here.
///
/// What closes it is on the *observed* side, where the problem is. The daemon puts the refusal on
/// the session's own stream as an `error`, which this reducer already settles, so the session goes
/// `idle` with `_error` rather than reading `running` until something else happens to settle it.
/// That is not the optimistic rendering §7.2 R2 forbids — it is emitted after the failure and
/// states only the failure — and it is the same rule the withdrawal path follows: a claim made in
/// the numbered stream is corrected in the numbered stream. The `Start` the `user_message`
/// produced is still a transition that was made on incomplete information; the settle is what
/// stops it being permanent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation<'a> {
    /// A turn reached the agent. The one input that is evidence *without* output, which is what
    /// makes the silence predicate expressible at all.
    Send,
    /// Stop the turn in progress without ending the session.
    Interrupt,
    /// End the session.
    Stop,
    /// Change the model in place. Not a lifecycle event: a T0 rebind neither starts nor stops
    /// foreground work.
    SetModel,
    /// Answer a pending request, by its id.
    RespondPermission { request_id: &'a str },
}

/// One thing that can move the lifecycle.
#[derive(Clone, Copy, Debug)]
pub enum LifecycleInput<'a> {
    /// Something the daemon asked the agent to do, and the agent accepted.
    Operation(Operation<'a>),
    /// One normalized event, as it entered the session's stream.
    Observed { kind: EventKind, data: &'a Value },
}

/// What an input *means* to the machine, once the vendor detail is read off it.
///
/// Six rather than one-per-input, because the table has to be legible: `turn/completed` and a
/// Claude `result` are the same fact, and so are an `interrupt` operation and a cancellation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Trigger {
    /// Foreground work began or resumed.
    Start,
    /// A question was asked that only a person can answer.
    Block,
    /// The last outstanding question went away without ending the session.
    Unblock,
    /// A question went away and others are still outstanding.
    StillBlocked,
    /// Foreground work ended. Carries its reason on the input; see [`classify`].
    Settle,
    /// Nothing the lifecycle can read.
    Ignore,
}

/// Every [`Trigger`], for the completeness check on [`TRANSITIONS`].
pub const TRIGGERS: &[Trigger] = &[
    Trigger::Start,
    Trigger::Block,
    Trigger::Unblock,
    Trigger::StillBlocked,
    Trigger::Settle,
    Trigger::Ignore,
];

/// Every state the reducer can be in. Never [`SessionActivityState::Unknown`] — that arm exists
/// so a *decoder* can preserve a peer's future value, and this machine is an encoder.
pub const STATES: &[SessionActivityState] = &[
    SessionActivityState::Idle,
    SessionActivityState::Running,
    SessionActivityState::RequiresAction,
];

/// One row of the transition table: from this state, under this trigger, to this state.
///
/// Not `Copy`: [`SessionActivityState`] carries a `String` in its `Unknown` arm, which is the
/// price of the open-enum tolerance §3c requires. The table only ever names known members, but
/// the type is the type.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transition {
    pub from: SessionActivityState,
    pub trigger: Trigger,
    pub to: SessionActivityState,
}

const fn row(from: SessionActivityState, trigger: Trigger, to: SessionActivityState) -> Transition {
    Transition { from, trigger, to }
}

/// **The transition table, as data**, in the order the module header prints it.
///
/// Complete: every (state, trigger) pair appears exactly once, which
/// `the_table_covers_every_state_and_trigger_exactly_once` asserts. A cell whose `to` equals its
/// `from` produces no event — the reducer is edge-triggered — so **twelve** of these eighteen rows
/// are deliberately silent, and saying so as data is what stops the silence being mistaken for a
/// gap. (The count is asserted rather than written down: the first draft of this sentence said
/// eleven, an independent review counted, and prose that can be wrong about the table beside it
/// should not be the only record.)
pub const TRANSITIONS: &[Transition] = &[
    use_state::IDLE_START,
    use_state::IDLE_BLOCK,
    use_state::IDLE_UNBLOCK,
    use_state::IDLE_STILL_BLOCKED,
    use_state::IDLE_SETTLE,
    use_state::IDLE_IGNORE,
    use_state::RUNNING_START,
    use_state::RUNNING_BLOCK,
    use_state::RUNNING_UNBLOCK,
    use_state::RUNNING_STILL_BLOCKED,
    use_state::RUNNING_SETTLE,
    use_state::RUNNING_IGNORE,
    use_state::BLOCKED_START,
    use_state::BLOCKED_BLOCK,
    use_state::BLOCKED_UNBLOCK,
    use_state::BLOCKED_STILL_BLOCKED,
    use_state::BLOCKED_SETTLE,
    use_state::BLOCKED_IGNORE,
];

/// The eighteen cells, named so the table above reads as a table rather than as a wall of tuples.
mod use_state {
    use super::{row, SessionActivityState as S, Transition, Trigger as T};

    pub const IDLE_START: Transition = row(S::Idle, T::Start, S::Running);
    pub const IDLE_BLOCK: Transition = row(S::Idle, T::Block, S::RequiresAction);
    /// Unreachable in practice — an `Unblock` needs a non-empty pending set, and a non-empty
    /// pending set means the state is `requires_action`. Present because the table is total.
    pub const IDLE_UNBLOCK: Transition = row(S::Idle, T::Unblock, S::Idle);
    pub const IDLE_STILL_BLOCKED: Transition = row(S::Idle, T::StillBlocked, S::Idle);
    /// A settle for work that had already settled — a `turn/completed` after an `interrupt`, a
    /// process exiting from idle. The reason is dropped with the edge, which is a stated loss:
    /// `status { phase: exited }` still says how it ended.
    ///
    /// **It makes settle order user-visible, and one caller already depends on which order it
    /// chose.** A T0 rebind carrying `interrupt: true` settles twice in a row — the interrupt, then
    /// the `binding_changed` — so a client sees `cancelled` and never `_rebound`. The daemon feeds
    /// it in that order on purpose (`cadre_daemon::rebind`): the interrupt is when the work
    /// actually stopped, which is earlier and truer than "the model change finished", and it
    /// survives a `set_model` that then fails.
    pub const IDLE_SETTLE: Transition = row(S::Idle, T::Settle, S::Idle);
    pub const IDLE_IGNORE: Transition = row(S::Idle, T::Ignore, S::Idle);

    pub const RUNNING_START: Transition = row(S::Running, T::Start, S::Running);
    pub const RUNNING_BLOCK: Transition = row(S::Running, T::Block, S::RequiresAction);
    pub const RUNNING_UNBLOCK: Transition = row(S::Running, T::Unblock, S::Running);
    pub const RUNNING_STILL_BLOCKED: Transition = row(S::Running, T::StillBlocked, S::Running);
    pub const RUNNING_SETTLE: Transition = row(S::Running, T::Settle, S::Idle);
    pub const RUNNING_IGNORE: Transition = row(S::Running, T::Ignore, S::Running);

    /// **The cell the design turns on.** Output arriving while a person is being waited on does
    /// not answer the question, so it does not clear the block.
    pub const BLOCKED_START: Transition = row(S::RequiresAction, T::Start, S::RequiresAction);
    pub const BLOCKED_BLOCK: Transition = row(S::RequiresAction, T::Block, S::RequiresAction);
    pub const BLOCKED_UNBLOCK: Transition = row(S::RequiresAction, T::Unblock, S::Running);
    pub const BLOCKED_STILL_BLOCKED: Transition =
        row(S::RequiresAction, T::StillBlocked, S::RequiresAction);
    pub const BLOCKED_SETTLE: Transition = row(S::RequiresAction, T::Settle, S::Idle);
    pub const BLOCKED_IGNORE: Transition = row(S::RequiresAction, T::Ignore, S::RequiresAction);
}

/// Whether an interrupt stopped a turn or found that the vendor had already finished it.
/// The latter requires the daemon to consume its queued completion before accepting new input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InterruptOutcome {
    Confirmed,
    AlreadyIdle,
}

/// The `status` phases that mean foreground work **ended**, across every driver CADRE has.
///
/// Two spellings for one fact, which is the whole reason this kind exists: `claude/normalize.rs`
/// emits `result` for a successful SDK result record, `codex_app_server/normalize.rs` emits the
/// method name for `turn/completed`. A reader should not have to know either.
const SETTLED_PHASES: &[&str] = &["result", "turn/completed"];

/// The `status` phase that means the agent process is gone. `pty/adapter.rs`'s exit watcher.
const EXITED_PHASE: &str = "exited";

/// The `data` key that marks an event as a **subagent's**, not the session's own: its value is the
/// subagent's id (a Codex child `threadId`, a Claude `agentId`).
///
/// An adapter tags every event a subagent produced — its messages, its tool calls, its own turn
/// boundaries — so that nothing it does renders as the parent's, and so that none of it moves the
/// parent's lifecycle: a child's `turn/completed` is not the parent's turn ending, and a background
/// child's tool call after the parent went idle is not the parent working. Approval prompts are
/// never tagged, because whoever raised one, the session is blocked on a person until it is
/// answered.
pub const SUBAGENT_ID_KEY: &str = "subagentId";

/// The `data` key an adapter puts on every event made from the `result` of a turn it was asked to
/// interrupt (#1372). Its value is [`INTERRUPTED_TURN_SUPERSEDED`] or [`INTERRUPTED_TURN_STOPPED`].
///
/// The CLI writes that `result` after it acknowledges the interrupt, sometimes seconds later, and by
/// then the daemon may have opened the next round. The adapter says which turn a `result` belongs
/// to, and as much as it knows about what came after; the daemon decides the rest, because it logs
/// the next `user_message` before it hands the text to the adapter, and may change the reasoning
/// effort in between.
///
/// It never reaches the wire: the daemon removes it before the event is numbered.
pub const INTERRUPTED_TURN_KEY: &str = "interruptedTurn";

/// A later message has reached the agent since the interrupt. The daemon logs a message before it
/// sends one, so it has opened that message's round, and the event is dropped.
pub const INTERRUPTED_TURN_SUPERSEDED: &str = "superseded";

/// No later message has reached the agent. The daemon drops the event only if it has opened a round
/// since it confirmed the interrupt (a delivery between its `user_message` and its `send`). It keeps
/// it otherwise: after a plain Stop, a killed tool's late `tool_result` can have put the session
/// back to `running`, and this `result` is what settles it again; after a refused interrupt, it is
/// what ends the turn.
pub const INTERRUPTED_TURN_STOPPED: &str = "stopped";

/// What became of a message handed to a running turn as a **steer** (#1443).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SteerOutcome {
    /// The agent has it in its running turn already (Codex `turn/steer`): log it now.
    Delivered,
    /// The agent accepted it and will read it at its next tool-call gap (Claude). The adapter says
    /// when with a [`STEER_DELIVERED_PHASE`] status; until then it can still be withdrawn.
    Pending,
    /// There was no turn to steer — it ended first, or this agent cannot. The message waits for the
    /// turn boundary exactly as an ordinary queued message does.
    NoTurn,
}

/// The `status` phase an adapter emits when the agent **reads** a [`SteerOutcome::Pending`] steer.
///
/// Never reaches the wire: the daemon consumes it in stream order and logs the steer's
/// `user_message` in its place, which is what puts the message where it actually landed — between
/// the tool calls it fell between.
pub const STEER_DELIVERED_PHASE: &str = "steer_delivered";

/// The id the daemon handed `steer`, on a [`STEER_DELIVERED_PHASE`] status.
pub const STEER_ID_KEY: &str = "steerId";

/// `true` on a [`STEER_DELIVERED_PHASE`] status when the turn the steer was meant for had already
/// ended, so the agent read it as the **next** turn's prompt. The daemon then logs an ordinary
/// message, which opens a round, rather than a steer.
pub const STEER_STARTED_TURN_KEY: &str = "startedTurn";

/// The most characters of a subagent's brief a `subagent` event carries — `SUBAGENT_PROMPT_LIMIT`
/// in `packages/protocol/src/events.ts`, which is the source; the full brief is the spawning
/// `tool_call`'s `input.prompt`.
pub const SUBAGENT_PROMPT_LIMIT: usize = 2000;

/// `prompt` cut to [`SUBAGENT_PROMPT_LIMIT`] characters (not bytes), and whether it was cut.
#[must_use]
pub fn truncate_subagent_prompt(prompt: &str) -> (String, bool) {
    match prompt.char_indices().nth(SUBAGENT_PROMPT_LIMIT) {
        Some((at, _)) => (prompt[..at].to_string(), true),
        None => (prompt.to_string(), false),
    }
}

/// Whether `data` carries [`SUBAGENT_ID_KEY`].
#[must_use]
pub fn is_subagent_event(data: &Value) -> bool {
    data.get(SUBAGENT_ID_KEY).and_then(Value::as_str).is_some()
}

/// The `status` phase that means a turn began. Codex only; Claude announces no such thing, which
/// is why a `send` operation is an input in its own right.
const STARTED_PHASE: &str = "turn/started";

/// A session's lifecycle. One per session — see the module header for why not one per turn.
#[derive(Clone, Debug)]
pub struct Lifecycle {
    state: SessionActivityState,
    pending: BTreeSet<String>,
    observations: u64,
    /// Set when a **subagent's** question blocked a session that was idle, and cleared by any sign
    /// of the session's own work. Answering that question then returns the session to `idle`
    /// rather than `running`: nothing of the session's was running before it was asked, and the
    /// subagent's later output is ignored here (see [`SUBAGENT_ID_KEY`]), so `running` would have
    /// nothing left to end it. A question of the session's own keeps the table's rule.
    unblock_to_idle: bool,
    /// The reason of the last edge into `idle`, which is what [`Self::unblock_to_idle`] returns
    /// to. Not a fresh `end_turn`: that is a completed turn to the daemon's queue, and a session
    /// idle because somebody pressed Stop must stay the `cancelled` that holds its queue.
    idle_reason: Option<StopReason>,
}

impl Default for Lifecycle {
    fn default() -> Self {
        Self::new()
    }
}

impl Lifecycle {
    /// A session nothing is known to be running.
    ///
    /// **`idle` rather than `running`, and it is the same argument `SessionState::dead` makes.**
    /// A fresh binding may in fact be mid-turn — a resumed conversation, a mirror attached to a
    /// session already working — and there is no way to ask. Starting `running` would show a
    /// spinner forever for a session that turns out to be dead, which is the bug; starting `idle`
    /// under-reports until the first output, which the very next event corrects.
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: SessionActivityState::Idle,
            pending: BTreeSet::new(),
            observations: 0,
            unblock_to_idle: false,
            idle_reason: None,
        }
    }

    /// Where the foreground work is now.
    #[must_use]
    pub fn state(&self) -> &SessionActivityState {
        &self.state
    }

    /// Why the session last settled, while it is idle. What decides whether a message a failed steer
    /// put back may be flushed: only after a clean `end_turn`, as the queue's own rule says.
    #[must_use]
    pub fn idle_reason(&self) -> Option<&StopReason> {
        self.idle_reason.as_ref()
    }

    /// How many outstanding questions there are. Zero is what `Unblock` needs to reach.
    #[must_use]
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// How many [`LifecycleInput::Observed`] inputs this session has been given, whatever they
    /// classified as.
    ///
    /// **The silence predicate**, and the reason it is a counter rather than a boolean: a watchdog
    /// asks "has anything arrived since I started waiting", which a latch can only answer once.
    /// Counting every observation rather than only the ones that moved the state is deliberate —
    /// a `usage_update` mid-turn proves the channel is alive even though it says nothing about
    /// where the work is, and conflating "nothing is happening" with "nothing is arriving" is what
    /// the watchdog exists to tell apart.
    #[must_use]
    pub fn observations(&self) -> u64 {
        self.observations
    }

    /// Feed one input. `Some` only when the state actually changed.
    ///
    /// The returned payload is what a caller emits as a `state_update` event; the caller owns the
    /// emission because this crate has no sink and should not grow one.
    // The `(requires_action, Start)` arm shares a body with a later one and is kept separate: it
    // is the cell the design turns on, and folding it into the catch-all would delete the only
    // place the rule "output is not an answer" is written as code.
    #[allow(clippy::match_same_arms)]
    pub fn apply(&mut self, input: LifecycleInput<'_>) -> Option<StateUpdateData> {
        // Everything the *agent's* channel produced. A `state_update` is excluded because it is
        // this machine's own output coming back round through the sink an adapter shares, and
        // counting it would let the watchdog answer its own question.
        if matches!(input, LifecycleInput::Observed { kind, .. } if kind != EventKind::StateUpdate)
        {
            self.observations = self.observations.saturating_add(1);
        }
        let from_subagent =
            matches!(input, LifecycleInput::Observed { data, .. } if is_subagent_event(data));
        let (trigger, mut reason) = self.classify(input);
        match (trigger, &self.state) {
            (Trigger::Block, SessionActivityState::Idle) => self.unblock_to_idle = from_subagent,
            // Any sign of the session's own work — including a question of its own asked while a
            // subagent's is open — means the answer resumes that work.
            (Trigger::Block, _) if !from_subagent => self.unblock_to_idle = false,
            (Trigger::Block, SessionActivityState::Running)
            | (Trigger::Start | Trigger::Settle, _) => {
                self.unblock_to_idle = false;
            }
            _ => {}
        }
        if trigger == Trigger::Settle {
            // **Foreground work ending retires its questions**, whether or not each one was
            // withdrawn individually. Leaving them would strand the *next* block: the session
            // resumes on late output, asks a fresh question, and clearing `requires_action` would
            // then need an answer to a request whose process is gone. ACP v2 states the same rule
            // from the client's side — on cancellation, answer every outstanding permission
            // request with the `cancelled` outcome.
            //
            // Clearing rather than remembering is also what keeps a late answer harmless:
            // `retire` finds nothing and classifies `Ignore`.
            self.pending.clear();
        }
        let next = match (&self.state, trigger) {
            // `Start` resumes from idle and holds everywhere else. The `requires_action` arm is
            // the load-bearing one: output is not an answer.
            (SessionActivityState::RequiresAction, Trigger::Start) => {
                SessionActivityState::RequiresAction
            }
            (_, Trigger::Start) => SessionActivityState::Running,
            (_, Trigger::Block) => SessionActivityState::RequiresAction,
            // The last question went away. From `requires_action` that is a resumption; from
            // anywhere else the set was already empty and this cannot have been reached.
            (SessionActivityState::RequiresAction, Trigger::Unblock) if self.unblock_to_idle => {
                // The subagent's question, asked while the session was idle, is answered: the
                // session goes back to where it was, **with the reason it was there for**.
                self.unblock_to_idle = false;
                reason = self.idle_reason.clone();
                SessionActivityState::Idle
            }
            (SessionActivityState::RequiresAction, Trigger::Unblock) => {
                SessionActivityState::Running
            }
            (_, Trigger::Settle) => SessionActivityState::Idle,
            (state, Trigger::Unblock | Trigger::StillBlocked | Trigger::Ignore) => state.clone(),
        };
        if next == self.state {
            return None;
        }
        self.state = next.clone();
        let settled = next == SessionActivityState::Idle;
        if settled {
            self.idle_reason.clone_from(&reason);
        }
        Some(StateUpdateData {
            state: next,
            // A reason belongs to a stop and to nothing else. Every idle edge but one arrives by
            // `Trigger::Settle`, which always carries it; the one that does not — a subagent's
            // question answered from idle — repeats the reason of the edge it returns to, which a
            // session that has never run does not have.
            stop_reason: if settled { reason } else { None },
        })
    }

    /// Read the vendor detail off one input and say what it means. Mutates the pending set, which
    /// is the one piece of state the trigger depends on.
    fn classify(&mut self, input: LifecycleInput<'_>) -> (Trigger, Option<StopReason>) {
        match input {
            LifecycleInput::Operation(operation) => match operation {
                Operation::Send => (Trigger::Start, None),
                Operation::Interrupt => (Trigger::Settle, Some(StopReason::Cancelled)),
                Operation::Stop => (Trigger::Settle, Some(StopReason::Stopped)),
                Operation::SetModel => (Trigger::Ignore, None),
                Operation::RespondPermission { request_id } => (self.retire(request_id), None),
            },
            LifecycleInput::Observed { kind, data } => self.classify_event(kind, data),
        }
    }

    // Several arms share a body and are kept apart deliberately: each names a different fact about
    // the vocabulary, and merging them would delete the sentence that says why a `usage_update` is
    // not a start and a `transcript_line` is not a second copy of one.
    #[allow(clippy::match_same_arms)]
    fn classify_event(&mut self, kind: EventKind, data: &Value) -> (Trigger, Option<StopReason>) {
        // A subagent's work is not the session's turn. See [`SUBAGENT_ID_KEY`]; the approval kinds
        // are excluded defensively, because a tagged prompt ignored here would be a question the
        // session is blocked on that its lifecycle cannot see.
        if is_subagent_event(data)
            && !matches!(
                kind,
                EventKind::PermissionRequest
                    | EventKind::ApprovalResolved
                    | EventKind::PermissionWithdrawn
                    | EventKind::AgentQuestion
                    | EventKind::QuestionAnswered
            )
        {
            return (Trigger::Ignore, None);
        }
        match kind {
            // **A turn addressed to a colleague is not work.** It carries `mentions`, which means
            // the daemon logged it and deliberately did not hand it to any agent, so nothing is
            // executing and nothing will arrive to settle it. Without this arm the session sits at
            // `running` for ever on the strength of a message the model never received — and on the
            // `pty` path, where the tail is the only witness a turn was submitted, that stuck state
            // is indistinguishable from a genuinely busy agent.
            EventKind::UserMessage
                if data
                    .get("mentions")
                    .and_then(Value::as_array)
                    .is_some_and(|m| !m.is_empty()) =>
            {
                (Trigger::Ignore, None)
            }
            // **A steer is read inside a turn that is already running** (#1443): it starts nothing,
            // and must not be mistaken for the next turn's prompt.
            EventKind::UserMessage if data.get("steer").and_then(Value::as_bool) == Some(true) => {
                (Trigger::Ignore, None)
            }
            // Everything the agent produced. `user_message` is here too, and it earns its place on
            // the `pty` path: the transcript tail is the *only* witness that a typed turn was
            // submitted, so without it a human-driven turn would never start the machine.
            EventKind::AssistantText
            | EventKind::AgentThoughtChunk
            | EventKind::ToolCall
            | EventKind::ToolResult
            | EventKind::Plan
            | EventKind::UserMessage => (Trigger::Start, None),
            EventKind::PermissionRequest => match string_at(data, "requestId") {
                Some(request_id) => {
                    self.pending.insert(request_id);
                    (Trigger::Block, None)
                }
                // Unanswerable, and blocking on it would be permanent. See the module header.
                None => (Trigger::Ignore, None),
            },
            EventKind::ApprovalResolved => match string_at(data, "requestId") {
                Some(request_id) => (self.retire(&request_id), None),
                None => (Trigger::Ignore, None),
            },
            // A question blocks exactly as a permission request does, and shares its pending set.
            // `requires_action` has meant "a `permission_request` is outstanding" until now; it
            // means "somebody is being waited on" and this is the second way that happens. Sharing
            // the set is what lets one `permission_withdrawn` retire either kind.
            EventKind::AgentQuestion => match string_at(data, "requestId") {
                Some(request_id) => {
                    self.pending.insert(request_id);
                    (Trigger::Block, None)
                }
                // Unanswerable, and blocking on it would be permanent. Same rule as an
                // unidentifiable `permission_request`.
                None => (Trigger::Ignore, None),
            },
            // Answered *or* skipped: both are a person deciding, and both unblock. A skip is not a
            // withdrawal, so it never settles the turn — the agent was told to carry on without an
            // answer and is doing exactly that.
            EventKind::QuestionAnswered => match string_at(data, "requestId") {
                Some(request_id) => (self.retire(&request_id), None),
                None => (Trigger::Ignore, None),
            },
            EventKind::PermissionWithdrawn => {
                // **A withdrawal is news about one request, so it is read only while we hold that
                // request.** A `pty` gate withdraws asynchronously on its way down, so a
                // `session_ended` for a binding that has already been replaced can arrive after
                // the *new* binding is working and blocked on a question of its own — and
                // settling on it would end a live turn and, since a settle empties the pending
                // set, take the live question with it. Found by an independent review;
                // `a_withdrawal_for_a_question_we_are_not_holding_does_not_settle_the_session` is
                // the fence. A binding that has genuinely gone says so with
                // `status { phase: exited }` or `binding_changed`, which are claims about the
                // session rather than about one request.
                let Some(request_id) = string_at(data, "requestId") else {
                    return (Trigger::Ignore, None);
                };
                let retired = self.retire(&request_id);
                if retired == Trigger::Ignore {
                    return (Trigger::Ignore, None);
                }
                // A subagent's question withdrawn because *the subagent* stopped: the question goes,
                // and the session's own turn — which did not stop — goes on (#1034).
                if is_subagent_event(data) {
                    return (retired, None);
                }
                match parse_at::<PermissionWithdrawalCause>(data, "cause") {
                    // The agent is gone or has been replaced: the question retires *and* the work
                    // stops. Both spellings are load-bearing — a `pty` gate withdraws with
                    // `session_ended` on its way down even when the daemon's reason was a rebind.
                    Some(PermissionWithdrawalCause::SessionEnded) => {
                        (Trigger::Settle, Some(StopReason::Exited))
                    }
                    Some(PermissionWithdrawalCause::Rebound) => {
                        (Trigger::Settle, Some(StopReason::Rebound))
                    }
                    // The turn was interrupted. The process is still there — this is the one
                    // settling cause that does not mean the agent went away — but the work the
                    // question belonged to has stopped, so no answer can reach anything. The
                    // reason is deliberately the same `cancelled` the `Interrupt` operation
                    // carries: the two describe one moment, and agreeing means whichever arrives
                    // second is a no-op instead of a second edge saying the same thing.
                    Some(PermissionWithdrawalCause::Cancelled) => {
                        (Trigger::Settle, Some(StopReason::Cancelled))
                    }
                    // `expired` — the gate answered no on everyone's behalf. The tool call is
                    // refused and the turn carries on, so this retires the question and nothing
                    // more. An unreadable or unknown cause takes the same conservative branch:
                    // retiring a question is recoverable, declaring the session over is not.
                    _ => (retired, None),
                }
            }
            EventKind::Status => match string_at(data, "phase").as_deref() {
                Some(phase) if SETTLED_PHASES.contains(&phase) => {
                    let reason = if phase == "turn/completed" {
                        match data.pointer("/detail/turn/status").and_then(Value::as_str) {
                            Some("interrupted") => StopReason::Cancelled,
                            Some("failed") => StopReason::Error,
                            _ => StopReason::EndTurn,
                        }
                    } else if data.get("interrupted").and_then(Value::as_bool) == Some(true) {
                        // Claude's spelling of Codex's `status: interrupted` above: the adapter
                        // marks a `result` whose `terminal_reason` says the turn was aborted
                        // (#1372). Cancelled, not `_error` — somebody stopped it.
                        StopReason::Cancelled
                    } else {
                        StopReason::EndTurn
                    };
                    (Trigger::Settle, Some(reason))
                }
                Some(EXITED_PHASE) => (Trigger::Settle, Some(StopReason::Exited)),
                Some(STARTED_PHASE) => (Trigger::Start, None),
                // **Every other phase is an aside, including ones that look like activity.** A
                // `status` is where adapters put `init`, `spawned`, `thinking`, a compaction
                // summary and the transcript-health warning; `spawned` in particular is emitted at
                // registration, so treating an unknown phase as work would put every session into
                // `running` before anything ran.
                _ => (Trigger::Ignore, None),
            },
            // A failure or a refusal ends the work — **usually**. At codex-cli 0.147 a turn
            // failure arrives as an `error` notification carrying `willRetry`, and the normalizer
            // drops that flag (the Codex contract gate already records a divergence on that
            // payload's `params.error.message`; reading `willRetry` belongs to the same Spec A
            // batch). So this settles a turn that may be about to retry.
            //
            // **What "recoverable" does and does not mean here**, corrected after an independent
            // review pointed out the first version overclaimed: the *state* recovers, because the
            // retried turn's next output resumes `running`. The *edge* does not — a consumer that
            // already acted on the `idle` cannot be told to un-act. That is why the reason is
            // `_error` and not `end_turn`: a consumer treating an idle edge as "the turn finished"
            // has the one field that says it did not, and the honest fix is upstream anyway, in
            // reading `willRetry`. Ignoring the error instead would leave the session `running`
            // for ever after a *terminal* failure, with nothing left to correct it, and that is
            // the wrong side of the same trade.
            EventKind::Error => (Trigger::Settle, Some(StopReason::Error)),
            // §4.2: the process executing this conversation was replaced. Whatever it was doing is
            // not being done any more; the conversation continues under a new binding, whose first
            // output resumes `running`.
            //
            // **Not a T0** (`restarted: false`), which replaced nothing: the model or the approval
            // mode moved in place and the same process carries on with the same turn. Settling on
            // one reported a running turn as finished the moment somebody changed the approval
            // mode mid-reply - and with a model held for the next turn (#1418), that false edge
            // would release it into the turn it was held back from.
            EventKind::BindingChanged
                if data.get("restarted").and_then(Value::as_bool) == Some(false) =>
            {
                (Trigger::Ignore, None)
            }
            EventKind::BindingChanged => (Trigger::Settle, Some(StopReason::Rebound)),
            // Raw vendor material that precedes the vocabulary. Whatever it says arrives again
            // normalized, so reading it here would count one fact twice.
            EventKind::TranscriptLine => (Trigger::Ignore, None),
            // Context occupancy. Emitted during a turn and after one, and it says nothing about
            // where the work is — a `usage_update` is not a reason to believe anything started.
            EventKind::UsageUpdate => (Trigger::Ignore, None),
            // **This machine's own output.** Ignored so that a host which loops its emitted events
            // back through the stream — which every adapter's sink does — cannot drive itself.
            EventKind::StateUpdate => (Trigger::Ignore, None),
            // **Standing automation is a claim about the session, not work in it** — and this is
            // the arm that keeps that true. The daemon publishes a `goal` the instant somebody
            // sets one, long before any turn exists, so a `Start` here would report a session as
            // `running` with nothing executing and nothing due to arrive that could settle it.
            // Worse, the engine re-publishes on every turn end (the counters move), so each
            // settle would be immediately undone by the event announcing it.
            //
            // The work these describe still starts the machine, by the ordinary route: the engine
            // injects a real `user_message`, which the `Start` arm above already handles. That
            // indirection is deliberate — the turn is what runs, and the state is only a note
            // about why.
            EventKind::Goal | EventKind::Loop => (Trigger::Ignore, None),
            // The MCP roster is session inventory, not work: claude reports it before the first
            // turn and codex re-reports it as each server comes up, neither of which is the
            // agent doing anything. A `Start` here would show a session `running` on a server
            // handshake, with nothing due that could settle it.
            EventKind::McpStatus => (Trigger::Ignore, None),
            // About an agent, not the session's work — and tagged with `subagentId` anyway, so the
            // arm above has already returned. Kept so the rule does not rest on the tag alone.
            EventKind::Subagent => (Trigger::Ignore, None),
            // A report that a pull request was opened, read out of the vendor's transcript. The
            // work it describes was a `Bash` call that ran `gh`, and that `tool_call` is what
            // started the turn and what settles it. A `Start` here would be a second beginning for
            // a turn already accounted for — and, because the record is written when the vendor
            // notices the PR rather than when the command ran, one that can arrive long after the
            // machine has settled.
            EventKind::Pr => (Trigger::Ignore, None),
        }
    }

    /// Retire one question. `Unblock` only when it was the last one.
    fn retire(&mut self, request_id: &str) -> Trigger {
        if !self.pending.remove(request_id) {
            // Not a question we were holding: an id answered twice, an answer for another
            // binding's request, or a resolution that arrived after a settle already cleared the
            // set. Idempotent by construction rather than by a guard at each call site.
            return Trigger::Ignore;
        }
        if self.pending.is_empty() {
            Trigger::Unblock
        } else {
            Trigger::StillBlocked
        }
    }
}

fn string_at(data: &Value, key: &str) -> Option<String> {
    Some(data.get(key)?.as_str()?.to_owned())
}

fn parse_at<T: serde::de::DeserializeOwned>(data: &Value, key: &str) -> Option<T> {
    serde_json::from_value(data.get(key)?.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn observed(kind: EventKind, data: &Value) -> LifecycleInput<'_> {
        LifecycleInput::Observed { kind, data }
    }

    fn operation(operation: Operation<'_>) -> LifecycleInput<'_> {
        LifecycleInput::Operation(operation)
    }

    /// **A steer starts nothing** (#1443). It is read inside a turn already running, so from idle —
    /// the steered turn ended just as it landed — it must not put the session back to `running`
    /// for a turn nobody started, while an ordinary `user_message` still does.
    #[test]
    fn a_steer_user_message_does_not_start_a_turn() {
        let mut machine = Lifecycle::new();
        assert_eq!(
            machine.apply(observed(
                EventKind::UserMessage,
                &json!({ "text": "only Source", "steer": true }),
            )),
            None
        );
        assert_eq!(machine.state(), &SessionActivityState::Idle);
        assert!(machine
            .apply(observed(EventKind::UserMessage, &json!({ "text": "go" })))
            .is_some());
        assert_eq!(machine.state(), &SessionActivityState::Running);
    }

    /// Drive a machine into `state`, using inputs the table itself sanctions.
    fn at(state: &SessionActivityState) -> Lifecycle {
        let mut machine = Lifecycle::new();
        match *state {
            SessionActivityState::Idle => {}
            SessionActivityState::Running => {
                machine.apply(operation(Operation::Send));
            }
            SessionActivityState::RequiresAction => {
                machine.apply(observed(
                    EventKind::PermissionRequest,
                    &json!({ "requestId": "r-setup" }),
                ));
            }
            SessionActivityState::Unknown(_) => {
                panic!("the reducer is never in an unknown state")
            }
        }
        assert_eq!(
            machine.state(),
            state,
            "the fixture must actually reach {state:?}"
        );
        machine
    }

    /// One input that classifies as each trigger, applied from `from`.
    ///
    /// `Unblock` and `StillBlocked` need questions outstanding before the input under test, and
    /// registering those questions moves the state itself — so the setup is applied first and the
    /// state is then put back to the row's `from`, which is the only way to reach a cell like
    /// `(idle, Unblock)` at all.
    fn drive(
        machine: &mut Lifecycle,
        from: &SessionActivityState,
        trigger: Trigger,
    ) -> Option<StateUpdateData> {
        // The `requires_action` fixture already holds a question, so the set is cleared first:
        // the cell under test needs *exactly* the questions its trigger names, and a leftover
        // would turn every `Unblock` into a `StillBlocked`. (It did, the first time this ran.)
        let ask = |machine: &mut Lifecycle, ids: &[&str]| {
            machine.pending.clear();
            for id in ids {
                machine.apply(observed(
                    EventKind::PermissionRequest,
                    &json!({ "requestId": id }),
                ));
            }
            machine.state = from.clone();
        };
        match trigger {
            Trigger::Start => machine.apply(observed(EventKind::AssistantText, &json!({}))),
            Trigger::Block => machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-1" }),
            )),
            Trigger::Unblock => {
                ask(machine, &["r-x"]);
                machine.apply(operation(Operation::RespondPermission {
                    request_id: "r-x",
                }))
            }
            Trigger::StillBlocked => {
                ask(machine, &["r-a", "r-b"]);
                machine.apply(operation(Operation::RespondPermission {
                    request_id: "r-a",
                }))
            }
            Trigger::Settle => machine.apply(operation(Operation::Interrupt)),
            Trigger::Ignore => machine.apply(observed(EventKind::UsageUpdate, &json!({}))),
        }
    }

    /* ---------------- the table ---------------- */

    /// The table is total: eighteen cells, no pair named twice and none missing. A trigger added
    /// without a row for every state is the drift this catches, and it is the reason
    /// [`TRANSITIONS`] is data rather than a `match` nobody can enumerate.
    #[test]
    fn the_table_covers_every_state_and_trigger_exactly_once() {
        assert_eq!(TRANSITIONS.len(), STATES.len() * TRIGGERS.len());
        for state in STATES {
            for trigger in TRIGGERS {
                let found: Vec<_> = TRANSITIONS
                    .iter()
                    .filter(|row| row.from == *state && row.trigger == *trigger)
                    .collect();
                assert_eq!(
                    found.len(),
                    1,
                    "({state:?}, {trigger:?}) appears {} times",
                    found.len()
                );
            }
        }
    }

    /// **The cross-check.** Every cell of [`TRANSITIONS`] is exercised against the reducer, and
    /// the edge rule is asserted at the same time: an event iff the state changed.
    ///
    /// The two were written from the same specification and not from each other, which is the only
    /// thing that makes this worth running — a table generated *from* `apply` would assert the
    /// implementation back at itself, which is the failure mode a state machine invites.
    #[test]
    fn the_table_and_the_reducer_agree() {
        let mut silent = 0;
        for row in TRANSITIONS {
            let mut machine = at(&row.from);
            let emitted = drive(&mut machine, &row.from, row.trigger);
            assert_eq!(
                machine.state(),
                &row.to,
                "({:?}, {:?}) should reach {:?}",
                row.from,
                row.trigger,
                row.to
            );
            assert_eq!(
                emitted.is_some(),
                row.from != row.to,
                "({:?}, {:?}): an event is emitted iff the state changed",
                row.from,
                row.trigger
            );
            if let Some(update) = emitted {
                assert_eq!(update.state, row.to);
            } else {
                silent += 1;
            }
            // **The pending set, not only the label.** Six of these cells are self-loops on
            // `StillBlocked` and `Unblock`, whose whole content is what happened to the set — so
            // without this a `retire` that stopped retiring would pass every one of them. (An
            // independent review found exactly that gap.)
            // The `requires_action` fixture arrives holding one question; `drive`'s `Unblock` and
            // `StillBlocked` setups clear the set first, so those two do not inherit it.
            let held = usize::from(row.from == SessionActivityState::RequiresAction);
            let expected_pending = match row.trigger {
                Trigger::Block => held + 1,
                // `StillBlocked` is *defined* as "one went, others remain": two asked, one answered.
                Trigger::StillBlocked => 1,
                Trigger::Unblock | Trigger::Settle => 0,
                // `Start` and `Ignore` touch nothing, so whatever the fixture holds survives.
                Trigger::Start | Trigger::Ignore => held,
            };
            assert_eq!(
                machine.pending(),
                expected_pending,
                "({:?}, {:?}): the pending set is the content of this cell",
                row.from,
                row.trigger
            );
        }
        assert_eq!(silent, 12, "the count of deliberately silent cells changed");
    }

    /* ---------------- the three illegal shapes ---------------- */

    /// Edge-triggered: re-entering the state you are in produces nothing at all.
    #[test]
    fn a_state_never_re_announces_itself() {
        let mut machine = Lifecycle::new();
        assert!(machine.apply(operation(Operation::Send)).is_some());
        for _ in 0..3 {
            assert_eq!(machine.apply(operation(Operation::Send)), None);
            assert_eq!(
                machine.apply(observed(EventKind::AssistantText, &json!({}))),
                None
            );
        }
        assert_eq!(machine.state(), &SessionActivityState::Running);
    }

    /// A reason belongs to a stop. Asserted over every settling input rather than one, because the
    /// invariant is about the shape and not about `interrupt`.
    #[test]
    fn every_idle_edge_carries_a_reason_and_no_other_edge_does() {
        let settlers: Vec<(&str, LifecycleInput<'_>)> = vec![
            ("interrupt", operation(Operation::Interrupt)),
            ("stop", operation(Operation::Stop)),
        ];
        for (name, input) in settlers {
            let mut machine = at(&SessionActivityState::Running);
            let update = machine
                .apply(input)
                .unwrap_or_else(|| panic!("{name} must settle"));
            assert_eq!(update.state, SessionActivityState::Idle, "{name}");
            assert!(
                update.stop_reason.is_some(),
                "{name}: an idle edge without a reason"
            );
        }
        let payloads: Vec<(EventKind, Value)> = vec![
            (EventKind::Status, json!({ "phase": "result" })),
            (EventKind::Status, json!({ "phase": "turn/completed" })),
            (
                EventKind::Status,
                json!({ "phase": "exited", "exitCode": 0 }),
            ),
            (EventKind::Error, json!({ "message": "rate limited" })),
            (EventKind::BindingChanged, json!({ "mode": "sdk" })),
        ];
        for (kind, data) in payloads {
            let mut machine = at(&SessionActivityState::Running);
            let update = machine.apply(observed(kind, &data)).expect("must settle");
            assert_eq!(update.state, SessionActivityState::Idle, "{kind:?}");
            assert!(
                update.stop_reason.is_some(),
                "{kind:?}: an idle edge without a reason"
            );
        }
        // …and the converse: neither non-idle state may carry one.
        let mut machine = Lifecycle::new();
        let running = machine.apply(operation(Operation::Send)).unwrap();
        assert_eq!(running.stop_reason, None);
        let blocked = machine
            .apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-1" }),
            ))
            .unwrap();
        assert_eq!(blocked.state, SessionActivityState::RequiresAction);
        assert_eq!(blocked.stop_reason, None);
    }

    /// A host that loops the machine's own output back through the event stream — which every
    /// adapter's sink does — must not drive it. Without this arm, one emitted `running` would be
    /// read as a `state_update` and the classification would have to guess.
    #[test]
    fn the_machines_own_output_is_not_an_input() {
        let mut machine = at(&SessionActivityState::Running);
        for state in ["idle", "running", "requires_action"] {
            assert_eq!(
                machine.apply(observed(EventKind::StateUpdate, &json!({ "state": state }))),
                None
            );
        }
        assert_eq!(machine.state(), &SessionActivityState::Running);
    }

    /* ---------------- the six questions ---------------- */

    /// **Concurrent permission requests**: a set, not a flag. Answering one of two leaves the
    /// session blocked, and only the second answer resumes it.
    #[test]
    fn two_outstanding_questions_need_two_answers() {
        let mut machine = at(&SessionActivityState::Running);
        assert!(machine
            .apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-1" })
            ))
            .is_some());
        assert_eq!(
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-2" })
            )),
            None,
            "already blocked; a second question is not a second edge"
        );
        assert_eq!(machine.pending(), 2);
        assert_eq!(
            machine.apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-1", "decision": "allow" })
            )),
            None,
            "one answer of two must not resume the session"
        );
        assert_eq!(machine.state(), &SessionActivityState::RequiresAction);
        let resumed = machine
            .apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-2", "decision": "deny" }),
            ))
            .expect("the last answer resumes");
        assert_eq!(resumed.state, SessionActivityState::Running);
        assert_eq!(machine.pending(), 0);
    }

    /// The cell the design turns on, exercised with the payloads that actually arrive while a
    /// person is being waited on: another tool's result, the agent's reasoning, a second human's
    /// message. None of them is an answer.
    #[test]
    fn output_arriving_while_blocked_does_not_unblock() {
        let mut machine = at(&SessionActivityState::RequiresAction);
        let payloads: Vec<(EventKind, Value)> = vec![
            (EventKind::AssistantText, json!({ "text": "meanwhile…" })),
            (
                EventKind::AgentThoughtChunk,
                json!({ "text": "considering" }),
            ),
            (
                EventKind::ToolResult,
                json!({ "toolCallId": "other", "output": "done" }),
            ),
            (
                EventKind::UserMessage,
                json!({ "userId": "u2", "name": "Bob", "text": "hurry" }),
            ),
            (EventKind::Plan, json!({ "entries": [] })),
        ];
        for (kind, data) in payloads {
            assert_eq!(
                machine.apply(observed(kind, &data)),
                None,
                "{kind:?} is not an answer"
            );
            assert_eq!(machine.state(), &SessionActivityState::RequiresAction);
        }
        // A send is not an answer either — a second person typing while the first is being asked.
        assert_eq!(machine.apply(operation(Operation::Send)), None);
        assert_eq!(machine.state(), &SessionActivityState::RequiresAction);
    }

    /// The three withdrawal causes resolve differently, and the difference is the point: an
    /// expired question leaves the turn running, a dead or replaced process does not.
    #[test]
    fn a_withdrawal_resolves_by_its_cause() {
        let expired = at(&SessionActivityState::RequiresAction).apply_withdrawal("expired");
        assert_eq!(
            expired.map(|u| u.state),
            Some(SessionActivityState::Running)
        );

        let ended = at(&SessionActivityState::RequiresAction).apply_withdrawal("session_ended");
        assert_eq!(
            ended,
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: Some(StopReason::Exited),
            })
        );

        let rebound = at(&SessionActivityState::RequiresAction).apply_withdrawal("rebound");
        assert_eq!(
            rebound,
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: Some(StopReason::Rebound),
            })
        );

        // An interrupted turn. The process is alive — unlike `session_ended` and `rebound` — but
        // the work the question belonged to has stopped, so it settles with the same reason the
        // `Interrupt` operation carries. That agreement is what lets the two arrive in either
        // order without producing two edges.
        let cancelled = at(&SessionActivityState::RequiresAction).apply_withdrawal("cancelled");
        assert_eq!(
            cancelled,
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: Some(StopReason::Cancelled),
            })
        );

        // A cause this build has never heard of takes the recoverable branch rather than
        // declaring the session over.
        let unknown = at(&SessionActivityState::RequiresAction).apply_withdrawal("_moderated");
        assert_eq!(
            unknown.map(|u| u.state),
            Some(SessionActivityState::Running)
        );
    }

    impl Lifecycle {
        fn apply_withdrawal(&mut self, cause: &str) -> Option<StateUpdateData> {
            self.apply(LifecycleInput::Observed {
                kind: EventKind::PermissionWithdrawn,
                data: &json!({ "requestId": "r-setup", "cause": cause, "reason": "…" }),
            })
        }
    }

    /// **A settle clears the questions, and a session that resumes does not inherit them.**
    ///
    /// Found by reading rather than by a symptom, and it is the nastiest shape available here: a
    /// settle that left the set populated would strand the *next* block. The session ends with a
    /// question outstanding, resumes on late output, asks a fresh question — and now clearing
    /// `requires_action` needs an answer to a request whose process is gone, which nothing will
    /// ever send. Permanently blocked, on a session that is working.
    ///
    /// ACP v2 gives the same rule from the other side: on cancellation a client is told to answer
    /// every outstanding permission request with the `cancelled` outcome, i.e. no question
    /// survives the work it belonged to.
    #[test]
    fn a_settle_retires_every_outstanding_question() {
        for settle in ["turn/completed", "exited"] {
            let mut machine = at(&SessionActivityState::Running);
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-orphan" }),
            ));
            assert_eq!(machine.pending(), 1);
            machine
                .apply(observed(EventKind::Status, &json!({ "phase": settle })))
                .unwrap_or_else(|| panic!("{settle} settles"));
            assert_eq!(
                machine.pending(),
                0,
                "{settle} must not leave a question behind"
            );

            // The stranding, had the set survived: resume, ask again, answer the new one.
            machine.apply(observed(
                EventKind::AssistantText,
                &json!({ "text": "back" }),
            ));
            machine
                .apply(observed(
                    EventKind::PermissionRequest,
                    &json!({ "requestId": "r-new" }),
                ))
                .expect("a fresh question blocks");
            let resumed = machine
                .apply(operation(Operation::RespondPermission {
                    request_id: "r-new",
                }))
                .expect("answering the only outstanding question resumes the session");
            assert_eq!(resumed.state, SessionActivityState::Running);
        }
        // Same for a withdrawal that settles: `session_ended` retires its own request too.
        let mut machine = at(&SessionActivityState::RequiresAction);
        machine.apply_withdrawal("session_ended");
        assert_eq!(machine.pending(), 0);
    }

    /// **A withdrawal for a question we are not holding is stale news, not a settle.**
    ///
    /// The race an independent review found, and it is reachable rather than theoretical: a `pty`
    /// gate withdraws on its way down, *asynchronously*, while the daemon's rebind sweep also
    /// withdraws — so a `session_ended` for the old binding's request can arrive after the new
    /// binding has already started work and asked a question of its own. Settling on it would end
    /// a turn that is running and, because a settle empties the pending set, delete the live
    /// question with it. The answer to that question would then classify as `Ignore` and the
    /// session would sit `idle` while a human was still being asked.
    ///
    /// Gating on "do we hold this id" is the general rule rather than a patch for the race: a
    /// withdrawal is news about *one request*, and news about a request nobody is holding says
    /// nothing about the work. A binding that really has gone announces it with
    /// `status { phase: exited }` or `binding_changed`, which are claims about the session and are
    /// what the settle should rest on.
    #[test]
    fn a_withdrawal_for_a_question_we_are_not_holding_does_not_settle_the_session() {
        for cause in ["session_ended", "rebound"] {
            let mut machine = at(&SessionActivityState::Running);
            // The old binding's question, retired by the rebind that replaced it.
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-old" }),
            ));
            machine.apply(observed(
                EventKind::BindingChanged,
                &json!({ "tier": "T1" }),
            ));
            assert_eq!(machine.pending(), 0);
            // The new binding gets to work and asks its own question.
            machine.apply(observed(
                EventKind::AssistantText,
                &json!({ "text": "resumed" }),
            ));
            machine
                .apply(observed(
                    EventKind::PermissionRequest,
                    &json!({ "requestId": "r-new" }),
                ))
                .expect("the new question blocks");

            // …and only now does the dead gate's withdrawal arrive.
            let late = machine.apply(observed(
                EventKind::PermissionWithdrawn,
                &json!({ "requestId": "r-old", "cause": cause, "reason": "the terminal ended" }),
            ));
            assert_eq!(
                late, None,
                "{cause}: a withdrawal for a retired question is stale news"
            );
            assert_eq!(
                machine.state(),
                &SessionActivityState::RequiresAction,
                "{cause}"
            );
            assert_eq!(
                machine.pending(),
                1,
                "{cause}: the live question must survive"
            );

            let resumed = machine
                .apply(operation(Operation::RespondPermission {
                    request_id: "r-new",
                }))
                .unwrap_or_else(|| panic!("{cause}: answering the live question must resume"));
            assert_eq!(resumed.state, SessionActivityState::Running, "{cause}");
        }
    }

    /// A question nothing can answer must not block the session for ever. The daemon's own ledger
    /// keys on `requestId` and skips a request without one, so this matches it rather than
    /// inventing a policy.
    #[test]
    fn a_request_with_no_answerable_id_is_ignored_rather_than_blocking() {
        for data in [
            json!({}),
            json!({ "requestId": 7 }),
            json!({ "requestId": null }),
        ] {
            let mut machine = at(&SessionActivityState::Running);
            assert_eq!(
                machine.apply(observed(EventKind::PermissionRequest, &data)),
                None
            );
            assert_eq!(machine.state(), &SessionActivityState::Running);
            assert_eq!(machine.pending(), 0);
        }
    }

    /// An interrupt of a turn cancels it; an interrupt of nothing is nothing. The second half is
    /// the contract `cadre_adapter::contract` already states for the operation.
    #[test]
    fn an_interrupt_cancels_a_turn_and_is_a_no_op_without_one() {
        let mut machine = at(&SessionActivityState::Running);
        assert_eq!(
            machine.apply(operation(Operation::Interrupt)),
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: Some(StopReason::Cancelled),
            })
        );
        assert_eq!(machine.apply(operation(Operation::Interrupt)), None);
    }

    /// **Late notifications.** v2 lets background work emit while the agent stays `idle`; CADRE
    /// cannot tell background from foreground, so it resumes — and this is the assertion that
    /// records the divergence, not a comment.
    #[test]
    fn output_after_a_settle_resumes_the_session() {
        let mut machine = at(&SessionActivityState::Running);
        let settled = machine
            .apply(observed(EventKind::Status, &json!({ "phase": "result" })))
            .expect("a result settles");
        assert_eq!(settled.stop_reason, Some(StopReason::EndTurn));
        let resumed = machine
            .apply(observed(
                EventKind::AssistantText,
                &json!({ "text": "one more thing" }),
            ))
            .expect("post-idle output resumes rather than being ignored");
        assert_eq!(resumed.state, SessionActivityState::Running);
    }

    /// #1033: a subagent's work is not the session's turn. Its turn ending settles nothing, its
    /// output after the parent went idle resumes nothing — but a prompt it raised still blocks.
    #[test]
    fn a_subagents_events_move_nothing_but_its_prompts_still_block() {
        let mut machine = at(&SessionActivityState::Running);
        for (kind, data) in [
            (
                EventKind::Status,
                json!({ "phase": "turn/completed", "subagentId": "c-1" }),
            ),
            (
                EventKind::Error,
                json!({ "message": "boom", "subagentId": "c-1" }),
            ),
        ] {
            assert_eq!(machine.apply(observed(kind, &data)), None, "{data}");
        }
        let mut machine = at(&SessionActivityState::Idle);
        assert_eq!(
            machine.apply(observed(
                EventKind::ToolCall,
                &json!({ "toolCallId": "x", "name": "Bash", "subagentId": "a-1" }),
            )),
            None
        );
        assert!(machine
            .apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-1", "tool": "Bash", "subagentId": "a-1" }),
            ))
            .is_some());
        assert_eq!(machine.pending(), 1);
        // Answered: back to idle, not `running` — the subagent's completion that follows is
        // ignored, so `running` would never end (review finding on #1033). The fixture never ran
        // a turn, so there is no reason to return to.
        assert_eq!(
            machine.apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-1", "subagentId": "a-1" }),
            )),
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: None,
            })
        );
    }

    /// Back to idle **with the reason it was idle for**: a session somebody stopped stays
    /// `cancelled`, which is what keeps the daemon from flushing a queue that Stop held. A fresh
    /// `end_turn` would release it (second review of #1033).
    #[test]
    fn a_subagents_question_answered_after_a_stop_stays_cancelled() {
        let mut machine = at(&SessionActivityState::Running);
        machine.apply(operation(Operation::Interrupt));
        machine.apply(observed(
            EventKind::PermissionRequest,
            &json!({ "requestId": "r-1", "subagentId": "a-1" }),
        ));
        let update = machine
            .apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-1" }),
            ))
            .expect("an edge");
        assert_eq!(update.state, SessionActivityState::Idle);
        assert_eq!(update.stop_reason, Some(StopReason::Cancelled));
    }

    /// A question of the session's own, asked while a subagent's is open, means the last answer
    /// resumes the session's work — in either answer order.
    #[test]
    fn the_sessions_own_question_beside_a_subagents_resumes_running_either_way() {
        for order in [["r-c", "r-p"], ["r-p", "r-c"]] {
            let mut machine = Lifecycle::new();
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-c", "subagentId": "a-1" }),
            ));
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": "r-p" }),
            ));
            machine.apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": order[0] }),
            ));
            let update = machine
                .apply(observed(
                    EventKind::ApprovalResolved,
                    &json!({ "requestId": order[1] }),
                ))
                .expect("an edge");
            assert_eq!(update.state, SessionActivityState::Running, "{order:?}");
        }
    }

    /// Two of a subagent's questions from idle: the first answer holds the block, the last
    /// returns to idle.
    #[test]
    fn two_subagent_questions_from_idle_return_to_idle_on_the_last_answer() {
        let mut machine = Lifecycle::new();
        for id in ["r-1", "r-2"] {
            machine.apply(observed(
                EventKind::PermissionRequest,
                &json!({ "requestId": id, "subagentId": "a-1" }),
            ));
        }
        assert_eq!(
            machine.apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-1" })
            )),
            None
        );
        let update = machine
            .apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-2" }),
            ))
            .expect("an edge");
        assert_eq!(update.state, SessionActivityState::Idle);
    }

    /// A subagent's question withdrawn because the subagent stopped retires the question and
    /// leaves the session's own turn running, whatever the cause says.
    #[test]
    fn a_withdrawn_subagent_question_does_not_settle_the_sessions_turn() {
        let mut machine = at(&SessionActivityState::Running);
        machine.apply(observed(
            EventKind::PermissionRequest,
            &json!({ "requestId": "r-1", "subagentId": "a-1" }),
        ));
        let update = machine
            .apply(observed(
                EventKind::PermissionWithdrawn,
                &json!({ "requestId": "r-1", "cause": "cancelled", "subagentId": "a-1" }),
            ))
            .expect("an edge");
        assert_eq!(update.state, SessionActivityState::Running);
        assert_eq!(machine.pending(), 0);
    }

    /// The session's own work starting while a subagent's question is open means the answer
    /// resumes that work, as the table says for any question.
    #[test]
    fn a_subagents_question_answered_after_the_session_started_resumes_running() {
        let mut machine = Lifecycle::new();
        machine.apply(observed(
            EventKind::PermissionRequest,
            &json!({ "requestId": "r-1", "subagentId": "a-1" }),
        ));
        machine.apply(operation(Operation::Send));
        let update = machine
            .apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-1" }),
            ))
            .expect("an edge");
        assert_eq!(update.state, SessionActivityState::Running);
    }

    /// **Concurrent sends.** Two in flight, one settle signal: the session settles, and the stated
    /// loss is that the second send's work is not tracked separately. The next output corrects it,
    /// which is the same self-correction the late-notification rule relies on.
    #[test]
    fn one_settle_signal_settles_a_session_two_people_are_writing_to() {
        let mut machine = Lifecycle::new();
        assert!(machine.apply(operation(Operation::Send)).is_some());
        assert_eq!(
            machine.apply(operation(Operation::Send)),
            None,
            "one lifecycle, not two"
        );
        let settled = machine
            .apply(observed(
                EventKind::Status,
                &json!({ "phase": "turn/completed" }),
            ))
            .expect("the first settle signal settles the session");
        assert_eq!(settled.state, SessionActivityState::Idle);
    }

    /* ---------------- vendor spellings, and the ones that are not signals ---------------- */

    /// The two settle phases are one fact under two vendors' names, which is the reason a reader
    /// should be given a state instead of a phase.
    #[test]
    fn both_vendors_spellings_of_a_finished_turn_settle_the_same_way() {
        for phase in ["result", "turn/completed"] {
            let mut machine = at(&SessionActivityState::Running);
            assert_eq!(
                machine.apply(observed(EventKind::Status, &json!({ "phase": phase }))),
                Some(StateUpdateData {
                    state: SessionActivityState::Idle,
                    stop_reason: Some(StopReason::EndTurn),
                }),
                "{phase}"
            );
        }
    }

    /// #1372: Claude's interrupted `result` settles as `cancelled`, the way Codex's
    /// `turn/completed { status: interrupted }` does — never as `_error`.
    #[test]
    fn an_interrupted_claude_result_settles_as_cancelled() {
        let mut machine = at(&SessionActivityState::Running);
        assert_eq!(
            machine.apply(observed(
                EventKind::Status,
                &json!({ "phase": "result", "interrupted": true }),
            )),
            Some(StateUpdateData {
                state: SessionActivityState::Idle,
                stop_reason: Some(StopReason::Cancelled),
            })
        );
    }

    /// A `status` this machine does not recognise is an aside, **including** the ones that look
    /// like activity. `spawned` is the case that decides it: the daemon emits it at registration,
    /// before anything has run.
    #[test]
    fn an_unrecognised_status_phase_is_not_a_lifecycle_signal() {
        for phase in ["init", "spawned", "thinking", "compact_summary", "running"] {
            let mut machine = Lifecycle::new();
            assert_eq!(
                machine.apply(observed(EventKind::Status, &json!({ "phase": phase }))),
                None,
                "{phase} must not start a session"
            );
            assert_eq!(machine.state(), &SessionActivityState::Idle);
        }
        // …and a status with no phase at all.
        let mut machine = Lifecycle::new();
        assert_eq!(machine.apply(observed(EventKind::Status, &json!({}))), None);
    }

    /// `turn/started` is Codex's own start signal, and Claude has none — which is why a `send`
    /// operation is an input rather than the machine being event-driven alone.
    #[test]
    fn codex_announces_a_turn_and_claude_does_not() {
        let mut machine = Lifecycle::new();
        let started = machine
            .apply(observed(
                EventKind::Status,
                &json!({ "phase": "turn/started" }),
            ))
            .expect("codex announces its turns");
        assert_eq!(started.state, SessionActivityState::Running);
    }

    /// A transcript line is the input to the vocabulary, not a member of it: counting it would
    /// count the same fact twice, once raw and once normalized.
    #[test]
    fn raw_and_bookkeeping_events_do_not_move_the_state() {
        for (kind, data) in [
            (
                EventKind::TranscriptLine,
                json!({ "line": "{\"type\":\"assistant\"}" }),
            ),
            (
                EventKind::UsageUpdate,
                json!({ "used": 12, "size": 200_000 }),
            ),
        ] {
            let mut machine = Lifecycle::new();
            assert_eq!(machine.apply(observed(kind, &data)), None, "{kind:?}");
            assert_eq!(machine.state(), &SessionActivityState::Idle);
        }
    }

    /// A `set_model` is a T0 rebind: the model changes, the work does not start or stop.
    #[test]
    fn changing_the_model_is_not_a_lifecycle_event() {
        let mut machine = at(&SessionActivityState::Running);
        assert_eq!(machine.apply(operation(Operation::SetModel)), None);
        assert_eq!(machine.state(), &SessionActivityState::Running);
    }

    /* ---------------- idempotence, and the watchdog predicate ---------------- */

    /// A host may feed the operation, the event, or both — the daemon emits an
    /// `approval_resolved` for every answer it applies — and answering twice must not resume a
    /// session twice or retire a question that belongs to somebody else.
    #[test]
    fn answering_the_same_question_twice_is_answering_it_once() {
        let mut machine = at(&SessionActivityState::RequiresAction);
        let first = machine
            .apply(operation(Operation::RespondPermission {
                request_id: "r-setup",
            }))
            .expect("the answer resumes");
        assert_eq!(first.state, SessionActivityState::Running);
        assert_eq!(
            machine.apply(observed(
                EventKind::ApprovalResolved,
                &json!({ "requestId": "r-setup", "decision": "allow" })
            )),
            None,
            "the daemon's echo of the same answer must not move anything"
        );
        assert_eq!(
            machine.apply(operation(Operation::RespondPermission {
                request_id: "r-never-asked"
            })),
            None
        );
        assert_eq!(machine.state(), &SessionActivityState::Running);
    }

    /// **The watchdog's predicate.** `running` plus an unmoved observation count is what
    /// "structurally silent" means once there is a state machine; the counter has to move for
    /// every observation, including the ones that classify as `Ignore`, or a channel that is alive
    /// but says nothing about the work would read as dead.
    #[test]
    fn observations_count_every_event_and_operations_count_none() {
        let mut machine = Lifecycle::new();
        machine.apply(operation(Operation::Send));
        assert_eq!(
            machine.observations(),
            0,
            "a send is not evidence that anything came back"
        );
        assert_eq!(machine.state(), &SessionActivityState::Running);

        machine.apply(observed(
            EventKind::UsageUpdate,
            &json!({ "used": 1, "size": 2 }),
        ));
        assert_eq!(
            machine.observations(),
            1,
            "an ignored event still proves the channel is alive"
        );
        machine.apply(observed(EventKind::AssistantText, &json!({ "text": "hi" })));
        assert_eq!(machine.observations(), 2);

        // **A host looping this machine's own output back through the sink must not make the
        // channel look alive.** Raised by an independent review, and it is the one observation the
        // reducer can recognise as not being the agent's: a `send` that emits `running` into the
        // same stream the tail feeds would otherwise answer the watchdog's question with the
        // watchdog's own arming.
        machine.apply(observed(
            EventKind::StateUpdate,
            &json!({ "state": "running" }),
        ));
        assert_eq!(
            machine.observations(),
            2,
            "our own output is not evidence of a channel"
        );
    }

    /* ---------------- what the vocabulary can and cannot say ---------------- */

    /// Exactly six of the nine stop reasons are reachable, and the other three are declared rather
    /// than accidental: `max_tokens`, `max_turn_requests` and `refusal` are v2's vocabulary and no
    /// adapter CADRE has normalizes a signal that would produce one. They are kept so that the
    /// adapter which learns to — Codex's `TurnError`/`CodexErrorInfo` is the near source — has a
    /// spelling to reach for rather than inventing a `_`-prefixed CADRE one for a fact ACP already
    /// names.
    #[test]
    fn the_reducer_produces_six_of_the_nine_stop_reasons() {
        let payloads = [
            json!({ "phase": "result" }),
            json!({ "phase": "exited" }),
            json!({ "message": "boom" }),
            json!({}),
        ];
        let cases: Vec<LifecycleInput<'_>> = vec![
            operation(Operation::Interrupt),
            operation(Operation::Stop),
            observed(EventKind::Status, &payloads[0]),
            observed(EventKind::Status, &payloads[1]),
            observed(EventKind::Error, &payloads[2]),
            observed(EventKind::BindingChanged, &payloads[3]),
        ];
        let mut produced: BTreeSet<StopReason> = BTreeSet::new();
        for input in cases {
            let mut machine = at(&SessionActivityState::Running);
            let update = machine.apply(input).expect("each of these settles");
            produced.insert(update.stop_reason.expect("with a reason"));
        }
        assert_eq!(
            produced,
            BTreeSet::from([
                StopReason::Cancelled,
                StopReason::EndTurn,
                StopReason::Error,
                StopReason::Exited,
                StopReason::Stopped,
                StopReason::Rebound,
            ])
        );
    }

    /// The state a reducer publishes must be one the schema knows — the `Unknown` arm exists for
    /// decoding a peer's future value, and an emitter reaching it would be minting a member no
    /// reader can render.
    #[test]
    fn every_state_the_reducer_publishes_is_a_known_member() {
        for row in TRANSITIONS {
            assert!(
                STATES.contains(&row.to),
                "{:?} is not a modelled state",
                row.to
            );
        }
    }

    /// What actually goes on the wire, asserted against the zod shape rather than against the Rust
    /// type — because the `_` prefix passes through a pascal-caser on the way to a variant name
    /// (`_rebound` → `Rebound`) and nothing else in this crate would notice if it failed to come
    /// back. The TypeScript peer parses `stopReason: "_rebound"`; a `Rebound` on the wire would be
    /// preserved verbatim by the open enum and mean nothing to anybody.
    #[test]
    fn a_state_update_serialises_to_the_shape_the_zod_schema_describes() {
        let mut machine = at(&SessionActivityState::Running);
        let settled = machine
            .apply(observed(
                EventKind::BindingChanged,
                &json!({ "tier": "T1" }),
            ))
            .expect("a rebind settles");
        assert_eq!(
            serde_json::to_value(&settled).unwrap(),
            json!({ "state": "idle", "stopReason": "_rebound" })
        );
        // `stopReason` is absent rather than null on a state that is not a stop, matching the
        // schema's `.optional()` and zod's own strip.
        let resumed = machine
            .apply(observed(
                EventKind::AssistantText,
                &json!({ "text": "back" }),
            ))
            .expect("output resumes");
        assert_eq!(
            serde_json::to_value(&resumed).unwrap(),
            json!({ "state": "running" })
        );
    }

    /// A T0 rebind changes the model or the approval mode in place: the turn goes on (#1418).
    #[test]
    fn an_in_place_rebind_does_not_settle_the_turn() {
        let mut machine = at(&SessionActivityState::Running);
        assert_eq!(
            machine.apply(observed(
                EventKind::BindingChanged,
                &json!({ "tier": "T0", "restarted": false }),
            )),
            None
        );
        assert_eq!(*machine.state(), SessionActivityState::Running);
    }
}
