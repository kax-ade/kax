//! `types.ts` — the vocabulary every adapter in this crate speaks.
//!
//! The TypeScript expresses capabilities by the *presence of a method*: an adapter that can change
//! model in place has `setModel`, one whose session runs under a terminal has `pty`, one that can
//! persist an approval rule has `sessionScopedApprovals`. That is load-bearing rather than
//! stylistic — `types.ts` says so twice — because a separate advertisement is a thing that can
//! disagree with the running process.
//!
//! Rust has no optional methods on a trait, so the same property is expressed as a method that
//! returns `Option`/`bool` **with a default of "no"**. The guarantee is the same one and it is
//! stronger in one place: a default of `None` means a new adapter cannot accidentally *claim* a
//! capability, only forget to offer one — which is the safe direction, and the direction the
//! TypeScript's optional-property model also errs in.

use cadre_protocol::lifecycle::{InterruptOutcome, SteerOutcome};
use std::sync::Arc;

use async_trait::async_trait;
use cadre_protocol::generated::{EventKind, McpServerConfig, SessionMode, SlashCommand, Vendor};
use serde_json::Value;

use crate::availability::AdapterAvailability;
use crate::queue::Events;

/// One entry of a session's normalized log.
///
/// `data` stays a `Value` rather than an enum over the eleven `EventKind`s, and that is the same
/// decision `NormalizedEvent.data: unknown` makes on the TypeScript side. The payload schemas live
/// in the protocol artifact and are validated *there*; a second hand-written enum here would be a
/// third reading of the same shapes — exactly the drift `cadre-protocol`'s header refuses.
#[derive(Clone, Debug, PartialEq)]
pub struct NormalizedEvent {
    pub kind: EventKind,
    pub data: Value,
    /// When the **vendor** says this happened, for a source that records it — an RFC 3339 instant
    /// in UTC, canonicalized by [`crate::mirror::transcript::vendor_timestamp`].
    ///
    /// `None` is the ordinary answer and it means *"ask the clock"*: a live adapter observes an
    /// event as it arrives, so the moment the daemon emits it **is** the moment it happened, and
    /// inventing a second reading of that would only be a worse copy of `SessionEventMsg.ts`.
    ///
    /// It is `Some` for exactly one class of source: a transcript being replayed. A three-week-old
    /// conversation read off disk today produces events whose arrival time says today, which is
    /// false about every message in it and leaves #447's time separators with no day change and no
    /// hour-long gap to find — the whole of issue #455. The vendor wrote the true instant into the
    /// file and this is how it reaches the wire.
    ///
    /// **Never a second stored copy.** Nothing persists this: the vendor's file is the record (the
    /// `artifact` row already names where it lives), and this field only carries the stamp from the
    /// line being normalized to the `ts` the daemon stamps on the event it emits.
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

/// What an adapter can do, as opposed to what a *session* of it can do (see [`AgentSession`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AdapterCapabilities {
    pub interactive_approvals: bool,
    /// How this adapter executes a conversation (design §3). `None` means `sdk`.
    ///
    /// The daemon reads this to decide whether a requested mode is a legal rebind destination.
    /// Without it a `mode: "pty"` rebind would restart the `sdk` adapter and record `pty` — a
    /// durable binding row that disagrees with the process actually running.
    pub mode: Option<SessionMode>,
}

/// A spawn request, vendor-neutral.
#[derive(Clone, Debug, Default)]
pub struct SpawnOptions {
    pub cwd: String,
    /// The untyped passthrough. Adapters read the keys they model and ignore the rest — they do
    /// **not** filter it, see [`crate::pty::claude_pty_argv`].
    pub args: serde_json::Map<String, Value>,
    /// The binding's model (design §2). Typed separately from `args` so the daemon can reason
    /// about it: the rebind tier depends on whether the model changed.
    pub model: Option<String>,
    /// Extra environment for the agent process, merged **over** the daemon's own — never
    /// replacing it. Handing a child a bare `{ANTHROPIC_BASE_URL}` strips `PATH` and its
    /// credentials.
    pub env: std::collections::BTreeMap<String, String>,
    /// A daemon-owned native account home is in `env`. Remove inherited provider auth/endpoint
    /// selectors before launching, and force Codex's credential store to that home's file.
    /// This is internal launch policy, never a passthrough argument from a binding.
    pub isolated_provider_account: bool,
    pub mcp_servers: std::collections::BTreeMap<String, McpServerConfig>,
    /// The **vendor's** permission mode for this session, and only ever one CADRE's own gate
    /// cannot produce — `plan`.
    ///
    /// Typed separately from `args` for `model`'s reason: the daemon reasons about it, because
    /// changing it is a rebind. Absent is the ordinary case and means *do not pass a mode flag*,
    /// which leaves the CLI in its own default and CADRE's gate the only thing answering
    /// permissions.
    ///
    /// **`ask` and `bypass` never arrive here.** They are the daemon's own gate policy; `bypass`
    /// reaches an adapter as [`Self::bypass_approvals`] instead, which a driver may act on.
    pub permission_mode: Option<String>,
    /// The session is in CADRE's no-approval mode: the daemon's gate will answer every permission
    /// request with allow (#1417).
    ///
    /// A driver whose vendor can skip asking **may** launch it that way, so no request is raised at
    /// all — Claude starts in `bypassPermissions`. One that cannot ignores this, and the daemon's
    /// gate answers each request as it always did. Questions (`AskUserQuestion`) are not
    /// permissions and still reach a person either way.
    pub bypass_approvals: bool,
    /// Terminal size for a `pty` binding (design §7.3). Ignored by every other mode. Typed for the
    /// same reason `model` is: the daemon reasons about it, since a size change is a rebind.
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    /// The name of the MCP server in [`Self::mcp_servers`] whose every tool call the **daemon has
    /// already gated** -- CADRE's own `cadre` server, which raises its approvals itself
    /// (`cadred::agent_tools`). A driver whose vendor would also ask for those calls may allow them
    /// without asking, so a person is asked once. `None` for every server a caller configured,
    /// including one a caller named `cadre`: only the daemon sets this, and only for the server it
    /// injected.
    pub daemon_tool_server: Option<String>,
    /// Plugin skills for the agent (`cadred::agent_skills`): a directory laid out as a Claude plugin
    /// -- `.claude-plugin/plugin.json` and `skills/<name>/SKILL.md` -- whose `skills/` is also a
    /// Codex skill root. Claude loads it as a local plugin, Codex as an extra skill root; a driver
    /// with no skill mechanism ignores it. Only the daemon sets it, and only to a directory it wrote.
    pub skills_dir: Option<std::path::PathBuf>,
    /// Which calls of an [`Self::mcp_servers`] server may run **without asking**, by server: the
    /// calls that only read ([`AutoAllow`]). A driver lets those through and asks for every other
    /// call of that server as the session's permission mode says; a server absent from this map is
    /// the vendor's own default. Only the daemon sets it, and only for a server it injected
    /// (`cadred::computer_use`).
    pub auto_allowed_tools: std::collections::BTreeMap<String, AutoAllow>,
    /// The session has the daemon's computer-use server, so a vendor's own computer use is
    /// switched off for it: one set of screen tools, all behind the same permission rules. Only the
    /// daemon sets it.
    pub replaces_vendor_computer_use: bool,
}

/// The calls of one MCP server that only read, so may run without asking.
///
/// A tool is not enough to decide that: a screenshot tool that also takes an output path writes a
/// file, and a permissions check that also takes `prompt` opens a system dialog. So a listed tool
/// runs unasked only when the call sets none of `unless_args` -- an argument counts as set when it
/// is present and neither `null` nor `false`. Arguments that are not a JSON object cannot be checked
/// at all, so they ask: this fails closed.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoAllow {
    pub tools: Vec<String>,
    pub unless_args: Vec<String>,
}

impl AutoAllow {
    /// Whether a call of `tool` with `input` may run without asking.
    #[must_use]
    pub fn allows(&self, tool: &str, input: &Value) -> bool {
        input.is_object()
            && self.tools.iter().any(|listed| listed == tool)
            && !self.unless_args.iter().any(|arg| {
                input
                    .get(arg)
                    .is_some_and(|value| !value.is_null() && value != &Value::Bool(false))
            })
    }
}

impl SpawnOptions {
    /// A `SpawnOptions` for `cwd` and nothing else — the shape most tests want.
    #[must_use]
    pub fn new(cwd: impl Into<String>) -> Self {
        Self {
            cwd: cwd.into(),
            ..Self::default()
        }
    }

    /// A string-valued `args` key, or `None` when it is absent, not a string, or empty.
    ///
    /// The emptiness check is `readArgs`'s, and it matters: `--session-id ""` is not a session id,
    /// and the CLI's refusal to start over one would be reported as a spawn failure with no cause.
    #[must_use]
    pub fn arg_str(&self, key: &str) -> Option<&str> {
        match self.args.get(key) {
            Some(Value::String(s)) if !s.is_empty() => Some(s.as_str()),
            _ => None,
        }
    }

    /// A strictly-`true` `args` flag. `readArgs` compares against `true` rather than coercing, so
    /// `"false"` and `0` are not accidentally truthy.
    #[must_use]
    pub fn arg_true(&self, key: &str) -> bool {
        self.args.get(key) == Some(&Value::Bool(true))
    }

    /// A finite numeric `args` key. `Number.isFinite` is the TypeScript guard; `as_f64` plus a
    /// finiteness check is the same one, and it is what keeps a JSON `1e400` (which parses to
    /// infinity) from becoming a poll interval.
    #[must_use]
    pub fn arg_num(&self, key: &str) -> Option<f64> {
        self.args
            .get(key)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
    }
}

/// A subscriber to a [`PtyChannel`]'s byte stream.
///
/// Boxed rather than generic because [`PtyChannel`] is used as `dyn`: the daemon holds one behind a
/// pointer and hands it to viewers, so a type parameter here would make the trait unusable.
pub type DataListener = Box<dyn Fn(&[u8]) + Send + Sync>;

/// Cancels a subscription. Dropping it unsubscribes, so a listener cannot outlive the scope that
/// registered it — the shape `PtyChannel.onData`'s returned closure has, with the "you must
/// remember to call it" removed.
pub struct Subscription {
    inner: Option<Box<dyn FnOnce() + Send>>,
}

impl std::fmt::Debug for Subscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Subscription")
            .field("live", &self.inner.is_some())
            .finish()
    }
}

impl Subscription {
    #[must_use]
    pub fn new(cancel: impl FnOnce() + Send + 'static) -> Self {
        Self {
            inner: Some(Box::new(cancel)),
        }
    }

    /// Unsubscribe now instead of at drop.
    pub fn cancel(mut self) {
        if let Some(cancel) = self.inner.take() {
            cancel();
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(cancel) = self.inner.take() {
            cancel();
        }
    }
}

/// The byte channel of a PTY-backed session (design §7.2).
///
/// Deliberately **not** part of the event log: invariant I4 says the normalized log has exactly one
/// writer per mode, and in `pty` mode that writer is the transcript tail. Terminal bytes are a
/// *display* channel, so they travel beside the log rather than inside it.
///
/// [`PtyChannel::resize`] and [`PtyChannel::pause`] answer `false` by default, which is how a fake
/// or a replay channel says "this terminal does not do that" — asking is how a caller discovers it,
/// rather than being refused a layer above.
pub trait PtyChannel: Send + Sync + std::fmt::Debug {
    /// The current size. On a channel that resizes these **follow** the resize, so a consumer must
    /// read them rather than cache them — otherwise every viewer letterboxes against a geometry the
    /// child no longer has.
    fn cols(&self) -> u16;
    fn rows(&self) -> u16;
    /// The PTY child's process id, so a daemon can record which processes it owns (§2.2).
    fn pid(&self) -> u32;
    /// Subscribe to terminal output. Dropping the [`Subscription`] unsubscribes.
    ///
    /// **The first subscriber may be called before this returns, on the caller's thread** (issue
    /// #735): a real PTY holds what its child wrote before anybody subscribed and hands it to the
    /// first `on_data` from inside the call. So a caller must not hold, across this call, a lock its
    /// own listener takes.
    fn on_data(&self, listener: DataListener) -> Subscription;
    /// Subscribe to terminal output **from now on**, without claiming what the terminal held for its
    /// first subscriber.
    ///
    /// For a listener that watches the byte stream rather than shows it — a byte counter, a probe.
    /// Taking the start-up output would hand it to something that discards it, which is the loss
    /// issue #735 fixed, moved one step along. Defaults to [`Self::on_data`] for a channel that holds
    /// nothing back.
    fn on_live_data(&self, listener: DataListener) -> Subscription {
        self.on_data(listener)
    }
    /// Keystrokes for the terminal. Raw bytes: a client may send a partial UTF-8 sequence.
    ///
    /// **`false` means these bytes were not all delivered, and issue #187 is why it is not `()`.** A
    /// write to a PTY master fails — `EIO` once the slave is closed, and every later write fails the
    /// same way — so "the write failed" is a *latching* condition, not a hiccup: it holds for the
    /// rest of the session's life while nothing else in the daemon changes. With no return value the
    /// only caller that has somewhere to put the answer ([`AgentSession::send`]) could not see it, so
    /// a `session.input` that was never typed was reported to the person who typed it as delivered.
    /// The `Ok(())`/`Err` split that fix added stops one step short of the write itself unless this
    /// says so.
    ///
    /// **It is emphatically not "nothing arrived".** A byte stream has no transaction: a write can
    /// accept a prefix and then fail, so a caller must treat `false` as *this write is not confirmed*
    /// and must not tell anybody the terminal is unchanged. Retrying is therefore not free — it can
    /// duplicate the prefix that did land — which is why the one caller that reports this
    /// ([`AgentSession::send`]) reports it to a human and retries nothing itself. (Raised by an
    /// independent review.)
    ///
    /// Not `#[must_use]`: a terminal view's keystrokes travel `pty.input`, which is fire-and-forget
    /// by design and has no reply to carry an answer, so requiring one there would spread `let _ =`
    /// rather than remove one.
    fn write(&self, data: &[u8]) -> bool;

    /// Stop reading the PTY master, so the child blocks on its next write.
    ///
    /// The **only** honest answer to a slow consumer on a byte stream: there is no `seq` to
    /// re-request, so a daemon that cannot keep up must choose between buffering without bound and
    /// dropping bytes it can never replace. Pausing pushes the choice back to the program producing
    /// the output, which is what happens to `cat` on a 300-baud line. Nothing is lost and nothing
    /// is buffered.
    ///
    /// Idempotent, and `false` means this channel cannot pause — a caller that finds it so bounds
    /// its own buffer instead.
    fn pause(&self) -> bool {
        false
    }
    fn resume(&self) -> bool {
        false
    }

    /// Change the terminal's size, which the child learns as `SIGWINCH`. `false` means this
    /// terminal does not resize, which a caller must treat as a fact rather than an error.
    fn resize(&self, _cols: u16, _rows: u16) -> bool {
        false
    }
}

/// Who made an approval decision, for an adapter that can put it somewhere the vendor sees.
///
/// Only `pty` mode uses it: a `PreToolUse` hook's `permissionDecisionReason` is shown in the TUI
/// **and** handed to the model verbatim, so a denial can name who refused it. The daemon is the
/// only honest source — it holds the connection identity, relay-stamped over a binding — and an
/// adapter must treat these strings as untrusted display text. See
/// [`crate::pty::describe_decider`] for what that costs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalDecider {
    pub user_id: String,
    pub name: String,
}

/// What an approval decision is scoped to. `Session` is a *promise to persist a rule*, which only
/// one adapter can keep — see [`AgentSession::session_scoped_approvals`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalScope {
    Once,
    Session,
}

/// Anything an adapter can refuse with.
///
/// One error type rather than one per module: every variant here reaches the same place — a
/// `session.spawn` reply or an `error` event — and the daemon's only branch on it is
/// [`AdapterError::ReadOnlySession`], which is the one a client can act on ("this conversation is
/// not CADRE's to write to").
#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    /// `ReadOnlySessionError`: a transcript mirror asked to send or to answer a permission.
    #[error(
        "this session is not CADRE's to write to: something outside it holds the conversation"
    )]
    ReadOnlySession,
    /// A spawn argument the adapter needs is missing or malformed.
    #[error("{0}")]
    BadRequest(String),
    /// The vendor program could not be located or launched. Carries the resolver's own message,
    /// which already names the problem *and* the fix.
    #[error("{0}")]
    Unavailable(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// Everything a vendor driver reports that is not one of the above.
    #[error("{0}")]
    Other(String),
}

/// A running conversation.
#[async_trait]
pub trait AgentSession: Send + Sync + std::fmt::Debug {
    /// A turn from a client, typed or sent into the agent on the user's behalf.
    async fn send(&self, text: &str) -> Result<(), AdapterError>;

    /// An internal vision turn with exact inline PNG bytes. Unsupported drivers must refuse;
    /// converting a capture to a text path or caption would misrepresent what the model saw.
    /// The caller retains custody of the images and must bound and authorize the paid turn.
    async fn send_pngs(&self, text: &str, images: &[&[u8]]) -> Result<(), AdapterError> {
        let _ = (text, images);
        Err(AdapterError::BadRequest(
            "this adapter cannot submit inline PNG image inputs".into(),
        ))
    }

    /// Answer a pending `permission_request`.
    async fn respond_permission(
        &self,
        request_id: &str,
        allow: bool,
        scope: ApprovalScope,
        by: Option<&ApprovalDecider>,
    ) -> Result<(), AdapterError>;

    /// Answer — or deliberately skip — a pending `agent_question`.
    ///
    /// **Defaults to a refusal, and the default is the capability advertisement.** This module's
    /// standing rule is that a capability is expressed by the presence of the thing that performs
    /// it, "because a separate advertisement is a thing that can disagree with the running
    /// process". Codex has no question method in its app-server protocol at all, so its session
    /// inherits this `Err` and the daemon turns it into a *reported* refusal — never a silent
    /// nothing, and never a fabricated answer.
    ///
    /// A driver that overrides this must treat `skipped` as its vendor's "the human declined to
    /// answer, proceed on your own judgement", **not** as an empty answer: an empty answer tells
    /// the model a person chose nothing, which is a different and false claim.
    async fn answer_question(
        &self,
        request_id: &str,
        answer: &crate::contract::QuestionAnswer<'_>,
    ) -> Result<(), AdapterError> {
        let _ = (request_id, answer);
        Err(AdapterError::Other(
            "this agent has no way to be asked a question, so an answer has nowhere to go".into(),
        ))
    }

    /// Explicit context operations default to a refusal on unsupported adapters.
    fn can_compact(&self) -> bool {
        false
    }
    fn can_read_quota(&self) -> bool {
        false
    }
    async fn compact(&self) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this agent cannot compact context".into(),
        ))
    }
    /// Check the caller's current authority at the adapter's dispatch boundary.
    async fn compact_authorized(
        &self,
        authorized: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<(), AdapterError> {
        if !authorized() {
            return Err(AdapterError::Other(
                "context operation is no longer authorized".into(),
            ));
        }
        self.compact().await
    }
    async fn read_quota(&self) -> Result<cadre_protocol::generated::ProviderQuota, AdapterError> {
        Err(AdapterError::Other(
            "this agent cannot report provider quota".into(),
        ))
    }

    /// Ask the vendor for this session's MCP roster again, republishing it as an `mcp_status`.
    ///
    /// **Defaults to a refusal, and the default is the capability advertisement** — the same shape
    /// [`AgentSession::answer_question`] uses, and for the same reason: a separate boolean is a
    /// thing that can disagree with the running process. Claude reports its roster once, on the
    /// `init` frame, and its control surface has no subtype that would ask for another, so its
    /// session inherits this `Err` and the daemon turns it into a *reported* refusal — never a
    /// silent nothing, and never a re-emission of the roster it already had, which would read as a
    /// fresh answer to a question nobody asked the vendor.
    ///
    /// **A re-query, not a reconnect.** An implementation reports where the servers stand; a
    /// server that failed to start is still failed afterwards. Relaunching one is a restart of the
    /// agent (`RebindTarget::restart`), which is priced at T1 and is not this method's business.
    ///
    /// The refreshed roster leaves by the same door every roster leaves by — an `mcp_status` event
    /// on the session's stream — rather than as a return value, so a driver that learns of a
    /// change on its own and one that was asked produce identical output.
    async fn refresh_mcp(&self) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this agent reports its MCP servers once and cannot be asked again; restart it to \
             reconnect them"
                .into(),
        ))
    }

    /// Is this session able to honour `capability`? See [`crate::contract`] for the split this
    /// belongs to.
    ///
    /// **A default method on this trait rather than a blanket impl of a separate extension
    /// trait, and the difference is not stylistic.** A blanket
    /// `impl<T: AgentSession> AgentOperations for T` would occupy the impl for *every* session,
    /// and Rust's coherence rules would then forbid an individual adapter from writing its own
    /// — so the one thing this method exists to make possible, an ACP adapter answering
    /// `SessionScopedApprovals` per request, would have been impossible by construction. (Found
    /// by an independent review of the first version, which had exactly that shape.)
    ///
    /// The default answers per session, from the capabilities the trait already exposes.
    fn supports(&self, capability: crate::contract::SessionCapability<'_>) -> bool {
        match capability {
            // The `request_id` is deliberately unused *here*: a per-request answer needs the
            // pending-request state a driver keeps, which is why this is overridable.
            crate::contract::SessionCapability::SessionScopedApprovals { .. } => {
                self.session_scoped_approvals()
            }
            // Presence *is* the advertisement (see this module's header), so this reads the
            // channel rather than a boolean that could disagree with the running process.
            crate::contract::SessionCapability::Terminal => self.pty().is_some(),
        }
    }

    /// Perform an [`crate::contract::AgentOperation`], refusing first if the session cannot
    /// honour it.
    ///
    /// **Not the only route to these verbs, and it does not try to be.** The five methods above
    /// stay public and the daemon calls them directly, gating `scope: session` one round trip
    /// earlier (`crates/cadre-daemon/src/ops.rs`) so a client learns of a refusal without
    /// waiting for the agent. What this adds is a single place where an operation can be held,
    /// logged and refused as *data* — which is what a driver that receives operations over a
    /// connection, rather than as five separate calls, needs to build on.
    async fn apply(
        &self,
        operation: crate::contract::AgentOperation<'_>,
    ) -> Result<(), AdapterError> {
        let spec = operation.spec();
        if let Some(capability) = spec.capability {
            if !self.supports(capability) {
                return Err(crate::contract::unsupported(spec.name, capability));
            }
        }
        match operation {
            crate::contract::AgentOperation::Send { text } => self.send(text).await,
            crate::contract::AgentOperation::RespondPermission {
                request_id,
                allow,
                scope,
                by,
            } => self.respond_permission(request_id, allow, scope, by).await,
            crate::contract::AgentOperation::AnswerQuestion { request_id, answer } => {
                self.answer_question(request_id, answer).await
            }
            crate::contract::AgentOperation::Interrupt => self.interrupt().await.map(|_| ()),
            crate::contract::AgentOperation::SetModel { model } => self.set_model(model).await,
            crate::contract::AgentOperation::Stop => self.stop().await,
        }
    }

    /// End the session.
    async fn stop(&self) -> Result<(), AdapterError>;

    /// Wait for an observed operating-system child exit. A kill request or event EOF is not
    /// evidence. Drivers without a reaper fail closed.
    async fn wait_for_exit(&self) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "the adapter cannot confirm native process exit".into(),
        ))
    }

    /// Whether `scope: session` means anything to this agent — i.e. whether "allow, and stop
    /// asking" really persists a rule.
    ///
    /// **`false` means no, and the daemon refuses the request rather than downgrading it.** Only
    /// [`crate::codex_app_server`] can do this, through the vendor's own `acceptForSession`. The
    /// Claude SDK's `can_use_tool` has no equivalent and neither does the `PreToolUse` hook the
    /// `pty` adapter gates on: its measured output schema is `permissionDecision`,
    /// `permissionDecisionReason`, `updatedInput`, `additionalContext`, and nothing that persists
    /// anything.
    ///
    /// The alternative to refusing was a daemon-side memo, and it is worse than it sounds. The
    /// vendor's own "don't ask again" is a *rule* — a tool plus a command prefix or a path pattern
    /// — and none of that is reconstructable from a hook payload. A memo keyed on the tool name
    /// would turn one approved `Bash(npm test)` into a standing allow for `Bash(rm -rf /)`; keyed
    /// on the exact input it would match almost nothing and honour the scope in name only.
    fn session_scoped_approvals(&self) -> bool {
        false
    }

    /// Change the model without restarting the process — the T0 tier of a rebind (design §4.1).
    ///
    /// `Err(AdapterError::Other)` when this session cannot: the daemon's contract is that a T0
    /// which cannot happen becomes a *reported* T1, never a silent nothing. A default of "cannot"
    /// is why this is not a required method.
    async fn set_model(&self, _model: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot change model in place".into(),
        ))
    }

    /// Put the *vendor* in a permission mode, without restarting the process.
    ///
    /// **Only ever called for a mode CADRE's own gate cannot produce**, which today means `plan`
    /// and the `default` that leaves it. `ask` and `bypass` arrive through
    /// [`AgentSession::set_approvals_bypassed`] instead, so the driver — not the daemon — decides
    /// whether its vendor can skip asking. A permissive mode the CLI resolved *without* CADRE asking
    /// has an error event of its own (`crate::claude_host::session`'s `gate_disabled_report`).
    ///
    /// `Err` when this session cannot, for [`AgentSession::set_model`]'s reason and with a sharper
    /// edge: a picker left sitting on `plan` over a session that is not planning is a lie about
    /// what the agent is about to do. A default of "cannot" is why this is not a required method —
    /// the pty and mirror sessions genuinely cannot, and saying so is the honest answer.
    async fn set_permission_mode(&self, _mode: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot change the vendor's permission mode in place".into(),
        ))
    }

    /// CADRE's no-approval mode was switched on or off for this live session (#1417).
    ///
    /// The live twin of [`SpawnOptions::bypass_approvals`]. **The default does nothing and
    /// succeeds**, because the daemon's gate answers every request in no-approval mode whether or
    /// not the vendor still asks. A driver that put its vendor in a bypass of its own must take it
    /// out again on `false` and fail if it cannot: a session left bypassing after a person turned
    /// approvals back on is the one outcome this must never produce. On `true` a driver may fall
    /// back to asking (CADRE answers), so an `Err` there is not fatal to the switch.
    async fn set_approvals_bypassed(&self, _bypassed: bool) -> Result<(), AdapterError> {
        Ok(())
    }

    /// Set the reasoning effort for the next turn and the ones after it, without restarting.
    ///
    /// `effort` is the vendor's own word (`low`, `high`, `max`, …), passed through untouched, or
    /// `default` to hand the level back to the vendor. `Err` when this session cannot, for
    /// [`AgentSession::set_model`]'s reason: the daemon reports it rather than pretending the level
    /// changed.
    async fn set_effort(&self, _effort: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot change its reasoning effort".into(),
        ))
    }

    /// Stop the turn in progress without ending the session — §4.2's "explicitly interrupts".
    /// `stop()` already interrupts on its way out, so a T1 rebind never needs this; a T0 does.
    async fn interrupt(&self) -> Result<InterruptOutcome, AdapterError> {
        Err(AdapterError::Other(
            "this session cannot interrupt a running turn".into(),
        ))
    }

    /// Whether a message can be handed to a **running** turn as a steer (#1443), read at the
    /// agent's next tool-call gap without interrupting it. `false` by default, which keeps today's
    /// queue: a message sent mid-turn waits for the turn boundary.
    fn can_steer(&self) -> bool {
        false
    }

    /// Hand `text` to the running turn as a steer, under the daemon's `steer_id`.
    ///
    /// [`SteerOutcome::NoTurn`] by default, and whenever there is no turn to steer: the daemon then
    /// keeps the message queued for the turn boundary, so nothing is lost. A
    /// [`SteerOutcome::Pending`] steer is followed by a `status` with
    /// [`cadre_protocol::lifecycle::STEER_DELIVERED_PHASE`] when the agent reads it.
    async fn steer(&self, _steer_id: &str, _text: &str) -> Result<SteerOutcome, AdapterError> {
        Ok(SteerOutcome::NoTurn)
    }

    /// Withdraw a [`SteerOutcome::Pending`] steer the agent has not read yet. `Ok(true)` when it
    /// was withdrawn and will never reach the agent; `Ok(false)` when the agent already read it.
    async fn unsteer(&self, _steer_id: &str) -> Result<bool, AdapterError> {
        Ok(false)
    }

    /// Stop every subagent and workflow the session is running, background ones included.
    ///
    /// The half of the session-level Stop that [`AgentSession::interrupt`] no longer does on its
    /// own: a Claude session declares `perTaskStopAffordance`, so an interrupt spares its
    /// background agents, and the person pressing Stop still means *everything*. The daemon calls
    /// this before the interrupt on `session.interrupt` only — a queue flush or a model rebind
    /// interrupts without it, which is the point of the declaration.
    ///
    /// `Ok(n)` is how many it stopped, so a caller can tell whether a sweep found anything. `Err`
    /// means some may **still be running** — never merely that one had already ended.
    ///
    /// `Ok(0)` by default: a session with no subagents has nothing to stop, and that is success.
    async fn stop_all_subagents(&self) -> Result<usize, AdapterError> {
        Ok(0)
    }

    /// Stop one subagent by its id (Claude: the `agentId`, which is `task_started.task_id`).
    async fn stop_subagent(&self, _agent_id: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot stop one subagent on its own".into(),
        ))
    }

    /// Move a foreground subagent to the background, by the id of the tool call that spawned it.
    async fn background_subagent(&self, _tool_call_id: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot move a subagent to the background".into(),
        ))
    }

    /// Send a direct user message to one subagent by its id (e.g. a Codex child thread id).
    async fn send_subagent_input(&self, _agent_id: &str, _text: &str) -> Result<(), AdapterError> {
        Err(AdapterError::Other(
            "this session cannot send direct input to a subagent".into(),
        ))
    }

    /// The vendor's own session/thread id, when the adapter can surface one. The daemon claims
    /// these for discovery dedup.
    fn vendor_session_id(&self) -> Option<String> {
        None
    }

    /// The vendor's own slash commands, for the composer's `/` menu. Empty until learned.
    ///
    /// A **pull**, like [`AgentAdapter::models`], rather than an event: this is a fact about the
    /// running agent that a client asks after, not a thing that happens in a conversation. Pushing
    /// it through the event stream would put it in the transcript and the archive, where a
    /// renderer has nothing to do with it — the objection `cadre-acp`'s normalizer already records
    /// for the ACP notification this reads.
    ///
    /// Empty is the honest default and means "this session has nothing to add", which covers the
    /// vendor that offers no list, the handshake that has not landed, and the one that never will.
    /// The client still has CADRE's own commands, which are the ones whose behaviour CADRE can
    /// promise anyway.
    fn vendor_commands(&self) -> Vec<SlashCommand> {
        self.vendor_commands_snapshot().0
    }

    /// The list **and the revision it is**, read together.
    ///
    /// The pair a publisher needs: reading the two separately lets it record a revision that does
    /// not describe what it sent, and then either repeat a list or believe it has already sent one
    /// it has not.
    fn vendor_commands_snapshot(&self) -> (Vec<SlashCommand>, u64) {
        (Vec::new(), 0)
    }

    /// Bumped whenever [`Self::vendor_commands`] would answer differently. `0` means never learned.
    ///
    /// **The daemon polls this per agent event, so it must be cheap** — an atomic load, not a
    /// parse. That is the whole reason it exists as a separate method rather than the daemon
    /// diffing the list itself: a claude handshake carries eighty-odd commands with
    /// paragraph-length descriptions, and cloning that on every chunk of a streaming turn to
    /// discover that nothing changed would be absurd.
    fn vendor_commands_revision(&self) -> u64 {
        0
    }

    /// Consumed byte offset of a file-tailing session, so the daemon can evict an idle mirror's
    /// tailer and resume it later without re-emitting seen lines.
    fn tail_offset(&self) -> Option<u64> {
        None
    }

    /// The terminal channel, present exactly when this session runs under a PTY. Presence *is* the
    /// advertisement, so nothing can claim a channel the running process does not have.
    fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
        None
    }
}

/// A driver for one vendor in one mode.
#[async_trait]
pub trait AgentAdapter: Send + Sync + std::fmt::Debug {
    fn id(&self) -> &'static str;
    fn vendor(&self) -> Vendor;
    fn capabilities(&self) -> AdapterCapabilities;

    /// Start a session. The events stream is handed back beside it rather than fetched from it —
    /// the shape `Session::spawn` used in `crates/cadre-claude-sdk` (deleted in #1182) — so that
    /// ownership of the receiver is unambiguous (there is exactly one).
    async fn start(
        &self,
        opts: SpawnOptions,
    ) -> Result<(Box<dyn AgentSession>, Events), AdapterError>;

    /// Whether the program this adapter drives can be launched **here**, and why not when it
    /// cannot.
    ///
    /// Being registered says CADRE *supports* a vendor; this says the machine can *run* it. A
    /// registry built at boot has no idea whether `claude` is installed, and the daemon used to
    /// advertise the two as one fact — `vendors claude, codex` on a machine with neither.
    ///
    /// `None` means **unknown**, not unavailable: an adapter that spawns no vendor program (a
    /// fake, a transcript tailer) has nothing to probe, and a registry must not turn silence into
    /// a refusal to advertise.
    fn probe(&self) -> Option<AdapterAvailability> {
        None
    }

    /// **Which program this adapter would launch**, resolved — or the reason it cannot be found.
    ///
    /// [`Self::probe`]'s answer with the path instead of the boolean, and it shares that probe's
    /// memo, so asking costs one `stat` after the first call. `None` for an adapter that launches
    /// nothing (a fake, a transcript tailer), which is the same "unknown, not unavailable" that
    /// `probe` returns `None` for.
    ///
    /// It exists because the Providers page reports the executable and its version, and *which*
    /// `claude` is a question no reader can answer from their side: `CADRE_CLAUDE_PATH` outranks the
    /// search, a version manager may put a shim in front, and `claude` updates itself in place. The
    /// version is `crate::version`'s to answer; this is the path it is asked about.
    ///
    /// **No process is started here**, the same rule [`Self::models`] keeps: this is a path
    /// resolution, and the `--version` call belongs to a caller who chose to pay for it.
    fn executable(&self) -> Option<Result<String, String>> {
        None
    }

    /// Harvest this vendor's model list **now**, starting a process if that is what it takes.
    ///
    /// The one method here that is allowed to, and the exception is narrow enough to state as a
    /// rule: [`Self::models`] and [`Self::harvest_of`] are memo reads because they are answered on
    /// every roster read, while this runs only when a person asked — a Refresh button, or a machine
    /// settings page that opened onto a list the vendor's own upgrade had just invalidated.
    ///
    /// **It exists because the memo is correct and self-emptying, which leaves a hole.**
    /// `ModelCatalog` keys on `(vendor, executable, stamp)` and `claude` upgrades itself in place,
    /// so the entry is *dropped* the moment the binary changes — exactly as intended, since the old
    /// build's list may name models the new one has retired. What refills it is the next session's
    /// handshake, and until one runs the machine advertises only the built-in floor. Opening
    /// settings after an upgrade is precisely when a reader looks, and precisely when nothing has
    /// run yet.
    ///
    /// Returns the outcome it filed, so a caller can report a refusal rather than a silent no-op.
    /// The default is `Unsupported`: an adapter that harvests nothing cannot be asked to do it
    /// again, and saying so is more useful than reporting a success that changed nothing.
    async fn refresh_models(&self) -> cadre_protocol::generated::ModelHarvestOutcome {
        cadre_protocol::generated::ModelHarvestOutcome::Unsupported
    }

    /// The models this adapter's vendor can be started with **on this machine**, as far as any past
    /// session of it has learned.
    ///
    /// **A pure memo read: this must never start a process.** The list comes from
    /// [`crate::models`], which is filled by sessions — claude's from the `initialize` response it
    /// already answers, codex's from a `model/list` on a connection already open. So an empty answer
    /// means "no session of this vendor has run here yet", which the wire spells as *absent* rather
    /// than as an advertisement of nothing
    /// (`cadre_protocol::generated::MachineModelsField`).
    ///
    /// This is data and not a capability gate; see [`crate::models`] for why the rule in
    /// [`crate::contract`] against process-disagreeing advertisements does not bind here.
    fn models(&self) -> Vec<cadre_protocol::generated::MachineModel> {
        Vec::new()
    }

    /// What became of this adapter's **last** model harvest, or `None` when none has been attempted.
    ///
    /// The companion to [`Self::models`], and the reason it exists is that an empty list answered
    /// two different questions. Before this, "the harvest has not run" and "the harvest ran and
    /// failed" were the same observation, so a client could only ever say *"nothing harvested yet"*
    /// — true on a fresh daemon, and a lie on one whose vendor timed out an hour ago.
    ///
    /// The default is `None`, which is the honest answer for an adapter that harvests nothing: an
    /// attempt that never happens has no outcome. **An adapter that *cannot* harvest should
    /// override with [`cadre_protocol::generated::ModelHarvestOutcome::Unsupported`] instead**,
    /// because "this build cannot read this vendor's list" is a different fact from "nothing has
    /// tried yet" and only one of them is worth waiting for.
    ///
    /// A memo read, exactly like [`Self::models`], and on the same two paths — nothing here may
    /// start a process.
    fn harvest(&self) -> Option<cadre_protocol::generated::MachineModelHarvest> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arg_readers_reject_the_shapes_read_args_rejects() {
        let mut opts = SpawnOptions::new("/tmp");
        opts.args
            .insert("sessionId".into(), Value::String(String::new()));
        opts.args.insert("resume".into(), Value::from(7));
        opts.args
            .insert("forkSession".into(), Value::String("true".into()));
        opts.args.insert("pollMs".into(), Value::from(250));
        // An empty string is not a session id; a number is not a string; only a literal `true`
        // is a flag. All three would have been accepted by a coercing reader.
        assert_eq!(opts.arg_str("sessionId"), None);
        assert_eq!(opts.arg_str("resume"), None);
        assert!(!opts.arg_true("forkSession"));
        assert_eq!(opts.arg_num("pollMs"), Some(250.0));
    }

    #[test]
    fn dropping_a_subscription_cancels_it() {
        let flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = Arc::clone(&flag);
        drop(Subscription::new(move || {
            seen.store(true, std::sync::atomic::Ordering::SeqCst);
        }));
        assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    }
}
