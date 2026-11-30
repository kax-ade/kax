//! Differential parity against the TypeScript CLI, which has since been deleted.
//!
//! The unit tests in `src/verbs/` assert what this port *should* do, read off the TypeScript
//! source. This file asserts what the TypeScript *actually did*, read off the TypeScript running —
//! and keeping it available for exactly that was the reason `packages/cli` outlived the port.
//!
//! It is now the **only** surviving record of that behaviour. Every string below is a measurement
//! taken while the original was still here, so a failure means this port has drifted from what it
//! replaced; it can no longer be re-derived by running the original, only re-read from git history.
//!
//! # How the expectations here were produced
//!
//! Every string below was printed by the built TypeScript CLI on 2026-08-16 and copied in. It was
//! reproducible, while the package existed, with:
//!
//! ```text
//! pnpm --filter cadre build
//! node - <<'EOF'
//! import { formatEvent } from "./packages/cli/dist/index.js";
//! const ev = (kind, data) => ({ type: "session.event", sessionId: "s", seq: 0, ts: "T",
//!                               event: { kind, data } });
//! console.log(formatEvent(ev("tool_call", { name: 42 })));
//! EOF
//! ```
//!
//! This was deliberately **not** a test that shells out to `node`, even while it could have been.
//! The `rust (daemon crates)` CI job runs `cargo test --workspace` over `crates/` with no pnpm
//! install and no built `dist/`, so a test that invoked the TypeScript would either fail there or —
//! far worse — skip itself and go green. That choice is what left this file still meaningful after
//! the package it measured was removed: a pinned measurement fails loudly when this port drifts,
//! where a test that shelled out would now do nothing at all.

use cadre_cli::verbs::session_format::format_event;
use cadre_protocol::generated::{SessionEvent, SessionEventEvent};
use serde_json::Value;

fn event(kind: &str, data: Option<Value>) -> SessionEvent {
    SessionEvent {
        vendor_timestamp: None,
        event: SessionEventEvent {
            data,
            kind: serde_json::from_value(Value::String(kind.to_string()))
                .expect("a kind this build knows"),
        },
        request_id: None,
        seq: 0,
        session_id: "s".into(),
        ts: "T".into(),
        r#type: SessionEvent::TYPE.into(),
    }
}

/// Thirty-six inputs through `formatEvent`, and the exact line the TypeScript printed for each.
///
/// The interesting third of the table is the bottom two blocks: a `data` that is not an object at
/// all, and a field whose type is not the one the arm expects. Those are the rows a typed Rust
/// port would have failed or silently blanked, and they are the rows no TypeScript test covers —
/// `format.test.ts` asserts six lines, all of them well-formed.
#[test]
fn format_event_matches_the_typescript_line_for_line() {
    let cases: &[(&str, Option<Value>, &str)] = &[
        // --- the six rows `format.test.ts` itself asserts ---
        (
            "assistant_text",
            Some(serde_json::json!({ "text": "hello" })),
            "hello",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": "Bash" })),
            "⚙ Bash",
        ),
        (
            "tool_result",
            Some(serde_json::json!({ "toolCallId": "t-1" })),
            "✓ t-1",
        ),
        (
            "permission_request",
            Some(serde_json::json!({ "tool": "Bash" })),
            "? Bash",
        ),
        (
            "status",
            Some(serde_json::json!({ "phase": "spawned" })),
            "· spawned",
        ),
        (
            "error",
            Some(serde_json::json!({ "message": "boom" })),
            "✖ boom",
        ),
        // --- the arms it does not reach ---
        (
            "transcript_line",
            Some(serde_json::json!({ "text": "line" })),
            "line",
        ),
        (
            "permission_withdrawn",
            Some(serde_json::json!({ "requestId": "r-1", "reason": "the client left" })),
            "↩ r-1 withdrawn: the client left",
        ),
        // --- the three kinds that fall to `default` ---
        (
            "user_message",
            Some(serde_json::json!({})),
            "· user_message",
        ),
        (
            "approval_resolved",
            Some(serde_json::json!({})),
            "· approval_resolved",
        ),
        (
            "binding_changed",
            Some(serde_json::json!({})),
            "· binding_changed",
        ),
        // --- every `?? fallback`, reached by omitting the field ---
        ("assistant_text", Some(serde_json::json!({})), ""),
        ("tool_call", Some(serde_json::json!({})), "⚙ tool"),
        ("tool_result", Some(serde_json::json!({})), "✓ "),
        (
            "permission_request",
            Some(serde_json::json!({})),
            "? permission",
        ),
        ("status", Some(serde_json::json!({})), "· status"),
        ("error", Some(serde_json::json!({})), "✖ error"),
        (
            "permission_withdrawn",
            Some(serde_json::json!({})),
            "↩  withdrawn: it can no longer be answered",
        ),
        // --- `data` absent, null, or not an object: indexed anyway, never refused ---
        ("tool_call", None, "⚙ tool"),
        ("tool_call", Some(Value::Null), "⚙ tool"),
        (
            "tool_call",
            Some(serde_json::json!("a bare string")),
            "⚙ tool",
        ),
        ("tool_call", Some(serde_json::json!(42)), "⚙ tool"),
        ("tool_call", Some(serde_json::json!(true)), "⚙ tool"),
        ("tool_call", Some(serde_json::json!([1, 2, 3])), "⚙ tool"),
        // --- `String(x)` on a field of the wrong type ---
        ("tool_call", Some(serde_json::json!({ "name": 42 })), "⚙ 42"),
        (
            "tool_call",
            Some(serde_json::json!({ "name": 1.5 })),
            "⚙ 1.5",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": true })),
            "⚙ true",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": false })),
            "⚙ false",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": { "a": 1 } })),
            "⚙ [object Object]",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": ["a", "b"] })),
            "⚙ a,b",
        ),
        (
            "tool_call",
            Some(serde_json::json!({ "name": ["a", null, "b"] })),
            "⚙ a,,b",
        ),
        ("tool_call", Some(serde_json::json!({ "name": [] })), "⚙ "),
        // --- `??` is nullish, not falsy ---
        ("status", Some(serde_json::json!({ "phase": 0 })), "· 0"),
        (
            "status",
            Some(serde_json::json!({ "phase": false })),
            "· false",
        ),
        ("status", Some(serde_json::json!({ "phase": "" })), "· "),
        (
            "status",
            Some(serde_json::json!({ "phase": null })),
            "· status",
        ),
    ];

    assert_eq!(cases.len(), 36, "the measurement covered 36 inputs");
    for (kind, data, want) in cases {
        let got = format_event(&event(kind, data.clone()));
        assert_eq!(
            &got.as_str(),
            want,
            "formatEvent({kind}, {}) — the TypeScript printed {want:?}",
            data.clone().unwrap_or(Value::Null)
        );
    }
}
