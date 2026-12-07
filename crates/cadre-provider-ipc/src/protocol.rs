//! The methods, their parameters and results — protocol version [`PROTOCOL_VERSION`].
//!
//! # Shape
//!
//! The daemon (host) sends **requests**; the worker answers each with exactly one response, and
//! emits conversation output only as `session/event` **notifications**. The two never mix: a
//! response to `session/send` is an *acknowledgement that the turn was accepted*, never assistant
//! output, which is the distinction `cadre_adapter::AgentSession` draws and the spec's
//! "Driver execution" section keeps.
//!
//! | method                        | direction | params                     | result               |
//! |-------------------------------|-----------|----------------------------|----------------------|
//! | `initialize`                  | host → w  | [`InitializeParams`]       | [`InitializeResult`] |
//! | `session/start`               | host → w  | [`StartParams`]            | [`StartResult`]      |
//! | `session/resume`              | host → w  | [`ResumeParams`]           | [`ResumeResult`]     |
//! | `session/send`                | host → w  | [`SendParams`]             | [`SendAck`]          |
//! | `session/interrupt`           | host → w  | [`SessionParams`]          | [`InterruptResult`]  |
//! | `session/respondPermission`   | host → w  | [`RespondPermissionParams`]| `null`               |
//! | `session/answerQuestion`      | host → w  | [`AnswerQuestionParams`]   | `null`               |
//! | `session/setModel`            | host → w  | [`SetModelParams`]         | `null`               |
//! | `session/setPermissionMode`   | host → w  | [`SetPermissionModeParams`]| `null`               |
//! | `session/stop`                | host → w  | [`SessionParams`]          | `null`               |
//! | `session/event` (notification)| w → host  | [`EventParams`]            | —                    |
//!
//! One worker process serves one session. `sessionId` is still carried on every session message —
//! chosen by the host — so a later multiplexing worker is an additive change rather than a new
//! protocol version.
//!
//! # Versioning
//!
//! `initialize` carries the host's version and the worker answers with the version it will speak.
//! The host refuses any answer that is not its own version, and the SDK refuses an `initialize`
//! whose version it does not speak. Additive optional fields do not bump the version; anything a
//! peer of the previous version would misread does.
//!
//! # Capabilities
//!
//! Every optional operation is a [`Capability`]: supported, or unsupported **with a reason**. A
//! worker that omits one is read as unsupported ("the worker did not advertise …"), and the host
//! refuses a handshake that declares something unsupported without saying why. Start, send and stop
//! are not capabilities: a worker that cannot do those is not a provider.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The one version this build speaks.
pub const PROTOCOL_VERSION: u32 = 1;

/// Method names.
pub mod method {
    pub const INITIALIZE: &str = "initialize";
    pub const START: &str = "session/start";
    pub const RESUME: &str = "session/resume";
    pub const SEND: &str = "session/send";
    pub const SEND_PNGS: &str = "session/sendPngs";
    pub const INTERRUPT: &str = "session/interrupt";
    pub const RESPOND_PERMISSION: &str = "session/respondPermission";
    pub const ANSWER_QUESTION: &str = "session/answerQuestion";
    pub const SET_MODEL: &str = "session/setModel";
    pub const SET_PERMISSION_MODE: &str = "session/setPermissionMode";
    pub const SET_APPROVALS_BYPASSED: &str = "session/setApprovalsBypassed";
    pub const SET_EFFORT: &str = "session/setEffort";
    pub const STEER: &str = "session/steer";
    pub const UNSTEER: &str = "session/unsteer";
    pub const COMPACT: &str = "session/compact";
    pub const READ_QUOTA: &str = "session/readQuota";
    pub const REFRESH_MCP: &str = "session/refreshMcp";
    pub const STOP_SUBAGENT: &str = "session/stopSubagent";
    pub const STOP_ALL_SUBAGENTS: &str = "session/stopAllSubagents";
    pub const BACKGROUND_SUBAGENT: &str = "session/backgroundSubagent";
    pub const SEND_SUBAGENT_INPUT: &str = "session/sendSubagentInput";
    pub const STOP: &str = "session/stop";
    /// Out-of-session provider operations (callable after `initialize` without starting a session).
    pub const PROBE: &str = "provider/probe";
    pub const REFRESH_MODELS: &str = "provider/refreshModels";
    /// Worker → host notification: one entry of the session's ordered event stream.
    pub const EVENT: &str = "session/event";
    /// Worker → host notification: dynamic session metadata updates (native id, per-request scopes).
    pub const STATE: &str = "session/state";
    /// Worker → host notification: updated vendor slash commands for the `/` menu.
    pub const COMMANDS: &str = "session/commands";
    /// Worker → host notification: models harvested during a live session.
    pub const MODELS: &str = "session/models";
    /// Worker → host notification: observed OS exit of the vendor child process.
    pub const VENDOR_EXITED: &str = "session/vendorExited";
    /// Worker → host notification: the session's event stream finished cleanly.
    pub const ENDED: &str = "session/ended";
}

/// JSON-RPC error codes. The standard range, then this protocol's own.
pub mod code {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;
    /// `initialize` named a version this peer does not speak.
    pub const PROTOCOL_VERSION_UNSUPPORTED: i64 = -32001;
    /// A request other than `initialize` arrived first.
    pub const NOT_INITIALIZED: i64 = -32002;
    /// An optional operation the worker declared unsupported. `data` carries the reason.
    pub const CAPABILITY_UNSUPPORTED: i64 = -32003;
    /// A resume handle in a format this worker cannot read.
    pub const RESUME_FORMAT_UNSUPPORTED: i64 = -32004;
    /// The request is well-formed but the session cannot take it now (stopped, no session, …).
    pub const SESSION_STATE: i64 = -32005;
}

/// Name and version of one end.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    pub name: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub protocol_version: u32,
    pub host: Peer,
}

/// One optional operation: supported, or not and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Capability {
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Capability {
    #[must_use]
    pub fn supported() -> Self {
        Self {
            supported: true,
            reason: None,
        }
    }

    #[must_use]
    pub fn unsupported(reason: impl Into<String>) -> Self {
        Self {
            supported: false,
            reason: Some(reason.into()),
        }
    }

    /// The reason to give a caller, when unsupported.
    #[must_use]
    pub fn refusal(&self) -> Option<&str> {
        if self.supported {
            None
        } else {
            Some(
                self.reason
                    .as_deref()
                    .filter(|r| !r.trim().is_empty())
                    .unwrap_or("the worker gave no reason"),
            )
        }
    }
}

/// What an omitted capability reads as.
fn not_advertised() -> Capability {
    Capability::unsupported("the worker did not advertise this capability")
}

/// The optional operations, each with its answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCapabilities {
    #[serde(default = "not_advertised")]
    pub interrupt: Capability,
    #[serde(default = "not_advertised")]
    pub respond_permission: Capability,
    #[serde(default = "not_advertised")]
    pub answer_question: Capability,
    #[serde(default = "not_advertised")]
    pub set_model: Capability,
    #[serde(default = "not_advertised")]
    pub set_permission_mode: Capability,
    /// Whether `scope: "session"` on a permission answer means anything to this worker.
    #[serde(default)]
    pub session_scoped_approvals: bool,
    #[serde(default = "not_advertised")]
    pub send_pngs: Capability,
    #[serde(default = "not_advertised")]
    pub set_approvals_bypassed: Capability,
    #[serde(default = "not_advertised")]
    pub set_effort: Capability,
    #[serde(default = "not_advertised")]
    pub steer: Capability,
    #[serde(default = "not_advertised")]
    pub unsteer: Capability,
    #[serde(default = "not_advertised")]
    pub compact: Capability,
    #[serde(default = "not_advertised")]
    pub read_quota: Capability,
    #[serde(default = "not_advertised")]
    pub refresh_mcp: Capability,
    #[serde(default = "not_advertised")]
    pub stop_subagent: Capability,
    #[serde(default = "not_advertised")]
    pub stop_all_subagents: Capability,
    #[serde(default = "not_advertised")]
    pub background_subagent: Capability,
    #[serde(default = "not_advertised")]
    pub send_subagent_input: Capability,
    #[serde(default = "not_advertised")]
    pub wait_for_exit: Capability,
    /// Whether the adapter advertises interactive approvals at the adapter level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interactive_approvals: Option<bool>,
    /// Execution mode (`sdk`, `acp`, `pty`); absent defaults to `sdk`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_mode: Option<String>,
}

impl WorkerCapabilities {
    /// Everything unsupported, for the reason given. A starting point for a driver's own table.
    #[must_use]
    pub fn none(reason: &str) -> Self {
        Self {
            interrupt: Capability::unsupported(reason),
            respond_permission: Capability::unsupported(reason),
            answer_question: Capability::unsupported(reason),
            set_model: Capability::unsupported(reason),
            set_permission_mode: Capability::unsupported(reason),
            session_scoped_approvals: false,
            send_pngs: Capability::unsupported(reason),
            set_approvals_bypassed: Capability::unsupported(reason),
            set_effort: Capability::unsupported(reason),
            steer: Capability::unsupported(reason),
            unsteer: Capability::unsupported(reason),
            compact: Capability::unsupported(reason),
            read_quota: Capability::unsupported(reason),
            refresh_mcp: Capability::unsupported(reason),
            stop_subagent: Capability::unsupported(reason),
            stop_all_subagents: Capability::unsupported(reason),
            background_subagent: Capability::unsupported(reason),
            send_subagent_input: Capability::unsupported(reason),
            wait_for_exit: Capability::unsupported(reason),
            interactive_approvals: None,
            session_mode: None,
        }
    }

    /// `(wire name, capability)` for each optional operation.
    #[must_use]
    pub fn entries(&self) -> [(&'static str, &Capability); 18] {
        [
            ("interrupt", &self.interrupt),
            ("respondPermission", &self.respond_permission),
            ("answerQuestion", &self.answer_question),
            ("setModel", &self.set_model),
            ("setPermissionMode", &self.set_permission_mode),
            ("sendPngs", &self.send_pngs),
            ("setApprovalsBypassed", &self.set_approvals_bypassed),
            ("setEffort", &self.set_effort),
            ("steer", &self.steer),
            ("unsteer", &self.unsteer),
            ("compact", &self.compact),
            ("readQuota", &self.read_quota),
            ("refreshMcp", &self.refresh_mcp),
            ("stopSubagent", &self.stop_subagent),
            ("stopAllSubagents", &self.stop_all_subagents),
            ("backgroundSubagent", &self.background_subagent),
            ("sendSubagentInput", &self.send_subagent_input),
            ("waitForExit", &self.wait_for_exit),
        ]
    }

    /// The first capability declared unsupported without a reason, if any.
    #[must_use]
    pub fn unexplained_refusal(&self) -> Option<&'static str> {
        self.entries().into_iter().find_map(|(name, cap)| {
            let unexplained =
                !cap.supported && cap.reason.as_deref().is_none_or(|r| r.trim().is_empty());
            unexplained.then_some(name)
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: u32,
    pub worker: Peer,
    pub capabilities: WorkerCapabilities,
    /// The resume-handle formats this worker can read, newest first. Empty: cannot resume.
    #[serde(default)]
    pub resume_formats: Vec<String>,
}

/// Is `format` a legal resume-format name? Lower-case ASCII letters, digits, `.`, `_`, `-`, 1–64
/// characters — and in particular no `:`, which separates the format from the token in
/// [`ResumeHandle::encode`].
#[must_use]
pub fn is_valid_resume_format(format: &str) -> bool {
    (1..=64).contains(&format.len())
        && format.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

/// What a session can be resumed from: an opaque token, and the format that says how to read it.
///
/// The format is what makes a recovery *negotiated*: a driver resumes only a handle whose format it
/// lists in [`InitializeResult::resume_formats`], so a newer driver cannot silently misread an old
/// session's state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResumeHandle {
    pub format: String,
    pub token: String,
}

impl ResumeHandle {
    /// `format:token` — the single string the daemon records as the session's native id, so the
    /// format survives wherever that id is persisted.
    #[must_use]
    pub fn encode(&self) -> String {
        format!("{}:{}", self.format, self.token)
    }

    /// The inverse of [`Self::encode`].
    #[must_use]
    pub fn decode(value: &str) -> Option<Self> {
        let (format, token) = value.split_once(':')?;
        (is_valid_resume_format(format) && !token.is_empty()).then(|| Self {
            format: format.to_owned(),
            token: token.to_owned(),
        })
    }
}

/// Daemon-configured executable lookup rule for one `CADRE_*_PATH` variable.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method", content = "path", rename_all = "camelCase")]
pub enum ConfiguredExecutableParam {
    Search,
    EnvVar,
    Path(String),
}

/// Read-only tool calls of an injected MCP server that may run without asking.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoAllowRule {
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub unless_args: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartParams {
    pub session_id: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// The spawn's untyped passthrough, minus `resume` when sent via `session/resume`.
    #[serde(default)]
    pub args: Map<String, Value>,
    /// MCP server configuration, verbatim from the binding.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_servers: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub bypass_approvals: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub isolated_provider_account: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_tool_server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills_dir: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub auto_allowed_tools: BTreeMap<String, AutoAllowRule>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub replaces_vendor_computer_use: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cols: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<u16>,
    /// Per-session environment overrides (populated for trusted first-party providers so drivers
    /// can distinguish ambient daemon env from per-session overrides such as isolated account dirs,
    /// provider credentials, and sandbox `forward_env` allowlists).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Daemon-configured executable choices (`CADRE_*_PATH` → rule).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub configured_executables: BTreeMap<String, ConfiguredExecutableParam>,
    /// Resolved Node.js binary from the daemon's `NodeRuntimeStore`, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_executable: Option<String>,
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if requires `&bool`
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartResult {
    /// How to resume this session later. Absent: it cannot be resumed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_handle: Option<ResumeHandle>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeParams {
    #[serde(flatten)]
    pub start: StartParams,
    pub resume: ResumeHandle,
    /// The turn that was in flight when the previous worker died, when the host knows of one. The
    /// worker reports its fate in [`ResumeResult::in_flight_turn`]; the host **never** resends it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_flight_turn: Option<String>,
}

/// What became of a turn that was in flight when a worker died.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnFate {
    /// The vendor recorded the whole turn.
    Completed,
    /// The vendor accepted the message but the turn did not finish.
    Incomplete,
    /// The vendor has no record of the message.
    NotReceived,
    /// The worker cannot tell.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnReport {
    pub turn_id: String,
    pub fate: TurnFate,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_handle: Option<ResumeHandle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_flight_turn: Option<TurnReport>,
}

/// Parameters of a request that names only the session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionParams {
    pub session_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendParams {
    pub session_id: String,
    /// Host-assigned. The worker echoes it in the ack and may put it in its events' data.
    pub turn_id: String,
    pub text: String,
}

/// The acknowledgement that a turn was **accepted** — never its output.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendAck {
    pub turn_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InterruptOutcome {
    Confirmed,
    AlreadyIdle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterruptResult {
    pub outcome: InterruptOutcome,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalScope {
    Once,
    Session,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decider {
    pub user_id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondPermissionParams {
    pub session_id: String,
    pub request_id: String,
    pub allow: bool,
    pub scope: ApprovalScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<Decider>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerItem {
    pub question_id: String,
    pub option_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerQuestionParams {
    pub session_id: String,
    pub request_id: String,
    /// `false`: the person deliberately skipped — never an empty answer.
    pub answered: bool,
    pub answers: Vec<AnswerItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetModelParams {
    pub session_id: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPermissionModeParams {
    pub session_id: String,
    pub mode: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendPngsParams {
    pub session_id: String,
    pub turn_id: String,
    pub text: String,
    /// Base64-encoded PNG bytes.
    pub images: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetApprovalsBypassedParams {
    pub session_id: String,
    pub bypassed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetEffortParams {
    pub session_id: String,
    pub effort: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SteerOutcome {
    Delivered,
    Pending,
    NoTurn,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerParams {
    pub session_id: String,
    pub steer_id: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerResult {
    pub outcome: SteerOutcome,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsteerParams {
    pub session_id: String,
    pub steer_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnsteerResult {
    pub withdrawn: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopSubagentParams {
    pub session_id: String,
    pub agent_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopAllSubagentsResult {
    pub stopped: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSubagentParams {
    pub session_id: String,
    pub tool_call_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSubagentInputParams {
    pub session_id: String,
    pub agent_id: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeParams {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub configured_executables: BTreeMap<String, ConfiguredExecutableParam>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_executable: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshModelsResult {
    /// Serialized `cadre_protocol::generated::ModelHarvestOutcome`.
    pub outcome: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    /// Serialized `Vec<cadre_protocol::generated::MachineModel>`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<Value>,
    /// Serialized `Option<cadre_protocol::generated::MachineModelHarvest>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harvest: Option<Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStateParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_handle: Option<ResumeHandle>,
    /// When `Some`, the current set of pending permission `request_id`s supporting `scope: session`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_scoped_request_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCommandsParams {
    pub session_id: String,
    /// Serialized `Vec<cadre_protocol::generated::SlashCommand>`.
    #[serde(default)]
    pub commands: Vec<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelsParams {
    pub session_id: String,
    pub executable: String,
    /// Serialized `Vec<cadre_protocol::generated::MachineModel>`.
    #[serde(default)]
    pub models: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harvest: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionVendorExitedParams {
    pub session_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEndedParams {
    pub session_id: String,
}

/// One normalized event, as it travels. `kind` is a string so a host can drop a kind it has never
/// heard of instead of failing the frame; the SDK only ever writes `cadre_protocol` `EventKind`s.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireEvent {
    pub kind: String,
    #[serde(default)]
    pub data: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventParams {
    pub session_id: String,
    /// Position in this session's stream, from 0, contiguous. The host refuses a gap or a repeat.
    pub seq: u64,
    pub event: WireEvent,
}

/// The `status` phases that end a turn, as `cadre_protocol::lifecycle` reads them. A worker emits
/// `status { phase: "result" }` when a turn finishes.
pub const SETTLED_PHASES: &[&str] = &["result", "turn/completed"];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_omitted_capability_reads_as_unsupported_with_a_reason() {
        let caps: WorkerCapabilities =
            serde_json::from_value(serde_json::json!({ "interrupt": { "supported": true } }))
                .expect("decode");
        assert!(caps.interrupt.supported);
        assert_eq!(
            caps.set_model.refusal(),
            Some("the worker did not advertise this capability")
        );
        assert_eq!(caps.unexplained_refusal(), None);
        let unexplained: WorkerCapabilities =
            serde_json::from_value(serde_json::json!({ "setModel": { "supported": false } }))
                .expect("decode");
        assert_eq!(unexplained.unexplained_refusal(), Some("setModel"));
    }

    #[test]
    fn a_resume_handle_round_trips_through_its_one_string_form() {
        let handle = ResumeHandle {
            format: "echo-v1".into(),
            token: "abc:def".into(),
        };
        assert_eq!(ResumeHandle::decode(&handle.encode()), Some(handle));
        for bad in ["", "nocolon", ":x", "Echo:x", "echo:", "a b:x"] {
            assert_eq!(ResumeHandle::decode(bad), None, "{bad}");
        }
    }

    #[test]
    fn resume_params_flatten_the_start_fields() {
        let params = ResumeParams {
            start: StartParams {
                session_id: "s".into(),
                cwd: "/w".into(),
                ..StartParams::default()
            },
            resume: ResumeHandle {
                format: "f".into(),
                token: "t".into(),
            },
            in_flight_turn: Some("turn-1".into()),
        };
        let value = serde_json::to_value(&params).expect("encode");
        assert_eq!(value["sessionId"], "s");
        assert_eq!(value["resume"]["format"], "f");
        assert_eq!(value["inFlightTurn"], "turn-1");
        let back: ResumeParams = serde_json::from_value(value).expect("decode");
        assert_eq!(back, params);
    }
}
