//! D7: the tested projection of CADRE's agent-activity events onto ACP v1 `SessionUpdate`.
//!
//! # What this is for, and what it is not
//!
//! The ACP-alignment design makes alignment enforceable rather than aspirational: the
//! agent-activity subset of CADRE's events must project onto v1 `SessionUpdate`, and the
//! projection must state its own boundaries. It is **not** a translation layer anything runs
//! in production today — nothing calls it on the hot path — and it is **not** the wire. D6
//! stands: `@cadre/protocol` is authoritative, ACP shapes the adapter boundary. What the
//! projection buys is that a vocabulary change which quietly stops being expressible in ACP
//! fails a build instead of being discovered by an integrator.
//!
//! # Why schema validation is not the gate
//!
//! D7 is explicit that validating output against `schema/v1/schema.json` is **necessary but
//! not sufficient**: it proves the emitted JSON is a valid ACP instance, and says nothing
//! about whether the projection is complete, whether semantics were preserved, or whether
//! anything was silently dropped — and it cannot inspect `_meta` at all. So the necessary half
//! is discharged by *construction* rather than by a validator: [`SessionUpdate`] and its
//! payloads are Rust types reimplemented from the v1 schema, so a required field cannot be
//! omitted and a discriminant cannot be misspelled. The sufficient half is what the tests
//! below are:
//!
//! - **[`domain`] is an exhaustive `match` with no catch-all**, so a new `EventKind` fails to
//!   compile until somebody classifies it. That is the completeness check, and it is a
//!   compiler error rather than a test failure on purpose — a test can be deleted.
//! - **`the_domain_partitions_every_event_kind`** reads the kinds out of the *committed
//!   artifact* rather than out of this file, so a kind added in zod and not regenerated here
//!   is caught too.
//! - **negative tests** assert that each excluded kind produces nothing, and — for the one
//!   projected kind that carries identity — that the identity fields do not appear in the
//!   output.
//! - **loss rules** are data ([`Domain::Projected::loses`]), not prose, so they are printable
//!   beside the mapping and cannot drift out of a comment nobody reads.
//!
//! The v1 shapes here were read from `schema/v1/schema.json` at repo HEAD
//! `7b160aeda86d123f37f7a9d201e642cd7ee12ef5` (blob `a01db81…`, 2026-08-17) — the same
//! artifact the permission matrix cites. **Reimplemented, not ported**: the schema is the
//! normative artifact, and the design's §4 makes a port of the Apache-2.0 SDK carry notice,
//! change-statement and licence obligations that a reimplementation does not.
//!
//! # A finding this exposed, which is not in the design
//!
//! CADRE's taxonomies are **open** (`packages/protocol/src/open-enum.ts`) and ACP v1's are
//! **closed**. `ToolKind`, `ToolCallStatus`, `PlanEntryStatus` and `PlanEntryPriority` are all
//! `oneOf` over `const` strings in v1 with no `x-deserialize-default-on-error` on the
//! definition itself, so a member CADRE preserved because a vendor sent it has **no valid v1
//! spelling**. There is no lossless answer: the projection narrows to the nearest defined
//! member ([`Narrowing`]), which is a stated loss and is asserted by test rather than left to
//! be discovered. This is exactly the class of thing schema validation cannot catch — the
//! narrowed output validates perfectly.

use serde::Serialize;

use crate::generated::{EventKind, PlanEntryPriority, PlanEntryStatus, ToolCallStatus, ToolKind};

/* ------------------------------------------------------------------ *
 * The closed projection domain
 * ------------------------------------------------------------------ */

/// Why a CADRE event kind is not in the projection.
///
/// Four reasons rather than one flag, because "not projected" is not one fact: an integrator
/// reading this needs to know whether ACP models the thing elsewhere, models it not at all, or
/// could not model it even in principle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExclusionReason {
    /// CADRE-native, and unrepresentable because ACP is 1:1 and identity-free (D6).
    ///
    /// Identity, turn leases, presence, share roles and machine fan-out are the product, not an
    /// accident of modelling. A projection that dropped them to fit would be reporting a
    /// multi-human session as a single-user one.
    CadreOnly,
    /// ACP models this, but **not as a `SessionUpdate`** — so it is out of *this* projection's
    /// scope rather than out of ACP.
    ///
    /// The distinction matters because the fix is different: these become reachable when CADRE
    /// speaks the corresponding ACP *method*, which is the design's out-of-scope §11 question.
    ElsewhereInAcp,
    /// No ACP v1 equivalent at all. v2 may add one; §3b's rule is that nothing may depend on it.
    NoV1Equivalent,
    /// Not normalised agent activity — raw vendor material that precedes the vocabulary.
    NotAgentActivity,
}

/// Where one event kind sits relative to ACP v1 `SessionUpdate`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Domain {
    /// Projects, onto the named `sessionUpdate` discriminant, losing `loses`.
    Projected {
        /// The v1 `sessionUpdate` literal this becomes.
        session_update: &'static str,
        /// **What does not survive.** Data rather than prose so it can be printed beside the
        /// mapping, and so a reviewer comparing the two is comparing one thing.
        ///
        /// Empty is a claim, not a default: it asserts that everything the CADRE payload
        /// carries has a v1 home. No kind claims it today.
        loses: &'static [&'static str],
    },
    /// Excluded by design, with the reason and the sentence a reader needs.
    Excluded {
        reason: ExclusionReason,
        why: &'static str,
    },
}

/// The closed projection domain, as an exhaustive match.
///
/// **No catch-all arm, and that is the enforcement mechanism.** Adding a variant to
/// `EventKind` — which comes from regenerating against the zod source — breaks this function,
/// and nothing else in the crate compiles until the new kind is classified. A `_ =>` arm here
/// would convert that compile error into a silent exclusion, which is precisely the failure
/// D7's "closed domain" language is about.
#[must_use]
pub fn domain(kind: EventKind) -> Domain {
    match kind {
        EventKind::AssistantText => Domain::Projected {
            session_update: "agent_message_chunk",
            loses: &[
                "message identity — v1's `messageId` groups chunks into a message and CADRE \
                 mints none, so every chunk projects as its own message. Still true after \
                 Spec B2: §3b scopes identity in only if the lifecycle needs it, and the \
                 lifecycle is per session and reads no message, so B2 did not mint one",
                "non-text content — CADRE's `assistant_text` is `{text}`, so v1's image, audio \
                 and embedded-resource content blocks are unreachable rather than lost",
            ],
        },
        EventKind::AgentThoughtChunk => Domain::Projected {
            session_update: "agent_thought_chunk",
            loses: &[
                "message identity, as for `assistant_text`",
                "non-text reasoning — v1 carries a full `ContentBlock` here",
            ],
        },
        EventKind::UserMessage => Domain::Projected {
            session_update: "user_message_chunk",
            loses: &[
                "**who sent it** — `userId` and `name`. ACP is 1:1 and identity-free, so a turn \
                 from Alice and one from Bob project identically. This is the sharpest loss in \
                 the whole projection and it is the reason D6 exists: on the CADRE wire that \
                 attribution is load-bearing, and an ACP peer cannot be told",
                "`fullText` — what the model actually received, when it differs from what the \
                 person typed",
                "`injected` — which spans of the payload were machine-generated, so an ACP peer \
                 cannot distinguish a person's sentence from a `<system-reminder>`",
            ],
        },
        EventKind::ToolCall => Domain::Projected {
            session_update: "tool_call",
            loses: &[
                "the `name`/`title` distinction — v1 has only `title`, a human-readable \
                 sentence, so the vendor's tool name is projected into it when no title was set",
                "an unmodelled `kind` or `status` — see `Narrowing`: a member v1 does not define \
                 becomes `other`/`pending`, and the original is not recoverable from the output",
                "a `kind` or `status` that is present but not a string — treated as absent, per \
                 the optional-field rule on `project`, so a malformed hint costs the hint and \
                 not the tool call",
            ],
        },
        EventKind::ToolResult => Domain::Projected {
            session_update: "tool_call_update",
            loses: &[
                "structured output — v1's `ToolCallContent` is text, a diff or a terminal, so a \
                 JSON result is rendered as text and its shape is gone",
                "the distinction between 'the tool failed' and 'the tool reported an error' — \
                 both become `status: failed`, since v1 has one failure status",
            ],
        },
        EventKind::Plan => Domain::Projected {
            session_update: "plan",
            loses: &[
                "an unmodelled `status` or `priority` — see `Narrowing`. v1's are closed \
                 `oneOf`s and CADRE's are open, so a vendor value v1 has no spelling for is \
                 narrowed and cannot be recovered",
            ],
        },
        EventKind::UsageUpdate => Domain::Projected {
            session_update: "usage_update",
            loses: &[
                "a `cost` that is present and unreadable — a non-finite `amount` in particular, \
                 which `serde_json` cannot serialise at all — is treated as absent, so the \
                 token counts survive and the money does not",
                "nothing else v1 can carry — but note the direction: v1 itself has no input/\
                 output/cache breakdown, so that loss happened when CADRE adopted v1's shape \
                 rather than here",
            ],
        },

        EventKind::PermissionRequest => Domain::Excluded {
            reason: ExclusionReason::ElsewhereInAcp,
            why: "ACP models permission as `session/request_permission`, a client **method** \
                  that expects a `RequestPermissionResponse` — not a `SessionUpdate`. It is a \
                  question, and a projection that turned it into a notification would emit \
                  something nobody can answer. Reaching it needs CADRE to speak the method, \
                  which is Spec C's direction, and needs the `options` list P0 established the \
                  event does not yet carry.",
        },
        EventKind::AgentQuestion => Domain::Excluded {
            reason: ExclusionReason::ElsewhereInAcp,
            why: "A question is a **request**, not a notification, so the same argument that \
                  excludes `permission_request` excludes this: projecting it onto a `SessionUpdate` \
                  would emit something no peer can answer. ACP's nearest equivalent is v1 \
                  `elicitation/*` — the method `claude-agent-acp` uses to surface this very tool — \
                  and reaching it needs CADRE to speak that method, which the agent-questions \
                  design lists as deferred. Note that this is *not* `session/request_permission`: \
                  ACP's `options[]` there are permission options (`allow_once`, `allow_always`, \
                  `reject_once`), and routing a preference through them would make an \
                  authorization decision out of an answer.",
        },
        EventKind::QuestionAnswered => Domain::Excluded {
            reason: ExclusionReason::CadreOnly,
            why: "The audit record of an answer, carrying `userId` and `name`, and excluded for \
                  exactly the reason `approval_resolved` is: in a 1:1 protocol the client *is* the \
                  answerer, so 'a person answered' is not news anyone needs told. The multi-human \
                  case it exists for — one of several writers answered, and the others must see \
                  who — has no v1 shape at all.",
        },
        EventKind::ApprovalResolved => Domain::Excluded {
            reason: ExclusionReason::CadreOnly,
            why: "The audit record of a decision, carrying `userId` and `name`. v1 has no \
                  `SessionUpdate` for 'a person answered' — in a 1:1 protocol the client *is* \
                  the person, so the fact needs no announcing. Projecting it would either \
                  invent a variant or drop the identity that is the entire content of the row.",
        },
        EventKind::PermissionWithdrawn => Domain::Excluded {
            reason: ExclusionReason::CadreOnly,
            why: "A request nobody can answer any more — expired, session ended, or rebound. \
                  Every cause is a CADRE lifecycle fact (leases, rebinding, a shared deadline) \
                  with no 1:1 analogue. v1's nearest neighbour, the `cancelled` permission \
                  *outcome*, is a reply to a request rather than a notification, and P0 is \
                  explicit that it is not a denial and not a decision anyone made.",
        },
        EventKind::BindingChanged => Domain::Excluded {
            reason: ExclusionReason::CadreOnly,
            why: "Which process of ours is executing the conversation now (§4.2). ACP has no \
                  concept of a conversation outliving its agent connection, so there is nothing \
                  for this to mean to a peer.",
        },
        EventKind::Status => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "A vendor lifecycle aside — `phase: init`, `result`, `compact_summary`. v1's \
                  `current_mode_update` and `session_info_update` are about session \
                  configuration and metadata, not about where a turn is, and mapping onto \
                  either would assert something the phase does not say. Where a turn *is* now \
                  has its own kind, `state_update`, which is excluded for its own reasons \
                  below; a `status` stays an aside and is not promoted into one.",
        },
        EventKind::StateUpdate => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "Where the agent's foreground work is (§3b). This is the one CADRE kind whose \
                  absence from v1 is *documented upstream*: ACP's own issue #554 is that v1 has \
                  no protocol-level signal that a turn's updates have all been delivered, and \
                  v2 answers it with a `state_update` session update that v1 does not have. So \
                  there is no v1 discriminant to project onto, and inventing one would put a \
                  variant on the wire that no conforming v1 peer can parse. §3b's stated route \
                  is `_meta` — and this projection models `_meta` on no variant, so today the \
                  state reaches an external v1 peer by no route at all. Either way the rule is \
                  the same one §3b sets and §8 keeps: a conforming v1 peer may ignore `_meta` \
                  entirely, so **no CADRE behaviour may depend on an external peer honouring \
                  it**. Nothing does: the state machine (`crate::lifecycle`) is driven by \
                  CADRE's own events and operations and never reads a peer's answer.",
        },
        EventKind::Goal => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "A standing objective the session pursues on its own. ACP has no goal concept \
                  at all — measured, not assumed: across `agent-client-protocol-schema`, the only \
                  occurrences of the word are prose in the `Plan` docs, and there is no request, \
                  notification or state for it in v1 or v2. So this is a stronger exclusion than \
                  `state_update`'s, which at least has a v2 discriminant to point at. It is also \
                  not `CadreOnly`: unlike a lease or a share role, a goal is not identity-shaped \
                  and a 1:1 protocol *could* carry one — both vendor CLIs do. ACP simply has not \
                  modelled it, which is exactly what `NoV1Equivalent` says.",
        },
        EventKind::Loop => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "A prompt the session re-sends on a schedule. ACP models no scheduling of any \
                  kind, and here the gap is wider than the goal's: a loop makes turns begin \
                  without a client prompting one, and v1's `session/prompt` is the only way a \
                  turn starts. An external peer would see turns it did not ask for, which is a \
                  fact about *who drives the session* rather than a payload needing a variant. \
                  Not projected for that reason, and not projectable by adding `_meta` either.",
        },
        EventKind::Subagent => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "One subagent's lifecycle and progress. ACP v1 is one agent per session and has \
                  no notion of an agent spawning another, so there is no `SessionUpdate` for a \
                  child's status, tokens or activity. The spawning tool call itself is still \
                  projected, as the `tool_call` it is.",
        },
        EventKind::McpStatus => Domain::Excluded {
            reason: ExclusionReason::ElsewhereInAcp,
            why: "The session's MCP roster and where each server stands. In ACP, MCP servers \
                  are something the *client* hands the agent on `session/new` (`mcpServers`), \
                  so the client already knows the roster and there is no `SessionUpdate` \
                  telling it one; whether a server actually came up is reported nowhere in v1. \
                  CADRE learns the roster from the vendor rather than declaring it, which is \
                  the inverse direction, and a notification with no variant to land in.",
        },
        EventKind::Error => Domain::Excluded {
            reason: ExclusionReason::ElsewhereInAcp,
            why: "A failure or a refusal. ACP reports failures as JSON-RPC errors and turn \
                  outcomes as a `stopReason` on the prompt response, neither of which is a \
                  `SessionUpdate`. Emitting an error as a notification would lose its \
                  correlation to the thing that failed.",
        },
        EventKind::TranscriptLine => Domain::Excluded {
            reason: ExclusionReason::NotAgentActivity,
            why: "A raw line from a vendor transcript file, emitted by the mirror before \
                  normalisation. It is the input to the vocabulary rather than a member of it; \
                  whatever it says arrives again as a normalised event.",
        },
        EventKind::Pr => Domain::Excluded {
            reason: ExclusionReason::NoV1Equivalent,
            why: "A pull request the session opened, read out of the vendor's own transcript. \
                  ACP v1 models no forge, no repository and no pull request — there is no \
                  `SessionUpdate` it could land in, and a 1:1 peer that did receive it would \
                  learn a fact about GitHub rather than about the session. Excluded for the \
                  same reason a `tool_call` that happens to run `gh` is not projected as one: \
                  the tool call is projected, what it *meant* to a forge is not.",
        },
    }
}

/* ------------------------------------------------------------------ *
 * ACP v1 SessionUpdate, reimplemented from schema/v1/schema.json
 * ------------------------------------------------------------------ */

/// A v1 `ContentBlock`, text variant.
///
/// Only the text variant is modelled: it is the one v1 requires every agent to support, and
/// the only one CADRE produces. Modelling the other four to represent none of them would be
/// schema nobody emits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Text { text: String },
}

impl ContentBlock {
    #[must_use]
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }
}

/// v1 `ToolCall`. `toolCallId` and `title` are its only required fields.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCall {
    pub tool_call_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_input: Option<serde_json::Value>,
}

/// v1 `ToolCallUpdate`. Everything but `toolCallId` is optional there and here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCallUpdate {
    pub tool_call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub content: Vec<AcpToolCallContent>,
}

/// v1 `ToolCallContent`, content variant. The `diff` and `terminal` variants are not produced:
/// §3e adopts v1 `Diff` for display only and CADRE has no diff event to project from yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpToolCallContent {
    Content { content: ContentBlock },
}

/// v1 `PlanEntry`. All three fields required.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AcpPlanEntry {
    pub content: String,
    pub priority: &'static str,
    pub status: &'static str,
}

/// v1 `Plan`. `entries` required, and **complete** — v1 replaces the whole plan per update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AcpPlan {
    pub entries: Vec<AcpPlanEntry>,
}

/// v1 `Cost`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AcpCost {
    pub amount: f64,
    pub currency: String,
}

/// v1 `UsageUpdate`. `used` and `size` required.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AcpUsage {
    pub used: u64,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<AcpCost>,
}

/// A v1 `SessionUpdate`, in the seven shapes this projection produces.
///
/// v1 defines **eleven** variants; the four not here — `available_commands_update`,
/// `current_mode_update`, `config_option_update`, `session_info_update` — describe session
/// configuration rather than agent activity, and CADRE has no event that means any of them.
/// Their absence is a property of the *source* vocabulary, not a gap in the projection.
///
/// Internally tagged on `sessionUpdate`, which is v1's own discriminator.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "sessionUpdate", rename_all = "snake_case")]
pub enum SessionUpdate {
    UserMessageChunk { content: ContentBlock },
    AgentMessageChunk { content: ContentBlock },
    AgentThoughtChunk { content: ContentBlock },
    ToolCall(AcpToolCall),
    ToolCallUpdate(AcpToolCallUpdate),
    Plan(AcpPlan),
    UsageUpdate(AcpUsage),
}

/// v1 `SessionNotification` — `session/update`, agent → client.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNotification {
    pub session_id: String,
    pub update: SessionUpdate,
}

/* ------------------------------------------------------------------ *
 * Narrowing: CADRE's open taxonomies into ACP's closed ones
 * ------------------------------------------------------------------ */

/// Where a CADRE open-enum member has no v1 spelling, and what it becomes.
///
/// This is the collision the design does not mention and the projection cannot avoid. CADRE
/// preserves any member a vendor sends (`open-enum.ts`); v1's `ToolKind`, `ToolCallStatus`,
/// `PlanEntryStatus` and `PlanEntryPriority` are closed `oneOf`s over `const` strings, and
/// none of the four definitions carries `x-deserialize-default-on-error` — so an unmodelled
/// member has **no** valid v1 encoding, not merely an awkward one.
///
/// Three answers were available and two are worse. Dropping the enclosing event loses a tool
/// call because its icon hint was unfamiliar. Passing the value through emits JSON that fails
/// v1 validation, which converts a display-hint mismatch into a protocol error. So: narrow to
/// the member v1 names as its default, and **say so** — the original is not recoverable from
/// the output, and `_meta` cannot rescue it because §3b forbids depending on a peer honouring
/// `_meta`.
pub struct Narrowing;

impl Narrowing {
    /// v1 `ToolKind`. `other` is the schema's own stated default ("Other tool types (default)").
    #[must_use]
    pub fn tool_kind(kind: &ToolKind) -> &'static str {
        match kind {
            ToolKind::Read => "read",
            ToolKind::Edit => "edit",
            ToolKind::Delete => "delete",
            ToolKind::Move => "move",
            ToolKind::Search => "search",
            ToolKind::Execute => "execute",
            ToolKind::Think => "think",
            ToolKind::Fetch => "fetch",
            ToolKind::SwitchMode => "switch_mode",
            ToolKind::Other | ToolKind::Unknown(_) => "other",
        }
    }

    /// v1 `ToolCallStatus`. An unmodelled status becomes `pending`, which is v1's "hasn't
    /// started running yet" — the only member that claims nothing about an outcome.
    #[must_use]
    pub fn tool_call_status(status: &ToolCallStatus) -> &'static str {
        match status {
            ToolCallStatus::InProgress => "in_progress",
            ToolCallStatus::Completed => "completed",
            ToolCallStatus::Failed => "failed",
            ToolCallStatus::Pending | ToolCallStatus::Unknown(_) => "pending",
        }
    }

    /// v1 `PlanEntryStatus`. Unmodelled becomes `pending`: claiming `completed` for a status
    /// nobody understands would show finished work that may not exist.
    #[must_use]
    pub fn plan_status(status: &PlanEntryStatus) -> &'static str {
        match status {
            PlanEntryStatus::InProgress => "in_progress",
            PlanEntryStatus::Completed => "completed",
            PlanEntryStatus::Pending | PlanEntryStatus::Unknown(_) => "pending",
        }
    }

    /// v1 `PlanEntryPriority`. Unmodelled becomes `medium` — the middle, so an unfamiliar
    /// priority neither buries an entry nor promotes it above ones the agent did rank.
    #[must_use]
    pub fn plan_priority(priority: &PlanEntryPriority) -> &'static str {
        match priority {
            PlanEntryPriority::High => "high",
            PlanEntryPriority::Low => "low",
            PlanEntryPriority::Medium | PlanEntryPriority::Unknown(_) => "medium",
        }
    }
}

/* ------------------------------------------------------------------ *
 * The projection itself
 * ------------------------------------------------------------------ */

/// The `seq` of an event outside the session's ordered stream — `OUT_OF_BAND_SEQ` in
/// `packages/protocol/src/events.ts`.
pub const OUT_OF_BAND_SEQ: i64 = -1;

/// Project one event of a session's ordered stream.
///
/// `None` for every kind [`domain`] excludes, and for an out-of-band event whatever its kind:
/// a per-connection refusal answers a *command* and has no position in the transcript, so
/// turning one into a `session/update` would insert into an ACP peer's stream something that
/// was never in CADRE's.
///
/// # The payload rule, stated precisely
///
/// An earlier version said only "an unreadable payload projects to nothing" and then defaulted
/// three fields anyway, which an independent review caught as a contradiction. The rule, per
/// field rather than per event:
///
/// - a field the **CADRE** schema makes *required* — `assistant_text.text`, `tool_call.name`,
///   `plan.entries[].{content,priority,status}`, `usage_update.{used,size}` — that is absent or
///   ill-typed gives up the whole event, because a `SessionUpdate` built around a default would
///   assert content nobody produced;
/// - a field the CADRE schema makes *optional* — `tool_call.{title,kind,status,input}`,
///   `tool_result.{output,isError}`, `usage_update.cost` — is treated as **absent** when it is
///   ill-typed. That is ACP's own policy (`x-deserialize-default-on-error`, on 242 fields of
///   the v1 schema) rather than an invention, and it is the difference between losing an
///   optional cost and losing the token counts it travelled with.
///
/// `isError` is the one place the two meet: it is optional, so absent reads as "not an error" —
/// but a *present, non-boolean* `isError` gives up the event rather than being read as `false`,
/// since "the tool succeeded" is not a safe thing to invent.
#[must_use]
pub fn project(seq: i64, kind: EventKind, data: &serde_json::Value) -> Option<SessionUpdate> {
    if seq == OUT_OF_BAND_SEQ {
        return None;
    }
    let Domain::Projected { .. } = domain(kind) else {
        return None;
    };
    match kind {
        EventKind::AssistantText => Some(SessionUpdate::AgentMessageChunk {
            content: ContentBlock::text(text_of(data)?),
        }),
        EventKind::AgentThoughtChunk => Some(SessionUpdate::AgentThoughtChunk {
            content: ContentBlock::text(text_of(data)?),
        }),
        EventKind::UserMessage => {
            // `text` — what the person typed — rather than `fullText`. The two differ when the
            // CLI folded machine material into the turn, and projecting the payload verbatim
            // would attribute a `<system-reminder>` to a human on a peer that has no way to
            // mark it. See the loss rules.
            Some(SessionUpdate::UserMessageChunk {
                content: ContentBlock::text(text_of(data)?),
            })
        }
        EventKind::ToolCall => {
            let id = string_of(data, "toolCallId")?;
            let name = string_of(data, "name");
            // v1 requires a title. A CADRE `tool_call` always has a `name` and rarely a
            // `title`, so the name stands in — which is the loss recorded above, not a
            // silent substitution.
            let title = string_of(data, "title").or(name)?;
            Some(SessionUpdate::ToolCall(AcpToolCall {
                tool_call_id: id,
                title,
                kind: parse_field::<ToolKind>(data, "kind")
                    .as_ref()
                    .map(Narrowing::tool_kind),
                status: parse_field::<ToolCallStatus>(data, "status")
                    .as_ref()
                    .map(Narrowing::tool_call_status),
                raw_input: data.get("input").filter(|v| !v.is_null()).cloned(),
            }))
        }
        EventKind::ToolResult => {
            let id = string_of(data, "toolCallId")?;
            // Absent means "not an error"; present-and-not-a-boolean gives up the event rather
            // than being read as success.
            let failed = match data.get("isError") {
                None | Some(serde_json::Value::Null) => false,
                Some(flag) => flag.as_bool()?,
            };
            let content = match data.get("output") {
                None | Some(serde_json::Value::Null) => Vec::new(),
                Some(serde_json::Value::String(text)) => {
                    vec![AcpToolCallContent::Content {
                        content: ContentBlock::text(text.clone()),
                    }]
                }
                // Rendered rather than dropped: v1's tool-call content is text, a diff or a
                // terminal, and a structured result has no third home. The shape is the loss.
                Some(other) => vec![AcpToolCallContent::Content {
                    content: ContentBlock::text(other.to_string()),
                }],
            };
            Some(SessionUpdate::ToolCallUpdate(AcpToolCallUpdate {
                tool_call_id: id,
                status: Some(if failed { "failed" } else { "completed" }),
                content,
            }))
        }
        EventKind::Plan => {
            let entries = data.get("entries")?.as_array()?;
            let mut out = Vec::with_capacity(entries.len());
            for entry in entries {
                // All three are **required** by `PlanData`, so a missing or ill-typed one gives
                // up the whole plan rather than defaulting. Note that an *unknown* value is not
                // ill-typed — these are open enums, so any non-empty string parses and is then
                // narrowed, which is a different (and stated) loss.
                out.push(AcpPlanEntry {
                    content: string_of(entry, "content")?,
                    priority: Narrowing::plan_priority(&parse_field::<PlanEntryPriority>(
                        entry, "priority",
                    )?),
                    status: Narrowing::plan_status(&parse_field::<PlanEntryStatus>(
                        entry, "status",
                    )?),
                });
            }
            Some(SessionUpdate::Plan(AcpPlan { entries: out }))
        }
        EventKind::UsageUpdate => Some(SessionUpdate::UsageUpdate(AcpUsage {
            used: token_count(data.get("used"))?,
            size: token_count(data.get("size"))?,
            cost: data.get("cost").and_then(|cost| {
                Some(AcpCost {
                    // Finite only: `serde_json` refuses to serialise `NaN` or an infinity, so
                    // an amount that is neither would turn the whole notification into a
                    // serialisation error rather than a missing cost. Optional field, so a
                    // value that cannot be carried reads as absent.
                    amount: cost.get("amount")?.as_f64().filter(|n| n.is_finite())?,
                    currency: string_of(cost, "currency")?,
                })
            }),
        })),
        // Unreachable: `domain` already answered `Excluded` for each of these and returned
        // above. Listed rather than caught by a `_` arm so that a kind moving from excluded to
        // projected still has to be handled here — a catch-all would let it compile and
        // silently produce nothing.
        EventKind::PermissionRequest
        | EventKind::AgentQuestion
        | EventKind::QuestionAnswered
        | EventKind::Status
        | EventKind::StateUpdate
        | EventKind::Error
        | EventKind::TranscriptLine
        | EventKind::ApprovalResolved
        | EventKind::PermissionWithdrawn
        | EventKind::Goal
        | EventKind::Loop
        | EventKind::McpStatus
        | EventKind::Subagent
        | EventKind::Pr
        | EventKind::BindingChanged => None,
    }
}

/// Wrap a projected update as the `session/update` notification a peer receives.
#[must_use]
pub fn notification(session_id: impl Into<String>, update: SessionUpdate) -> SessionNotification {
    SessionNotification {
        session_id: session_id.into(),
        update,
    }
}

fn text_of(data: &serde_json::Value) -> Option<String> {
    string_of(data, "text")
}

fn string_of(data: &serde_json::Value, key: &str) -> Option<String> {
    Some(data.get(key)?.as_str()?.to_owned())
}

/// A non-negative integer token count, accepting every JSON spelling zod would.
///
/// `as_u64()` alone is not enough, and the gap is in the direction that matters: zod's
/// `z.number().int()` runs in JavaScript, where every number is an f64 and `1e3` and `1.0` are
/// integers. `serde_json` parses those as `Number::F64`, so `as_u64()` returns `None` for a
/// payload a TypeScript peer accepts — and the whole `usage_update` would then be dropped over
/// its notation. (Raised by an independent review.)
fn token_count(value: Option<&serde_json::Value>) -> Option<u64> {
    let number = value?.as_number()?;
    if let Some(exact) = number.as_u64() {
        return Some(exact);
    }
    let float = number.as_f64()?;
    // `fract() == 0` is the integrality test; the range check is what stops a value beyond
    // `u64::MAX` (or a negative one) becoming a saturating cast.
    if float.is_finite() && float.fract() == 0.0 && (0.0..=(u64::MAX as f64)).contains(&float) {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        return Some(float as u64);
    }
    None
}

fn parse_field<T: serde::de::DeserializeOwned>(data: &serde_json::Value, key: &str) -> Option<T> {
    serde_json::from_value(data.get(key)?.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn json_of(update: &SessionUpdate) -> serde_json::Value {
        serde_json::to_value(update).expect("a projected update serialises")
    }

    /// Every kind in the **committed artifact** is classified, and the two halves partition it.
    ///
    /// The exhaustive `match` in [`domain`] already makes an unclassified kind a compile error.
    /// What this adds is a kind that is in the **artifact** and not in `EventKind` — a stale
    /// `generated.rs` — which would otherwise leave `domain` compiling and the projection blind
    /// to it; the `from_value` below panics by name in that case.
    ///
    /// **What it does not catch**, stated so the claim is not overread (an independent review
    /// caught the original wording overclaiming): a kind added to the zod source with *neither*
    /// the artifact nor `generated.rs` regenerated. This test reads the committed artifact, so
    /// it would see the old one and pass. That case is covered a layer down, by
    /// `schema/generated.test.ts` byte-comparing both artifacts against a fresh build and by
    /// `tests/generated_fresh.rs` doing the same for `generated.rs` — which is the right place
    /// for it, since a stale artifact is a fact about the emitter, not about this projection.
    #[test]
    fn the_domain_partitions_every_event_kind() {
        let artifact: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(crate::artifact_path(crate::PERMISSIVE_ARTIFACT))
                .expect("the committed artifact"),
        )
        .expect("valid JSON");
        let members = artifact["$defs"]["EventKind"]["enum"]
            .as_array()
            .expect("EventKind is a string enum in the artifact");
        // 20 since `agent_question` and `question_answered`, both classified `Excluded` above: a
        // question is a *request*, so the argument that keeps `permission_request` out of a
        // notification-shaped projection keeps this out too. 21 with `subagent` (#1034), excluded:
        // ACP v1 has one agent per session and no update for a child's status. 22 with `pr`,
        // excluded: ACP models no forge, and no `SessionUpdate` could carry one.
        assert_eq!(
            members.len(),
            22,
            "the vocabulary changed; classify the new kinds"
        );

        let mut projected = Vec::new();
        let mut excluded = Vec::new();
        for member in members {
            let wire = member.as_str().expect("a string member");
            let kind: EventKind = serde_json::from_value(member.clone())
                .unwrap_or_else(|_| panic!("`{wire}` is in the artifact but not in EventKind"));
            match domain(kind) {
                Domain::Projected {
                    session_update,
                    loses,
                } => {
                    assert!(!session_update.is_empty(), "{wire}: empty discriminant");
                    assert!(
                        !loses.is_empty(),
                        "{wire}: an empty loss list is a claim that nothing is lost — say it \
                         deliberately or say what goes"
                    );
                    projected.push(wire);
                }
                Domain::Excluded { why, .. } => {
                    assert!(
                        why.len() > 40,
                        "{wire}: an exclusion needs a reason, not a label"
                    );
                    excluded.push(wire);
                }
            }
        }
        assert_eq!(
            projected,
            [
                "assistant_text",
                "tool_call",
                "tool_result",
                "user_message",
                "plan",
                "agent_thought_chunk",
                "usage_update",
            ]
        );
        assert_eq!(
            excluded,
            [
                "permission_request",
                "status",
                "error",
                "transcript_line",
                "approval_resolved",
                "permission_withdrawn",
                // Beside the permission pair they sit next to in the vocabulary, and excluded for
                // the same two reasons: a question is a request rather than a notification, and an
                // answer names a person, which a 1:1 protocol has no way to be told about.
                "agent_question",
                "question_answered",
                "binding_changed",
                "state_update",
                "goal",
                "loop",
                "mcp_status",
                "subagent",
                // Last, because it is last in the vocabulary: an event added *before* it would go
                // above, and this list is compared as a whole rather than as a set, which is what
                // makes a kind silently moving between the two halves a failure here.
                "pr",
            ]
        );
    }

    /// Every `sessionUpdate` this projection emits is one of v1's eleven literals.
    #[test]
    fn every_projected_discriminant_is_a_v1_literal() {
        const V1: &[&str] = &[
            "user_message_chunk",
            "agent_message_chunk",
            "agent_thought_chunk",
            "tool_call",
            "tool_call_update",
            "plan",
            "available_commands_update",
            "current_mode_update",
            "config_option_update",
            "session_info_update",
            "usage_update",
        ];
        for kind in [
            EventKind::AssistantText,
            EventKind::AgentThoughtChunk,
            EventKind::UserMessage,
            EventKind::ToolCall,
            EventKind::ToolResult,
            EventKind::Plan,
            EventKind::UsageUpdate,
        ] {
            let Domain::Projected { session_update, .. } = domain(kind) else {
                panic!("{kind:?} must project");
            };
            assert!(
                V1.contains(&session_update),
                "{session_update} is not a v1 SessionUpdate"
            );
        }
    }

    /* ---------------- the negative half ---------------- */

    /// **The negative test D7 asks for.** Each excluded kind produces nothing, for every
    /// payload — including one that looks exactly like a projectable event.
    ///
    /// The payload list is not decoration and it earns its length: an earlier version carried
    /// only generic shapes, and a deliberate mutation that reclassified `permission_request` as
    /// projected passed this test **vacuously**, because none of the payloads had the fields
    /// that mutation read. A negative test whose inputs cannot reach the code it forbids
    /// asserts nothing. So each excluded kind's own de-facto payload is here, taken from what
    /// the adapters actually emit (`crates/cadre-adapter/src/*/adapter.rs`) and from the zod
    /// schemas for the two that have them.
    ///
    /// What the payloads *cannot* reach, said plainly: [`project`] consults [`domain`] first
    /// and returns before touching `data`, so as long as that guard stands, one payload would
    /// do. They bite when the guard is removed or when a kind's own arm starts producing
    /// something — the two ways this could regress. The classification itself is fenced by
    /// `the_domain_partitions_every_event_kind`, and the assertion below checks both, so a
    /// reclassification cannot pass by only half-changing the code.
    #[test]
    fn no_excluded_kind_ever_produces_an_update() {
        let payloads = [
            json!({}),
            json!({ "text": "hello" }),
            json!({ "toolCallId": "t1", "name": "Bash" }),
            // `permission_request`, as all three live adapters emit it (P0 §1.1).
            json!({ "requestId": "r1", "tool": "Bash", "input": { "command": "npm test" } }),
            // `approval_resolved`, `permission_withdrawn`, `binding_changed`, `status`, `error`.
            json!({ "requestId": "r1", "userId": "u1", "name": "Alice", "decision": "allow", "scope": "session" }),
            json!({ "requestId": "r1", "cause": "expired", "reason": "nobody answered" }),
            json!({ "mode": "pty", "vendor": "claude", "model": "opus" }),
            json!({ "phase": "init", "detail": "resumed" }),
            json!({ "message": "the CLI exited 1", "denied": "vendor-has-no-adapter" }),
            // `transcript_line`: whatever the vendor wrote, verbatim.
            json!({ "line": "{\"type\":\"assistant\"}", "text": "raw" }),
            // `state_update`, as `crate::lifecycle` emits it — both the settling shape and the
            // one that carries no reason, since only the first has a field a projection could
            // be tempted to read.
            json!({ "state": "idle", "stopReason": "end_turn" }),
            json!({ "state": "running" }),
        ];
        for kind in [
            EventKind::PermissionRequest,
            EventKind::Status,
            EventKind::StateUpdate,
            EventKind::Error,
            EventKind::TranscriptLine,
            EventKind::ApprovalResolved,
            EventKind::PermissionWithdrawn,
            EventKind::BindingChanged,
        ] {
            assert!(
                matches!(domain(kind), Domain::Excluded { .. }),
                "{kind:?} is listed here as excluded but `domain` no longer says so"
            );
            for payload in &payloads {
                assert_eq!(
                    project(0, kind, payload),
                    None,
                    "{kind:?} is excluded by design and must project to nothing"
                );
            }
        }
    }

    /// The identity fields D6 names must not appear in any output — the field-level half of
    /// the negative test, which the kind-level one cannot reach because `user_message` *does*
    /// project.
    #[test]
    fn identity_never_survives_the_projection() {
        let update = project(
            3,
            EventKind::UserMessage,
            &json!({
                "userId": "u-alice",
                "name": "Alice",
                "text": "run the tests",
                "fullText": "run the tests\n<system-reminder>be brief</system-reminder>",
                "injected": [{ "kind": "system_reminder", "chars": 42 }],
            }),
        )
        .expect("a user turn projects");
        let wire = serde_json::to_string(&notification("s1", update)).unwrap();
        for forbidden in [
            "u-alice",
            "Alice",
            "userId",
            "fullText",
            "injected",
            "system-reminder",
        ] {
            assert!(
                !wire.contains(forbidden),
                "`{forbidden}` leaked into {wire}"
            );
        }
        assert!(wire.contains("run the tests"));
    }

    /// Out-of-band events have no position in the stream and must not enter a peer's.
    #[test]
    fn an_out_of_band_event_projects_to_nothing() {
        let refusal = json!({ "text": "observer role is read-only" });
        assert_eq!(
            project(OUT_OF_BAND_SEQ, EventKind::AssistantText, &refusal),
            None
        );
        // …and the same payload at a real position does project, so the refusal is about the
        // position rather than about the payload.
        assert!(project(0, EventKind::AssistantText, &refusal).is_some());
    }

    /* ---------------- the positive half ---------------- */

    #[test]
    fn assistant_text_and_reasoning_project_to_their_own_chunks() {
        let text = json!({ "text": "here is the plan" });
        assert_eq!(
            json_of(&project(1, EventKind::AssistantText, &text).unwrap()),
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "here is the plan" } })
        );
        assert_eq!(
            json_of(&project(1, EventKind::AgentThoughtChunk, &text).unwrap()),
            json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "here is the plan" } })
        );
    }

    #[test]
    fn a_tool_call_carries_its_id_title_and_raw_input() {
        let update = project(
            2,
            EventKind::ToolCall,
            &json!({ "toolCallId": "t1", "name": "Bash", "input": { "command": "npm test" }, "kind": "execute", "status": "in_progress" }),
        )
        .unwrap();
        assert_eq!(
            json_of(&update),
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "t1",
                "title": "Bash",
                "kind": "execute",
                "status": "in_progress",
                "rawInput": { "command": "npm test" },
            })
        );
    }

    #[test]
    fn a_failed_tool_result_becomes_a_failed_update() {
        let update = project(
            3,
            EventKind::ToolResult,
            &json!({ "toolCallId": "t1", "output": "boom", "isError": true }),
        )
        .unwrap();
        assert_eq!(
            json_of(&update),
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "t1",
                "status": "failed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "boom" } }],
            })
        );
    }

    #[test]
    fn a_plan_projects_every_entry_with_all_three_required_fields() {
        let update = project(
            4,
            EventKind::Plan,
            &json!({ "entries": [
                { "content": "read the spec", "priority": "high", "status": "completed" },
                { "content": "write the code", "priority": "low", "status": "in_progress" },
            ] }),
        )
        .unwrap();
        assert_eq!(
            json_of(&update),
            json!({
                "sessionUpdate": "plan",
                "entries": [
                    { "content": "read the spec", "priority": "high", "status": "completed" },
                    { "content": "write the code", "priority": "low", "status": "in_progress" },
                ],
            })
        );
    }

    #[test]
    fn usage_projects_with_and_without_a_cost() {
        assert_eq!(
            json_of(
                &project(
                    5,
                    EventKind::UsageUpdate,
                    &json!({ "used": 12, "size": 200_000 })
                )
                .unwrap()
            ),
            json!({ "sessionUpdate": "usage_update", "used": 12, "size": 200_000 })
        );
        assert_eq!(
            json_of(
                &project(
                    5,
                    EventKind::UsageUpdate,
                    &json!({ "used": 12, "size": 200_000, "cost": { "amount": 0.5, "currency": "USD" } })
                )
                .unwrap()
            ),
            json!({ "sessionUpdate": "usage_update", "used": 12, "size": 200_000, "cost": { "amount": 0.5, "currency": "USD" } })
        );
    }

    /* ---------------- the narrowing, which schema validation cannot catch ---------------- */

    /// A member CADRE preserved and v1 has no spelling for is narrowed, not passed through —
    /// and the original does not survive. Both halves are asserted, because passing it through
    /// would produce output that *fails* v1 validation and dropping the event would lose a tool
    /// call over an icon hint.
    #[test]
    fn an_unmodelled_taxonomy_member_narrows_and_is_not_recoverable() {
        let update = project(
            2,
            EventKind::ToolCall,
            &json!({ "toolCallId": "t1", "name": "sandbox", "kind": "sandbox_exec", "status": "queued" }),
        )
        .unwrap();
        let wire = json_of(&update);
        assert_eq!(wire["kind"], json!("other"));
        assert_eq!(wire["status"], json!("pending"));
        assert!(
            !wire.to_string().contains("sandbox_exec"),
            "the original must not be smuggled"
        );

        let plan = project(
            4,
            EventKind::Plan,
            &json!({ "entries": [{ "content": "x", "priority": "urgent", "status": "blocked" }] }),
        )
        .unwrap();
        let wire = json_of(&plan);
        assert_eq!(wire["entries"][0]["priority"], json!("medium"));
        assert_eq!(wire["entries"][0]["status"], json!("pending"));
    }

    /// A **required** field that is absent or ill-typed gives up the whole event.
    #[test]
    fn an_unreadable_required_field_projects_to_nothing_rather_than_to_a_default() {
        assert_eq!(
            project(1, EventKind::AssistantText, &json!({ "body": "oops" })),
            None
        );
        assert_eq!(
            project(2, EventKind::ToolCall, &json!({ "name": "Bash" })),
            None
        );
        assert_eq!(
            project(4, EventKind::Plan, &json!({ "entries": "all of them" })),
            None
        );
        assert_eq!(
            project(5, EventKind::UsageUpdate, &json!({ "used": 1 })),
            None
        );
        // A plan entry missing a required `status` gives up the plan rather than inventing
        // `pending` for it — the contradiction an independent review found in the first version.
        assert_eq!(
            project(
                4,
                EventKind::Plan,
                &json!({ "entries": [{ "content": "x", "priority": "high" }] })
            ),
            None
        );
        assert_eq!(
            project(
                4,
                EventKind::Plan,
                &json!({ "entries": [{ "content": "x", "priority": 7, "status": "pending" }] })
            ),
            None
        );
        // "The tool succeeded" is not a safe thing to invent from a malformed flag.
        assert_eq!(
            project(
                3,
                EventKind::ToolResult,
                &json!({ "toolCallId": "t1", "isError": "yes" })
            ),
            None
        );
    }

    /// An **optional** field that is ill-typed is treated as absent — ACP's own
    /// `x-deserialize-default-on-error` policy — so a malformed hint does not cost the event.
    #[test]
    fn an_unreadable_optional_field_costs_the_field_and_not_the_event() {
        let update = project(
            2,
            EventKind::ToolCall,
            &json!({ "toolCallId": "t1", "name": "Bash", "kind": 7, "status": ["nope"] }),
        )
        .expect("a malformed icon hint must not lose the tool call");
        let wire = json_of(&update);
        assert_eq!(wire["toolCallId"], json!("t1"));
        assert!(wire.get("kind").is_none() && wire.get("status").is_none());

        let usage = project(
            5,
            EventKind::UsageUpdate,
            &json!({ "used": 12, "size": 200_000, "cost": { "amount": "free" } }),
        )
        .expect("a malformed cost must not lose the token counts");
        assert!(json_of(&usage).get("cost").is_none());
    }

    /// zod runs in JavaScript, where every number is an f64 and `1e3` is an integer. A token
    /// count spelled that way must not cost the whole event, and one that is not integral —
    /// or not representable — must still be refused.
    #[test]
    fn a_token_count_accepts_every_spelling_zod_would_and_no_more() {
        for spelling in [json!(1000), json!(1000.0), json!(1e3)] {
            let update = project(
                5,
                EventKind::UsageUpdate,
                &json!({ "used": spelling, "size": 200_000 }),
            )
            .unwrap_or_else(|| panic!("{spelling} is an integer to a JavaScript peer"));
            assert_eq!(json_of(&update)["used"], json!(1000));
        }
        for bad in [json!(1.5), json!(-1), json!(1e30), json!("12")] {
            assert_eq!(
                project(
                    5,
                    EventKind::UsageUpdate,
                    &json!({ "used": bad, "size": 1 })
                ),
                None,
                "{bad} is not a token count"
            );
        }
    }

    /// A cost that cannot be encoded is dropped, and the token counts survive — plus the
    /// measurement that bounds how far that hazard reaches.
    ///
    /// An independent review flagged `AcpCost` as able to hold `NaN`/infinity, which
    /// `serde_json` refuses to serialise. Measured here rather than assumed: `serde_json`
    /// **cannot parse** `1e400` at all ("number out of range"), and `Value::from(f64::INFINITY)`
    /// is `Null`, so no non-finite amount can arrive through a JSON payload. The finding is
    /// therefore real only for a caller constructing `AcpCost` by hand, and the `is_finite`
    /// filter on the projection path is belt-and-braces rather than the fix. What *is* reachable
    /// — a `cost` whose `amount` is absent or not a number — is asserted below.
    #[test]
    fn a_cost_that_cannot_be_encoded_is_dropped_and_the_counts_survive() {
        assert!(serde_json::from_str::<serde_json::Value>("1e400").is_err());
        assert_eq!(
            serde_json::Value::from(f64::INFINITY),
            serde_json::Value::Null
        );

        for bad in [
            json!({}),
            json!({ "amount": null, "currency": "USD" }),
            json!("free"),
        ] {
            let update = project(
                5,
                EventKind::UsageUpdate,
                &json!({ "used": 1, "size": 2, "cost": bad }),
            )
            .expect("the counts survive");
            let wire = serde_json::to_value(&update).expect("must serialise");
            assert!(wire.get("cost").is_none(), "{wire}");
            assert_eq!(wire["used"], json!(1));
        }
    }

    /// Every projected kind states a loss, and the losses are legible rather than labels.
    #[test]
    fn every_projected_kind_states_what_it_loses() {
        for kind in [
            EventKind::AssistantText,
            EventKind::AgentThoughtChunk,
            EventKind::UserMessage,
            EventKind::ToolCall,
            EventKind::ToolResult,
            EventKind::Plan,
            EventKind::UsageUpdate,
        ] {
            let Domain::Projected { loses, .. } = domain(kind) else {
                panic!("{kind:?}")
            };
            for rule in loses {
                assert!(
                    rule.len() > 30,
                    "{kind:?}: `{rule}` is a label, not a loss rule"
                );
            }
        }
    }
}
