//! The adapter seam — `packages/adapter/src/types.ts`, reduced to what the manager consumes.
//!
//! `@cadre/adapter` is not ported (no vendor drivers here), so the *interface* is, because the
//! manager is written against it and a manager with a concrete adapter baked in would not be the
//! manager. Everything below is a faithful narrowing: no capability is invented, and the two places
//! the TypeScript reads *presence of a method* as a capability advertisement
//! (`setModel`, `sessionScopedApprovals`) keep that property — here as a `fn` that answers `false`
//! by default, so an implementation cannot claim something its process cannot do.
//!
//! # One shape that had to change
//!
//! In TypeScript, `AgentSession.events` is an `AsyncIterable` hanging off the session object, so the
//! same object is both "the handle you call" and "the stream you drain". In Rust draining a stream
//! consumes it, while the handle is shared by the manager, a decision task and the teardown path —
//! so [`StartedAgent`] separates them: an `Arc<dyn AgentSession>` that is cloned freely, and an
//! owned [`EventStream`] that is moved into exactly one pump task. Nothing observable changes; what
//! it buys is that "who drains the events" is answered by the type rather than by convention.

use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::Arc;

use cadre_protocol::generated::{EventKind, McpServerConfig, SessionMode, Vendor};
use futures::Stream;
use serde_json::Value;

/// An approval decision's outcome. The protocol's spelling, aliased rather than redefined: a second
/// enum for the same two values is a second thing to keep in step with the schema.
pub use cadre_protocol::generated::PermissionDecisionDecision as Decision;
/// `once` or `session`. See [`AgentSession::session_scoped_approvals`] for why `session` is a
/// *capability* question rather than a value the daemon may simply pass along.
pub use cadre_protocol::generated::PermissionDecisionScope as ApprovalScope;

/// A person's answer to an `agent_question`, as this crate's boundary carries it.
///
/// **Declared here rather than imported from `cadre-adapter`, because this crate does not depend on
/// that one and must not start.** The daemon owns policy and the adapter owns vendors; `cadred` is
/// the only thing that knows both, and it converts these into the adapter's twin the same way it
/// already converts [`Decision`] and [`ApprovalDecider`]. A shared type here would be a dependency
/// edge bought for a struct copy.
///
/// **Option ids, not labels.** The ids are CADRE's own — the vendor's options carry none, so the
/// adapter synthesized them and the adapter resolves them back. Labels here would be display text
/// crossing a boundary where a reworded option silently answers the wrong thing.
#[derive(Clone, Copy, Debug)]
pub struct QuestionAnswer<'a> {
    /// `false` means the person deliberately skipped: the agent is told to proceed on its own
    /// judgement. Never an empty answer, which would claim they chose nothing.
    pub answered: bool,
    pub answers: &'a [QuestionAnswerItem<'a>],
    pub notes: Option<&'a str>,
}

/// One question's picks.
#[derive(Clone, Copy, Debug)]
pub struct QuestionAnswerItem<'a> {
    pub question_id: &'a str,
    pub option_ids: &'a [&'a str],
    pub other: Option<&'a str>,
}

/// One event as an adapter reports it, before the manager stamps a seq and a timestamp on it.
#[derive(Clone, Debug, PartialEq)]
pub struct NormalizedEvent {
    pub kind: EventKind,
    pub data: Value,
    /// When the **vendor** recorded this happening, for the one class of adapter that can know:
    /// a transcript being replayed. `None` — every live adapter — means the manager's own clock is
    /// the honest answer. `cadre_adapter::NormalizedEvent::occurred_at` carries the full reasoning;
    /// this is the same field on the manager's side of the seam.
    pub occurred_at: Option<String>,
}

impl NormalizedEvent {
    #[must_use]
    pub fn new(kind: EventKind, data: Value) -> Self {
        Self {
            kind,
            data,
            occurred_at: None,
        }
    }

    /// Say when the vendor recorded this happening. See [`NormalizedEvent::occurred_at`].
    #[must_use]
    pub fn at(mut self, occurred_at: Option<String>) -> Self {
        self.occurred_at = occurred_at;
        self
    }
}

/// What an agent operation can fail with.
///
/// One variant, carrying a message, on purpose: every consumer in the manager turns it straight
/// into a sentence for a human (`permission r-1 was not applied (app-server closed)`), and a
/// taxonomy nobody matches on would be a taxonomy that drifts from the adapters that produce it.
///
/// `data` is the one exception to message-only: an adapter that already *has* a structured failure
/// (a provider worker's `workerFailure` record -- the turn in flight, whether it was acknowledged,
/// the resume handle) hands it over whole, so the `error` event the manager emits carries it to
/// clients instead of a sentence that summarises it. `None` for every other error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentError(pub String, pub Option<Value>);

impl AgentError {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into(), None)
    }

    /// An error whose `error` event should carry `data` verbatim. `data` is expected to hold a
    /// `message` itself; the manager adds one from `message` when it does not.
    pub fn with_data(message: impl Into<String>, data: Value) -> Self {
        Self(message.into(), Some(data))
    }

    /// The `data` of the `error` event this error becomes.
    #[must_use]
    pub fn event_data(&self) -> Value {
        match &self.1 {
            Some(Value::Object(map)) => {
                let mut map = map.clone();
                map.entry("message")
                    .or_insert_with(|| Value::String(self.0.clone()));
                Value::Object(map)
            }
            _ => serde_json::json!({ "message": self.0 }),
        }
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AgentError {}

/// Who made a decision, for an adapter that can put it somewhere the vendor shows.
///
/// Only `pty` mode uses it (a `PreToolUse` hook's `permissionDecisionReason` reaches both the TUI
/// and the model), which is why it is optional rather than required. The daemon is the only honest
/// source: it holds the connection identity, which the relay stamps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalDecider {
    pub user_id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AdapterCapabilities {
    pub interactive_approvals: bool,
    /// How this adapter executes a conversation. `None` means `sdk`, which every adapter shipped
    /// before the mode split is.
    pub mode: Option<SessionMode>,
}

/// Whether the program this adapter drives can be launched here.
///
/// **Absence of a probe means *unknown*, not unavailable** — a fake or a transcript tailer spawns
/// no vendor program, and a registry must not turn silence into a refusal to advertise.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AdapterAvailability {
    Available,
    Unavailable(String),
}

#[derive(Clone, Debug, Default)]
pub struct SpawnOptions {
    pub cwd: String,
    /// The untyped vendor passthrough. Everything the binding models is lifted out of it.
    pub args: BTreeMap<String, Value>,
    /// The binding's model, vendor-neutral. Separate from `args` because the daemon reasons about
    /// it — a model change is priced as a rebind tier.
    pub model: Option<String>,
    /// The **vendor's** permission mode, and only ever one CADRE's own gate cannot produce. See
    /// `cadre_adapter::SpawnOptions::permission_mode`; `None` means pass no flag, which is what
    /// every mode CADRE answers itself resolves to.
    pub permission_mode: Option<String>,
    /// CADRE's no-approval mode. See `cadre_adapter::SpawnOptions::bypass_approvals` (#1417).
    pub bypass_approvals: bool,
    pub env: BTreeMap<String, String>,
    pub mcp_servers: BTreeMap<String, McpServerConfig>,
    pub cols: Option<i64>,
    pub rows: Option<i64>,
    /// The CADRE session this launch is for. `None` where a launch has no session (a probe, a
    /// harvest) or the caller predates the field.
    pub session_id: Option<String>,
    /// Same-machine continuation account custody, supplied by the daemon rather than vendor args.
    pub provider_account_source: Option<String>,
    /// The session was started over the local socket, so by this machine's owner. What decides
    /// whether the agent is offered plugin tools, which run with owner authority (spec 2026-10-16).
    pub owner_local: bool,
    /// Trusted internal owner action may use a native login without receiving session tools.
    /// Never populated from vendor arguments or unverified client input.
    pub native_account_authorized: bool,
    /// Daemon-created plan/idea turn with the fixed no-tools CLI fence; never supplied by wire args.
    pub tool_free_planning: bool,
}

/// The event stream half of a started agent. Drained by exactly one pump task.
pub type EventStream = Pin<Box<dyn Stream<Item = Result<NormalizedEvent, AgentError>> + Send>>;

/// What [`AgentAdapter::start`] hands back: a shareable handle and a movable stream.
pub struct StartedAgent {
    pub session: Arc<dyn AgentSession>,
    pub events: EventStream,
}

#[async_trait::async_trait]
pub trait AgentSession: Send + Sync {
    async fn send(&self, text: &str) -> Result<(), AgentError>;

    /// Internal vision input. The default refuses instead of substituting text paths/captions.
    /// Kept vendor-neutral: the daemon has no dependency on cadre-adapter.
    async fn send_pngs(&self, text: &str, images: &[&[u8]]) -> Result<(), AgentError> {
        let _ = (text, images);
        Err(AgentError::new(
            "this adapter cannot submit inline PNG image inputs",
        ))
    }

    async fn respond_permission(
        &self,
        request_id: &str,
        decision: Decision,
        scope: ApprovalScope,
        by: Option<ApprovalDecider>,
    ) -> Result<(), AgentError>;

    /// Answer — or deliberately skip — a pending `agent_question`.
    ///
    /// **Defaults to a refusal**, which is also the capability advertisement: an agent with no
    /// question protocol (Codex has none) inherits this and the daemon reports the refusal rather
    /// than inventing an answer. See `cadre_adapter::types::AgentSession::answer_question` for the
    /// rule this mirrors — a separate boolean advertisement would be a second thing that can
    /// disagree with the running process.
    async fn answer_question(
        &self,
        request_id: &str,
        answer: &QuestionAnswer<'_>,
    ) -> Result<(), AgentError> {
        let _ = (request_id, answer);
        Err(AgentError::new(
            "this agent has no way to be asked a question, so an answer has nowhere to go",
        ))
    }

    /// A restart would reuse a protected coding-provider account. It requires the machine owner
    /// even when a collaborator owns or controls this particular session.
    fn requires_native_account_owner(&self) -> bool {
        false
    }

    /// Explicit context operations default to a refusal on unsupported adapters.
    fn can_compact(&self) -> bool {
        false
    }
    fn can_read_quota(&self) -> bool {
        false
    }
    async fn compact(&self) -> Result<(), AgentError> {
        Err(AgentError::new("this agent cannot compact context"))
    }
    /// Adapters with an operation gate recheck this after acquiring it.
    async fn compact_authorized(
        &self,
        authorized: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<(), AgentError> {
        if !authorized() {
            return Err(AgentError::new("context operation is no longer authorized"));
        }
        self.compact().await
    }
    async fn read_quota(&self) -> Result<cadre_protocol::generated::ProviderQuota, AgentError> {
        Err(AgentError::new("this agent cannot report provider quota"))
    }

    /// Ask the vendor for this session's MCP roster again, republishing it as an `mcp_status`.
    ///
    /// **Defaults to a refusal**, which is also the capability advertisement — the same shape
    /// [`AgentSession::answer_question`] takes, and the same reason. Claude reports its roster once
    /// on the `init` frame and has no control request that would ask for another, so it inherits
    /// this and [`crate::ops`] reports the refusal. Re-emitting the roster already held would be
    /// the alternative, and it would be a success that says a stale answer is a fresh one.
    ///
    /// A **re-query, not a reconnect**: it reports where the servers stand, and a server that
    /// failed at startup fails again. What relaunches one is a restart (`RebindTarget.restart`).
    ///
    /// The answer leaves by the session's event stream rather than through this return value, so a
    /// roster somebody asked for looks exactly like one a server coming up produced.
    async fn refresh_mcp(&self) -> Result<(), AgentError> {
        Err(AgentError::new(
            "this agent reports its MCP servers once and cannot be asked again; restart it to \
             reconnect them",
        ))
    }

    async fn stop(&self) -> Result<(), AgentError>;

    /// Wait for an observed operating-system child exit. A kill request or event EOF is not
    /// evidence. Drivers without a reaper fail closed.
    async fn wait_for_exit(&self) -> Result<(), AgentError> {
        Err(AgentError::new(
            "the adapter cannot confirm native process exit",
        ))
    }

    /// The vendor's own session/thread id, once the agent knows it. Names the transcript to resume,
    /// and is what discovery deduplicates on.
    ///
    /// Read *live* rather than snapshotted: Codex learns its thread id only after the thread starts.
    fn vendor_session_id(&self) -> Option<String> {
        None
    }

    /// Whether `scope: "session"` really persists a rule in this agent.
    ///
    /// **Default `false`, and the daemon refuses rather than downgrades.** Recording
    /// `scope: "session"` for an agent that will ask again is an audit entry asserting a standing
    /// rule that was never applied.
    fn session_scoped_approvals(&self) -> bool {
        false
    }

    /// The same question **about one outstanding request**, which is the form the answer really
    /// takes.
    ///
    /// P0 established that the capability is per *request*, not per session, in two independent
    /// ways: Codex's two approval dialects coexist inside one session and spell the session-scoped
    /// answer differently, and an ACP agent's answer depends on whether *that* request offered an
    /// `allow_always` option — the option set being the agent's to define.
    ///
    /// **The default delegates to [`AgentSession::session_scoped_approvals`], so every existing
    /// agent is unaffected**, and the whole point of the method is that the daemon's pre-check now
    /// goes through here. Without it the finer answer was unreachable: `respond_permission`
    /// consults this one round trip before the adapter ever sees the decision, so an adapter that
    /// answered `false` per session — which an ACP session must, since it has no session-wide
    /// answer to give — had its per-request override refused before it was asked.
    fn session_scoped_approvals_for(&self, _request_id: &str) -> bool {
        self.session_scoped_approvals()
    }

    /// Whether this agent can change model without a restart — the T0/T1 rebind difference.
    ///
    /// Presence *is* the advertisement, so an adapter cannot claim a capability the running process
    /// does not have.
    /// The vendor's own slash commands, for the composer's `/` menu. Empty until learned.
    ///
    /// A pull rather than an event, for the reason `cadre_adapter::types::AgentSession` states: a
    /// command list is a fact about the running agent that a client asks after, not a thing that
    /// happened in the conversation, and an event would file it in the archive.
    fn vendor_commands(&self) -> Vec<cadre_protocol::generated::SlashCommand> {
        self.vendor_commands_snapshot().0
    }

    /// The list **and the revision it is**, read together — what a publisher records against.
    fn vendor_commands_snapshot(&self) -> (Vec<cadre_protocol::generated::SlashCommand>, u64) {
        (Vec::new(), 0)
    }

    /// Bumped whenever [`Self::vendor_commands`] would answer differently. `0` means never learned.
    ///
    /// **Polled once per agent event**, so it has to be an atomic load rather than a parse — see
    /// `State::on_agent_event`, which is what re-advertises when this moves.
    fn vendor_commands_revision(&self) -> u64 {
        0
    }

    fn can_set_model(&self) -> bool {
        false
    }

    async fn set_model(&self, _model: &str) -> Result<(), AgentError> {
        Err(AgentError::new("agent cannot change model in place"))
    }

    /// Put the **vendor** in a permission mode, without restarting. Only ever called for a mode
    /// CADRE's own gate cannot produce, which today means `plan` and the `default` that leaves it;
    /// `ask` and `bypass` are answered in `state.rs` and never reach an agent. See
    /// `cadre_adapter::AgentSession::set_permission_mode`, which this seam mirrors.
    async fn set_permission_mode(&self, _mode: &str) -> Result<(), AgentError> {
        Err(AgentError::new(
            "agent cannot change its permission mode in place",
        ))
    }

    /// No-approval mode switched on or off for this live session. The default succeeds and does
    /// nothing, because the gate in `state.rs` answers for every agent. See
    /// `cadre_adapter::AgentSession::set_approvals_bypassed`, which this seam mirrors (#1417).
    async fn set_approvals_bypassed(&self, _bypassed: bool) -> Result<(), AgentError> {
        Ok(())
    }

    /// Set the reasoning effort for the next turn and those after it. See
    /// `cadre_adapter::AgentSession::set_effort`, which this seam mirrors.
    async fn set_effort(&self, _effort: &str) -> Result<(), AgentError> {
        Err(AgentError::new(
            "this session cannot change its reasoning effort",
        ))
    }

    /// Stop the turn in flight, leaving the session usable. Refuse unsupported interruption.
    async fn interrupt(&self) -> Result<InterruptOutcome, AgentError> {
        Err(AgentError::new(
            "this session cannot interrupt a running turn",
        ))
    }

    /// See `cadre_adapter::AgentSession::can_steer`. `false` keeps today's queue.
    fn can_steer(&self) -> bool {
        false
    }

    /// See `cadre_adapter::AgentSession::steer`. `NoTurn` keeps the message queued.
    async fn steer(&self, _steer_id: &str, _text: &str) -> Result<SteerOutcome, AgentError> {
        Ok(SteerOutcome::NoTurn)
    }

    /// See `cadre_adapter::AgentSession::unsteer`. `Ok(true)` when withdrawn unread.
    async fn unsteer(&self, _steer_id: &str) -> Result<bool, AgentError> {
        Ok(false)
    }

    /// Stop every subagent and workflow, background ones included. The session-level Stop calls
    /// this before [`Self::interrupt`], because a Claude session declares `perTaskStopAffordance`
    /// and its interrupt alone spares background agents. `cadre_adapter::AgentSession::
    /// stop_all_subagents` carries the reasoning. `Ok(n)` is how many were stopped; `Err` means
    /// some may still be running. `Ok(0)` by default: nothing to stop is success.
    async fn stop_all_subagents(&self) -> Result<usize, AgentError> {
        Ok(0)
    }

    /// Stop one subagent by its id.
    async fn stop_subagent(&self, _agent_id: &str) -> Result<(), AgentError> {
        Err(AgentError::new(
            "this session cannot stop one subagent on its own",
        ))
    }

    /// Move a foreground subagent to the background, by its spawning tool call's id.
    async fn background_subagent(&self, _tool_call_id: &str) -> Result<(), AgentError> {
        Err(AgentError::new(
            "this session cannot move a subagent to the background",
        ))
    }

    /// Send a direct user message to one subagent by its id.
    async fn send_subagent_input(&self, _agent_id: &str, _text: &str) -> Result<(), AgentError> {
        Err(AgentError::new(
            "this session cannot send direct input to a subagent",
        ))
    }

    /// Consumed byte offset of a file-tailing agent, so an evicted mirror resumes without
    /// re-emitting lines a client already saw.
    fn tail_offset(&self) -> Option<u64> {
        None
    }

    /// The terminal this session runs under, present exactly when it runs under one.
    ///
    /// Presence *is* the advertisement, exactly as in `cadre_adapter::AgentSession::pty` — nothing
    /// can claim a channel the running process does not have.
    ///
    /// **The manager reads four things from it**: the size the PTY actually allocated (so a recorded
    /// binding describes the process rather than the request), the child's pid (so `live_session` can
    /// record which processes this daemon owns), the byte stream in both directions, and whether the
    /// channel can be paused for backpressure. See [`crate::pty`].
    fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
        None
    }
}

/// Cancels a [`PtyChannel::on_data`] subscription. Dropping it unsubscribes, so a listener cannot
/// outlive the scope that registered it — the shape `cadre_adapter::Subscription` has, and it is a
/// separate declaration here for the same reason [`AgentSession`] is: this crate depends on no
/// adapter, so the seam is spelled where the consumer is.
pub struct PtySubscription {
    inner: Option<Box<dyn FnOnce() + Send>>,
}

impl std::fmt::Debug for PtySubscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtySubscription")
            .field("live", &self.inner.is_some())
            .finish()
    }
}

impl PtySubscription {
    #[must_use]
    pub fn new(cancel: impl FnOnce() + Send + 'static) -> Self {
        Self {
            inner: Some(Box::new(cancel)),
        }
    }

    /// A subscription to nothing — what a channel with no byte stream hands back.
    #[must_use]
    pub fn inert() -> Self {
        Self { inner: None }
    }
}

impl Drop for PtySubscription {
    fn drop(&mut self) {
        if let Some(cancel) = self.inner.take() {
            cancel();
        }
    }
}

/// One subscriber to a [`PtyChannel`]'s byte stream. Boxed because the trait is used as `dyn`.
pub type PtyDataListener = Box<dyn Fn(&[u8]) + Send + Sync>;

/// The byte channel of a PTY-backed session (§7.2).
///
/// **This used to be `cols`/`rows`/`pid` and nothing else**, because the terminal channel was not
/// ported and a trait carrying a byte stream nothing read would have been an advertisement of a
/// capability this crate could not use. [`crate::pty`] is that channel, so the stream is here now,
/// and the shape is `cadre_adapter::PtyChannel`'s: a composition root bridges the two exactly as it
/// bridges [`AgentSession`].
///
/// [`Self::pause`], [`Self::resume`] and [`Self::resize`] answer `false` by default, which is how a
/// fake or a replay channel says "this terminal does not do that" — asking is how a caller discovers
/// it, rather than being refused a layer above. `on_data` and `write` have **no** default, and that
/// is deliberate: a channel that silently delivered no bytes and swallowed every keystroke would
/// present as a working terminal to `pty.attach` and `pty.input`, which is precisely the false-green
/// shape a default here would manufacture.
pub trait PtyChannel: Send + Sync {
    /// Current size. On a channel that resizes these **follow** the resize, so a consumer must read
    /// rather than cache them.
    fn cols(&self) -> Option<i64>;
    fn rows(&self) -> Option<i64>;
    /// The PTY child's process id, so a daemon can record which processes it owns (§2.2).
    fn pid(&self) -> i64;

    /// Subscribe to terminal output. Dropping the [`PtySubscription`] unsubscribes.
    ///
    /// The listener runs on whatever thread the channel reads on — for a real PTY that is a
    /// dedicated OS thread with no async runtime attached, which is why [`crate::pty::PtyBridge`]
    /// captures a runtime handle rather than assuming one is ambient.
    ///
    /// **Except the first time.** A real PTY holds what its child wrote before anybody subscribed
    /// and hands it to the first subscriber from inside this call, on the caller's thread (issue
    /// #735) — which is how `PtyBridge::new` gets a fast child's first output into its ring. So a
    /// caller must not hold, across this call, a lock its own listener takes.
    fn on_data(&self, listener: PtyDataListener) -> PtySubscription;

    /// Keystrokes for the terminal. Raw bytes: a client may send a partial UTF-8 sequence.
    fn write(&self, data: &[u8]);

    /// Whether [`Self::pause`] does anything.
    ///
    /// Asked *before* pausing rather than inferred from `pause`'s return value, because the daemon
    /// has to distinguish "paused" from "cannot pause" **without** performing the pause: recording a
    /// pause that never happened leaves the pressure poll running forever, waiting to resume
    /// something that was never stopped.
    fn can_pause(&self) -> bool {
        false
    }

    /// Stop reading the PTY master, so the child blocks on its next write.
    ///
    /// The **only** honest answer to a slow consumer on a byte stream: there is no `seq` to
    /// re-request, so a daemon that cannot keep up must choose between buffering without bound and
    /// dropping bytes it can never replace. Pausing pushes the choice back to the program producing
    /// the output. Nothing is lost and nothing is buffered.
    fn pause(&self) -> bool {
        false
    }

    fn resume(&self) -> bool {
        false
    }

    /// Change the terminal's size, which the child learns as `SIGWINCH`. `false` means this terminal
    /// does not resize, which a caller must treat as a fact rather than an error.
    fn resize(&self, _cols: i64, _rows: i64) -> bool {
        false
    }
}

#[async_trait::async_trait]
pub trait AgentAdapter: Send + Sync {
    fn id(&self) -> &str;
    fn vendor(&self) -> Vendor;
    fn capabilities(&self) -> AdapterCapabilities;

    /// See [`AdapterAvailability`]. `None` is "nothing to probe", not "unavailable".
    fn probe(&self) -> Option<AdapterAvailability> {
        None
    }

    /// The models this adapter's vendor can be started with on this machine, as far as any past
    /// session of it has learned.
    ///
    /// **Never a probe.** This is read once per `daemon.info` and once per relay reconnect, so an
    /// implementation that starts a process here puts it on both of those paths. The driver crate
    /// fills it from replies it already receives — claude's `initialize`, codex's `model/list` — and
    /// this method is a memo read.
    ///
    /// Empty means "nothing learned yet", which the wire spells as *absent* rather than as an
    /// advertisement of nothing (`cadre_protocol::generated::MachineModelsField`). An adapter with no
    /// list to offer — a fake, a transcript tailer, or the ACP driver, whose SDK discards the
    /// `availableModels` the agent sends — keeps the default, and that is a correct answer rather
    /// than a missing one.
    ///
    /// **This is data, not a capability gate**, which is why it does not contradict this module's
    /// rule that presence of a method *is* the advertisement. That rule protects against a boolean
    /// claiming a method will work when it will not — silent, and structural. A stale model id fails
    /// loudly, at the vendor, on the first turn, exactly as an id a user typed by hand does;
    /// `cadre_adapter::models` carries the measurement.
    fn models(&self) -> Vec<cadre_protocol::generated::MachineModel> {
        Vec::new()
    }

    /// What became of this adapter's **last** model harvest, or `None` when none was attempted.
    ///
    /// [`Self::models`] alone could not tell "has not run" from "ran and failed": both are an empty
    /// list, and a client reading one as the other tells the user to start a session that will fail
    /// exactly as the last one did. This is the field that separates them, and it does so **without
    /// putting anything on a critical path** — the harvest stays lazy and stays non-fatal; it merely
    /// stops being silent.
    ///
    /// `None` is the honest default for an adapter that harvests nothing. An adapter that *cannot*
    /// harvest says so with `ModelHarvestOutcome::Unsupported` rather than by staying quiet — that
    /// is a property of the build, and a reader who cannot tell it from "not yet" waits forever.
    fn harvest(&self) -> Option<cadre_protocol::generated::MachineModelHarvest> {
        None
    }

    /// Whether a session this adapter starts can change model in place — what every one of its
    /// sessions will answer for [`AgentSession::can_set_model`].
    ///
    /// Asked of the *adapter* for the one caller that has no session: `commands.list`, which
    /// prices `/model` for a draft. It is the same registration-time boolean `cadred::adapters`
    /// fixes per driver, so the draft's menu and the session's menu cannot disagree about it.
    ///
    /// This does bend the module's rule that presence of a method *is* the advertisement — but
    /// no further than the session-level answer already does: the boolean is the registration's,
    /// and this only lets it be read before a session exists. Defaults to the safe answer, which
    /// costs a refusal rather than a switch that reports success and changes nothing.
    fn can_set_model(&self) -> bool {
        false
    }

    /// Harvest this vendor's model list again, **starting a process if that is what it takes**.
    ///
    /// The daemon's half of `cadre_adapter::types::AgentAdapter::refresh_models`, which carries the
    /// reasoning: the catalog keys on the vendor executable's size and mtime, so a `claude` that
    /// upgrades itself in place *correctly* drops its own entry, and nothing refills it until the
    /// next session runs. Opening machine settings after an upgrade is exactly when a reader looks
    /// and exactly when nothing has.
    ///
    /// The only method on this trait allowed to start a process for information. [`Self::models`]
    /// and [`Self::harvest`] are memo reads because they answer on every roster read; this one runs
    /// only when a person asked.
    ///
    /// Defaulted to `Unsupported` for the reason [`Self::harvest`] defaults to `None`: an adapter
    /// that harvests nothing cannot be asked to do it again, and saying so beats reporting a success
    /// that changed nothing.
    async fn refresh_models(&self) -> cadre_protocol::generated::ModelHarvestOutcome {
        cadre_protocol::generated::ModelHarvestOutcome::Unsupported
    }

    /// **Which program this adapter would launch**, resolved — or the reason it cannot be found.
    ///
    /// The daemon's half of `cadre_adapter::types::AgentAdapter::executable`, which carries the
    /// reasoning. `None` for an adapter that launches nothing, which is the same "unknown, not
    /// unavailable" [`Self::probe`] returns `None` for.
    ///
    /// **A path resolution and never a process**, the rule [`Self::models`] keeps: the version
    /// beside it on the Providers page costs a `--version` call, and that belongs to the one caller
    /// that chose to pay for it (`cadred::providers::probe_executables`).
    fn executable(&self) -> Option<Result<String, String>> {
        None
    }

    async fn start(&self, opts: SpawnOptions) -> Result<StartedAgent, AgentError>;
}
