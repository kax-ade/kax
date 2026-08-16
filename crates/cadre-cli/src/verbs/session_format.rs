//! One session event, one line — a port of `packages/cli/src/format.ts`.
//!
//! Twenty-six lines of TypeScript, and almost all of the porting risk is in the four characters
//! `String(…)`. Every arm reads an *untyped* field off `event.data` and stringifies it with
//! JavaScript's rules, so the fidelity question is not "which arm" but "what does `String(x)` do
//! to a JSON value a Rust `match` would have refused to look at". See [`js_string`].
//!
//! # `EventKind` stays a closed enum, deliberately
//!
//! `EventKind` (`protocol/src/events.ts:17`) has no `.catch()`, so a `session.event` carrying a
//! kind this build does not know **fails the whole frame's decode** and is silently dropped at the
//! transport boundary. Measured in
//! `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md` §1: `kind:"brand_new"` → the frame
//! is rejected.
//!
//! That makes the TypeScript's `default: return \`· ${kind}\`` arm **unreachable for genuinely
//! unknown kinds** — it exists only for the three kinds that are in the enum but have no case of
//! their own (`user_message`, `approval_resolved`, `binding_changed`). Typing `kind` as a `String`
//! in Rust would have been the obvious choice, since this function only matches on it, and it would
//! have quietly *improved* on the original: a future daemon's new kind would start printing
//! `· some_new_kind` on a terminal where the TypeScript printed nothing at all. Using
//! [`EventKind`] keeps the refusal where it is, and the `_` arm below keeps meaning what the
//! TypeScript's `default` means.

use cadre_protocol::generated::{EventKind, SessionEvent};
use serde_json::Value;

/// Render one `session.event` the way `formatEvent` does.
#[must_use]
pub fn format_event(event: &SessionEvent) -> String {
    // `const d = (data ?? {}) as Record<string, unknown>` — and note what the cast permits: a
    // `data` that is a string, a number or an array is *not* rejected, it is indexed, and every
    // lookup on it yields `undefined`. [`field`] reproduces that by only ever reading an object.
    let d = event.event.data.as_ref();
    match event.event.kind {
        EventKind::AssistantText | EventKind::TranscriptLine => or_empty(field(d, "text")),
        EventKind::ToolCall => format!("⚙ {}", or_else(field(d, "name"), "tool")),
        EventKind::ToolResult => format!("✓ {}", or_empty(field(d, "toolCallId"))),
        EventKind::PermissionRequest => format!("? {}", or_else(field(d, "tool"), "permission")),
        EventKind::PermissionWithdrawn => format!(
            "↩ {} withdrawn: {}",
            or_empty(field(d, "requestId")),
            or_else(field(d, "reason"), "it can no longer be answered")
        ),
        EventKind::Status => format!("· {}", or_else(field(d, "phase"), "status")),
        EventKind::Error => format!("✖ {}", or_else(field(d, "message"), "error")),
        // `default: return \`· ${kind}\``. Reached only by the three kinds with no case of their
        // own, and spelled through serde so the printed name is by construction the one on the
        // wire — a second table here is a second thing that can drift.
        other => format!("· {}", kind_label(other)),
    }
}

/// `d.<name>`, with JavaScript's answer for a `d` that is not an object.
fn field<'a>(data: Option<&'a Value>, name: &str) -> Option<&'a Value> {
    data?.as_object()?.get(name)
}

/// `String(x ?? fallback)`.
///
/// `??` is *nullish* coalescing, not `||`: it fires for `null` and `undefined` and for nothing
/// else, so `0`, `false` and `""` all reach `String` and print themselves. An `unwrap_or` on a
/// truthiness test would silently rewrite `· 0` into `· status`.
fn or_else(value: Option<&Value>, fallback: &str) -> String {
    match value {
        None | Some(Value::Null) => fallback.to_string(),
        Some(value) => js_string(value),
    }
}

fn or_empty(value: Option<&Value>) -> String {
    or_else(value, "")
}

/// The wire spelling of an [`EventKind`], via serde rather than a hand-written table.
fn kind_label(kind: EventKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| format!("{kind:?}"))
}

/// JavaScript's `String(x)` over a JSON value.
///
/// This is the part a typed port would have got wrong without noticing, because a Rust reader's
/// instinct is `as_str().unwrap_or_default()` — which prints nothing for the three cases below
/// where the TypeScript prints something, and something misleading is easier to debug than
/// nothing.
///
/// | value | `String(x)` |
/// |---|---|
/// | `"hi"` | `hi` |
/// | `42`, `1.5` | `42`, `1.5` |
/// | `true` | `true` |
/// | `null` | `null` (unreachable through [`or_else`], which `??` intercepts first) |
/// | `[1,null,"a"]` | `1,,a` — `Array.prototype.join` renders `null` as empty |
/// | `{"a":1}` | `[object Object]` |
///
/// **The one divergence, stated rather than hidden:** number formatting agrees with JavaScript for
/// every value a session event realistically carries, but not at the extremes — JavaScript switches
/// to exponential notation at `1e21` and below `1e-7`, and Rust's float formatting does not switch
/// at the same points. Nothing in `format.ts`'s eight fields is a number at all today
/// (`text`, `name`, `toolCallId`, `tool`, `requestId`, `reason`, `phase`, `message` are all
/// strings), so this can only be reached by an adapter emitting a number where a string was
/// specified — at which point the digits differing in the 22nd place is not the reader's problem.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        // `Array.prototype.join(",")`, which is what `String(array)` calls: elements are
        // stringified recursively, and `null`/`undefined` become the empty string rather than
        // `"null"`. So `String([null])` is `""`, not `"null"` — the one place the two disagree.
        Value::Array(items) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::SessionEventEvent;

    fn ev(kind: &str, data: Value) -> SessionEvent {
        SessionEvent {
            event: SessionEventEvent {
                data: Some(data),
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

    /// `format.test.ts`'s one test, value for value.
    #[test]
    fn renders_each_event_kind_to_a_line() {
        assert_eq!(format_event(&ev("assistant_text", serde_json::json!({ "text": "hello" }))), "hello");
        assert_eq!(format_event(&ev("tool_call", serde_json::json!({ "name": "Bash" }))), "⚙ Bash");
        assert_eq!(format_event(&ev("tool_result", serde_json::json!({ "toolCallId": "t-1" }))), "✓ t-1");
        assert_eq!(format_event(&ev("permission_request", serde_json::json!({ "tool": "Bash" }))), "? Bash");
        assert_eq!(format_event(&ev("status", serde_json::json!({ "phase": "spawned" }))), "· spawned");
        assert_eq!(format_event(&ev("error", serde_json::json!({ "message": "boom" }))), "✖ boom");
    }

    /// The four arms `format.test.ts` does not reach, so the port is pinned on all eight.
    #[test]
    fn the_arms_the_typescript_test_leaves_uncovered_are_pinned_here() {
        assert_eq!(format_event(&ev("transcript_line", serde_json::json!({ "text": "line" }))), "line");
        assert_eq!(
            format_event(&ev(
                "permission_withdrawn",
                serde_json::json!({ "requestId": "r-1", "reason": "the client left" })
            )),
            "↩ r-1 withdrawn: the client left"
        );
        // The three kinds in the enum with no case of their own fall to `default`.
        for (kind, want) in [
            ("user_message", "· user_message"),
            ("approval_resolved", "· approval_resolved"),
            ("binding_changed", "· binding_changed"),
        ] {
            assert_eq!(format_event(&ev(kind, serde_json::json!({}))), want);
        }
    }

    /// Every `?? fallback` in the source, exercised by omitting the field.
    #[test]
    fn a_missing_field_falls_back_to_the_literal_the_typescript_names() {
        let empty = serde_json::json!({});
        assert_eq!(format_event(&ev("assistant_text", empty.clone())), "");
        assert_eq!(format_event(&ev("tool_call", empty.clone())), "⚙ tool");
        assert_eq!(format_event(&ev("tool_result", empty.clone())), "✓ ");
        assert_eq!(format_event(&ev("permission_request", empty.clone())), "? permission");
        assert_eq!(format_event(&ev("status", empty.clone())), "· status");
        assert_eq!(format_event(&ev("error", empty.clone())), "✖ error");
        assert_eq!(
            format_event(&ev("permission_withdrawn", empty)),
            "↩  withdrawn: it can no longer be answered"
        );
    }

    /// `data` may be absent entirely, and it may be an explicit `null` — `z.unknown()` accepts and
    /// preserves both, and `(data ?? {})` then flattens them to the same answer.
    #[test]
    fn an_absent_or_null_data_is_the_same_as_an_empty_one_rather_than_a_failure() {
        let mut absent = ev("tool_call", serde_json::json!({}));
        absent.event.data = None;
        assert_eq!(format_event(&absent), "⚙ tool");

        let null = ev("tool_call", Value::Null);
        assert_eq!(format_event(&null), "⚙ tool");
    }

    /// The looseness this port exists to preserve: `data` is `z.unknown()`, so it need not be an
    /// object at all, and the TypeScript indexes it anyway rather than refusing.
    ///
    /// Asserting the odd value **survives**: a typed `struct ToolCallData { name: String }` would
    /// have made every one of these a decode error, and `events.ts:95-98` says outright that
    /// adapters already emit payloads a typed shape would reject.
    #[test]
    fn a_data_that_is_not_an_object_is_indexed_and_yields_the_fallback_rather_than_failing() {
        for odd in [
            serde_json::json!("a bare string"),
            serde_json::json!(42),
            serde_json::json!(true),
            serde_json::json!([1, 2, 3]),
        ] {
            assert_eq!(format_event(&ev("tool_call", odd.clone())), "⚙ tool", "{odd}");
        }
    }

    /// `String(x)` on a field that is not a string. The TypeScript prints all four of these; a
    /// port reaching for `as_str()` prints none of them.
    #[test]
    fn a_field_of_the_wrong_type_is_stringified_the_way_javascript_stringifies_it() {
        let cases = [
            (serde_json::json!({ "name": 42 }), "⚙ 42"),
            (serde_json::json!({ "name": 1.5 }), "⚙ 1.5"),
            (serde_json::json!({ "name": true }), "⚙ true"),
            (serde_json::json!({ "name": false }), "⚙ false"),
            (serde_json::json!({ "name": { "a": 1 } }), "⚙ [object Object]"),
            (serde_json::json!({ "name": ["a", "b"] }), "⚙ a,b"),
            // `Array.prototype.join` renders a null element as the empty string, not as "null".
            (serde_json::json!({ "name": ["a", null, "b"] }), "⚙ a,,b"),
            (serde_json::json!({ "name": [] }), "⚙ "),
        ];
        for (data, want) in cases {
            assert_eq!(format_event(&ev("tool_call", data.clone())), want, "{data}");
        }
    }

    /// `??` is nullish, not falsy. `0`, `false` and `""` are values and must print themselves.
    #[test]
    fn a_falsy_but_present_field_is_printed_rather_than_replaced_by_the_fallback() {
        assert_eq!(format_event(&ev("status", serde_json::json!({ "phase": 0 }))), "· 0");
        assert_eq!(format_event(&ev("status", serde_json::json!({ "phase": false }))), "· false");
        assert_eq!(format_event(&ev("status", serde_json::json!({ "phase": "" }))), "· ");
        // ...and an explicit `null` *is* nullish, so it does take the fallback.
        assert_eq!(format_event(&ev("status", serde_json::json!({ "phase": null }))), "· status");
    }

    /// Parity with `z.enum([...])` and no `.catch()`, asserted so the strictness is a decision on
    /// the record rather than an accident of code generation. See the module docs.
    #[test]
    fn an_unknown_event_kind_is_undecodable_here_as_it_is_there() {
        let known = r#"{"data":{},"kind":"assistant_text"}"#;
        let unknown = r#"{"data":{},"kind":"brand_new"}"#;
        assert!(serde_json::from_str::<SessionEventEvent>(known).is_ok());
        assert!(
            serde_json::from_str::<SessionEventEvent>(unknown).is_err(),
            "an unknown kind must sink the frame, not print `· brand_new`"
        );
    }
}
