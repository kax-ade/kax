//! Antigravity `transcript.jsonl` normalizer — one JSONL step to zero or more normalized events.
//!
//! Antigravity CLI (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`)
//! and Antigravity IDE (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`)
//! write one append-only JSON object per step with `{ step_index, source, type, status, created_at, ... }`:
//!
//! ```text
//! USER_INPUT       -> user_message (extracting <USER_REQUEST>…</USER_REQUEST> when wrapped)
//! PLANNER_RESPONSE -> session_metadata (model), thinking, assistant_text, tool_call(s), error
//! GENERIC          -> tool_result paired to step_index ("agy-step-<step_index>")
//! CHECKPOINT       -> status { phase: "compacted", detail }
//! ERROR_MESSAGE    -> error { message }
//! SYSTEM_MESSAGE   -> status { phase: "system_message", detail }
//! ```
//!
//! Tool-call to tool-result pairing is stateless: when a `PLANNER_RESPONSE` at `step_index = S`
//! invokes `k` tools, Antigravity records their results at steps `S + 1 ..= S + k` (verified across
//! 4,149 real tool calls: 4,143 matched `GENERIC`, with the 6 remaining being interrupted, errored,
//! or still-running calls). Naming call `i` `agy-step-{S + 1 + i}` and each `GENERIC` step `G`
//! `agy-step-{G}` pairs every call and result even under windowed history reads and live tailing.

use cadre_protocol::generated::EventKind;
use serde_json::{json, Map, Value};

use crate::mirror::human_input::{HumanInput, InjectedSpan, InjectionKind};
use crate::mirror::transcript::{
    human_turn_with_attachments, stamped, unclassified_record, vendor_timestamp,
    TranscriptNormalizeOptions,
};
use crate::plan::{agy_step_status, plan_entries};
use crate::timestamps::VendorTimestamp;
use crate::types::NormalizedEvent;

const SCOPE: &str = "gemini-tail";

/// Extract the human's own prompt from an Antigravity `USER_INPUT` payload.
///
/// Antigravity wraps explicit prompts in `<USER_REQUEST>…</USER_REQUEST>` followed by metadata
/// tags (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, etc.). Unwrapped payloads are kept
/// verbatim (trimmed).
#[must_use]
pub fn extract_antigravity_human_input(full: &str) -> HumanInput {
    const OPEN: &str = "<USER_REQUEST>";
    const CLOSE: &str = "</USER_REQUEST>";
    if let Some(start) = full.find(OPEN) {
        let after_open = &full[start + OPEN.len()..];
        if let Some(end) = after_open.find(CLOSE) {
            let inner = after_open[..end].trim();
            let injected_chars = full.chars().count().saturating_sub(inner.chars().count());
            let injected = if injected_chars > 0 {
                vec![InjectedSpan {
                    kind: InjectionKind::SystemReminder,
                    chars: injected_chars,
                }]
            } else {
                Vec::new()
            };
            return HumanInput {
                text: inner.to_owned(),
                injected,
            };
        }
    }
    HumanInput {
        text: full.trim().to_owned(),
        injected: Vec::new(),
    }
}

/// Normalize one line from an Antigravity `transcript.jsonl` file.
#[must_use]
pub fn normalize_antigravity_transcript(
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return unclassified_record(SCOPE, line, "<unparseable>", opts, None);
    };
    normalize_antigravity_record(&parsed, line, opts)
}

/// Normalize an already-parsed Antigravity `transcript.jsonl` record.
pub(crate) fn normalize_antigravity_record(
    parsed: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    if !parsed.is_object() {
        return unclassified_record(SCOPE, line, "<non-object>", opts, Some(parsed));
    }
    stamped(
        classify_record(parsed, line, opts),
        vendor_timestamp(parsed),
    )
}

fn classify_record(
    parsed: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    match parsed.get("type").and_then(Value::as_str) {
        Some("USER_INPUT") => {
            let content = parsed.get("content").and_then(Value::as_str).unwrap_or("");
            let attachments = input_attachments(parsed);
            human_turn_with_attachments(content, extract_antigravity_human_input, attachments)
        }
        Some("PLANNER_RESPONSE") => planner_response(parsed),
        Some("GENERIC") => generic_step(parsed),
        Some("CHECKPOINT") => {
            let detail = parsed
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let data = match detail {
                Some(detail) => json!({ "phase": "compacted", "detail": detail }),
                None => json!({ "phase": "compacted" }),
            };
            vec![NormalizedEvent::new(EventKind::Status, data)]
        }
        Some("ERROR_MESSAGE") => {
            let message = parsed
                .get("error")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    parsed
                        .get("content")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                });
            match message {
                Some(message) => vec![NormalizedEvent::new(
                    EventKind::Error,
                    json!({ "message": message }),
                )],
                None => Vec::new(),
            }
        }
        Some("SYSTEM_MESSAGE") => {
            let content = parsed
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            match content {
                Some(detail) => vec![NormalizedEvent::new(
                    EventKind::Status,
                    json!({ "phase": "system_message", "detail": detail }),
                )],
                None => Vec::new(),
            }
        }
        Some(other) => unclassified_record(SCOPE, line, other, opts, Some(parsed)),
        None => unclassified_record(SCOPE, line, "undefined", opts, Some(parsed)),
    }
}

/// Extract attachments strictly from Antigravity's structured top-level `media` array.
/// Never parses paths out of `content` text so user-authored prompt text cannot mint attachment
/// evidence grants.
fn input_attachments(parsed: &Value) -> Option<Value> {
    const MAX_PATH_LEN: usize = 4096;
    let mut attachments = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();
    let mut inline_number = 0usize;

    if let Some(items) = parsed.get("media").and_then(Value::as_array) {
        for item in items {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let explicit_mime = obj
                .get("mime_type")
                .or_else(|| obj.get("mimeType"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(raw_data) = obj
                .get("data")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let (data_mime, base64) = parse_data_uri(raw_data).unwrap_or((None, raw_data));
                let media_type = explicit_mime
                    .or(data_mime)
                    .unwrap_or("application/octet-stream");
                inline_number += 1;
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("attachment-{inline_number}"));
                attachments.push(json!({
                    "mediaType": media_type,
                    "base64": base64,
                    "name": name,
                }));
                continue;
            }
            let Some(raw_uri) = obj
                .get("uri")
                .or_else(|| obj.get("path"))
                .or_else(|| obj.get("file_uri"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(path) = normalize_local_media_uri(raw_uri) else {
                continue;
            };
            if path.is_empty() || path.len() > MAX_PATH_LEN || !seen_paths.insert(path.clone()) {
                continue;
            }
            let media_type = explicit_mime.unwrap_or_else(|| infer_media_type(&path));
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| path_basename(&path));
            attachments.push(json!({
                "mediaType": media_type,
                "path": path,
                "name": name,
            }));
        }
    }

    (!attachments.is_empty()).then_some(Value::Array(attachments))
}

fn parse_data_uri(raw: &str) -> Option<(Option<&str>, &str)> {
    let rest = raw.strip_prefix("data:")?;
    let (header, data) = rest.split_once(',')?;
    let mime = header.strip_suffix(";base64")?.trim();
    if data.is_empty() {
        return None;
    }
    Some(((!mime.is_empty()).then_some(mime), data))
}

fn normalize_local_media_uri(raw: &str) -> Option<String> {
    if let Some(rest) = raw
        .strip_prefix("file://localhost/")
        .or_else(|| raw.strip_prefix("file:///"))
    {
        let decoded = percent_decode_utf8(rest);
        if is_windows_drive_path(&decoded) {
            return Some(decoded);
        }
        return Some(format!("/{decoded}"));
    }
    if raw.contains("://") {
        return None;
    }
    Some(raw.to_owned())
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_owned())
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn path_basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
}

fn infer_media_type(path: &str) -> &'static str {
    let ext = path
        .rsplit('.')
        .next()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "md" | "mdx" => "text/markdown",
        "txt" | "log" => "text/plain",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn planner_response(parsed: &Value) -> Vec<NormalizedEvent> {
    let mut events = Vec::new();
    if let Some(model) = parsed
        .get("model")
        .and_then(Value::as_str)
        .filter(|m| !m.trim().is_empty())
    {
        events.push(NormalizedEvent::new(
            EventKind::Status,
            json!({ "phase": "session_metadata", "model": model }),
        ));
    }
    if let Some(thinking) = parsed
        .get("thinking")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
    {
        events.extend(crate::claude::normalize::thinking_status(thinking));
    }
    if let Some(content) = parsed
        .get("content")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
    {
        events.push(NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": content }),
        ));
    }
    let step_index = parsed.get("step_index").and_then(Value::as_u64);
    if let Some(calls) = parsed.get("tool_calls").and_then(Value::as_array) {
        for (idx, call) in calls.iter().enumerate() {
            let Some(name) = call
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.is_empty())
            else {
                continue;
            };
            let call_id = match step_index {
                Some(step) => format!("agy-step-{}", step.saturating_add(1 + idx as u64)),
                None => format!("agy-tool-{idx}"),
            };
            let input = decode_tool_args(call.get("args"));
            let promoted_plan = (name == "update_steps").then(|| update_steps_plan(&input));
            events.push(NormalizedEvent::new(
                EventKind::ToolCall,
                json!({
                    "toolCallId": call_id,
                    "name": name,
                    "input": input,
                }),
            ));
            if let Some(Some(plan)) = promoted_plan {
                events.push(plan);
            }
        }
    }
    if let Some(error) = parsed
        .get("error")
        .and_then(Value::as_str)
        .filter(|e| !e.trim().is_empty())
    {
        events.push(NormalizedEvent::new(
            EventKind::Error,
            json!({ "message": error }),
        ));
    }
    events
}

fn update_steps_plan(input: &Value) -> Option<NormalizedEvent> {
    let steps = input.get("steps").and_then(Value::as_array)?;
    let entries = plan_entries(steps, "title", agy_step_status)?;
    Some(NormalizedEvent::new(
        EventKind::Plan,
        json!({ "entries": entries }),
    ))
}

fn generic_step(parsed: &Value) -> Vec<NormalizedEvent> {
    let error = parsed
        .get("error")
        .and_then(Value::as_str)
        .filter(|e| !e.trim().is_empty());
    let content = parsed.get("content").and_then(Value::as_str).unwrap_or("");
    let status = parsed.get("status").and_then(Value::as_str).unwrap_or("");
    let parsed_content = parse_generic_content(content);
    let is_error = error.is_some()
        || matches!(status, "ERROR" | "FAILED" | "CANCELLED" | "CANCELED")
        || parsed_content.exit_code.is_some_and(|code| code != 0);
    let output = match error {
        Some(err) if parsed_content.output.is_empty() => err.to_owned(),
        Some(err) => format!("{}\n{err}", parsed_content.output),
        None => parsed_content.output,
    };
    if let Some(step) = parsed.get("step_index").and_then(Value::as_u64) {
        if output.is_empty() && !is_error && parsed_content.exit_code.is_none() && status != "DONE"
        {
            return Vec::new();
        }
        let mut data = json!({
            "toolCallId": format!("agy-step-{step}"),
            "output": output,
            "isError": is_error,
        });
        if let Some(code) = parsed_content.exit_code {
            data["exitCode"] = json!(code);
        }
        if let Some(ms) = parsed_content.duration_ms {
            data["durationMs"] = json!(ms);
        }
        return vec![NormalizedEvent::new(EventKind::ToolResult, data)];
    }
    if let Some(err) = error {
        return vec![NormalizedEvent::new(
            EventKind::Error,
            json!({ "message": err }),
        )];
    }
    Vec::new()
}

struct ParsedGenericContent {
    output: String,
    exit_code: Option<i64>,
    duration_ms: Option<i64>,
}

/// Strip Antigravity's leading `Created At:` / `Completed At:` / `Duration:` bookkeeping lines
/// and `run_command`'s `Command exited with code N.` envelope so CADRE renders clean output,
/// exit codes, and durations matching Claude and Codex.
fn parse_generic_content(raw: &str) -> ParsedGenericContent {
    let mut rest = raw;
    let mut created_ms: Option<i64> = None;
    let mut completed_ms: Option<i64> = None;
    let mut saw_timestamp = false;

    loop {
        let (line, after) = split_first_line(rest);
        let trimmed = line.strip_suffix('\r').unwrap_or(line);
        if let Some(value) = trimmed.strip_prefix("Created At: ") {
            if let Some(ts) = VendorTimestamp::parse(value.trim()) {
                created_ms.get_or_insert_with(|| ts.epoch_millis());
                saw_timestamp = true;
                rest = after;
                continue;
            }
        } else if let Some(value) = trimmed.strip_prefix("Completed At: ") {
            if let Some(ts) = VendorTimestamp::parse(value.trim()) {
                completed_ms = Some(ts.epoch_millis());
                saw_timestamp = true;
                rest = after;
                continue;
            }
        } else if saw_timestamp && trimmed.starts_with("Duration: ") {
            rest = after;
            continue;
        }
        break;
    }

    let duration_ms = match (created_ms, completed_ms) {
        (Some(start), Some(end)) if end >= start => Some(end - start),
        _ => None,
    };

    if let Some((exit_code, output)) = parse_command_exit(rest) {
        return ParsedGenericContent {
            output,
            exit_code: Some(exit_code),
            duration_ms,
        };
    }

    if rest.starts_with("The tool's output was truncated due to being too long.") {
        const PREVIEW_MARKER: &str = "Here is a preview with the middle of the output truncated:";
        if let Some(idx) = rest.find(PREVIEW_MARKER) {
            let after_marker = &rest[idx + PREVIEW_MARKER.len()..];
            let after_line = after_marker
                .strip_prefix("\r\n")
                .or_else(|| after_marker.strip_prefix('\n'))
                .unwrap_or(after_marker);
            if let Some((exit_code, body)) = parse_command_exit(after_line) {
                let prefix = &rest[..idx + PREVIEW_MARKER.len()];
                let output = if body.is_empty() {
                    prefix.to_owned()
                } else {
                    format!("{prefix}\n{body}")
                };
                return ParsedGenericContent {
                    output,
                    exit_code: Some(exit_code),
                    duration_ms,
                };
            }
        }
    }

    ParsedGenericContent {
        output: rest.to_owned(),
        exit_code: None,
        duration_ms,
    }
}

fn split_first_line(input: &str) -> (&str, &str) {
    match input.find('\n') {
        Some(idx) => (&input[..idx], &input[idx + 1..]),
        None => (input, ""),
    }
}

fn parse_command_exit(input: &str) -> Option<(i64, String)> {
    let (first, after_first) = split_first_line(input);
    let first = first.strip_suffix('\r').unwrap_or(first);
    let code_str = first
        .strip_prefix("Command exited with code ")?
        .strip_suffix('.')?;
    let exit_code = code_str.parse::<i64>().ok()?;

    // Skip at most one blank line between the exit line and `Command output:` / `No output…`.
    let after_blank = if let Some(s) = after_first.strip_prefix("\r\n") {
        s
    } else if let Some(s) = after_first.strip_prefix('\n') {
        s
    } else {
        after_first
    };

    if after_blank.trim().is_empty() || after_blank.trim() == "No output from the command." {
        return Some((exit_code, String::new()));
    }
    if let Some(rest) = after_blank.strip_prefix("Command output:") {
        let body = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
            .unwrap_or(rest);
        return Some((exit_code, body.to_owned()));
    }
    None
}

/// Antigravity encodes each parameter in `tool_calls[].args` as a JSON string (e.g.
/// `"Path": "\"D:\\\\cadre\\\\AGENTS.md\""`, `"StartLine": "250"`). Decode each stringified JSON
/// value back into its natural JSON representation, falling back to the raw string when a field is
/// plain text.
fn decode_tool_args(args: Option<&Value>) -> Value {
    match args {
        Some(Value::Object(map)) => {
            let mut decoded = Map::with_capacity(map.len());
            for (k, v) in map {
                decoded.insert(k.clone(), decode_arg_value(v));
            }
            Value::Object(decoded)
        }
        Some(other) => other.clone(),
        None => Value::Object(Map::new()),
    }
}

fn decode_arg_value(value: &Value) -> Value {
    match value {
        Value::String(raw) => serde_json::from_str::<Value>(raw).unwrap_or_else(|_| value.clone()),
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_user_request_and_records_injected_metadata() {
        let line = serde_json::to_string(&json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": "2026-12-04T17:29:46Z",
            "content": "<USER_REQUEST>\nfix antigravity sessions\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-05T03:07:01+08:00.\n</ADDITIONAL_METADATA>"
        }))
        .unwrap();
        let events =
            normalize_antigravity_transcript(&line, &TranscriptNormalizeOptions::default());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data["text"], json!("fix antigravity sessions"));
        assert!(events[0].data.get("fullText").is_some());
        assert_eq!(
            events[0].occurred_at.as_deref(),
            Some("2026-12-04T17:29:46.000Z")
        );
    }

    #[test]
    fn normalizes_planner_response_and_pairs_generic_tool_results_by_step_index() {
        let planner = serde_json::to_string(&json!({
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "created_at": "2026-12-04T17:29:46Z",
            "model": "gemini-4-neon-high",
            "thinking": "Check AGENTS.md first.",
            "content": "Reading guidelines now.",
            "tool_calls": [
                { "name": "read_file", "args": { "Path": "\"D:\\\\cadre\\\\AGENTS.md\"", "StartLine": "250" } },
                { "name": "run_command", "args": { "CommandLine": "\"git status\"", "WaitMsBeforeAsync": "5000" } }
            ]
        }))
        .unwrap();
        let opts = TranscriptNormalizeOptions::default();
        let events = normalize_antigravity_transcript(&planner, &opts);
        assert_eq!(events.len(), 5);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("session_metadata"));
        assert_eq!(events[0].data["model"], json!("gemini-4-neon-high"));
        assert_eq!(events[1].kind, EventKind::Status);
        assert_eq!(events[1].data["phase"], json!("thinking"));
        assert_eq!(events[2].kind, EventKind::AssistantText);
        assert_eq!(events[2].data["text"], json!("Reading guidelines now."));
        assert_eq!(events[3].kind, EventKind::ToolCall);
        assert_eq!(events[3].data["toolCallId"], json!("agy-step-2"));
        assert_eq!(events[3].data["name"], json!("read_file"));
        assert_eq!(
            events[3].data["input"]["Path"],
            json!("D:\\cadre\\AGENTS.md")
        );
        assert_eq!(events[3].data["input"]["StartLine"], json!(250));
        assert_eq!(events[4].kind, EventKind::ToolCall);
        assert_eq!(events[4].data["toolCallId"], json!("agy-step-3"));
        assert_eq!(events[4].data["name"], json!("run_command"));

        let res1 = serde_json::to_string(&json!({
            "step_index": 2,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "created_at": "2026-12-04T17:29:52Z",
            "content": "Showing lines 250-461"
        }))
        .unwrap();
        let res_events = normalize_antigravity_transcript(&res1, &opts);
        assert_eq!(res_events.len(), 1);
        assert_eq!(res_events[0].kind, EventKind::ToolResult);
        assert_eq!(res_events[0].data["toolCallId"], json!("agy-step-2"));
        assert_eq!(res_events[0].data["output"], json!("Showing lines 250-461"));
        assert_eq!(res_events[0].data["isError"], json!(false));
    }

    #[test]
    fn normalizes_checkpoint_error_and_system_messages() {
        let opts = TranscriptNormalizeOptions::default();
        let checkpoint = serde_json::to_string(&json!({
            "step_index": 42,
            "source": "SYSTEM",
            "type": "CHECKPOINT",
            "status": "DONE",
            "content": "# Resuming from a compaction"
        }))
        .unwrap();
        let cp_events = normalize_antigravity_transcript(&checkpoint, &opts);
        assert_eq!(cp_events[0].kind, EventKind::Status);
        assert_eq!(cp_events[0].data["phase"], json!("compacted"));
        assert_eq!(
            cp_events[0].data["detail"],
            json!("# Resuming from a compaction")
        );

        let err = serde_json::to_string(&json!({
            "step_index": 43,
            "source": "SYSTEM",
            "type": "ERROR_MESSAGE",
            "status": "DONE",
            "error": "API error: EOF"
        }))
        .unwrap();
        let err_events = normalize_antigravity_transcript(&err, &opts);
        assert_eq!(err_events[0].kind, EventKind::Error);
        assert_eq!(err_events[0].data["message"], json!("API error: EOF"));

        let sys = serde_json::to_string(&json!({
            "step_index": 44,
            "source": "SYSTEM",
            "type": "SYSTEM_MESSAGE",
            "status": "DONE",
            "content": "Background task finished"
        }))
        .unwrap();
        let sys_events = normalize_antigravity_transcript(&sys, &opts);
        assert_eq!(sys_events[0].kind, EventKind::Status);
        assert_eq!(sys_events[0].data["phase"], json!("system_message"));
    }

    #[test]
    fn drops_unknown_record_types_and_reports_them() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |kind| sink.lock().unwrap().push(kind.to_string()));
        let line = r#"{"step_index":9,"type":"FUTURE_STEP","status":"DONE"}"#;
        assert!(normalize_antigravity_transcript(line, &opts).is_empty());
        assert_eq!(&*seen.lock().unwrap(), &["FUTURE_STEP".to_string()]);
    }

    #[test]
    fn strips_bookkeeping_headers_and_extracts_command_exit_code_and_duration() {
        let opts = TranscriptNormalizeOptions::default();
        let ok_cmd = serde_json::to_string(&json!({
            "step_index": 5,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "created_at": "2026-12-08T13:37:06+08:00",
            "content": "Created At: 2026-12-08T13:36:59+08:00\nCompleted At: 2026-12-08T13:37:06+08:00\nCommand exited with code 0.\n\nCommand output:\nhello world\n"
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&ok_cmd, &opts);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data["output"], json!("hello world\n"));
        assert_eq!(events[0].data["exitCode"], json!(0));
        assert_eq!(events[0].data["durationMs"], json!(7000));
        assert_eq!(events[0].data["isError"], json!(false));

        let fail_cmd = serde_json::to_string(&json!({
            "step_index": 6,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "content": "Created At: 2026-12-08T13:43:07+08:00\nCompleted At: 2026-12-08T13:43:08+08:00\nCommand exited with code 1.\n\nCommand output:\nfatal: bad revision\n"
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&fail_cmd, &opts);
        assert_eq!(events[0].data["output"], json!("fatal: bad revision\n"));
        assert_eq!(events[0].data["exitCode"], json!(1));
        assert_eq!(events[0].data["durationMs"], json!(1000));
        assert_eq!(events[0].data["isError"], json!(true));

        let empty_cmd = serde_json::to_string(&json!({
            "step_index": 7,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "content": "Created At: 2026-12-08T13:39:25+08:00\nCompleted At: 2026-12-08T13:39:26+08:00\nCommand exited with code 0.\n\nNo output from the command."
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&empty_cmd, &opts);
        assert_eq!(events[0].data["output"], json!(""));
        assert_eq!(events[0].data["exitCode"], json!(0));
        assert_eq!(events[0].data["durationMs"], json!(1000));
        assert_eq!(events[0].data["isError"], json!(false));

        let truncated = serde_json::to_string(&json!({
            "step_index": 8,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "content": "Created At: 2026-12-08T13:39:13+08:00\nCompleted At: 2026-12-08T13:39:18+08:00\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/output.txt.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 2.\n\nCommand output:\nfirst line\n"
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&truncated, &opts);
        assert_eq!(events[0].data["exitCode"], json!(2));
        assert_eq!(events[0].data["isError"], json!(true));
        assert_eq!(events[0].data["durationMs"], json!(5000));
        let out = events[0].data["output"].as_str().unwrap();
        assert!(out.contains("file:///tmp/output.txt"));
        assert!(out.ends_with("first line\n"));
        assert!(!out.contains("Command exited with code"));

        let canceled = serde_json::to_string(&json!({
            "step_index": 9,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "CANCELED",
            "content": "Created At: 2026-12-08T02:08:26+08:00\nCompleted At: 2026-12-08T02:08:27+08:00\nStep was canceled"
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&canceled, &opts);
        assert_eq!(events[0].data["isError"], json!(true));
        assert_eq!(events[0].data["output"], json!("Step was canceled"));
        assert_eq!(events[0].data["durationMs"], json!(1000));
    }

    #[test]
    fn promotes_update_steps_to_a_plan_event() {
        let opts = TranscriptNormalizeOptions::default();
        let line = serde_json::to_string(&json!({
            "step_index": 10,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {
                    "name": "update_steps",
                    "args": {
                        "steps": "[{\"title\":\"Read code\",\"status\":\"done\"},{\"title\":\"Fix bug\",\"status\":\"in_progress\"}]"
                    }
                }
            ]
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&line, &opts);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].kind, EventKind::ToolCall);
        assert_eq!(events[0].data["name"], json!("update_steps"));
        assert_eq!(events[1].kind, EventKind::Plan);
        assert_eq!(
            events[1].data,
            json!({
                "entries": [
                    { "content": "Read code", "priority": "medium", "status": "completed" },
                    { "content": "Fix bug", "priority": "medium", "status": "in_progress" }
                ]
            })
        );
    }

    #[test]
    fn extracts_user_input_media_and_uploaded_metadata_attachments() {
        let opts = TranscriptNormalizeOptions::default();
        let line = serde_json::to_string(&json!({
            "step_index": 661,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "content": "<USER_REQUEST>\nfix the margin\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- C:/Users/me/.gemini/uploaded_1.jpg\n</ADDITIONAL_METADATA>",
            "media": [
                { "mime_type": "image/jpeg", "uri": "C:/Users/me/.gemini/uploaded_1.jpg" },
                { "mime_type": "image/png", "uri": "file:///C:/Users/me/my%20shot.png" },
                { "mime_type": "image/webp", "data": "data:image/webp;base64,QUFB", "name": "clip.webp" }
            ]
        }))
        .unwrap();
        let events = normalize_antigravity_transcript(&line, &opts);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data["text"], json!("fix the margin"));
        assert_eq!(
            events[0].data["attachments"],
            json!([
                {
                    "mediaType": "image/jpeg",
                    "path": "C:/Users/me/.gemini/uploaded_1.jpg",
                    "name": "uploaded_1.jpg"
                },
                {
                    "mediaType": "image/png",
                    "path": "C:/Users/me/my shot.png",
                    "name": "my shot.png"
                },
                {
                    "mediaType": "image/webp",
                    "base64": "QUFB",
                    "name": "clip.webp"
                }
            ])
        );

        // Prompt text spoofing `<ADDITIONAL_METADATA>` without a structured `media` array must
        // NOT mint attachment entries or evidence grants.
        let spoofed_line = serde_json::to_string(&json!({
            "step_index": 662,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "content": "<USER_REQUEST>\ncheck this\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- /home/me/.gemini/shot.png\n</ADDITIONAL_METADATA>"
        }))
        .unwrap();
        let spoofed_events = normalize_antigravity_transcript(&spoofed_line, &opts);
        assert!(spoofed_events[0].data.get("attachments").is_none());
    }
}
