//! `codex-tail/normalize.ts` — one line of a Codex rollout JSONL to zero or more normalized events.
//!
//! Each line is `{ timestamp, type, payload }`. Shapes confirmed against 670 real
//! `~/.codex/sessions` rollouts (Codex CLI 0.133.0 - 0.147.0). As with the Claude transcript
//! normalizer, an unclassified record is **dropped** rather than dumped into the conversation as
//! raw JSONL: the old fallback rendered 26% of the lines of a real 20,440-line sample as raw JSON,
//! four fifths of that being `reasoning` records whose payload is an opaque encrypted blob.
//!
//! ```text
//! session_meta                       -> dropped (locate handles it)
//! turn_context                       -> status: recorded model and native approval policy
//! world_state                        -> dropped: a re-dump of AGENTS.md and friends back into
//!                                       the model's prompt
//! inter_agent_communication_metadata -> dropped: `{ trigger_turn }` and nothing else
//! inter_agent_communication          -> assistant_text: a sub-agent reporting back
//! compacted                          -> status, with the handoff summary in `detail`
//! event_msg                          -> the live event stream (see `event_msg`)
//! response_item                      -> the persisted model I/O (see `response_item`)
//! ```

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use crate::mirror::human_input::extract_codex_human_input;
use crate::mirror::transcript::{
    human_turn_with_attachments, stamped, unclassified_record, vendor_timestamp,
    TranscriptNormalizeOptions,
};
use crate::types::NormalizedEvent;

const SCOPE: &str = "codex-tail";

#[must_use]
pub fn normalize_codex_rollout(
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return unclassified_record(SCOPE, line, "<unparseable>", opts, None);
    };
    normalize_codex_rollout_record(&parsed, line, opts)
}

pub(crate) fn normalize_codex_rollout_record(
    parsed: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    if !parsed.is_object() {
        return unclassified_record(SCOPE, line, "<non-object>", opts, Some(parsed));
    }
    // **Issue #455.** `timestamp` is the first field of every rollout line — named in this module's
    // header since the mirror shipped, and until now read by nobody — and it is when the event
    // happened. Read once for the whole line, so no arm can be forgotten.
    stamped(classify_line(parsed, line, opts), vendor_timestamp(parsed))
}

fn classify_line(
    parsed: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    let payload = parsed.get("payload");
    match parsed.get("type").and_then(Value::as_str) {
        Some("turn_context") => {
            let mut metadata = serde_json::Map::new();
            for (source, target) in [
                ("model", "model"),
                ("approval_policy", "approvalPolicy"),
                ("effort", "reasoningEffort"),
            ] {
                if let Some(value) = payload
                    .and_then(|p| p.get(source))
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                {
                    metadata.insert(target.into(), json!(value));
                }
            }
            if metadata.is_empty() {
                Vec::new()
            } else {
                metadata.insert("phase".into(), json!("session_metadata"));
                vec![NormalizedEvent::new(
                    EventKind::Status,
                    Value::Object(metadata),
                )]
            }
        }
        Some("session_meta" | "world_state" | "inter_agent_communication_metadata") => Vec::new(),
        Some("inter_agent_communication") => {
            // Codex's multi-agent mode: a sub-agent reporting back to its parent. The text is what
            // the parent conversation shows, so it reads as assistant output.
            let text = text_of_content(payload.and_then(|p| p.get("content")));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![NormalizedEvent::new(
                    EventKind::AssistantText,
                    json!({ "text": text }),
                )]
            }
        }
        Some("compacted") => vec![NormalizedEvent::new(
            EventKind::Status,
            detailed("compacted", payload.and_then(|p| p.get("message"))),
        )],
        Some("event_msg") => event_msg(payload, line, opts, parsed),
        Some("response_item") => response_item(payload, line, opts, parsed),
        Some(kind) => unclassified_record(SCOPE, line, kind, opts, Some(parsed)),
        None => unclassified_record(SCOPE, line, "undefined", opts, Some(parsed)),
    }
}

fn detailed(phase: &str, detail: Option<&Value>) -> Value {
    match detail.and_then(Value::as_str).filter(|d| !d.is_empty()) {
        Some(detail) => json!({ "phase": phase, "detail": detail }),
        None => json!({ "phase": phase }),
    }
}

fn event_msg(
    payload: Option<&Value>,
    line: &str,
    opts: &TranscriptNormalizeOptions,
    parsed: &Value,
) -> Vec<NormalizedEvent> {
    let Some(payload) = payload.filter(|p| p.is_object()) else {
        return unclassified_record(SCOPE, line, "event_msg/<no-payload>", opts, Some(parsed));
    };
    match payload.get("type").and_then(Value::as_str) {
        Some("agent_message") => {
            let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
            if text.is_empty() {
                Vec::new()
            } else {
                vec![NormalizedEvent::new(
                    EventKind::AssistantText,
                    json!({ "text": text }),
                )]
            }
        }
        Some("user_message") => {
            // The human's turn — but not only theirs. The persisted `response_item` twin of this
            // message is dropped instead (see `response_item`) because it also carries the
            // AGENTS.md / environment context Codex injects under the user role; this event carries
            // a slice of the same problem, since 31 of 2,425 observed messages open with the
            // project's whole AGENTS.md wrapped in `<agents-instructions>` and end with the one line
            // the person actually typed.
            let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
            human_turn_with_attachments(
                text,
                extract_codex_human_input,
                user_message_attachments(payload),
            )
        }
        Some("item_completed") => {
            /*
              **Where a human turn lives on Codex 0.147 and later.**

              The `user_message` arm above is the only path to a human turn, and current Codex stopped
              writing it: the client moved to an *item* stream, and the person's turn arrives as
              `item_completed` carrying `item: { type: "UserMessage", content }`. Nothing else reaches
              `human_turn`, so a conversation held with a current Codex mirrored with **no human turns
              at all** — the reader saw the agent talking to itself, and `codex_title` had nothing to
              name the session after either.

              Measured over the 1,159 rollouts on this machine before touching this: **no rollout
              emits both** — 575 on cli 0.134.0 write `user_message` and none write the item, 105 of
              the 0.149.1 runs write the item and none write `user_message`, and the same holds for
              every version between. So handling both needs no de-duplication and no state, which
              matters because this normalizer sees one line at a time and could not de-duplicate if it
              had to. The event's text is the human's turns exactly: compared across 60 rollouts, the
              items matched the persisted `response_item` turns (preamble aside) in all 60.

              **Only `UserMessage`.** `Reasoning` and `AgentMessage` items have exact `response_item`
              twins that are already rendered — 1,082 against 1,082 and 131 against 137 — so claiming
              those here would double every paragraph the agent wrote. Anything else keeps the status
              this arm used to fall through to.
            */
            let item = payload.get("item").filter(|i| i.is_object());
            let item_kind = item.and_then(|i| i.get("type")).and_then(Value::as_str);
            // A tool that ran — an edit, a command, an image viewed — as the call a live session
            // draws for it. See `items.rs` for why this is where a current Codex's edits live.
            if let Some(events) = item.and_then(super::items::tool_item) {
                return events;
            }
            if item_kind == Some("UserMessage") {
                let content = item.and_then(|i| i.get("content"));
                let text = text_of_content(content);
                // Through `human_turn` like the event above it, so an `<agents-instructions>` wrapper
                // is stripped by the same rules rather than by a second copy of them.
                human_turn_with_attachments(
                    &text,
                    extract_codex_human_input,
                    input_attachments(content),
                )
            } else {
                vec![NormalizedEvent::new(
                    EventKind::Status,
                    json!({ "phase": "item_completed" }),
                )]
            }
        }
        Some("error") => {
            vec![NormalizedEvent::new(
                EventKind::Error,
                json!({ "message": message_of(payload) }),
            )]
        }
        Some("image_generation_end") => image_generation_end(payload),
        Some(kind @ ("task_complete" | "turn_aborted")) => {
            let mut data = json!({ "phase": kind });
            if let Some(ms) = payload.get("duration_ms").and_then(Value::as_u64) {
                data["durationMs"] = json!(ms);
            }
            vec![NormalizedEvent::new(EventKind::Status, data)]
        }
        // Recurs every turn; would spam the mirror transcript — drop it, matching the app-server
        // normalizer's convention for token-usage notifications.
        Some("token_count") => Vec::new(),
        // Lifecycle and other event types (`task_started`,
        // `thread_goal_updated`, …): surface as status, which keeps a type this build has never
        // seen visible as a named marker instead of vanishing.
        Some(kind) => vec![NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": kind }),
        )],
        // A payload with no `type` at all names nothing, so it is not a status — it is a record we
        // failed to read.
        None => unclassified_record(SCOPE, line, "event_msg/<no-type>", opts, Some(parsed)),
    }
}

/// The end of an image generation, as the result of the `image_generation_call` it finishes.
///
/// Codex writes the picture twice: as base64 in `result` (on this record *and* on the
/// `image_generation_call` twin), and as a PNG on disk at `saved_path`. Only the **path** is
/// forwarded — the same rule the call arm follows for `result`: a multi-megabyte base64 string in a
/// transcript event is bytes every subscriber pays for and nobody can read. The desktop draws the
/// image by reading `saved_path` through the daemon's `fs.readFile`, which applies the viewer's own
/// role and roots, so forwarding a path grants nothing a file link would not.
///
/// `call_id` is the call's `id` (Codex's own thread reconstruction pairs them the same way), so this
/// folds onto the tool row the call arm drew. A generation with no `saved_path` — a failure, or a
/// Codex build that stopped saving (openai/codex#28881) — still ends the call, with an empty output,
/// so the row stops spinning.
fn image_generation_end(payload: &Value) -> Vec<NormalizedEvent> {
    let Some(call_id) = payload.get("call_id").and_then(Value::as_str) else {
        return vec![NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": "image_generation_end" }),
        )];
    };
    let saved = payload
        .get("saved_path")
        .and_then(Value::as_str)
        .unwrap_or("");
    let failed = payload.get("status").and_then(Value::as_str) == Some("failed")
        || payload
            .get("failure")
            .is_some_and(|failure| !failure.is_null());
    vec![NormalizedEvent::new(
        EventKind::ToolResult,
        json!({ "toolCallId": call_id, "output": saved, "isError": failed }),
    )]
}

fn response_item(
    payload: Option<&Value>,
    line: &str,
    opts: &TranscriptNormalizeOptions,
    parsed: &Value,
) -> Vec<NormalizedEvent> {
    let Some(payload) = payload.filter(|p| p.is_object()) else {
        return unclassified_record(
            SCOPE,
            line,
            "response_item/<no-payload>",
            opts,
            Some(parsed),
        );
    };
    let call_id = payload.get("call_id").and_then(Value::as_str);
    let kind = payload.get("type").and_then(Value::as_str);
    let unclassified_here = |what: &str| {
        unclassified_record(
            SCOPE,
            line,
            &format!("response_item/{what}"),
            opts,
            Some(parsed),
        )
    };

    match kind {
        Some("message") => {
            // Only the assistant role renders. `developer` is the sandbox/skills preamble, and
            // `user` is either the AGENTS.md injection or a verbatim duplicate of an
            // `event_msg`/`user_message` (2,403 of 6,930 matched exactly across 670 real rollouts;
            // every rollout without the event_msg twin had exactly one, and it was the AGENTS.md
            // dump). Dropping it keeps human turns un-duplicated.
            if payload.get("role") != Some(&json!("assistant")) {
                return Vec::new();
            }
            let text = text_of_content(payload.get("content"));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![NormalizedEvent::new(
                    EventKind::AssistantText,
                    json!({ "text": text }),
                )]
            }
        }
        Some("agent_message") => {
            // The persisted twin of `inter_agent_communication`: a sub-agent's message, with the
            // text in an `input_text` content array.
            let text = text_of_content(payload.get("content"));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![NormalizedEvent::new(
                    EventKind::AssistantText,
                    json!({ "text": text }),
                )]
            }
        }
        Some("image_generation_call") => {
            // `result` is the generated image itself; it is deliberately not forwarded — a base64
            // PNG in a transcript event is megabytes the reader cannot use.
            let mut data = serde_json::Map::new();
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                data.insert("toolCallId".into(), json!(id));
            }
            data.insert("name".into(), json!("image_generation"));
            data.insert(
                "input".into(),
                json!({ "prompt": payload.get("revised_prompt").cloned().unwrap_or(Value::Null) }),
            );
            vec![NormalizedEvent::new(
                EventKind::ToolCall,
                Value::Object(data),
            )]
        }
        Some("reasoning") => {
            // `summary` was empty and `encrypted_content` opaque in all 3,994 observed records —
            // 20% of the sample's lines, every one of them previously a wall of base64 in the
            // transcript. An opaque record says nothing a reader can use, so it is dropped; a
            // summary, when the model is configured to emit one, becomes the same `thinking` status
            // the Claude normalizer produces.
            let text = text_of_content(payload.get("summary"));
            if text.is_empty() {
                Vec::new()
            } else {
                vec![NormalizedEvent::new(
                    EventKind::Status,
                    json!({ "phase": "thinking", "detail": text }),
                )]
            }
        }
        Some("function_call") => {
            let Some(call_id) = call_id else {
                return unclassified_here("function_call");
            };
            vec![NormalizedEvent::new(
                EventKind::ToolCall,
                json!({
                    "toolCallId": call_id,
                    "name": payload.get("name").and_then(Value::as_str).unwrap_or(""),
                    "input": parse_args(payload.get("arguments")),
                }),
            )]
        }
        Some("custom_tool_call") => {
            let Some(call_id) = call_id else {
                return unclassified_here("custom_tool_call");
            };
            // `custom_tool_call` carries a raw string body (e.g. an `apply_patch` diff), unlike
            // `function_call` whose `arguments` is a JSON string parsed into an object directly —
            // so the two shapes intentionally differ.
            vec![NormalizedEvent::new(
                EventKind::ToolCall,
                json!({
                    "toolCallId": call_id,
                    "name": payload.get("name").and_then(Value::as_str).unwrap_or(""),
                    "input": { "input": payload.get("input").cloned().unwrap_or(Value::Null) },
                }),
            )]
        }
        Some("tool_search_call") => {
            let Some(call_id) = call_id else {
                return unclassified_here("tool_search_call");
            };
            vec![NormalizedEvent::new(
                EventKind::ToolCall,
                json!({
                    "toolCallId": call_id,
                    "name": "tool_search",
                    "input": payload.get("arguments").cloned().unwrap_or(Value::Null),
                }),
            )]
        }
        // No `call_id`, but an `id` — the same id the `WebSearch` item that follows it carries, which
        // `items.rs` turns into this call's result. Without it the row could never be answered and
        // read as running for ever. An id-less one (an older build) still renders, unpaired.
        Some("web_search_call") => {
            let mut data = json!({
                "name": "web_search",
                "input": payload.get("action").cloned().unwrap_or(Value::Null),
            });
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                data["toolCallId"] = json!(id);
            }
            vec![NormalizedEvent::new(EventKind::ToolCall, data)]
        }
        Some(kind @ ("function_call_output" | "custom_tool_call_output")) => {
            let Some(call_id) = call_id else {
                return unclassified_here(kind);
            };
            // `isError` is conservatively false: rollout output records do not expose an exit code,
            // unlike the app-server normalizer which derives one.
            vec![NormalizedEvent::new(
                EventKind::ToolResult,
                json!({
                    "toolCallId": call_id,
                    "output": output_text(payload.get("output")),
                    "isError": false,
                }),
            )]
        }
        Some("tool_search_output") => {
            let Some(call_id) = call_id else {
                return unclassified_here("tool_search_output");
            };
            vec![NormalizedEvent::new(
                EventKind::ToolResult,
                json!({
                    "toolCallId": call_id,
                    "output": json_of(payload.get("tools")),
                    "isError": false,
                }),
            )]
        }
        other => unclassified_here(other.unwrap_or("undefined")),
    }
}

/// A tool output is a plain string (57,069 of 66,564 observed) or an array of parts (9,495):
/// `input_text` parts carrying the text, and `input_image` parts carrying a base64 data URL — 792
/// outputs are *nothing but* images. The array form used to fall through to raw JSON, so those data
/// URLs already reached the transcript; they are now replaced by an `[input_image]` marker rather
/// than copied into an event, while the text parts render normally.
fn output_text(output: Option<&Value>) -> String {
    match output {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts.iter().map(part_text).collect::<Vec<_>>().join("\n"),
        // No non-string, non-array output was observed. JSON is the right rendering for one if it
        // appears: `tool_result.output` is a tool payload, where structured data belongs — unlike
        // the conversation, where raw JSON was the bug.
        other => json_of(other),
    }
}

fn part_text(part: &Value) -> String {
    let Some(object) = part.as_object() else {
        return part.to_string();
    };
    match object.get("text").and_then(Value::as_str) {
        Some(text) => text.to_string(),
        None => format!(
            "[{}]",
            object.get("type").and_then(Value::as_str).unwrap_or("part")
        ),
    }
}

/// Joins the text from a Codex message `content` array. Real assistant content is an array of
/// `{ type: "output_text", text }`; user/developer content uses `input_text`.
/// Joined here rather than in each caller, and `pub(crate)` because `codex_title`'s second tier
/// reads the same `content` array off a raw `response_item` — see that function.
pub(crate) fn text_of_content(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn user_message_attachments(payload: &Value) -> Option<Value> {
    const MAX_PATH_LEN: usize = 4096;
    let mut attachments = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();
    let mut image_number = 0usize;

    if let Some(paths) = payload.get("local_images").and_then(Value::as_array) {
        for value in paths {
            let Some(path) = value
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= MAX_PATH_LEN)
            else {
                continue;
            };
            if seen_paths.insert(path.to_owned()) {
                attachments.push(json!({ "mediaType": "image/*", "path": path }));
            }
        }
    }

    if let Some(images) = payload.get("images").and_then(Value::as_array) {
        for value in images {
            let Some(raw) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            if let Some((header, base64)) = raw.split_once(',') {
                if let Some(media_type) = header
                    .strip_prefix("data:")
                    .and_then(|s| s.strip_suffix(";base64"))
                {
                    if !base64.is_empty() {
                        image_number += 1;
                        attachments.push(json!({
                            "mediaType": media_type,
                            "base64": base64,
                            "name": format!("image-{image_number}"),
                        }));
                        continue;
                    }
                }
            }
            if raw.len() <= MAX_PATH_LEN
                && !raw.contains("://")
                && seen_paths.insert(raw.to_owned())
            {
                attachments.push(json!({ "mediaType": "image/*", "path": raw }));
            }
        }
    }

    (!attachments.is_empty()).then_some(Value::Array(attachments))
}

fn input_attachments(content: Option<&Value>) -> Option<Value> {
    let parts = content?.as_array()?;
    let mut image_number = 0;
    let attachments: Vec<Value> = parts.iter().filter_map(|part| {
        let object = part.as_object()?;
        let kind = object.get("type")?.as_str()?;
        if kind == "local_image" {
            let path = object.get("path")?.as_str()?;
            if path.is_empty() || path.len() > 4096 { return None; }
            return Some(json!({ "mediaType": "image/*", "path": path }));
        }
        if !matches!(kind, "input_image" | "image") { return None; }
        let raw = object.get("image_url").or_else(|| object.get("data"))?.as_str()?;
        let (header, base64) = raw.split_once(',')?;
        let media_type = header.strip_prefix("data:")?.strip_suffix(";base64")?;
        image_number += 1;
        Some(json!({ "mediaType": media_type, "base64": base64, "name": format!("image-{}", image_number) }))
    }).collect();
    (!attachments.is_empty()).then_some(Value::Array(attachments))
}

fn json_of(value: Option<&Value>) -> String {
    value
        .and_then(|v| serde_json::to_string(v).ok())
        .unwrap_or_default()
}

/// `function_call.arguments` is a JSON string; parse it, else keep it raw.
fn parse_args(args: Option<&Value>) -> Value {
    match args {
        Some(Value::String(text)) => {
            serde_json::from_str::<Value>(text).unwrap_or_else(|_| json!({ "raw": text }))
        }
        Some(other) => other.clone(),
        None => Value::Null,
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

    fn normalize(value: serde_json::Value) -> Vec<NormalizedEvent> {
        normalize_codex_rollout(&value.to_string(), &TranscriptNormalizeOptions::default())
    }

    #[test]
    fn an_image_generation_end_is_the_calls_result_carrying_the_saved_path_not_the_bytes() {
        let events = normalize(json!({
            "type": "event_msg",
            "payload": {
                "type": "image_generation_end",
                "call_id": "ig_0d2f5883",
                "status": "completed",
                "revised_prompt": "a sprite",
                "result": "iVBORw0KGgoAAAANSUhEUgAA…",
                "saved_path": "/home/me/.codex/generated_images/s1/ig_0d2f5883.png",
            },
        }));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(
            events[0].data,
            json!({
                "toolCallId": "ig_0d2f5883",
                "output": "/home/me/.codex/generated_images/s1/ig_0d2f5883.png",
                "isError": false,
            })
        );
        assert!(!events[0].data.to_string().contains("iVBOR"));
    }

    #[test]
    fn a_failed_image_generation_still_ends_its_call_as_an_error_with_no_path() {
        let events = normalize(json!({
            "type": "event_msg",
            "payload": {
                "type": "image_generation_end",
                "call_id": "ig_1",
                "status": "failed",
                "result": "",
                "failure": { "message": "blocked" },
            },
        }));
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(
            events[0].data,
            json!({ "toolCallId": "ig_1", "output": "", "isError": true })
        );
    }

    #[test]
    fn the_opaque_reasoning_records_that_were_a_fifth_of_the_sample_are_dropped() {
        // 3,994 observed records, every one previously a wall of base64 in the transcript.
        let events = normalize(json!({
            "type": "response_item",
            "payload": { "type": "reasoning", "summary": [], "encrypted_content": "AAAA…" },
        }));
        assert!(events.is_empty());
    }

    #[test]
    fn a_reasoning_summary_becomes_the_same_thinking_status_the_claude_normalizer_produces() {
        let events = normalize(json!({
            "type": "response_item",
            "payload": { "type": "reasoning", "summary": [{ "type": "summary_text", "text": "planning" }] },
        }));
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("thinking"));
        assert_eq!(events[0].data["detail"], json!("planning"));
    }

    #[test]
    fn a_user_role_response_item_is_dropped_so_human_turns_are_not_duplicated() {
        // 2,403 of 6,930 matched an `event_msg` twin exactly; the rest were the AGENTS.md dump.
        let events = normalize(json!({
            "type": "response_item",
            "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "hello" }] },
        }));
        assert!(events.is_empty());
    }

    #[test]
    fn a_user_message_event_separates_the_agents_dump_from_what_the_person_typed() {
        let events = normalize(json!({
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "message": "<agents-instructions>all of AGENTS.md</agents-instructions>\n\nrun the tests",
            },
        }));
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data["text"], json!("run the tests"));
        assert_eq!(
            events[0].data["injected"][0]["kind"],
            json!("agents_instructions")
        );
    }

    /// Codex 0.147 and later carry the human turn as an **item**, not as `user_message`.
    ///
    /// Measured before this arm existed: of 1,159 rollouts on this machine, 109 use the item form and
    /// **none** uses both, so the two paths cannot double-count. Without this the whole conversation
    /// mirrored with no human turns in it.
    #[test]
    fn an_item_completed_user_message_is_the_human_turn_on_a_current_codex() {
        let events = normalize_codex_rollout(
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"item\":{\"type\":\"UserMessage\",\"id\":\"i-1\",\"content\":[{\"type\":\"text\",\"text\":\"<agents-instructions>all of AGENTS.md</agents-instructions>\\n\\nrun the tests\"}]}}}",
            &TranscriptNormalizeOptions::default(),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        // The same injection rules as the event form: the AGENTS.md wrapper is not the turn.
        assert_eq!(
            events[0].data.get("text").and_then(|v| v.as_str()),
            Some("run the tests")
        );
    }

    /// **Only `UserMessage`.** `AgentMessage` and `Reasoning` items have exact `response_item` twins
    /// that are already rendered (131 against 137, and 1,082 against 1,082), so treating them here
    /// would print every agent paragraph twice.
    #[test]
    fn an_item_completed_agent_message_is_not_claimed_a_second_time() {
        let events = normalize_codex_rollout(
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"item\":{\"type\":\"AgentMessage\",\"id\":\"i-2\",\"content\":[{\"type\":\"text\",\"text\":\"on it\"}]}}}",
            &TranscriptNormalizeOptions::default(),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::Status);
    }

    fn item_completed(item: Value) -> Vec<NormalizedEvent> {
        normalize(
            json!({ "type": "event_msg", "payload": { "type": "item_completed", "item": item } }),
        )
    }

    /// **The edit a current Codex makes, which used to render as "Used exec".** The shape is a real
    /// rollout's (CLI 0.162.1): the changes are keyed by path, and the diff is `unified_diff` for an
    /// update and `content` for an add or delete. It becomes the `fileChange` pair the live driver
    /// emits, in the live spelling, so the client draws the diff and the round's "Edited" card.
    #[test]
    fn a_file_change_item_becomes_the_file_change_pair_a_live_session_emits() {
        let events = item_completed(json!({
            "type": "FileChange",
            "id": "exec-b9496",
            "status": "completed",
            "changes": {
                "/p/a.rs": { "type": "update", "unified_diff": "@@ -1 +1 @@\n-a\n+b\n", "move_path": null },
                "/p/new.rs": { "type": "add", "content": "fn main() {}\n" },
                "/p/old.rs": { "type": "delete", "content": "gone\n" },
            },
            "stdout": "Success.",
            "stderr": "",
        }));
        let changes = json!([
            { "path": "/p/a.rs", "kind": { "type": "update", "move_path": null }, "diff": "@@ -1 +1 @@\n-a\n+b\n" },
            { "path": "/p/new.rs", "kind": { "type": "add" }, "diff": "fn main() {}\n" },
            { "path": "/p/old.rs", "kind": { "type": "delete" }, "diff": "gone\n" },
        ]);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, EventKind::ToolCall);
        assert_eq!(
            events[0].data,
            json!({ "toolCallId": "exec-b9496", "name": "fileChange", "input": { "changes": changes } })
        );
        assert_eq!(events[1].kind, EventKind::ToolResult);
        assert_eq!(
            events[1].data,
            json!({ "toolCallId": "exec-b9496", "output": "completed", "isError": false, "changes": changes })
        );
    }

    /// A September `exec_command` that ran `apply_patch <<'PATCH'` writes its item under the shell
    /// call's own id. The `fileChange` pair takes a suffixed id, so it neither steals that call's
    /// result nor is mistaken for it.
    #[test]
    fn a_file_change_under_a_shell_calls_id_is_given_an_id_of_its_own() {
        let events = item_completed(json!({
            "type": "FileChange", "id": "call_abc", "status": "completed",
            "changes": { "/p/a.rs": { "type": "update", "unified_diff": "@@ -1 +1 @@\n-a\n+b\n", "move_path": null } },
        }));
        assert_eq!(events[0].data["toolCallId"], json!("call_abc:fileChange"));
        assert_eq!(events[1].data["toolCallId"], json!("call_abc:fileChange"));
    }

    /// A command a code-mode cell ran, as the `commandExecution` the live driver emits — with the
    /// vendor's parse renamed to the live `commandActions`, the exit code that decides `isError`, and
    /// Rust's `{secs, nanos}` as `durationMs`.
    #[test]
    fn a_nested_command_becomes_a_command_execution_with_its_parse_and_exit_code() {
        let events = item_completed(json!({
            "type": "CommandExecution",
            "id": "exec-548f",
            "command": ["/bin/zsh", "-lc", "sed -n '1,185p' src/a.tsx"],
            "cwd": "file:///repo",
            "parsed_cmd": [{ "type": "read", "cmd": "sed -n '1,185p' src/a.tsx", "name": "a.tsx", "path": "src/a.tsx" }],
            "status": "failed",
            "aggregated_output": "sed: src/a.tsx: No such file",
            "exit_code": 1,
            "duration": { "secs": 2, "nanos": 500_000_000 },
        }));
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[0].data,
            json!({
                "toolCallId": "exec-548f",
                "name": "commandExecution",
                "input": {
                    "command": "sed -n '1,185p' src/a.tsx",
                    "cwd": "/repo",
                    "commandActions": [{ "type": "read", "command": "sed -n '1,185p' src/a.tsx", "name": "a.tsx", "path": "src/a.tsx" }],
                },
            })
        );
        assert_eq!(
            events[1].data,
            json!({
                "toolCallId": "exec-548f",
                "output": "sed: src/a.tsx: No such file",
                "isError": true,
                "exitCode": 1,
                "durationMs": 2500,
            })
        );
    }

    /// A nested command whose item states no verdict -- no exit code, no `completed` status -- is not
    /// drawn as a success, because commit and PR attribution read `isError: false` as "it ran".
    #[test]
    fn a_command_item_with_no_verdict_is_not_a_success() {
        let result = |item: Value| item_completed(item)[1].data["isError"].clone();
        let base = json!({ "type": "CommandExecution", "id": "exec-1", "command": ["git", "commit"],
            "aggregated_output": "[main abc1234] x" });
        assert_eq!(result(base.clone()), json!(true), "no exit code, no status");
        let mut declined = base.clone();
        declined["status"] = json!("declined");
        assert_eq!(result(declined), json!(true), "declined");
        let mut completed = base.clone();
        completed["status"] = json!("completed");
        assert_eq!(
            result(completed),
            json!(false),
            "completed with no exit code"
        );
        let mut zero = base;
        zero["exit_code"] = json!(0);
        assert_eq!(result(zero), json!(false), "exit 0");
    }

    /// A command whose item carries a `call_…` id is the `exec_command` row the rollout already drew;
    /// a second row would print every command twice.
    #[test]
    fn a_direct_commands_item_is_not_drawn_a_second_time() {
        let events = item_completed(json!({
            "type": "CommandExecution", "id": "call_xyz", "command": ["ls"], "exit_code": 0,
        }));
        assert!(events.is_empty());
    }

    #[test]
    fn a_viewed_image_becomes_a_view_image_call_on_its_path() {
        let events = item_completed(json!({
            "type": "ImageView", "id": "exec-52171", "path": "file:///repo/shot.png",
        }));
        assert_eq!(
            events[0].data,
            json!({ "toolCallId": "exec-52171", "name": "view_image", "input": { "path": "/repo/shot.png" } })
        );
        assert_eq!(events[1].kind, EventKind::ToolResult);
    }

    /// A web search used to be a call with no id, so nothing could answer it and the row read as
    /// running for ever. The call now carries its `id`, and the `WebSearch` item after it ends it.
    #[test]
    fn a_web_search_call_is_answered_by_its_item() {
        let call = normalize(json!({
            "type": "response_item",
            "payload": {
                "type": "web_search_call", "id": "ws_092", "status": "completed",
                "action": { "type": "search", "query": "rust stable" },
            },
        }));
        assert_eq!(call[0].data["toolCallId"], json!("ws_092"));
        let result = item_completed(json!({
            "type": "WebSearch", "id": "ws_092", "query": "rust stable",
            "action": { "type": "search", "query": "rust stable" },
        }));
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].kind, EventKind::ToolResult);
        assert_eq!(result[0].data["toolCallId"], json!("ws_092"));
    }

    #[test]
    fn a_lifecycle_event_this_build_has_never_seen_stays_visible_as_a_named_status() {
        let events = normalize(
            json!({ "type": "event_msg", "payload": { "type": "a_new_lifecycle_event" } }),
        );
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("a_new_lifecycle_event"));
    }

    #[test]
    fn a_payload_with_no_type_is_a_record_we_failed_to_read_not_a_status() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |t| sink.lock().unwrap().push(t.to_string()));
        let line = json!({ "type": "event_msg", "payload": { "message": "x" } }).to_string();
        assert!(normalize_codex_rollout(&line, &opts).is_empty());
        assert_eq!(&*seen.lock().unwrap(), &["event_msg/<no-type>".to_string()]);
    }

    #[test]
    fn token_counts_are_dropped_because_they_recur_every_turn() {
        assert!(normalize(json!({
            "type": "event_msg",
            "payload": { "type": "token_count", "info": { "total": 1 } },
        }))
        .is_empty());
    }

    #[test]
    fn function_call_arguments_are_parsed_and_a_bad_one_is_kept_raw() {
        let ok = normalize(json!({
            "type": "response_item",
            "payload": { "type": "function_call", "call_id": "c1", "name": "shell", "arguments": "{\"cmd\":\"ls\"}" },
        }));
        assert_eq!(ok[0].data["input"], json!({ "cmd": "ls" }));

        let bad = normalize(json!({
            "type": "response_item",
            "payload": { "type": "function_call", "call_id": "c1", "name": "shell", "arguments": "not json" },
        }));
        assert_eq!(bad[0].data["input"], json!({ "raw": "not json" }));
    }

    #[test]
    fn a_custom_tool_call_keeps_its_raw_body_rather_than_parsing_it() {
        // An `apply_patch` diff is not JSON, and the two shapes intentionally differ.
        let events = normalize(json!({
            "type": "response_item",
            "payload": { "type": "custom_tool_call", "call_id": "c1", "name": "apply_patch", "input": "*** Begin Patch" },
        }));
        assert_eq!(
            events[0].data["input"],
            json!({ "input": "*** Begin Patch" })
        );
    }

    #[test]
    fn an_image_only_tool_output_becomes_a_marker_rather_than_a_data_url() {
        // 792 outputs are nothing but images; the data URLs used to reach the transcript.
        let events = normalize(json!({
            "type": "response_item",
            "payload": {
                "type": "function_call_output",
                "call_id": "c1",
                "output": [{ "type": "input_image", "image_url": "data:image/png;base64,AAAA" }],
            },
        }));
        assert_eq!(events[0].data["output"], json!("[input_image]"));
    }

    #[test]
    fn a_generated_image_is_reported_as_a_call_without_its_megabytes() {
        let events = normalize(json!({
            "type": "response_item",
            "payload": { "type": "image_generation_call", "id": "g1", "revised_prompt": "a cat", "result": "AAAA…" },
        }));
        assert_eq!(events[0].kind, EventKind::ToolCall);
        assert_eq!(events[0].data["input"], json!({ "prompt": "a cat" }));
        assert!(events[0].data.get("result").is_none());
    }

    #[test]
    fn a_call_record_with_no_call_id_is_unclassified_rather_than_given_an_empty_key() {
        // An id-less call cannot be paired with its result, so inventing one would produce a
        // tool_call nothing can ever answer.
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |t| sink.lock().unwrap().push(t.to_string()));
        let line =
            json!({ "type": "response_item", "payload": { "type": "function_call", "name": "x" } })
                .to_string();
        assert!(normalize_codex_rollout(&line, &opts).is_empty());
        assert_eq!(
            &*seen.lock().unwrap(),
            &["response_item/function_call".to_string()]
        );
    }

    #[test]
    fn session_bookkeeping_records_are_dropped() {
        for kind in [
            "session_meta",
            "turn_context",
            "world_state",
            "inter_agent_communication_metadata",
        ] {
            assert!(
                normalize(json!({ "type": kind, "payload": {} })).is_empty(),
                "{kind}"
            );
        }
    }

    #[test]
    fn mirror_metadata_preserves_the_recorded_codex_model() {
        let events = normalize(
            json!({ "type": "turn_context", "payload": { "model": "gpt-5.6-sol", "approval_policy": "never", "effort": "high" } }),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].data,
            json!({ "phase": "session_metadata", "model": "gpt-5.6-sol", "approvalPolicy": "never", "reasoningEffort": "high" })
        );
    }

    /// **Issue #455.** The line's `timestamp` — named in this module's header since the mirror
    /// shipped and never read until now — is when the event happened. Measured over 40 real
    /// rollouts: present on 1,271 of 1,271 records, every one in this 24-character `…Z` form.
    #[test]
    fn a_lines_own_timestamp_is_what_the_event_happened_at() {
        let events = normalize(json!({
            "type": "event_msg",
            "timestamp": "2026-08-24T09:07:53.994Z",
            "payload": { "type": "agent_message", "message": "done" },
        }));
        assert_eq!(events[0].kind, EventKind::AssistantText);
        assert_eq!(
            events[0].occurred_at.as_deref(),
            Some("2026-08-24T09:07:53.994Z")
        );
    }

    /// A stamp this build cannot read degrades to "ask the clock" rather than dropping the event or
    /// putting a string on the wire that `SessionEventMsg.ts` would refuse.
    #[test]
    fn a_stamp_this_build_cannot_read_leaves_the_clock_to_answer() {
        for timestamp in [
            Value::Null,
            json!("later"),
            json!(1_755_000_000_000_i64),
            json!(""),
        ] {
            let events = normalize(json!({
                "type": "event_msg",
                "timestamp": timestamp,
                "payload": { "type": "agent_message", "message": "done" },
            }));
            assert_eq!(events.len(), 1, "the event survives {timestamp}");
            assert_eq!(events[0].occurred_at, None, "{timestamp}");
        }
        let bare = normalize(
            json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "done" } }),
        );
        assert_eq!(bare[0].occurred_at, None);
    }

    #[test]
    fn a_compaction_carries_its_handoff_summary() {
        let events =
            normalize(json!({ "type": "compacted", "payload": { "message": "we did X" } }));
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["detail"], json!("we did X"));
    }

    #[test]
    fn event_msg_user_message_extracts_local_and_inline_images() {
        let events = normalize(json!({
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "message": "look at these",
                "local_images": ["C:/Temp/paste.png"],
                "images": ["data:image/jpeg;base64,QUFB"]
            }
        }));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data["text"], json!("look at these"));
        assert_eq!(
            events[0].data["attachments"],
            json!([
                { "mediaType": "image/*", "path": "C:/Temp/paste.png" },
                { "mediaType": "image/jpeg", "base64": "QUFB", "name": "image-1" }
            ])
        );
    }
}
