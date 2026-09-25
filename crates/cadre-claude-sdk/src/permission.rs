//! Tool-permission decisions, and the two ids that identify one.
//!
//! This is the piece CADRE actually needs from the vendor SDK. Everything else here could be
//! replaced by a dumber transport; the approval round-trip could not, because it is the
//! interception point for the multi-human approval model (DESIGN.md §7) and it has to survive a
//! decision that arrives from a different machine, from a different human, arbitrarily late.

use serde::Serialize;
use serde_json::Value;

/// How a pending permission request is named.
///
/// **There are two ids on the wire and they are not interchangeable.** Recorded from a real
/// `can_use_tool` frame:
///
/// ```text
/// { "type": "control_request",
///   "request_id": "c7ad1392-32b5-499a-9d99-ecabed2ec963",     <- control correlation
///   "request": { "subtype": "can_use_tool",
///                "tool_use_id": "toolu_018Sb2YBabRorfeE9kUu2oAS",  <- model's tool call
///                … } }
/// ```
///
/// - The **control `request_id`** is what the answer must echo. Nothing else works: the CLI
///   matches responses on it and ignores the body's `toolUseID` entirely (verified — a response
///   sent 70 s late with *no* `toolUseID` at all was accepted and the tool ran).
/// - The **`tool_use_id`** is what a human-facing UI has. It is the id on the `tool_use` content
///   block of the `assistant` frame, so it is the only id that lines an approval prompt up with
///   the tool call it is about — and it is the id `packages/adapter/src/claude/adapter.ts` keys
///   its `pending` map on and passes to `respondPermission` as `requestId`.
///
/// So the crate indexes pending requests by both. The rejected alternative was to expose only the
/// control `request_id` and make callers carry the mapping: that is exactly the bookkeeping the TS
/// adapter avoids by closing over it, and pushing it onto the daemon would mean a second map that
/// can disagree with this one about which requests are still live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionKey {
    /// The control-frame `request_id`.
    Request(String),
    /// The model's `toolu_…` id.
    ToolUse(String),
}

impl PermissionKey {
    /// The `toolu_…` form, which is what CADRE's `respondPermission(requestId, …)` receives.
    pub fn tool_use(id: impl Into<String>) -> Self {
        PermissionKey::ToolUse(id.into())
    }
    /// The control-frame form.
    pub fn request(id: impl Into<String>) -> Self {
        PermissionKey::Request(id.into())
    }
}

/// The decision, in the shape the CLI expects in a `control_response`'s `response` object.
///
/// Modelled on the vendor's `PermissionResult` (`sdk.d.ts`), pruned to what is answerable here.
/// `updated_input` and `updated_permissions` are kept because they are the vendor's only
/// mechanism for "allow, but with this changed" and "allow, and stop asking" — CADRE does not use
/// either today (see `AgentSession.sessionScopedApprovals` for the argument against faking the
/// second), but a crate that owns the protocol must not make them unreachable.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "behavior", rename_all = "lowercase")]
pub enum PermissionResult {
    Allow {
        /// Replaces the tool input the model proposed. `None` means "run it as asked" — and is
        /// filled in with the ask's original input by [`crate::Session::respond_permission`], which
        /// is the only thing that puts this on the wire. The field reaches the CLI populated either
        /// way, because the vendor requires it on this branch; `None` selects *which* input, not
        /// whether one is sent.
        #[serde(skip_serializing_if = "Option::is_none", rename = "updatedInput")]
        updated_input: Option<Value>,
        /// Vendor `PermissionUpdate[]`; typically echoed back from
        /// [`crate::wire::CanUseToolRequest::permission_suggestions`].
        #[serde(skip_serializing_if = "Option::is_none", rename = "updatedPermissions")]
        updated_permissions: Option<Value>,
    },
    Deny {
        /// Shown to the model as the reason the tool did not run, so it is prompt content, not a
        /// log line. `message` is required by the vendor type; a denial with no reason makes the
        /// model retry the same call.
        message: String,
        /// Also abort the turn rather than letting the model try something else.
        #[serde(skip_serializing_if = "Option::is_none")]
        interrupt: Option<bool>,
    },
}

impl PermissionResult {
    /// Plain allow: run the tool with the input the model proposed, which
    /// [`crate::Session::respond_permission`] echoes back as `updatedInput`.
    pub fn allow() -> Self {
        PermissionResult::Allow {
            updated_input: None,
            updated_permissions: None,
        }
    }

    /// Plain deny with a reason.
    pub fn deny(message: impl Into<String>) -> Self {
        PermissionResult::Deny {
            message: message.into(),
            interrupt: None,
        }
    }
}

/// Why a pending permission request stopped being pending without an answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionCancelReason {
    /// The CLI sent `control_cancel_request` — measured when an `interrupt` arrived while the
    /// request was in flight.
    CancelledByCli,
    /// The child process ended while the request was pending. No answer can ever be delivered, so
    /// anything holding a prompt open for it must be torn down.
    ///
    /// Also used for a decision that was accepted by [`crate::Session::respond_permission`] but
    /// could not be written to a child whose stdin had already failed: the answer is gone, no id
    /// resolves it any more, and "no answer can ever be delivered" is exactly as true.
    SessionEnded,
    /// A second ask arrived carrying one of this one's two ids, so this one's entry had to be
    /// evicted to keep the index a bijection. Rare enough that it should never be seen; reported
    /// rather than dropped because the evicted ask is still live inside the CLI.
    Superseded,
}
