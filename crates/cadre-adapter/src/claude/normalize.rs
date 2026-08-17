//! `claude/normalize.ts` — one Claude Agent SDK message to zero or more normalized events. Pure.
//!
//! Shared with [`crate::claude_tail`]: a `result` record found in a transcript file is delegated
//! here so a line that *is* an SDK message normalizes the way the live adapter does.

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use crate::types::NormalizedEvent;

/// Map one SDK message. Anything unrecognised produces nothing — the live stream's unknown
/// messages are control-channel traffic, not conversation, and `cadre_claude_sdk::wire` already
/// carries the ones that matter.
#[must_use]
pub fn normalize_claude(raw: &Value) -> Vec<NormalizedEvent> {
    let Some(msg) = raw.as_object() else { return Vec::new() };
    match msg.get("type").and_then(Value::as_str) {
        Some("assistant") => blocks_of(raw).iter().flat_map(assistant_block).collect(),
        Some("user") => blocks_of(raw).iter().flat_map(user_block).collect(),
        Some("system") => {
            let phase = msg.get("subtype").and_then(Value::as_str).unwrap_or("system");
            vec![NormalizedEvent::new(EventKind::Status, json!({ "phase": phase }))]
        }
        Some("result") => {
            if msg.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
                let message = msg
                    .get("result")
                    .and_then(Value::as_str)
                    .or_else(|| msg.get("subtype").and_then(Value::as_str))
                    .unwrap_or("error");
                vec![NormalizedEvent::new(EventKind::Error, json!({ "message": message }))]
            } else {
                let mut data = serde_json::Map::new();
                data.insert("phase".into(), json!("result"));
                if let Some(detail) = msg.get("result") {
                    data.insert("detail".into(), detail.clone());
                }
                vec![NormalizedEvent::new(EventKind::Status, Value::Object(data))]
            }
        }
        _ => Vec::new(),
    }
}

fn blocks_of(msg: &Value) -> Vec<Value> {
    msg.get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn assistant_block(block: &Value) -> Vec<NormalizedEvent> {
    match block.get("type").and_then(Value::as_str) {
        Some("text") => vec![NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": block.get("text").cloned().unwrap_or(Value::Null) }),
        )],
        Some("tool_use") => vec![NormalizedEvent::new(
            EventKind::ToolCall,
            json!({
                "toolCallId": block.get("id").cloned().unwrap_or(Value::Null),
                "name": block.get("name").cloned().unwrap_or(Value::Null),
                "input": block.get("input").cloned().unwrap_or(Value::Null),
            }),
        )],
        _ => Vec::new(),
    }
}

fn user_block(block: &Value) -> Vec<NormalizedEvent> {
    if block.get("type").and_then(Value::as_str) != Some("tool_result") {
        return Vec::new();
    }
    let content = block.get("content");
    let output = match content {
        Some(Value::String(s)) => s.clone(),
        // `JSON.stringify(undefined)` is `undefined`, which the TypeScript then writes into the
        // event as-is. Here the absent case becomes an empty string rather than a JSON `null`,
        // because `output` is read as text downstream and the literal four characters `null` in a
        // tool result read as the tool having said so.
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
        None => String::new(),
    };
    vec![NormalizedEvent::new(
        EventKind::ToolResult,
        json!({
            "toolCallId": block.get("tool_use_id").cloned().unwrap_or(Value::Null),
            "output": output,
            "isError": block.get("is_error") == Some(&Value::Bool(true)),
        }),
    )]
}

/// The same mapping, over the **typed** message `cadre-claude-sdk` hands a live session.
///
/// Two functions rather than one because the two inputs are genuinely different objects, and
/// converting between them would be the worse choice in both directions. Re-serializing a
/// [`cadre_claude_sdk::Message`] back to a `Value` just to run [`normalize_claude`] on it would
/// allocate a JSON document per token of assistant output; parsing a transcript line into the
/// typed enum would make the *mirror* fail on any record shape the control protocol does not model,
/// and a transcript file is full of those (`attachment`, `file-history-delta`, …).
///
/// What keeps them in step is that they are asserted against each other:
/// `the_two_normalizers_agree_on_a_message_both_can_read` runs one input through both.
#[must_use]
pub fn normalize_sdk_message(msg: &cadre_claude_sdk::Message) -> Vec<NormalizedEvent> {
    use cadre_claude_sdk::{ContentBlock, Message};
    match msg {
        Message::Assistant(m) => m
            .message
            .content
            .blocks()
            .iter()
            .flat_map(|block| match block {
                ContentBlock::Text { text } => vec![NormalizedEvent::new(
                    EventKind::AssistantText,
                    json!({ "text": text }),
                )],
                ContentBlock::ToolUse { id, name, input } => vec![NormalizedEvent::new(
                    EventKind::ToolCall,
                    json!({ "toolCallId": id, "name": name, "input": input }),
                )],
                // `thinking`, `redacted_thinking` and anything the model API adds next. The SDK
                // normalizer has always dropped these; the *transcript* normalizer promotes
                // `thinking` to a status, and that difference is deliberate — see
                // `claude_tail::normalize`.
                _ => Vec::new(),
            })
            .collect(),
        Message::User(m) => m
            .message
            .content
            .blocks()
            .iter()
            .flat_map(|block| match block {
                ContentBlock::ToolResult { tool_use_id, content, is_error } => {
                    let output = match content {
                        Value::String(s) => s.clone(),
                        Value::Null => String::new(),
                        other => serde_json::to_string(other).unwrap_or_default(),
                    };
                    vec![NormalizedEvent::new(
                        EventKind::ToolResult,
                        json!({ "toolCallId": tool_use_id, "output": output, "isError": is_error }),
                    )]
                }
                _ => Vec::new(),
            })
            .collect(),
        Message::System(m) => {
            vec![NormalizedEvent::new(EventKind::Status, json!({ "phase": m.subtype }))]
        }
        Message::Result(m) => {
            if m.is_error {
                let message = m.result.clone().unwrap_or_else(|| m.subtype.clone());
                vec![NormalizedEvent::new(EventKind::Error, json!({ "message": message }))]
            } else {
                let mut data = serde_json::Map::new();
                data.insert("phase".into(), json!("result"));
                if let Some(detail) = &m.result {
                    data.insert("detail".into(), json!(detail));
                }
                vec![NormalizedEvent::new(EventKind::Status, Value::Object(data))]
            }
        }
        // A frame type the control protocol carries through unmodelled. `normalizeClaude`'s
        // `default: return []` — it is not conversation.
        Message::Other { .. } => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_two_normalizers_agree_on_a_message_both_can_read() {
        // The fence between the `Value` normalizer (transcripts) and the typed one (live SDK).
        // Without it the two drift, and the drift is invisible: each has its own test suite.
        let raw = json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [
                { "type": "text", "text": "hi" },
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "ls" } },
            ] },
        });
        // Built through the crate's own router rather than a `Deserialize` impl, because that is
        // the only way a `Message` is ever produced — `Inbound::from_value` is the routing point.
        let cadre_claude_sdk::Inbound::Message(typed) =
            cadre_claude_sdk::Inbound::from_value(raw.clone())
        else {
            panic!("the SDK wire router did not read this as a message");
        };
        assert_eq!(normalize_claude(&raw), normalize_sdk_message(&typed));
    }

    #[test]
    fn an_assistant_message_yields_one_event_per_block_in_order() {
        let events = normalize_claude(&json!({
            "type": "assistant",
            "message": { "content": [
                { "type": "text", "text": "hi" },
                { "type": "thinking", "thinking": "…" },
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "ls" } },
            ] },
        }));
        assert_eq!(events.len(), 2, "the thinking block is not SDK conversation: {events:?}");
        assert_eq!(events[0].kind, EventKind::AssistantText);
        assert_eq!(events[1].kind, EventKind::ToolCall);
        assert_eq!(events[1].data["toolCallId"], json!("t1"));
    }

    #[test]
    fn a_structured_tool_result_is_rendered_as_json_text() {
        let events = normalize_claude(&json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": [{ "type": "text", "text": "x" }], "is_error": true },
            ] },
        }));
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(events[0].data["isError"], json!(true));
        // **Compared as JSON, not as bytes**, and the reason is a trap worth naming: whether
        // `serde_json::Map` sorts its keys or preserves insertion order is decided by the
        // `preserve_order` *cargo feature*, which unifies across a workspace build. `cadre-acp`'s
        // ACP SDK turns it on, so this rendering's key order differs between
        // `cargo test -p cadre-adapter` and `cargo test --workspace`. The rendering is display
        // text and either order is correct; asserting the bytes made a sibling crate's dependency
        // able to fail this test.
        let rendered = events[0].data["output"].as_str().expect("rendered as a JSON string");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(rendered).expect("valid JSON"),
            json!([{ "type": "text", "text": "x" }])
        );
    }

    #[test]
    fn a_failed_result_becomes_an_error_and_a_successful_one_a_status() {
        let err = normalize_claude(&json!({ "type": "result", "is_error": true, "result": "boom" }));
        assert_eq!(err[0].kind, EventKind::Error);
        assert_eq!(err[0].data["message"], json!("boom"));

        let ok = normalize_claude(&json!({ "type": "result", "result": "done" }));
        assert_eq!(ok[0].kind, EventKind::Status);
        assert_eq!(ok[0].data["phase"], json!("result"));
        assert_eq!(ok[0].data["detail"], json!("done"));
    }

    #[test]
    fn a_non_object_is_not_an_event() {
        assert!(normalize_claude(&Value::Null).is_empty());
        assert!(normalize_claude(&json!("hello")).is_empty());
    }
}
