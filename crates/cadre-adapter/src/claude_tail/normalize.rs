//! `claude-tail/normalize.ts` — one line of a Claude Code transcript JSONL
//! (`~/.claude/projects/<slug>/<session>.jsonl`) to zero or more normalized events.
//!
//! A function of its input alone, except that it reports anything it had to drop through
//! [`TranscriptNormalizeOptions::on_unknown`].
//!
//! A transcript file is **not** the Claude Agent SDK message stream that [`crate::claude::normalize`]
//! handles: it interleaves the conversation with a dozen kinds of session bookkeeping. Anything
//! this function does not classify used to be emitted as `transcript_line` carrying the raw JSONL
//! text, which the client renders verbatim — 44% of the lines of a real 5,688-line transcript, and
//! the first three lines of *every* transcript. So the default here is silence: an unclassified
//! record is dropped (and its type logged once), and the raw text is available only under
//! `raw_unknown_lines` for debugging.
//!
//! Record types measured over 157 real transcripts (Claude Code 2.1.x, 108,861 lines; every one of
//! them classified below, none unknown), with the decision taken for each:
//!
//! ```text
//! assistant                 -> assistant_text / tool_call / status(thinking)
//! user                      -> user_message / tool_result (see `user_record`)
//! system                    -> status, or error when `level: "error"`
//! attachment                -> dropped: context injected into the model's prompt
//!                              (system-reminders, hook output, skill/agent listings), not
//!                              conversation the human sees
//! last-prompt               -> dropped: duplicate of the user turn, for resume UI
//! mode, permission-mode     -> dropped: status-bar state, rewritten every turn
//! ai-title, custom-title,
//!   agent-name              -> dropped: session-list metadata
//! queue-operation           -> dropped: the queued text is replayed as a real user turn when it
//!                              is dequeued
//! file-history-snapshot,
//!   file-history-delta      -> dropped: checkpoint/undo bookkeeping
//! worktree-state, relocated -> dropped: cwd/worktree bookkeeping
//! pr-link                   -> dropped: metadata about a PR the session opened
//! summary                   -> dropped: resume-list title (pre-2.1 transcripts)
//! result                    -> delegated to `normalize_claude` (SDK-only in practice)
//! ```

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use crate::claude::normalize::normalize_claude;
use crate::mirror::human_input::extract_claude_human_input;
use crate::mirror::transcript::{
    human_turn, report_unknown, stamped, unclassified_record, vendor_timestamp,
    TranscriptNormalizeOptions,
};
use crate::types::NormalizedEvent;

const SCOPE: &str = "claude-tail";

/// Known, deliberately silent: session bookkeeping a human never wanted in a transcript.
const DROPPED_TYPES: &[&str] = &[
    "attachment",
    "last-prompt",
    "mode",
    "permission-mode",
    "ai-title",
    "custom-title",
    "agent-name",
    "queue-operation",
    "file-history-snapshot",
    "file-history-delta",
    "worktree-state",
    "relocated",
    "pr-link",
    "summary",
];

#[must_use]
pub fn normalize_claude_transcript_line(
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        // A tailer only emits complete lines, so this is a corrupt or non-JSONL file rather than a
        // torn write. Nothing useful can be rendered from it.
        return unclassified_record(SCOPE, line, "<unparseable>", opts, None);
    };
    if !parsed.is_object() {
        return unclassified_record(SCOPE, line, "<non-object>", opts, Some(&parsed));
    }
    normalize_claude_transcript_record(&parsed, line, opts)
}

/// [`normalize_claude_transcript_line`] for a record that has already been parsed, which is how the
/// adapter avoids parsing every line twice: the thread reconstruction ([`super::thread`]) has to
/// read `uuid`/`parentUuid` before deciding whether the record is part of the conversation at all.
/// `line` is only used for the raw fallback under `raw_unknown_lines`.
#[must_use]
pub fn normalize_claude_transcript_record(
    rec: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    // **Issue #455**, and stamped here rather than inside each arm on purpose: the record's own
    // `timestamp` is a property of the *record*, so one read covers every arm — including `result`,
    // which delegates to the SDK normalizer, and the raw fallback under `raw_unknown_lines`. A
    // per-arm copy would be nine chances for one of them to keep dating a week-old line "now".
    stamped(classify_record(rec, line, opts), vendor_timestamp(rec))
}

fn classify_record(
    rec: &Value,
    line: &str,
    opts: &TranscriptNormalizeOptions,
) -> Vec<NormalizedEvent> {
    match rec.get("type").and_then(Value::as_str) {
        Some("assistant") => assistant_record(rec, opts),
        Some("user") => user_record(rec, opts),
        Some("system") => system_record(rec),
        // Not written to transcript files by any observed version; kept so a line that *is* an SDK
        // message still normalizes the way the live adapter does.
        Some("result") => normalize_claude(rec),
        Some(kind) if DROPPED_TYPES.contains(&kind) => Vec::new(),
        Some(kind) => unclassified_record(SCOPE, line, kind, opts, Some(rec)),
        None => unclassified_record(SCOPE, line, "undefined", opts, Some(rec)),
    }
}

fn blocks_of(rec: &Value) -> &[Value] {
    rec.get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

/// `text` and `tool_use` map as they always have. `thinking` is the addition: an extended-thinking
/// record holds *only* a thinking block, so 596 of one file's 2,429 assistant records used to
/// render as raw JSON. It becomes a one-line `status` — the same collapsed marker Claude Code draws
/// — with the reasoning text carried in `detail` so nothing is discarded on the wire. It is
/// deliberately not `assistant_text`: reasoning is not output, and conflating them is unrecoverable
/// downstream.
fn assistant_record(rec: &Value, opts: &TranscriptNormalizeOptions) -> Vec<NormalizedEvent> {
    blocks_of(rec)
        .iter()
        .flat_map(|block| match block.get("type").and_then(Value::as_str) {
            Some("text") => block
                .get("text")
                .and_then(Value::as_str)
                .map(|text| {
                    vec![NormalizedEvent::new(
                        EventKind::AssistantText,
                        json!({ "text": text }),
                    )]
                })
                .unwrap_or_default(),
            Some("tool_use") => {
                let name = block.get("name").cloned().unwrap_or(Value::Null);
                let input = block.get("input").cloned().unwrap_or(Value::Null);
                let mut out = vec![NormalizedEvent::new(
                    EventKind::ToolCall,
                    json!({
                        "toolCallId": block.get("id").cloned().unwrap_or(Value::Null),
                        "name": name,
                        "input": input,
                    }),
                )];
                // The mirror sees the same `TodoWrite` calls the live session does, so it promotes
                // them the same way — one helper, two callers, because two copies of this mapping
                // drifting is exactly the shape of #197.
                out.extend(crate::claude::normalize::todo_write_plan(
                    name.as_str().unwrap_or_default(),
                    &input,
                ));
                out
            }
            // The one copy of this mapping, shared with the live path rather than restated here.
            // This arm was correct and the live one was not, which is the whole of #402's blind
            // spot: the mirror showed thinking and a spawned session never could.
            Some("thinking") => crate::claude::normalize::thinking_status(
                block
                    .get("thinking")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ),
            // Encrypted by the API: a marker with no text says nothing a reader can use, so it is
            // dropped rather than emitted as a content-free status.
            Some("redacted_thinking") => Vec::new(),
            other => {
                // A block type this build has never seen (a server-side tool block, say). Reported
                // so a mirror that starts losing content says so in the log.
                report_unknown(
                    SCOPE,
                    &format!("assistant/{}", other.unwrap_or("undefined")),
                    opts,
                );
                Vec::new()
            }
        })
        .collect()
}

/// A `user` record is one of three things:
///
/// - **tool results** (93% of them) — `content` is an array of `tool_result` blocks;
/// - **a human turn** — `content` is a bare string (or `text` blocks). It used to render as raw
///   JSON; it now becomes a `user_message`, which also gives a mirrored session a title in the
///   sidebar. It is *not* purely what the human typed: the same payload carries whatever Claude
///   Code injected into the turn, so it goes through [`human_turn`];
/// - **injected context** — the same shape but `isMeta: true` (skill bodies, caveat notices).
///   Claude Code does not show these as turns and neither do we; the `Skill` tool call that pulled
///   the body in is already in the transcript.
///
/// `isCompactSummary` marks the model-written summary that replaces the dropped history after a
/// compaction. It is not a human turn, so it rides on a `status` next to the `system`/
/// `compact_boundary` record rather than being attributed to the user.
fn user_record(rec: &Value, opts: &TranscriptNormalizeOptions) -> Vec<NormalizedEvent> {
    let content = rec.get("message").and_then(|m| m.get("content"));
    let text = content.and_then(Value::as_str);
    let is_meta = rec.get("isMeta") == Some(&Value::Bool(true));

    if rec.get("isCompactSummary") == Some(&Value::Bool(true)) {
        return vec![NormalizedEvent::new(
            EventKind::Status,
            match text {
                None => json!({ "phase": "compact_summary" }),
                Some(detail) => json!({ "phase": "compact_summary", "detail": detail }),
            },
        )];
    }
    if let Some(text) = text {
        return if is_meta {
            Vec::new()
        } else {
            human_turn(text, extract_claude_human_input)
        };
    }
    let Some(blocks) = content.and_then(Value::as_array) else {
        return Vec::new();
    };
    // The record-level result of an `Agent` (née `Task`) call names the child it started:
    // `toolUseResult.agentId` is the `<agentId>` of `<session>/subagents/agent-<agentId>.jsonl`, which
    // is the transcript discovery adopts as that child's own session. Carried on the event so a
    // client can join the board's row to the child without guessing from a description. Only the
    // transcript has it - the live stream's `tool_result` block does not - so the SDK path joins
    // the other way, through the child's `toolUseId` (see `locate_claude`).
    let tool_use_result = rec.get("toolUseResult");
    let record_string = |key: &str| {
        tool_use_result
            .and_then(|result| result.get(key))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let agent_id = record_string("agentId");
    // A `Bash` call that runs on in the background names its task the same way, and the id is the
    // stem of the output file Claude appends to while it runs
    // (`docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.3).
    let background_task_id = record_string("backgroundTaskId");
    // Current Claude launches `Agent` asynchronously. The result then arrives the moment the child
    // exists, and the child's real end is the `<task-notification>` naming this call — so the flag
    // is what tells a board not to read this result as the child's completion.
    let is_async =
        tool_use_result.and_then(|result| result.get("isAsync")) == Some(&Value::Bool(true));

    let mut out: Vec<NormalizedEvent> = blocks
        .iter()
        .flat_map(|block| match block.get("type").and_then(Value::as_str) {
            Some("tool_result") => {
                let output = match block.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => safe_json(other),
                    None => String::new(),
                };
                let mut data = json!({
                    "toolCallId": block.get("tool_use_id").cloned().unwrap_or(Value::Null),
                    "output": output,
                    "isError": block.get("is_error") == Some(&Value::Bool(true)),
                });
                if let Some(agent_id) = agent_id {
                    data["agentId"] = json!(agent_id);
                }
                if let Some(task_id) = background_task_id {
                    data["backgroundTaskId"] = json!(task_id);
                }
                if is_async {
                    data["async"] = json!(true);
                }
                vec![NormalizedEvent::new(EventKind::ToolResult, data)]
            }
            Some("text") => match (is_meta, block.get("text").and_then(Value::as_str)) {
                (false, Some(text)) => human_turn(text, extract_claude_human_input),
                _ => Vec::new(),
            },
            // The human pasted something a text transcript cannot render, and inventing an
            // "[image]" line would be fiction.
            Some("image" | "document") => Vec::new(),
            other => {
                report_unknown(
                    SCOPE,
                    &format!("user/{}", other.unwrap_or("undefined")),
                    opts,
                );
                Vec::new()
            }
        })
        .collect();
    crate::claude::normalize::attach_edit_patch(&mut out, tool_use_result);
    out
}

/// Renders a `tool_result` whose `content` is structured.
///
/// The TypeScript guards this because a throw there propagates out of the tail adapter's pump and
/// ends the mirror for good. `serde_json::to_string` over a `Value` cannot fail for any value
/// `from_str` produced, but the fallback stays: it costs a line and it means a future `Value` that
/// *can* fail to serialize (a map with non-string keys, reached through some other constructor)
/// loses one tool result rather than one session.
fn safe_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

/// `status` keyed on the record's own `subtype`, with `content` carried in `detail` when it has any
/// (`local_command`, `compact_boundary`, …).
///
/// The exception is keyed on `level`, **not** on a subtype whitelist, so a subtype this build has
/// never seen still surfaces correctly: `level: "error"` is how the transcript marks what Claude
/// Code prints in red (`api_error` and friends), and that belongs in `error`, not in a dim status
/// line.
fn system_record(rec: &Value) -> Vec<NormalizedEvent> {
    let phase = rec
        .get("subtype")
        .and_then(Value::as_str)
        .unwrap_or("system");
    let detail = rec
        .get("content")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty());
    if rec.get("level") == Some(&json!("error")) {
        return vec![NormalizedEvent::new(
            EventKind::Error,
            json!({ "message": detail.unwrap_or(phase) }),
        )];
    }
    vec![NormalizedEvent::new(
        EventKind::Status,
        match detail {
            None => json!({ "phase": phase }),
            Some(detail) => json!({ "phase": phase, "detail": detail }),
        },
    )]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalize(line: &str) -> Vec<NormalizedEvent> {
        normalize_claude_transcript_line(line, &TranscriptNormalizeOptions::default())
    }

    #[test]
    fn session_bookkeeping_is_dropped_rather_than_rendered_as_json() {
        // 44% of a real 5,688-line transcript, and the first three lines of *every* transcript.
        for kind in DROPPED_TYPES {
            let line = json!({ "type": kind, "payload": { "a": 1 } }).to_string();
            assert!(normalize(&line).is_empty(), "{kind} must be dropped");
        }
    }

    #[test]
    fn an_unrecognised_record_type_is_reported_and_dropped() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |t| sink.lock().unwrap().push(t.to_string()));
        let line = json!({ "type": "a-type-from-the-future" }).to_string();
        assert!(normalize_claude_transcript_line(&line, &opts).is_empty());
        assert_eq!(
            &*seen.lock().unwrap(),
            &["a-type-from-the-future".to_string()]
        );
    }

    #[test]
    fn an_extended_thinking_record_is_a_status_not_assistant_output() {
        // 596 of one file's 2,429 assistant records. Conflating reasoning with output is
        // unrecoverable downstream, which is why this is a status with the text in `detail`.
        let line = json!({
            "type": "assistant",
            "message": { "content": [{ "type": "thinking", "thinking": "let me see" }] },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("thinking"));
        assert_eq!(events[0].data["detail"], json!("let me see"));
    }

    /// The mirror and the live session must promote `TodoWrite` **identically**, and the assertion
    /// is that they produce the same events rather than that each produces the right ones: two
    /// copies of this mapping drifting is the shape of #197, and each normalizer has its own suite,
    /// so drift would be invisible to both.
    #[test]
    fn the_mirror_promotes_todo_write_exactly_as_the_live_session_does() {
        let record = json!({
            "type": "assistant",
            "message": { "content": [{
                "type": "tool_use", "id": "t1", "name": "TodoWrite",
                "input": { "todos": [
                    { "content": "one", "status": "in_progress", "activeForm": "Doing one" },
                    { "content": "two", "status": "pending", "activeForm": "Doing two" },
                ] },
            }] },
        });
        let mirrored = normalize(&record.to_string());
        assert_eq!(
            mirrored.len(),
            2,
            "the call is emitted beside the plan: {mirrored:?}"
        );
        assert_eq!(mirrored[1].kind, EventKind::Plan);
        assert_eq!(
            mirrored,
            crate::claude::normalize::normalize_claude(&record)
        );
    }

    #[test]
    fn a_redacted_thinking_block_says_nothing_and_is_dropped() {
        let line = json!({
            "type": "assistant",
            "message": { "content": [{ "type": "redacted_thinking", "data": "b64" }] },
        })
        .to_string();
        assert!(normalize(&line).is_empty());
    }

    #[test]
    fn a_human_turn_becomes_a_user_message_with_its_injections_separated() {
        let line = json!({
            "type": "user",
            "message": { "content": "hello\n\n<task-notification>done</task-notification>" },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(events[0].data["text"], json!("hello"));
        assert_eq!(
            events[0].data["injected"][0]["kind"],
            json!("task_notification")
        );
    }

    #[test]
    fn an_is_meta_record_is_not_a_turn() {
        // Skill bodies, resume nudges, Stop-hook feedback. Claude Code does not show these as turns
        // and neither do we; the `Skill` tool call that pulled the body in is already in the file.
        let line =
            json!({ "type": "user", "isMeta": true, "message": { "content": "skill body" } })
                .to_string();
        assert!(normalize(&line).is_empty());
    }

    #[test]
    fn a_compaction_summary_is_a_status_rather_than_something_the_human_said() {
        let line = json!({
            "type": "user",
            "isCompactSummary": true,
            "message": { "content": "we were doing X" },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("compact_summary"));
    }

    #[test]
    fn an_edit_result_carries_the_transcripts_structured_patch() {
        let hunks = json!([{ "oldStart": 3, "oldLines": 2, "newStart": 3, "newLines": 1,
            "lines": [" keep", "-gone"] }]);
        let line = json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": "The file has been updated." },
            ] },
            "toolUseResult": { "filePath": "/p/a.rs", "structuredPatch": hunks },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].data["patch"], hunks);
    }

    #[test]
    fn tool_results_carry_their_call_id_and_error_flag() {
        let line = json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "t1", "content": "out", "is_error": true },
            ] },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(events[0].data["toolCallId"], json!("t1"));
        assert_eq!(events[0].data["isError"], json!(true));
        assert!(
            events[0].data.get("agentId").is_none(),
            "an ordinary result names no child"
        );
    }

    /// The result of an `Agent` call names the child it started, at the record level; carried on the
    /// event so a client can open `agent-<agentId>` from the board's row.
    #[test]
    fn an_agent_tool_result_carries_the_child_it_started() {
        let line = json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "toolu_01", "content": "Here is the map." },
            ] },
            "toolUseResult": { "agentId": "ac56136c1a1f86095", "status": "completed", "isAsync": false },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(events[0].data["agentId"], json!("ac56136c1a1f86095"));
        // A synchronous result is the child's completion; only an async launch says otherwise.
        assert!(
            events[0].data.get("async").is_none(),
            "{:?}",
            events[0].data
        );
    }

    /// A `Bash` call moved to the background names its task at the record level, and that id is the
    /// stem of the file Claude writes the command's output to. Carried on the event so the board can
    /// open a shell row from the pair (`docs/superpowers/specs/2026-09-07-claude-shells-design.md`).
    #[test]
    fn a_background_bash_result_carries_its_task_id() {
        let line = json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "toolu_02",
                  "content": "Command running in background with ID: bn0zrmlgx. Output is being written to: /tmp/x.output" },
            ] },
            "toolUseResult": { "stdout": "", "stderr": "", "interrupted": false, "backgroundTaskId": "bn0zrmlgx" },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::ToolResult);
        assert_eq!(events[0].data["backgroundTaskId"], json!("bn0zrmlgx"));
        // An empty id names no file and is left off rather than carried as "".
        let blank = line.replace(
            "\"backgroundTaskId\":\"bn0zrmlgx\"",
            "\"backgroundTaskId\":\"\"",
        );
        assert_ne!(blank, line, "the fixture must actually have been blanked");
        assert!(normalize(&blank)[0].data.get("backgroundTaskId").is_none());
    }

    /// Current Claude launches `Agent` asynchronously: the result arrives the moment the child
    /// exists, and the child's real end is the `<task-notification>` that names the call. The flag
    /// is what lets the board keep the row running until then.
    #[test]
    fn an_async_agent_result_is_flagged() {
        let line = json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "toolu_03", "content": "Async agent launched successfully." },
            ] },
            "toolUseResult": { "isAsync": true, "status": "async_launched", "agentId": "a334a21d4d560465a" },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].data["async"], json!(true));
        assert_eq!(events[0].data["agentId"], json!("a334a21d4d560465a"));
    }

    #[test]
    fn a_system_record_is_keyed_on_level_not_on_a_subtype_whitelist() {
        // So a subtype this build has never seen still surfaces as an error when it is one.
        let line = json!({
            "type": "system",
            "subtype": "a_subtype_from_the_future",
            "level": "error",
            "content": "the API refused",
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::Error);
        assert_eq!(events[0].data["message"], json!("the API refused"));

        let ordinary =
            json!({ "type": "system", "subtype": "local_command", "content": "ls" }).to_string();
        let events = normalize(&ordinary);
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("local_command"));
        assert_eq!(events[0].data["detail"], json!("ls"));
    }

    #[test]
    fn a_corrupt_line_is_dropped_and_distinguished_from_a_non_object() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = std::sync::Arc::clone(&seen);
        let opts = TranscriptNormalizeOptions::default()
            .with_reporter(move |t| sink.lock().unwrap().push(t.to_string()));
        assert!(normalize_claude_transcript_line("{not json", &opts).is_empty());
        assert!(normalize_claude_transcript_line("42", &opts).is_empty());
        assert_eq!(
            &*seen.lock().unwrap(),
            &["<unparseable>".to_string(), "<non-object>".to_string()]
        );
    }

    /// **Issue #455.** The record says when it happened and the event has to carry it, or a
    /// conversation read off disk today claims every one of its messages was written today.
    ///
    /// Measured over 40 real transcripts: `timestamp` is present on 3,083 of 3,083 `user` records
    /// and 5,697 of 5,697 `assistant` records, and all 10,672 stamps were this 24-character `…Z`
    /// form.
    #[test]
    fn a_records_own_timestamp_is_what_the_event_happened_at() {
        let line = json!({
            "type": "user",
            "timestamp": "2026-08-20T12:57:01.144Z",
            "message": { "content": "hello" },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events[0].kind, EventKind::UserMessage);
        assert_eq!(
            events[0].occurred_at.as_deref(),
            Some("2026-08-20T12:57:01.144Z")
        );
    }

    /// One record, several events, **one** instant: an assistant record holding text beside a tool
    /// call is one thing the vendor timed once, and letting the blocks disagree would invent an
    /// ordering the file does not record.
    #[test]
    fn every_event_of_one_record_shares_that_records_instant() {
        let line = json!({
            "type": "assistant",
            "timestamp": "2026-08-20T12:57:01.144Z",
            "message": { "content": [
                { "type": "text", "text": "on it" },
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "cmd": "ls" } },
            ] },
        })
        .to_string();
        let events = normalize(&line);
        assert_eq!(events.len(), 2);
        for event in &events {
            assert_eq!(
                event.occurred_at.as_deref(),
                Some("2026-08-20T12:57:01.144Z")
            );
        }
    }

    /// A stamp this build cannot read degrades to "ask the clock" — it never drops the event and
    /// never reaches the wire, where `SessionEventMsg.ts` is a validated RFC 3339 instant and a
    /// `"last tuesday"` would be refused. The seven metadata record types that carry no `timestamp`
    /// at all (`mode`, `last-prompt`, …) take the same path.
    #[test]
    fn a_stamp_this_build_cannot_read_leaves_the_clock_to_answer() {
        for timestamp in [
            Value::Null,
            json!("last tuesday"),
            json!("2026-13-45T99:99:99Z"),
            json!(1_755_000_000_000_i64),
            json!(""),
        ] {
            let line = json!({
                "type": "user",
                "timestamp": timestamp,
                "message": { "content": "hello" },
            })
            .to_string();
            let events = normalize(&line);
            assert_eq!(events.len(), 1, "the event survives {timestamp}");
            assert_eq!(events[0].occurred_at, None, "{timestamp}");
        }
        // Absent entirely, which is what all seven dropped metadata types look like.
        let bare = json!({ "type": "user", "message": { "content": "hello" } }).to_string();
        assert_eq!(normalize(&bare)[0].occurred_at, None);
    }

    #[test]
    fn a_result_record_is_delegated_to_the_sdk_normalizer() {
        // One reading of `result`, not two: a line that *is* an SDK message must normalize the way
        // the live adapter does or the same conversation reads differently in mirror and in session.
        let line = json!({ "type": "result", "is_error": false, "result": "done" }).to_string();
        let events = normalize(&line);
        assert_eq!(
            events,
            normalize_claude(&serde_json::from_str::<Value>(&line).unwrap())
        );
    }
}
