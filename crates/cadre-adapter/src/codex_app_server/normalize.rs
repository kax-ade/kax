//! `codex-app-server/normalize.ts` — one app-server `ServerNotification` to normalized events. Pure.

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use crate::types::NormalizedEvent;

#[must_use]
pub fn normalize_app_server_notification(method: &str, params: &Value) -> Vec<NormalizedEvent> {
    match method {
        // Streaming token deltas are dropped; the full message is emitted once on `item/completed`
        // (the GUI renders each event as a separate transcript line).
        "item/agentMessage/delta" => Vec::new(),
        "turn/started" | "thread/started" => {
            vec![NormalizedEvent::new(EventKind::Status, json!({ "phase": method }))]
        }
        "turn/completed" => vec![NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": method, "detail": params }),
        )],
        // A turn failure arrives as `error`, below. There is no `turn/failed`: the branch that
        // used to be here was written against codex-cli 0.133 and the notification does not exist
        // at `contract::RECORDED_AGAINST` — `generate-json-schema` emits no mention of the name
        // anywhere. It read `error.message` off the params, which is exactly what `error_text`
        // reads and less than it reads, so nothing it could have shown is lost.
        "error" => {
            vec![NormalizedEvent::new(EventKind::Error, json!({ "message": error_text(params) }))]
        }
        "item/started" => item_started(params.get("item")),
        "item/completed" => item_completed(params.get("item")),
        // The agent's checklist. Codex has emitted this all along and CADRE dropped it, so a Codex
        // session showed no plan at all while Claude and every ACP agent showed one — the gap was
        // in this match, not on the wire.
        "turn/plan/updated" => turn_plan_updated(params),
        // Dropped for the reason `item/agentMessage/delta` is, and here the reason is stronger. A
        // `plan` event is a **replacement**: a reader takes the entries it is given as the whole
        // plan. A delta that arrived without the base it amends would therefore not read as
        // "nothing changed" but as "the plan is now these two steps", i.e. as the agent having
        // abandoned everything else. `turn/plan/updated` carries the full list, so nothing is lost.
        "item/plan/delta" => Vec::new(),
        // A method this build has never seen. Dropped rather than surfaced, matching the
        // TypeScript: the app-server stream carries per-token and per-frame chatter that is not
        // conversation, and a status per unknown method would flood a transcript. The transcript
        // mirror is the channel that reports unknowns, because there a dropped record is content.
        _ => Vec::new(),
    }
}

/// `turn/plan/updated` → a `plan` event.
///
/// The payload is `TurnPlanUpdatedNotification`: `plan` is a list of `PlanItemArg`, each `{step,
/// status}`, beside an optional `explanation`. Read off the shipped binary rather than assumed —
/// `struct PlanItemArg with 2 elements`, `struct TurnPlanUpdatedNotification with 4 elements`.
///
/// The three rules here are [`crate::claude::normalize::todo_write_plan`]'s, deliberately, because
/// the two feed one event kind and two nearly-identical mappings is how they come to disagree:
///
/// - **`plan` absent or not an array yields nothing**, never `entries: []`. The protocol defines an
///   empty list as *the plan is now empty*, so coercing a malformed payload into one would tell a
///   reader the agent abandoned its checklist.
/// - **An unrecognised status becomes `pending`.** `PlanEntryStatus` is an open enum, so a novel
///   value would survive the wire — but it would survive as something no client can draw, whereas
///   `pending` is drawable and is the honest reading of "not reported as started or finished".
///
/// **`inProgress` is renamed, not passed through**, and this is the one place the two vendors
/// genuinely differ. `TurnPlanStepStatus` is `pending | inProgress | completed` — camelCase, read
/// off the generated schema — while `PlanEntryStatus` is ACP's and spells the middle one
/// `in_progress`. Passing the vendor's spelling along would land in the open enum intact and be
/// drawn by nobody, so a step the model reported as *running* would render as *not started*. It
/// would also do so silently, which is why the rename is asserted by its own test rather than left
/// to the fallback that would otherwise swallow it.
/// - **`priority` is `medium`.** Codex has no per-step priority and `PlanEntry` requires the field.
///
/// `explanation` is dropped: `PlanData` carries entries and nothing else, and the alternative —
/// widening the protocol for a field one of three providers sends — is the kind of vendor bulge the
/// vocabulary is meant to avoid. It is prose *about* the plan, and the plan is what this is.
fn turn_plan_updated(params: &Value) -> Vec<NormalizedEvent> {
    let Some(plan) = params.get("plan").and_then(Value::as_array) else { return Vec::new() };
    let entries: Vec<Value> = plan
        .iter()
        .filter_map(|item| {
            let step = item.get("step")?.as_str()?;
            let status = match item.get("status").and_then(Value::as_str) {
                Some("inProgress") => "in_progress",
                Some(known @ ("pending" | "completed")) => known,
                _ => "pending",
            };
            Some(json!({ "content": step, "priority": "medium", "status": status }))
        })
        .collect();
    // Every item was unreadable though the list was not empty: that is a payload this build does not
    // understand, not a cleared plan, and the two must not look the same to a reader.
    if entries.is_empty() && !plan.is_empty() {
        return Vec::new();
    }
    vec![NormalizedEvent::new(EventKind::Plan, json!({ "entries": entries }))]
}

fn item_started(item: Option<&Value>) -> Vec<NormalizedEvent> {
    let Some(item) = item.filter(|i| i.is_object()) else { return Vec::new() };
    if item.get("type") != Some(&json!("commandExecution")) {
        return Vec::new();
    }
    vec![NormalizedEvent::new(
        EventKind::ToolCall,
        json!({
            "toolCallId": item.get("id").cloned().unwrap_or(Value::Null),
            "name": "commandExecution",
            "input": { "command": item.get("command").cloned().unwrap_or(Value::Null) },
        }),
    )]
}

fn item_completed(item: Option<&Value>) -> Vec<NormalizedEvent> {
    let Some(item) = item.filter(|i| i.is_object()) else { return Vec::new() };
    match item.get("type").and_then(Value::as_str) {
        Some("agentMessage") => vec![NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": item.get("text").and_then(Value::as_str).unwrap_or("") }),
        )],
        Some("commandExecution") => vec![NormalizedEvent::new(
            EventKind::ToolResult,
            json!({
                "toolCallId": item.get("id").cloned().unwrap_or(Value::Null),
                "output": item.get("aggregatedOutput").and_then(Value::as_str).unwrap_or(""),
                // Derived from the exit code when there is one — which is what makes this
                // normalizer's `isError` real, unlike the rollout mirror's, where the record does
                // not carry one.
                "isError": item.get("exitCode").and_then(Value::as_i64).is_some_and(|c| c != 0),
            }),
        )],
        _ => Vec::new(),
    }
}

/// What a person should read when an `error` notification arrives.
///
/// `ErrorNotification` has **no top-level `message`** — the text lives in the `TurnError` under
/// `error`, whose only required member is `message` — so reading `params.message` fell through to
/// stringifying the whole frame and put a JSON blob where the error text belongs.
///
/// Three fields carry information and only two of them are for a human:
///
/// - `error.message` is the vendor's own sentence, and is what this returns.
/// - `error.additionalDetails` is an optional second string, and is appended when set. It is the
///   only place the *particular* failure appears — `message` is the category — so dropping it
///   would throw away the half a reader needs to act.
/// - `error.codexErrorInfo` is deliberately **not** shown. It is a machine classification
///   (`usageLimitExceeded`, or `{"httpConnectionFailed":{"httpStatusCode":502}}`), it restates in
///   camel case what `message` says in prose, and rendering its object variants into a transcript
///   line would be this very defect in miniature.
///
/// `willRetry` is required and is not a detail: "the turn failed" asks the user to do something and
/// "the turn failed, and Codex is trying again" asks them to wait. It is marked on the text rather
/// than added as a sibling field because the transcript renders `message` and nothing else, so a
/// structured flag would be information no one ever sees.
///
/// # The fallback, and why it is *only* a fallback
///
/// A wall of JSON beats losing the error entirely, so an unreadable payload still reaches the user
/// — as the narrowest thing that was still recognisable, and **undecorated**. Two rules make that
/// honest rather than a hedge:
///
/// - No `error` member at all is a frame this build has never seen, and the whole frame is printed.
///   It is deliberately *not* retried as `params.message`: that is the off-schema path this fix
///   exists to remove, and fishing at it here would leave the read alive where `CONTRACT` can no
///   longer see it.
/// - Neither string readable under `error` prints the `TurnError`, and nothing is appended to it.
///   Appending would duplicate the `additionalDetails` the JSON already shows and stop the result
///   being readable as JSON, which is the one thing the fallback is for.
fn error_text(params: &Value) -> String {
    let Some(error) = params.get("error") else { return params.to_string() };
    let string = |key| error.get(key).and_then(Value::as_str).unwrap_or_default().trim();
    let mut text = match (string("message"), string("additionalDetails")) {
        ("", "") => return error.to_string(),
        (message, "") => message.to_string(),
        // A vendor that set only the detail still said something. An empty `message` is
        // schema-legal, and `": …"` is a transcript line that opens with punctuation.
        ("", details) => details.to_string(),
        (message, details) => format!("{message}: {details}"),
    };
    if params.get("willRetry").and_then(Value::as_bool) == Some(true) {
        text.push_str(" (retrying)");
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_deltas_are_dropped_and_the_whole_message_arrives_once() {
        assert!(normalize_app_server_notification(
            "item/agentMessage/delta",
            &json!({ "delta": "he" })
        )
        .is_empty());
        let done = normalize_app_server_notification(
            "item/completed",
            &json!({ "item": { "type": "agentMessage", "text": "hello" } }),
        );
        assert_eq!(done[0].kind, EventKind::AssistantText);
        assert_eq!(done[0].data["text"], json!("hello"));
    }

    #[test]
    fn a_command_execution_pairs_a_call_with_a_result_on_the_same_id() {
        // The pairing is the whole value of the id: a result whose call id does not match is a
        // result the client cannot attach to anything.
        let started = normalize_app_server_notification(
            "item/started",
            &json!({ "item": { "type": "commandExecution", "id": "c1", "command": "ls" } }),
        );
        assert_eq!(started[0].data["toolCallId"], json!("c1"));
        let completed = normalize_app_server_notification(
            "item/completed",
            &json!({ "item": { "type": "commandExecution", "id": "c1", "aggregatedOutput": "a\nb", "exitCode": 0 } }),
        );
        assert_eq!(completed[0].data["toolCallId"], json!("c1"));
        assert_eq!(completed[0].data["isError"], json!(false));
    }

    #[test]
    fn a_non_zero_exit_code_makes_the_result_an_error_and_a_missing_one_does_not() {
        let failed = normalize_app_server_notification(
            "item/completed",
            &json!({ "item": { "type": "commandExecution", "id": "c1", "exitCode": 2 } }),
        );
        assert_eq!(failed[0].data["isError"], json!(true));
        let unknown = normalize_app_server_notification(
            "item/completed",
            &json!({ "item": { "type": "commandExecution", "id": "c1" } }),
        );
        assert_eq!(unknown[0].data["isError"], json!(false));
    }

    /// One real `ErrorNotification` at the recorded build: the text lives in `error.message`, and
    /// there is no top-level `message` at all.
    fn error_notification(message: &str, will_retry: bool) -> Value {
        json!({
            "error": { "message": message, "codexErrorInfo": "serverOverloaded" },
            "threadId": "t-1",
            "turnId": "turn-1",
            "willRetry": will_retry,
        })
    }

    #[test]
    fn an_error_notification_shows_the_vendors_text_and_not_a_json_blob() {
        let frame = error_notification("model overloaded", false);
        let events = normalize_app_server_notification("error", &frame);
        assert_eq!(events[0].kind, EventKind::Error);
        assert_eq!(events[0].data["message"], json!("model overloaded"));
    }

    #[test]
    fn a_retry_is_told_apart_from_a_failure_the_user_has_to_act_on() {
        // `willRetry` is required on every `ErrorNotification`, and "failed" and "failed, retrying"
        // ask different things of the person reading the transcript.
        let frame = error_notification("model overloaded", true);
        let retrying = normalize_app_server_notification("error", &frame);
        assert_eq!(retrying[0].data["message"], json!("model overloaded (retrying)"));
    }

    #[test]
    fn the_vendors_extra_detail_reaches_the_user_when_there_is_any() {
        let events = normalize_app_server_notification(
            "error",
            &json!({
                "error": { "message": "request failed", "additionalDetails": "HTTP 502" },
                "threadId": "t-1", "turnId": "turn-1", "willRetry": false,
            }),
        );
        assert_eq!(events[0].data["message"], json!("request failed: HTTP 502"));
    }

    #[test]
    fn a_shape_this_build_does_not_know_still_reaches_the_user_as_json() {
        // The fallback stays: a wall of JSON beats losing the error entirely. It just stops being
        // the normal path.
        let events =
            normalize_app_server_notification("error", &json!({ "somethingNew": "surprise" }));
        assert_eq!(events[0].kind, EventKind::Error);
        assert_eq!(events[0].data["message"], json!(r#"{"somethingNew":"surprise"}"#));
    }

    #[test]
    fn an_unreadable_error_prints_as_json_and_is_not_decorated() {
        // The half the previous test cannot reach: a well-formed envelope around a `TurnError` this
        // build cannot read. The JSON has to survive as JSON — appending `(retrying)` to it would
        // repeat what the blob already says and stop it parsing.
        let events = normalize_app_server_notification(
            "error",
            &json!({
                "error": { "codexErrorInfo": { "httpConnectionFailed": {} } },
                "threadId": "t-1", "turnId": "turn-1", "willRetry": true,
            }),
        );
        let message = events[0].data["message"].as_str().expect("text");
        assert_eq!(message, r#"{"codexErrorInfo":{"httpConnectionFailed":{}}}"#);
        assert!(serde_json::from_str::<Value>(message).is_ok(), "the fallback must stay JSON");
    }

    #[test]
    fn a_message_the_vendor_left_empty_does_not_become_a_line_of_punctuation() {
        // `message` is required but may be the empty string, and `": HTTP 502"` or a bare
        // `" (retrying)"` is a transcript line that says nothing.
        let events = normalize_app_server_notification(
            "error",
            &json!({
                "error": { "message": "", "additionalDetails": "HTTP 502" },
                "threadId": "t-1", "turnId": "turn-1", "willRetry": false,
            }),
        );
        assert_eq!(events[0].data["message"], json!("HTTP 502"));
    }

    /// The gap this closed: a Codex session used to show no checklist at all.
    #[test]
    fn a_plan_update_becomes_a_plan_event() {
        let events = normalize_app_server_notification(
            "turn/plan/updated",
            &json!({
                "threadId": "t-1",
                "turnId": "turn-1",
                "explanation": "narrowing the search",
                "plan": [
                    { "step": "read the normalizer", "status": "completed" },
                    // The vendor's camelCase spelling, which is what the schema says arrives.
                    { "step": "wire the notification", "status": "inProgress" },
                    { "step": "test it", "status": "pending" },
                ],
            }),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::Plan);
        assert_eq!(
            events[0].data,
            json!({ "entries": [
                { "content": "read the normalizer", "priority": "medium", "status": "completed" },
                { "content": "wire the notification", "priority": "medium", "status": "in_progress" },
                { "content": "test it", "priority": "medium", "status": "pending" },
            ] })
        );
    }

    /// An empty `plan` is a *cleared* plan and must survive as one — `PlanData` defines it that way.
    #[test]
    fn an_empty_plan_is_a_cleared_plan_and_not_a_dropped_event() {
        let events = normalize_app_server_notification("turn/plan/updated", &json!({ "plan": [] }));
        assert_eq!(events.len(), 1, "an empty list means the plan is now empty; it is not nothing");
        assert_eq!(events[0].data, json!({ "entries": [] }));
    }

    /// A malformed payload is **not** a cleared plan, which is the distinction the guard exists for:
    /// emitting `entries: []` here would tell a reader the agent abandoned a checklist it still holds.
    #[test]
    fn a_plan_whose_items_are_unreadable_leaves_the_last_good_one_standing() {
        assert!(
            normalize_app_server_notification("turn/plan/updated", &json!({ "plan": [1, 2] }))
                .is_empty()
        );
        assert!(
            normalize_app_server_notification("turn/plan/updated", &json!({ "plan": "soon" }))
                .is_empty()
        );
        assert!(normalize_app_server_notification("turn/plan/updated", &json!({})).is_empty());
    }

    /// **The rename, on its own.** `TurnPlanStepStatus` is camelCase and `PlanEntryStatus` is ACP's
    /// snake_case, so a passthrough would put `inProgress` into an open enum where it renders as
    /// nothing — a running step drawn as *not started*, silently. The first version of this
    /// normalizer matched `in_progress` and had exactly that bug; the schema is what caught it.
    #[test]
    fn the_vendors_camel_case_in_progress_is_renamed_not_passed_through() {
        let events = normalize_app_server_notification(
            "turn/plan/updated",
            &json!({ "plan": [{ "step": "s", "status": "inProgress" }] }),
        );
        assert_eq!(
            events[0].data,
            json!({ "entries": [{ "content": "s", "priority": "medium", "status": "in_progress" }] })
        );
        // And the snake_case spelling is *not* accepted, because the vendor never sends it —
        // accepting both would hide a future rename behind a fallback that still looks correct.
        let snake = normalize_app_server_notification(
            "turn/plan/updated",
            &json!({ "plan": [{ "step": "s", "status": "in_progress" }] }),
        );
        assert_eq!(
            snake[0].data,
            json!({ "entries": [{ "content": "s", "priority": "medium", "status": "pending" }] })
        );
    }

    /// An unrecognised status draws as `pending` rather than riding the open enum to a client that
    /// has no glyph for it.
    #[test]
    fn an_unknown_step_status_degrades_to_pending() {
        let events = normalize_app_server_notification(
            "turn/plan/updated",
            &json!({ "plan": [{ "step": "s", "status": "deferred_until_tuesday" }] }),
        );
        assert_eq!(
            events[0].data,
            json!({ "entries": [{ "content": "s", "priority": "medium", "status": "pending" }] })
        );
    }

    /// A delta without its base would read as *the plan is now only this*, so it is dropped and the
    /// full list on `turn/plan/updated` is the only thing that moves the board.
    #[test]
    fn a_plan_delta_is_dropped() {
        assert!(
            normalize_app_server_notification("item/plan/delta", &json!({ "delta": "read the" }))
                .is_empty()
        );
    }

    #[test]
    fn an_unknown_method_produces_nothing() {
        assert!(normalize_app_server_notification("some/new/method", &json!({})).is_empty());
        // Including the one this normalizer used to handle. `turn/failed` was 0.133's name for a
        // failed turn and is not in the 0.147 schema at all, so it is now unknown like any other
        // name the vendor never sends — and re-adding the branch would be caught by
        // `every_namespaced_method_the_driver_mentions_is_in_the_contract`, not by this line.
        assert!(normalize_app_server_notification(
            "turn/failed",
            &json!({ "error": { "message": "rate limited" } })
        )
        .is_empty());
    }
}
