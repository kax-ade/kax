//! The Claude Code stdio wire format, as one file.
//!
//! # What this file is now, and what it lost
//!
//! **The vocabulary, without the fences that used to guard it.** This module was
//! `crates/cadre-claude-sdk/src/wire.rs` until #1182 (2026-10-03) deleted that crate, when the
//! hand-written Rust control-protocol driver was replaced by a Node host driving the vendor's own
//! Agent SDK. The *vocabulary* moved here because surviving code reads it — `subagents`, the host
//! driver's `claude_host::session` (which parses each relayed message with [`Inbound::from_value`]
//! to feed the subagent tracker), and `version`'s `CLAUDE_RECORDED_AGAINST` — and the crate could
//! not be deleted while it did. The rest of the crate did not survive.
//!
//! **Three mechanisms used to make drift loud, and none of them came across.** Each lived in the
//! deleted crate's `tests/`; stated plainly here rather than left as a promise this file cannot
//! keep:
//!
//! 1. **`tests/contract.rs`** asserted that every `Recorded` entry in [`CONTRACT`] actually occurs
//!    in the fixture corpus, so a frame could not be *claimed* as verified without a recording.
//!    **Gone.** [`CONTRACT`] is now a claim with no check behind it, which is exactly the state
//!    that test existed to prevent.
//! 2. **Recorded fixtures** (`tests/fixtures/recorded/*.jsonl`) — real bytes from a real binary,
//!    replayed through the real parser. **Gone.**
//! 3. **`tests/live.rs`** — the only thing that could detect *vendor* drift, by re-running the real
//!    binary. **Gone.** Its replacement is `packages/claude-host/test/live.test.mjs`, which
//!    exercises the protocol through the SDK rather than by speaking it — so it can notice a
//!    session breaking, and cannot notice a control frame this module misreads, because no control
//!    frame reaches this module any more: the SDK consumes them, and what it relays is messages.
//!
//! So the honest account: what remains of `wire.rs` is the message vocabulary and the parse posture
//! below, both still read in production — and a contract table, capability list and argv/env
//! helpers whose verification apparatus, and whose only callers, were deleted with the crate.
//! **What still detects a vendor move** is the "Does the Agent SDK still match the claude it
//! drives?" step of `.github/workflows/vendor-drift.yml`, one layer up.
//!
//! # Parsing posture: permissive inbound, exact outbound
//!
//! Inbound *frames* are parsed with the minimum set of required fields plus
//! `#[serde(flatten)] extra`, so a new vendor field is carried through instead of rejected. The
//! rejected alternative was `deny_unknown_fields`, which turns every additive vendor change — the
//! most common kind, observed twice in the recordings as `caller` on `tool_use` and `stop_details`
//! on `message` — into a hard session failure. A parse that *does* fail becomes
//! [`Inbound::Unmodelled`] rather than an error: a frame we cannot read must not kill a session
//! whose other frames we can. **Nothing logs it any more** — the deleted Rust driver turned it into
//! a `WireDrift` event; the host driver treats it as "normalize the raw value and move on", so an
//! unreadable frame is survived silently. That is [`Inbound::Unmodelled`]'s own doc's point and this
//! line used to contradict it.
//!
//! The one exception, called out because "carried through" would otherwise overstate it:
//! [`ContentBlock`] keeps no `extra`, so a recognised block's unmodelled siblings are dropped. Its
//! own docs say which and why.
//!
//! What is *never* done is filling a missing required field with a default. A `tool_use` whose `id`
//! disappeared becomes [`ContentBlock::Unknown`], not `ToolUse { id: "" }` — an empty id would flow
//! into CADRE's approval routing and mismatch every prompt with total silence.
//!
//! Outbound frames are the opposite: they are exact structs with no escape hatch, because the
//! binary is the one validating them and a typo produces a hang, not a diagnostic.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The binary every [`Provenance::Recorded`] claim in this file was measured against.
///
/// Recorded on 2026-08-15, Windows 11 x64, from
/// `…/WinGet/Packages/Anthropic.ClaudeCode_…/claude.exe`. The recordings and the live test that
/// could re-take them were deleted with `cadre-claude-sdk` in #1182, so nothing re-measures this any
/// more: it dates the last measurement. A stale string here is worse than none, because it makes an
/// old measurement look current — do not bump it without a measurement behind the new value.
///
/// **`version::CLAUDE_RECORDED_AGAINST` re-exports this, but the host driver does not report it.**
/// [`crate::claude_host::adapter`] carries its own `claude 2.1.x`, which dates an *evaluation*
/// rather than a recording — see that constant. So a reader who takes this for the string a user
/// sees in `daemon.info` would be wrong, and the first version of this comment implied exactly that.
/// (Raised by an independent review.)
pub const RECORDED_AGAINST: &str = "claude 2.1.218 (Claude Code)";

/// **A vendor contract, expressed as English.** The CLI's wording for "this build does not know
/// that control subtype".
///
/// There is no error code behind it: a `control_response` with `subtype: "error"` carries
/// `{request_id, error: "<string>"}` and nothing machine-readable, so a substring match on this
/// prefix was the only way to tell "unavailable on this build" from "failed this time". Measured
/// against [`RECORDED_AGAINST`]; `.github/workflows/vendor-drift.yml` re-measured it weekly until
/// #1182 deleted the Rust test that did so, and its replacement cannot see the string (the SDK does
/// not surface it — that workflow's own comments record the loss).
///
/// **Nothing reads this constant today.** Both of its users — `ClaudeError::is_unsupported` on the
/// way in, and the Rust driver's pump on the way out — went with `crates/cadre-claude-sdk`.
pub const UNSUPPORTED_SUBTYPE_MARKER: &str = "Unsupported control request subtype";

/// The build [`CAPABILITIES`] was measured against — **not** the build the fixtures came from.
///
/// The two are separate constants because they are separate claims, and #255 is what happens when
/// one is used for both. [`RECORDED_AGAINST`] says "the five `.jsonl` fixtures (deleted in #1182)
/// came out of this binary"; bumping it without re-recording would have made five frozen 2.1.218
/// files look like a measurement of a build they never saw. This one says "the capability list
/// below is what this binary advertises", which could be re-measured without touching a fixture —
/// so it moved on its own schedule and carries its own date.
///
/// Measured 2026-08-18, Windows 11 x64, **credential-free**: `npm i @anthropic-ai/claude-code`
/// into a scratch directory, every `ANTHROPIC_*` / `CLAUDE_CODE_*` variable unset,
/// `CLAUDE_CONFIG_DIR` pointed at an empty directory, then one `--input-format stream-json` child
/// driven far enough to emit `system/init` and read `capabilities` off it. `system/init` arrives
/// when the turn *starts*, before the API answers, which is why an account-less machine can see it
/// at all — the same property `.github/workflows/vendor-drift.yml` runs on. The advertised array
/// is also readable straight out of the binary (`grep -a` finds the array literal the CLI builds
/// it from), which is how a name absent from the vendor's published `sdk.d.ts` gets confirmed.
pub const CAPABILITIES_MEASURED_AGAINST: &str = "claude 2.1.234 (Claude Code)";

/// Whether CADRE's behaviour depends on what a capability gates.
///
/// The distinction is the whole value of the record. #255's first instinct was to assert only the
/// capabilities CADRE *depends on*, which is a sound rule and, here, **vacuous**: that set is
/// currently empty, so such an assertion asserts nothing at all. Recording the reliance explicitly
/// is what makes that emptiness visible rather than something the next reader has to re-derive by
/// grepping for each name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reliance {
    /// Something in this crate or its callers reads, sends, or branches on what this capability
    /// gates. Losing it changes CADRE's behaviour, so a build without it is a problem to fix and
    /// not merely a fact to note.
    DependedOn,
    /// Advertised, understood, and deliberately unused. Recorded so that the next reader does not
    /// investigate it a second time, and so that a *removal* is still noticed — a capability we do
    /// not use today can still be the one a feature was going to be built on.
    KnownUnused,
}

/// One capability the CLI advertises in `system/init`.
#[derive(Debug, Clone, Copy)]
pub struct CapabilitySpec {
    /// The exact string in the `capabilities` array.
    pub name: &'static str,
    pub reliance: Reliance,
    /// The **oldest** build this was seen advertised on, as a bare `x.y.z`.
    ///
    /// Load-bearing rather than trivia: it is the only thing that lets a live check tell "the
    /// vendor removed it" from "you are running an older CLI". Without it, running the check
    /// against any build older than the newest measurement reports every later addition as a
    /// removal, and a check that cries wolf on a correct configuration gets switched off.
    pub observed_on: &'static str,
    /// What it gates, and what CADRE does about it.
    pub note: &'static str,
}

/// Every capability the CLI advertises, what it gates, and whether CADRE relies on it.
///
/// # Why this exists at all
///
/// `system/init` carries a `capabilities` array and **nothing pinned it**, so a vendor addition
/// went unnoticed until the weekly drift job printed a third name (#255). A frame-level record was
/// not enough: the frame `system/init` was recorded, its `capabilities` field was recorded, and the
/// *contents* of that field still drifted silently.
///
/// # The direction it guards, which is not symmetric
///
/// **Removals fail; additions are recorded and annotated.** An addition is almost always harmless
/// — the vendor's own `sdk.d.ts` documents `capabilities` as an open set whose unknown values are
/// to be ignored — and a test that reddens on every vendor release is a test somebody deletes. A
/// removal is the dangerous direction: it silently withdraws something a future feature was
/// planned on, and it is invisible to every offline test because a frozen fixture still has it.
///
/// So the deleted crate's `tests/contract.rs` pinned this list against the fixtures offline, and
/// its `tests/live.rs` failed only on a *missing* entry. **Both went in #1182, and nothing in Rust
/// checks this list now.** A live check in `packages/claude-host` cannot read this constant, so it
/// has to keep its own copy of the record, and the two can drift apart. The notes below are
/// measurements of the deleted Rust driver, kept as a record; where one names a type or a call
/// site, that is the deleted crate's.
pub const CAPABILITIES: &[CapabilitySpec] = &[
    CapabilitySpec {
        name: "interrupt_receipt_v1",
        reliance: Reliance::KnownUnused,
        observed_on: "2.1.218",
        note: "`control_request/interrupt` answers with `{\"still_queued\": [<command_uuid>, …]}` \
               instead of a bare acknowledgement. Parsed into `InterruptReceipt`, and **no caller \
               reads it**: `cadre-adapter`'s Claude driver does `let _ = session.interrupt()`. It \
               would also be structurally empty for CADRE, since only uuid-stamped commands can \
               be listed and CADRE stamps none. An older build answering with no body is handled \
               as an empty receipt rather than as a failure, so losing this is degradation and not \
               breakage.",
    },
    CapabilitySpec {
        name: "interrupt_cancel_queued_v1",
        reliance: Reliance::KnownUnused,
        observed_on: "2.1.233",
        note: "`control_request/interrupt` honours `cancel_queued: true`, cancelling \
               queued/pending-dispatch commands alongside the abort and listing them under \
               `cancelled`. The vendor's own doc string names the use case as a remote UI's Stop \
               button wanting one round-trip — which is exactly CADRE's Stop — but CADRE sends a \
               bare `{\"subtype\": \"interrupt\"}`, so nothing changes today. The genuinely new \
               name in the 2.1.233 drift report (#255), and the reason that report was real even \
               though the issue mis-named which capability was new.",
    },
    CapabilitySpec {
        name: "msg_lifecycle_v1",
        reliance: Reliance::KnownUnused,
        observed_on: "2.1.218",
        note: "Top-level `command_lifecycle` frames tracking one queued user message through \
               `queued → started → completed | cancelled`, keyed on the `uuid` the client put on \
               its own `user` frame and echoed back as `command_uuid`. **CADRE observes none of \
               it**: `UserInput` is `{message, parent_tool_use_id}` with no `uuid`, and measured, \
               uuid-less input produces zero lifecycle frames. One that did arrive is harmless — \
               `Inbound::from_value` has no arm for it, so it becomes `Message::Other` rather \
               than `Unmodelled` (no `WireDrift`) and the normalizer maps it to no events. \
               Unrelated to `cadre_protocol::lifecycle` (#239), which is a per-*session* state \
               machine where this is per-*message*. Not new — present since 2.1.218 and in all \
               five recorded fixtures, contrary to #255's original claim. The one use worth \
               having is a feature rather than a fix: with uuids stamped, `cancelled` would let a \
               viewer be told the line they typed was swept by somebody else's interrupt and \
               never ran, which is silent today.",
    },
];

/// How a frame in [`CONTRACT`] is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provenance {
    /// Observed on the wire of a real `claude` process, and present in the deleted crate's
    /// `tests/fixtures/recorded/`. Its `tests/contract.rs` failed if the fixture was missing; both
    /// went in #1182, so this tag is now a record of a past check rather than a live one.
    Recorded,
    /// Read out of the vendor's own TypeScript SDK (`sdk.d.ts` / `sdk.mjs`, v0.3.224) but never
    /// seen on the wire here. Believed correct because the SDK is a second implementation of the
    /// same protocol by the vendor — but not measured, and labelled so.
    Inferred,
}

/// Which way a frame travels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Written to the child's stdin.
    ToCli,
    /// Read from the child's stdout.
    FromCli,
}

/// One entry of the wire contract.
#[derive(Debug, Clone, Copy)]
pub struct FrameSpec {
    /// `type` (plus `subtype`, where the `type` alone does not identify the frame).
    pub name: &'static str,
    pub direction: Direction,
    pub provenance: Provenance,
    /// Why it matters, or what surprised us about it.
    pub note: &'static str,
}

/// Every frame the deleted Rust driver understood, with its provenance.
///
/// **A record, not a live contract.** Nothing reads this table and nothing checks it (see the
/// module docs); the `note`s that name `Session::…` or `ClaudeOptions::…` name the deleted
/// `crates/cadre-claude-sdk` types, readable in git history before #1182.
///
/// Ordered by direction then importance, not alphabetically — the reading order is the order you
/// would meet them in a session.
pub const CONTRACT: &[FrameSpec] = &[
    // ---------------------------------------------------------------- outbound
    FrameSpec {
        name: "control_request/initialize",
        direction: Direction::ToCli,
        provenance: Provenance::Recorded,
        note: "Handshake. Its response carries the model list, slash commands and account info. \
               Answered *before* `system/init` is emitted, so the handshake does not depend on \
               the session being ready.",
    },
    FrameSpec {
        name: "user",
        direction: Direction::ToCli,
        provenance: Provenance::Recorded,
        note: "A turn. `parent_tool_use_id: null` for a top-level message. Sent any number of \
               times over the life of the process — this is what `--input-format stream-json` \
               buys, and why the crate never assumes one-shot.",
    },
    FrameSpec {
        name: "control_request/interrupt",
        direction: Direction::ToCli,
        provenance: Provenance::Recorded,
        note: "Answered with `{\"still_queued\": []}` on this build (capability \
               `interrupt_receipt_v1`). Also fires a `control_cancel_request` for any permission \
               request still in flight. Sent bare: `cancel_queued` is deliberately not sent, even \
               though newer builds advertise `interrupt_cancel_queued_v1` for it — see \
               `CAPABILITIES`.",
    },
    FrameSpec {
        name: "control_request/set_model",
        direction: Direction::ToCli,
        provenance: Provenance::Recorded,
        note: "Succeeds for ANY string on this build, including a model that does not exist — see \
               `Session::set_model` for what that means for the caller.",
    },
    FrameSpec {
        name: "control_request/set_permission_mode",
        direction: Direction::ToCli,
        // `Inferred`, and the tag is the honest half of this entry: the subtype is the vendor SDK's
        // own `Query.setPermissionMode`, a second implementation of this protocol by the vendor, but
        // nothing here has watched a real `claude` answer it. Promote it the day a recording exists
        // — `no_inferred_claim_is_actually_recorded` will demand that anyway.
        provenance: Provenance::Inferred,
        note: "`{subtype, mode}`. CADRE sends it for one mode only, `plan`, because plan mode is \
               the agent's own behaviour rather than a permission our gate could imitate — see \
               `Session::set_permission_mode`, including why a permissive mode must never be sent \
               here. Expect the same rename hazard as the launch flag: `ClaudeOptions::\
               permission_mode` records `manual` coming back as `default` on `system/init`.",
    },
    FrameSpec {
        name: "control_response/success",
        direction: Direction::ToCli,
        provenance: Provenance::Recorded,
        note: "Our answer to `can_use_tool`. Correlated by `response.request_id`, which must echo \
               the CLI's control `request_id` — NOT the `tool_use_id`.",
    },
    FrameSpec {
        name: "control_response/error",
        direction: Direction::ToCli,
        provenance: Provenance::Inferred,
        note: "How the vendor's own SDK answers a control request it cannot serve \
               (`sdk.mjs`, `handleControlRequest`). We send it for unmodelled inbound control \
               subtypes so the CLI is never left waiting. Never exercised against a real binary \
               here, because no inbound request we cannot serve was ever produced.",
    },
    // ---------------------------------------------------------------- inbound
    FrameSpec {
        name: "control_response/success",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "`response` is absent on a bare acknowledgement (`set_model`) and present on \
               `initialize` and `interrupt`. Absent must not be read as failure.",
    },
    FrameSpec {
        name: "control_response/error",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "Measured text for an unknown subtype: `Unsupported control request subtype: <x>`. \
               This is the only signal that a control operation is unavailable on this build, and \
               it is what makes `set_model` reportable rather than silently dropped.",
    },
    FrameSpec {
        name: "control_request/can_use_tool",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "The approval interception point. Carries BOTH a control `request_id` (a fresh \
               UUID) and the model's `tool_use_id` (`toolu_…`); they are unrelated strings and \
               both are load-bearing — see `PermissionKey`.",
    },
    FrameSpec {
        name: "control_cancel_request",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "The CLI withdrawing a `can_use_tool` it no longer needs — measured when an \
               `interrupt` arrived while the request was pending. Without handling this, a \
               human-facing approval prompt outlives the request it belongs to and the answer \
               goes nowhere.",
    },
    FrameSpec {
        name: "system/init",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "Session id, cwd, tool list, `permissionMode` as the CLI actually resolved it, \
               `claude_code_version`, and a `capabilities` array — enumerated, dated and \
               explained in `CAPABILITIES` rather than named here, because a parenthesis in a \
               frame note is what drifted silently in #255. It is also the *only* place the array \
               appears: the `initialize` control response does not carry one, which is why a live \
               capability check has to ride on this frame.",
    },
    FrameSpec {
        name: "system/*",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note:
            "Open-ended. `thinking_tokens`, `task_started`, `task_notification`, `hook_started`, \
               `hook_response` all observed; the vendor's own type union lists ~30 more. Treated \
               as pass-through, never as an enum we could exhaust.",
    },
    FrameSpec {
        name: "assistant",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "One frame per content block group. `message.content` holds `text`, `thinking` and \
               `tool_use` blocks — the three CADRE's normalizer reads.",
    },
    FrameSpec {
        name: "user",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "Tool results come back as a *user* frame whose content holds `tool_result` blocks. \
               Also used for `isReplay: true` echoes of local commands (a `set_model` produced \
               `<local-command-stdout>Set model to …</local-command-stdout>`).",
    },
    FrameSpec {
        name: "result",
        direction: Direction::FromCli,
        provenance: Provenance::Recorded,
        note: "End of turn, not end of session. Observed subtypes: `success`, \
               `error_during_execution`. The process stays alive and accepts another `user` frame.",
    },
    FrameSpec {
        name: "keep_alive",
        direction: Direction::FromCli,
        provenance: Provenance::Inferred,
        note: "In the vendor's type union and skipped by its reader. Never observed here, \
               including across a deliberate 70 s idle inside a pending permission — so we know \
               it is not the mechanism holding that connection open.",
    },
    FrameSpec {
        name: "control_request/hook_callback|mcp_message|elicitation|request_user_dialog|\
                oauth_token_refresh|host_auth_token_refresh",
        direction: Direction::FromCli,
        provenance: Provenance::Inferred,
        note: "Other inbound control subtypes the vendor SDK serves. This crate serves none of \
               them (CADRE registers no SDK-side hooks, in-process MCP servers or dialogs) and \
               answers each with a `control_response/error`, which is what the vendor SDK does \
               when the corresponding callback is absent.",
    },
];

// ---------------------------------------------------------------------------------------------
// Outbound frames
// ---------------------------------------------------------------------------------------------

/// A frame written to the child's stdin.
///
/// Serialized with no `flatten` escape hatch on purpose: an outbound typo is not reported by the
/// CLI, it just never answers, so the type system is the only place the mistake can be caught.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Outbound {
    /// A user turn. See [`UserInput`].
    User(UserInput),
    /// A request *we* originate (`initialize`, `interrupt`, `set_model`, …).
    ControlRequest { request_id: String, request: Value },
    /// Our answer to a request the *CLI* originated (`can_use_tool`).
    ControlResponse { response: OutboundControlResponse },
}

/// The body of a `user` frame.
///
/// `parent_tool_use_id` is `Some` only for a message attributed to a subagent's tool call. CADRE
/// always sends `None`; the field is kept because the CLI distinguishes the two and a future
/// subagent feature would need it. Serialized as an explicit `null` rather than omitted, matching
/// both the vendor SDK and the frames the binary accepted here.
#[derive(Debug, Clone, Serialize)]
pub struct UserInput {
    pub message: ApiUserMessage,
    pub parent_tool_use_id: Option<String>,
}

/// The Anthropic-API-shaped message inside a `user` frame.
///
/// `content` is `Value` because the CLI accepts both a bare string and a content-block array, and
/// CADRE sends the string form. Typing it as an enum would buy nothing: nothing in this crate
/// inspects outbound content.
#[derive(Debug, Clone, Serialize)]
pub struct ApiUserMessage {
    pub role: &'static str,
    pub content: Value,
}

impl UserInput {
    /// The plain-text turn CADRE's `send()` produces.
    pub fn text(text: impl Into<String>) -> Self {
        Self {
            message: ApiUserMessage {
                role: "user",
                content: Value::String(text.into()),
            },
            parent_tool_use_id: None,
        }
    }
}

/// The `response` object of an outbound `control_response`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum OutboundControlResponse {
    Success {
        request_id: String,
        /// Omitted entirely when there is nothing to say. The CLI treats an absent `response` as
        /// a bare acknowledgement — verified in both directions.
        #[serde(skip_serializing_if = "Option::is_none")]
        response: Option<Value>,
    },
    Error {
        request_id: String,
        error: String,
    },
}

// ---------------------------------------------------------------------------------------------
// Inbound frames
// ---------------------------------------------------------------------------------------------

/// One parsed line of the child's stdout.
#[derive(Debug, Clone)]
pub enum Inbound {
    /// The CLI asking *us* something. Today the only subtype we serve is `can_use_tool`.
    ControlRequest(ControlRequest),
    /// The CLI answering a request we sent.
    ControlResponse(InboundControlResponse),
    /// The CLI withdrawing an in-flight [`Inbound::ControlRequest`].
    ControlCancel { request_id: String },
    /// A liveness tick. Carries nothing; dropped by the reader.
    KeepAlive,
    /// A conversation message (`system`, `assistant`, `user`, `result`, …).
    Message(Message),
    /// A line that is valid JSON but does not fit any shape above, or fits it badly enough that
    /// the typed parse failed.
    ///
    /// It is deliberately not an error: one unreadable frame must not end a session whose other
    /// frames are fine. In the deleted Rust driver this was the runtime drift alarm, turned into an
    /// `Event::WireDrift` the daemon logged. **Nothing raises that alarm now**: the host driver's
    /// `claude_host::session::normalize_with_subagents` treats a non-`Message` parse as "use
    /// `normalize_claude` on the raw value" and logs nothing.
    Unmodelled { reason: String, raw: Value },
}

/// A control request originated by the CLI.
#[derive(Debug, Clone, Deserialize)]
pub struct ControlRequest {
    /// The correlation key our response must echo. A fresh UUID minted per request by the CLI;
    /// unrelated to any tool id.
    pub request_id: String,
    pub request: ControlRequestBody,
}

/// The body of an inbound control request.
#[derive(Debug, Clone)]
pub enum ControlRequestBody {
    /// "May I run this tool?" — the frame CADRE's whole multi-human approval model hangs on.
    CanUseTool(Box<CanUseToolRequest>),
    /// Any other subtype. The reader answers these with an error response rather than dropping
    /// them, because a control request the CLI is waiting on and never gets an answer to is a
    /// hang, and a hang in the tool path looks exactly like a slow model.
    Other(Value),
}

impl<'de> Deserialize<'de> for ControlRequestBody {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Hand-rolled for the same reason [`ContentBlock`] is: the fallback variant has to keep its
        // payload. Serde's derive cannot express "internally tagged, with an untagged catch-all
        // that retains the object" across the versions this workspace pins, and getting it wrong
        // silently would mean a `hook_callback` request arriving as a parse error instead of
        // something we can answer.
        let raw = Value::deserialize(d)?;
        match raw.get("subtype").and_then(Value::as_str) {
            Some("can_use_tool") => serde_json::from_value::<CanUseToolRequest>(raw)
                .map(|r| ControlRequestBody::CanUseTool(Box::new(r)))
                .map_err(serde::de::Error::custom),
            _ => Ok(ControlRequestBody::Other(raw)),
        }
    }
}

/// A `can_use_tool` request.
///
/// Fields beyond the four required ones are all optional and all *display* metadata; they are
/// modelled because a human deciding an approval on another machine has nothing else to go on,
/// and dropping them into `extra` would mean the daemon had to re-parse JSON to render a prompt.
///
/// **Every string here is untrusted display text.** `decision_reason` is documented by the vendor
/// as possibly carrying ANSI escapes, and `input` is model-authored. Sanitize before rendering —
/// the same rule `packages/adapter/src/pty/session-approvals.ts` follows for hook payloads.
#[derive(Debug, Clone, Deserialize)]
pub struct CanUseToolRequest {
    pub tool_name: String,
    pub input: Value,
    /// The model's tool-call id (`toolu_…`). This is the id that also appears on the `tool_use`
    /// content block of the `assistant` frame, so it is the only id a UI can use to line an
    /// approval prompt up against the tool call it is about.
    pub tool_use_id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    /// Permission changes the CLI would consider equivalent to approving — e.g.
    /// `{"type":"setMode","mode":"acceptEdits","destination":"session"}`, observed on every
    /// recorded `Write` ask. CADRE does not apply these (see `AgentSession.sessionScopedApprovals`
    /// in `packages/adapter/src/types.ts` for why a scope it cannot honour must not be claimed),
    /// but it must not lose them either.
    #[serde(default)]
    pub permission_suggestions: Option<Value>,
    #[serde(default)]
    pub decision_reason: Option<String>,
    #[serde(default)]
    pub decision_reason_type: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    /// Set when the ask cannot be answered with a one-tap allow/deny because the tool's own card
    /// *is* the interaction surface. A remote approver must be told, not silently offered a
    /// button that means something else.
    #[serde(default)]
    pub requires_user_interaction: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The CLI's answer to a control request we sent.
#[derive(Debug, Clone, Deserialize)]
pub struct InboundControlResponse {
    pub response: ControlOutcome,
}

/// Success or failure of one control round-trip.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ControlOutcome {
    Success {
        request_id: String,
        /// Absent for a bare acknowledgement. Verified: `set_model` answers with no `response`
        /// key at all, `interrupt` answers with `{"still_queued":[]}`.
        #[serde(default)]
        response: Option<Value>,
    },
    Error {
        request_id: String,
        error: String,
    },
}

impl ControlOutcome {
    pub fn request_id(&self) -> &str {
        match self {
            ControlOutcome::Success { request_id, .. } => request_id,
            ControlOutcome::Error { request_id, .. } => request_id,
        }
    }
}

/// A conversation message.
///
/// Only the four `type`s CADRE's normalizer reads are given structure
/// (`packages/adapter/src/claude/normalize.ts`); everything else rides in [`Message::Other`] with
/// its JSON intact. The rejected alternative — an exhaustive enum over the vendor's ~35-variant
/// `SDKMessage` union — would need editing on every vendor release to keep compiling, for message
/// types nothing downstream reads.
#[derive(Debug, Clone)]
pub enum Message {
    System(SystemMessage),
    Assistant(AssistantMessage),
    User(UserMessage),
    Result(ResultMessage),
    Other { message_type: String, raw: Value },
}

#[derive(Debug, Clone, Deserialize)]
pub struct SystemMessage {
    pub subtype: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AssistantMessage {
    pub message: ApiMessage,
    #[serde(default)]
    pub parent_tool_use_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UserMessage {
    pub message: ApiMessage,
    #[serde(default)]
    pub parent_tool_use_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// `true` on an echo of something the *client* caused rather than the model — a `set_model`
    /// produces one. A caller that renders these as user input will show the human words they
    /// never typed.
    #[serde(default, rename = "isReplay")]
    pub is_replay: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResultMessage {
    pub subtype: String,
    #[serde(default)]
    pub is_error: bool,
    /// The final assistant text, when the CLI chose to summarise one. Absent on many results.
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The Anthropic-API message envelope carried by `assistant` and `user` frames.
///
/// `content` is a block array on every frame observed, but the API also permits a bare string,
/// and the CLI echoes back what it was given — a `user` frame we sent as a string comes back as a
/// string. Modelled as an enum so neither form is a parse failure.
#[derive(Debug, Clone, Deserialize)]
pub struct ApiMessage {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    pub content: MessageContent,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    Text(String),
    Blocks(Vec<ContentBlock>),
}

impl MessageContent {
    /// The blocks, or an empty slice for the bare-string form. Saves every caller a `match`.
    pub fn blocks(&self) -> &[ContentBlock] {
        match self {
            MessageContent::Blocks(b) => b,
            MessageContent::Text(_) => &[],
        }
    }
}

/// One content block.
///
/// `Unknown` exists because content-block types are added by the *model API*, not just the CLI —
/// `thinking` and `redacted_thinking` both arrived that way — and a new block type must not make
/// the surrounding message unreadable. It is also where a **recognised** block goes when one of its
/// required fields is missing or of the wrong type: see [`ContentBlock`]'s `Deserialize`.
///
/// **Known limitation, stated rather than implied:** unlike the message structs, a recognised block
/// does *not* keep its unmodelled siblings. `tool_use` carries a `caller` object on this build and
/// this type drops it. The fields CADRE's normalizer reads are `id`, `name`, `input`,
/// `tool_use_id`, `content`, `is_error` and `text`
/// (`packages/adapter/src/claude/normalize.ts`), and an `extra` map on every block would allocate
/// once per block on every token of assistant output for data nothing reads. So this is a lossy
/// view chosen for cost, and the way to recover a field is to add it here — not to go looking for
/// it on the event, where it is not.
#[derive(Debug, Clone)]
pub enum ContentBlock {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        content: Value,
        is_error: bool,
    },
    Unknown {
        block_type: String,
        raw: Value,
    },
}

impl<'de> Deserialize<'de> for ContentBlock {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Via `Value` rather than a derived tagged enum so that an unrecognised `type` degrades to
        // `Unknown` instead of failing the whole message. serde's `#[serde(other)]` cannot do this
        // — it only supports unit variants, which would throw the payload away.
        //
        // A recognised block whose required field is **missing or the wrong type** also becomes
        // `Unknown`, rather than being filled in with a default. That distinction is the whole
        // point: an earlier version used `.unwrap_or_default()`, so a renamed `id` on `tool_use`
        // produced a perfectly valid-looking `ToolUse { id: "" }`. CADRE would then have emitted a
        // `tool_call` with an empty id, the approval prompt would never line up with the tool call,
        // and nothing anywhere would have said a word. Silent corruption is the one failure mode a
        // drift-tracking crate cannot ship; `Unknown` at least reaches the caller as something it
        // did not understand.
        let raw = Value::deserialize(d)?;
        let block_type = raw
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let block = match block_type.as_str() {
            "text" => string_field(&raw, "text").map(|text| ContentBlock::Text { text }),
            "thinking" => {
                string_field(&raw, "thinking").map(|thinking| ContentBlock::Thinking { thinking })
            }
            "tool_use" => match (
                string_field(&raw, "id"),
                string_field(&raw, "name"),
                raw.get("input"),
            ) {
                (Some(id), Some(name), Some(input)) => Some(ContentBlock::ToolUse {
                    id,
                    name,
                    input: input.clone(),
                }),
                _ => None,
            },
            "tool_result" => string_field(&raw, "tool_use_id").map(|tool_use_id| {
                ContentBlock::ToolResult {
                    tool_use_id,
                    content: raw.get("content").cloned().unwrap_or(Value::Null),
                    // Optional on the wire and absent on many results; `false` is the vendor's own
                    // default, not a papered-over parse failure.
                    is_error: raw
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                }
            }),
            _ => None,
        };
        Ok(block.unwrap_or(ContentBlock::Unknown { block_type, raw }))
    }
}

/// `Some` only when the key is present **and** a string. `None` is "this block is not what its
/// `type` claims", which the caller turns into [`ContentBlock::Unknown`].
fn string_field(v: &Value, key: &str) -> Option<String> {
    Some(v.get(key)?.as_str()?.to_string())
}

impl Inbound {
    /// Route one already-parsed JSON line.
    ///
    /// Total: every input produces an `Inbound`, and unreadable input becomes
    /// [`Inbound::Unmodelled`] rather than an error. The reader loop has nowhere useful to put an
    /// error — dropping the session because one frame was odd is exactly the silent-drift failure
    /// this module exists to avoid.
    pub fn from_value(raw: Value) -> Self {
        let Some(message_type) = raw.get("type").and_then(Value::as_str) else {
            return Inbound::Unmodelled {
                reason: "frame has no string `type`".into(),
                raw,
            };
        };
        match message_type {
            "control_request" => match serde_json::from_value::<ControlRequest>(raw.clone()) {
                Ok(req) => Inbound::ControlRequest(req),
                Err(e) => unmodelled(raw, format!("control_request: {e}")),
            },
            "control_response" => {
                match serde_json::from_value::<InboundControlResponse>(raw.clone()) {
                    Ok(res) => Inbound::ControlResponse(res),
                    Err(e) => unmodelled(raw, format!("control_response: {e}")),
                }
            }
            "control_cancel_request" => match raw.get("request_id").and_then(Value::as_str) {
                Some(id) => Inbound::ControlCancel {
                    request_id: id.to_string(),
                },
                None => unmodelled(raw, "control_cancel_request without request_id".into()),
            },
            "keep_alive" => Inbound::KeepAlive,
            "system" => typed(raw, Message::System, "system"),
            "assistant" => typed(raw, Message::Assistant, "assistant"),
            "user" => typed(raw, Message::User, "user"),
            "result" => typed(raw, Message::Result, "result"),
            other => Inbound::Message(Message::Other {
                message_type: other.to_string(),
                raw,
            }),
        }
    }
}

fn typed<T: serde::de::DeserializeOwned>(
    raw: Value,
    wrap: fn(T) -> Message,
    label: &str,
) -> Inbound {
    match serde_json::from_value::<T>(raw.clone()) {
        Ok(v) => Inbound::Message(wrap(v)),
        Err(e) => unmodelled(raw, format!("{label}: {e}")),
    }
}

fn unmodelled(raw: Value, reason: String) -> Inbound {
    Inbound::Unmodelled { reason, raw }
}

/// The argv the deleted Rust driver handed the `claude` binary, minus the caller's extras.
///
/// **No caller since #1182**: the vendor's Agent SDK builds the argv now, inside
/// `packages/claude-host`. Kept as a function so the deleted contract test could assert its exact
/// contents without spawning anything. The list is the vendor SDK's own base argv
/// (`sdk.mjs`, `ProcessTransport.initialize`) in the vendor's own order.
///
/// **`--print` is deliberately absent**, even though `claude --help` says stream-json "only works
/// with --print". The vendor SDK does not pass it, and a real session recorded here without it
/// worked end to end. Passing what the help text says instead of what the SDK does would be
/// guessing against the only implementation that is kept in step with the binary.
///
/// `--verbose` is likewise not optional: it is in the SDK's base argv, and without it the CLI is
/// free to collapse the per-block `assistant` frames the normalizer reads.
pub fn base_args() -> Vec<String> {
    [
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect()
}

/// The environment the vendor SDK forces on the child, as (key, value-or-unset) pairs.
///
/// **No caller since #1182.** The deleted Rust driver applied these. The Node host keeps the one
/// that matters to CADRE itself — `CLAUDE_CODE_ENTRYPOINT=sdk-rs`, the value `mirror::spawn_source`
/// classifies as CADRE's own — as its own constant (`CADRE_ENTRYPOINT` and `childEnv` in
/// `packages/claude-host/src/session.mjs`), because the vendor SDK otherwise stamps `sdk-ts`. The
/// bullets describe what the deleted driver did:
///
/// - `CLAUDE_CODE_ENTRYPOINT` tells the binary who is driving it; the vendor sets `sdk-ts`. We set
///   `sdk-rs` so a vendor-side telemetry or bug report can tell the two apart — a value the vendor
///   does not know is strictly better than impersonating a client we are not. It is also how
///   discovery recognises CADRE's own transcripts (#977), so it is set **even when the daemon
///   inherited one** from the shell that started it; only an explicit per-spawn `env` beats it.
/// - `NODE_OPTIONS` is unset because the vendor unsets it: an inherited `--inspect` or
///   `--require` aimed at the *parent* would be applied to the child and can make it fail to
///   start.
/// - `DEBUG` is unset because the vendor unsets it; a truthy `DEBUG` in the caller's environment
///   turns on chatter that is not part of this protocol.
pub fn child_env_overrides() -> BTreeMap<&'static str, Option<&'static str>> {
    BTreeMap::from([
        ("CLAUDE_CODE_ENTRYPOINT", Some("sdk-rs")),
        ("NODE_OPTIONS", None),
        ("DEBUG", None),
    ])
}
