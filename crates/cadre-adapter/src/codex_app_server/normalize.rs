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
        "turn/failed" => {
            let error = params.get("error").unwrap_or(params);
            vec![NormalizedEvent::new(EventKind::Error, json!({ "message": message_of(error) }))]
        }
        "error" => {
            vec![NormalizedEvent::new(EventKind::Error, json!({ "message": message_of(params) }))]
        }
        "item/started" => item_started(params.get("item")),
        "item/completed" => item_completed(params.get("item")),
        // A method this build has never seen. Dropped rather than surfaced, matching the
        // TypeScript: the app-server stream carries per-token and per-frame chatter that is not
        // conversation, and a status per unknown method would flood a transcript. The transcript
        // mirror is the channel that reports unknowns, because there a dropped record is content.
        _ => Vec::new(),
    }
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

fn message_of(value: &Value) -> String {
    match value.get("message").and_then(Value::as_str) {
        Some(message) => message.to_string(),
        None => value.to_string(),
    }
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

    #[test]
    fn a_turn_failure_is_an_error_carrying_the_vendors_own_message() {
        let events = normalize_app_server_notification(
            "turn/failed",
            &json!({ "error": { "message": "rate limited" } }),
        );
        assert_eq!(events[0].kind, EventKind::Error);
        assert_eq!(events[0].data["message"], json!("rate limited"));
    }

    #[test]
    fn an_unknown_method_produces_nothing() {
        assert!(normalize_app_server_notification("some/new/method", &json!({})).is_empty());
    }
}
