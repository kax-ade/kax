//! Render a session event — originally ported from `packages/cli/src/format.ts`.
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
        EventKind::PermissionRequest => {
            let mut rendered = format!(
                "? {}",
                approval_text(&or_else(field(d, "tool"), "permission"))
            );
            if let Some(input) = field(d, "input").filter(|input| !input.is_null()) {
                rendered.push('\n');
                rendered.push_str(&approval_text(&input.to_string()));
            }
            rendered
        }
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

/// Keep the full action readable without letting it control the terminal or reorder the prompt.
pub(super) fn approval_text(value: &str) -> String {
    let mut rendered = String::new();
    for ch in value.chars() {
        if ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
            rendered.push_str(&format!("\\u{:04x}", u32::from(ch)));
        } else {
            rendered.push(ch);
        }
    }
    rendered
}

/// `d.<name>`, with JavaScript's answer for a `d` that is not an object.
///
/// `pub(crate)` because `session-client.ts` and `run.ts` read `event.data` with exactly these
/// rules and must not grow a second copy of them: they are the same four characters of
/// `String(d.x ?? y)`, over the same `z.unknown()` payload, and a divergence between two copies
/// would be invisible until an adapter emitted a field of an unexpected type.
pub(crate) fn field<'a>(data: Option<&'a Value>, name: &str) -> Option<&'a Value> {
    data?.as_object()?.get(name)
}

/// `d.<name> === "<literal>"` — JavaScript's `===`, which is `false` for every non-string.
///
/// `session-client.ts:85` (`d.phase === "spawned"`), `run.ts:269/283` and
/// `session-client.ts:118` (`d.decision === "allow"`) all do this, and the parity inventory calls
/// it out: "strict equality against a `Value`, so a numeric `phase` never matches". A port that
/// stringified first would match `phase: 0` against `"0"`.
pub(crate) fn strictly_equals(value: Option<&Value>, literal: &str) -> bool {
    matches!(value, Some(Value::String(found)) if found == literal)
}

/// `String(a ?? b ?? fallback)` — a nullish chain, for `session-client.ts:119`'s
/// `String(d.name ?? d.userId ?? "?")`.
pub(crate) fn or_chain(first: Option<&Value>, second: Option<&Value>, fallback: &str) -> String {
    match first {
        None | Some(Value::Null) => or_else(second, fallback),
        Some(value) => js_string(value),
    }
}

/// `String(x ?? fallback)`.
///
/// `??` is *nullish* coalescing, not `||`: it fires for `null` and `undefined` and for nothing
/// else, so `0`, `false` and `""` all reach `String` and print themselves. An `unwrap_or` on a
/// truthiness test would silently rewrite `· 0` into `· status`.
pub(crate) fn or_else(value: Option<&Value>, fallback: &str) -> String {
    match value {
        None | Some(Value::Null) => fallback.to_string(),
        Some(value) => js_string(value),
    }
}

pub(crate) fn or_empty(value: Option<&Value>) -> String {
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
/// Numbers go through [`js_number`], which is not the same as `serde_json`'s own formatting — see
/// there for the six measured values where they disagree.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number(n),
        Value::String(s) => s.clone(),
        // `Array.prototype.join(",")`, which is what `String(array)` calls: elements are
        // stringified recursively, and `null`/`undefined` become the empty string rather than
        // `"null"`. So `String([null])` is `""`, not `"null"` — the one place the two disagree.
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// ECMAScript's `Number::toString(10)`, which `serde_json`'s own `Display` is **not**.
///
/// An earlier draft of this file wrote `n.to_string()` and a comment claiming the two agreed
/// "for every value a session event realistically carries", differing only past the 22nd digit.
/// An independent review disputed it and the measurement settled it: they disagree on **six of
/// nine** probed values, and the disagreements start at `1.0`, not at any extreme. The two tests
/// that existed used `42` and `1.5` — the two that happen to agree — so they passed over the bug.
///
/// | JSON | JavaScript `String(x)` | `serde_json::Number::to_string` |
/// |---|---|---|
/// | `1.0` | `1` | `1.0` |
/// | `100.0` | `100` | `100.0` |
/// | `-0.0` | `0` | `-0.0` |
/// | `1e20` | `100000000000000000000` | `1e+20` |
/// | `1e-6` | `0.000001` | `1e-6` |
/// | `1e21` | `1e+21` | `1e+21` |
/// | `42`, `1.5` | `42`, `1.5` | `42`, `1.5` |
///
/// The spec's algorithm is stated over the **shortest** decimal digit string `s` of length `k`
/// and an exponent `n` with `s × 10^(n−k) = m`. Rust's `{:e}` is that shortest round-trip form,
/// so the digits and the exponent come from the standard library and only the four placement
/// rules are written out here — which is the part that decides whether `1e20` prints as digits or
/// as an exponent.
fn js_number(number: &serde_json::Number) -> String {
    // A JSON integer is stored as an integer and prints as one on both sides; going through the
    // float path would be a lossy detour for the commonest case.
    if let Some(int) = number.as_i64() {
        return int.to_string();
    }
    if let Some(uint) = number.as_u64() {
        return uint.to_string();
    }
    number.as_f64().map_or_else(|| number.to_string(), js_f64)
}

fn js_f64(value: f64) -> String {
    // `value == 0.0` is true for `-0.0` as well, which is the point: JavaScript prints negative
    // zero as `0`, and a `-0.0` leaking into a log line is a puzzle nobody needs.
    if value == 0.0 {
        return "0".to_string();
    }
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    // Rust's `LowerExp` for `f64` is the shortest representation that round-trips, which is
    // exactly the spec's `s` and `n`. Reimplementing shortest-digit selection would be a dtoa.
    let exponential = format!("{:e}", value.abs());
    let (mantissa, exponent) = exponential
        .split_once('e')
        .expect("LowerExp always emits an exponent");
    let digits: String = mantissa.chars().filter(|ch| *ch != '.').collect();
    let k = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    // The spec's `n`: the position of the decimal point relative to the digit string.
    let n = exponent
        .parse::<i32>()
        .expect("LowerExp emits a decimal exponent")
        + 1;

    let formatted = if k <= n && n <= 21 {
        // Integral, and short enough to write out: digits then `n - k` zeros. This is the rule
        // that makes `1e20` print as twenty-one characters of digits and `1e21` not.
        format!(
            "{digits}{}",
            "0".repeat(usize::try_from(n - k).unwrap_or(0))
        )
    } else if 0 < n && n <= 21 {
        let (whole, fraction) = digits.split_at(usize::try_from(n).unwrap_or(0));
        format!("{whole}.{fraction}")
    } else if -6 < n && n <= 0 {
        // The leading-zeros form, down to `1e-6`. At `1e-7` the spec switches to an exponent,
        // which is why the bound is `-6 <` and not `-7 <=`.
        format!("0.{}{digits}", "0".repeat(usize::try_from(-n).unwrap_or(0)))
    } else {
        let e = n - 1;
        let e_sign = if e >= 0 { "+" } else { "-" };
        if k == 1 {
            format!("{digits}e{e_sign}{}", e.abs())
        } else {
            let (first, rest) = digits.split_at(1);
            format!("{first}.{rest}e{e_sign}{}", e.abs())
        }
    };
    format!("{sign}{formatted}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::SessionEventEvent;

    fn ev(kind: &str, data: Value) -> SessionEvent {
        SessionEvent {
            vendor_timestamp: None,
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
        assert_eq!(
            format_event(&ev(
                "assistant_text",
                serde_json::json!({ "text": "hello" })
            )),
            "hello"
        );
        assert_eq!(
            format_event(&ev("tool_call", serde_json::json!({ "name": "Bash" }))),
            "⚙ Bash"
        );
        assert_eq!(
            format_event(&ev(
                "tool_result",
                serde_json::json!({ "toolCallId": "t-1" })
            )),
            "✓ t-1"
        );
        assert_eq!(
            format_event(&ev(
                "permission_request",
                serde_json::json!({ "tool": "Bash" })
            )),
            "? Bash"
        );
        assert_eq!(
            format_event(&ev("status", serde_json::json!({ "phase": "spawned" }))),
            "· spawned"
        );
        assert_eq!(
            format_event(&ev("error", serde_json::json!({ "message": "boom" }))),
            "✖ boom"
        );
    }

    #[test]
    fn permission_requests_show_the_action_and_escape_terminal_controls() {
        let input = serde_json::json!({
            "command": "godot --headless --path /games/neon --editor --quit",
            "cwd": "/games/neon",
            "reason": "导入资源\u{1b}[2J\nthen export\u{009b}2J\u{009d}0;spoof\u{007f}",
        });
        let rendered = format_event(&ev(
            "permission_request",
            serde_json::json!({
                "tool": "item/commandExecution/requestApproval", "input": input,
            }),
        ));
        let escaped = input
            .to_string()
            .replace('\u{009b}', "\\u009b")
            .replace('\u{009d}', "\\u009d")
            .replace('\u{007f}', "\\u007f");
        assert_eq!(
            rendered,
            format!("? item/commandExecution/requestApproval\n{escaped}")
        );
        assert!(rendered.contains("导入资源"));
        assert!(!rendered.chars().any(|c| c.is_control() && c != '\n'));
        assert!(!rendered.contains('\u{1b}'));
        assert!(rendered.contains("godot --headless"));
    }

    #[test]
    fn permission_names_and_commands_cannot_reorder_or_control_the_terminal() {
        let rendered = format_event(&ev(
            "permission_request",
            serde_json::json!({
                "tool": "Bash\u{1b}[2J\u{009b}2J\u{202e}spoof",
                "input": {"command": "echo \u{202e}abc\u{2066}def\u{2069}"},
            }),
        ));
        assert_eq!(rendered, "? Bash\\u001b[2J\\u009b2J\\u202espoof\n{\"command\":\"echo \\u202eabc\\u2066def\\u2069\"}");
    }

    /// The four arms `format.test.ts` does not reach, so the port is pinned on all eight.
    #[test]
    fn the_arms_the_typescript_test_leaves_uncovered_are_pinned_here() {
        assert_eq!(
            format_event(&ev(
                "transcript_line",
                serde_json::json!({ "text": "line" })
            )),
            "line"
        );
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
        assert_eq!(
            format_event(&ev("permission_request", empty.clone())),
            "? permission"
        );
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
            assert_eq!(
                format_event(&ev("tool_call", odd.clone())),
                "⚙ tool",
                "{odd}"
            );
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
            (
                serde_json::json!({ "name": { "a": 1 } }),
                "⚙ [object Object]",
            ),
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
        assert_eq!(
            format_event(&ev("status", serde_json::json!({ "phase": 0 }))),
            "· 0"
        );
        assert_eq!(
            format_event(&ev("status", serde_json::json!({ "phase": false }))),
            "· false"
        );
        assert_eq!(
            format_event(&ev("status", serde_json::json!({ "phase": "" }))),
            "· "
        );
        // ...and an explicit `null` *is* nullish, so it does take the fallback.
        assert_eq!(
            format_event(&ev("status", serde_json::json!({ "phase": null }))),
            "· status"
        );
    }

    /// `String(x)` on a **number**, across every boundary in ECMAScript's `Number::toString`.
    ///
    /// This test exists because the two before it did not discriminate: they used `42` and `1.5`,
    /// which are the two values where `serde_json`'s formatting and JavaScript's happen to agree,
    /// so they went green over a `js_string` that printed `1.0` for `1.0` and `1e+20` for `1e20`.
    /// An independent review found it; the right-hand column below is `String(x)` measured in node
    /// on 2026-08-16, and the left is the **JSON source text**, since `1.0` and `-0.0` cannot be
    /// written as Rust `json!` literals without losing the distinction that matters.
    #[test]
    fn a_number_is_stringified_by_ecmascripts_rules_and_not_by_serdes() {
        let cases = [
            // The rows a naive `n.to_string()` gets wrong. All six were measured both ways.
            ("1.0", "1"),
            ("100.0", "100"),
            ("-0.0", "0"),
            ("1e20", "100000000000000000000"),
            ("1e-6", "0.000001"),
            ("1e-5", "0.00001"),
            // The rows it gets right, kept so a "fix" that broke them would be caught.
            ("42", "42"),
            ("1.5", "1.5"),
            ("-1.5", "-1.5"),
            ("0.1", "0.1"),
            // The two switch-over points: `1e21` upward and `1e-7` downward go exponential.
            ("1e21", "1e+21"),
            ("1e-7", "1e-7"),
            ("1.234e-7", "1.234e-7"),
            // Extremes, because the placement rules are stated in terms of unbounded exponents.
            ("5e-324", "5e-324"),
            ("1.7976931348623157e308", "1.7976931348623157e+308"),
        ];
        for (source, want) in cases {
            let data: Value =
                serde_json::from_str(&format!(r#"{{"name":{source}}}"#)).expect("json");
            assert_eq!(
                format_event(&ev("tool_call", data)),
                format!("⚙ {want}"),
                "String({source}) is {want:?} in JavaScript"
            );
        }
    }

    /// The one number divergence [`js_number`] cannot close, pinned where it is visible.
    ///
    /// `serde_json`'s float parser is **one ULP low** for an integer literal too large for `u64`.
    /// Measured: `123456789012345678901234` parses to `1.2345678901234567e23` through
    /// `serde_json`, and to `1.2345678901234569e23` through Rust's own `str::parse::<f64>()` —
    /// which is the correctly-rounded value, and the one both JavaScript and Python produce.
    ///
    /// This is upstream of anything here: by the time [`format_event`] holds a `Value` the source
    /// text is gone, so the digits cannot be recovered. It is pinned rather than papered over
    /// because the alternative — dropping the case — would leave the port claiming a fidelity it
    /// does not have, and because this test is where a future `serde_json` fix will announce
    /// itself.
    #[test]
    fn a_number_too_large_for_u64_is_one_ulp_off_because_serde_json_parses_it_that_way() {
        let source = "123456789012345678901234";
        let data: Value = serde_json::from_str(&format!(r#"{{"name":{source}}}"#)).expect("json");
        // **Both** spellings are accepted, and that is the point rather than a hedge.
        //
        // Which one `serde_json` produces is decided by its `float_roundtrip` feature, and cargo
        // unifies features across a build: `cadre-protocol`'s dev-dependency `jsonschema` turns it
        // on, so this test passed under `-p cadre-cli` and failed under `cargo test --workspace`
        // — a red suite in CI, from a crate this one does not depend on and an assertion about a
        // value neither crate controls.
        //
        // The divergence is still pinned, which is what this test is for: if `serde_json` ever
        // parses this correctly by default, the low spelling disappears from this list and the
        // reason to keep the case goes with it.
        let formatted = format_event(&ev("tool_call", data));
        assert!(
            matches!(
                formatted.as_str(),
                // serde_json without `float_roundtrip`: one ULP low.
                "⚙ 1.2345678901234567e+23"
                // ...and with it: the correctly-rounded value, which is what JavaScript prints.
                    | "⚙ 1.2345678901234569e+23"
            ),
            "unexpected rendering of a number too large for u64: {formatted}"
        );
        assert_eq!(
            source.parse::<f64>().map(js_f64).as_deref(),
            Ok("1.2345678901234569e+23"),
            "what JavaScript prints, and what this formatter produces given the right f64 — so \
             the gap is the parser's and not this module's"
        );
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
