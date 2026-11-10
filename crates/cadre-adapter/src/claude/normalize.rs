//! `claude/normalize.ts` — one Claude Agent SDK message to zero or more normalized events. Pure.
//!
//! Shared with [`crate::claude_tail`]: a `result` record found in a transcript file is delegated
//! here so a line that *is* an SDK message normalizes the way the live adapter does.

use cadre_protocol::generated::EventKind;
use serde_json::{json, Value};

use crate::plan::{plan_entries, snake_case_status};
use crate::types::NormalizedEvent;

/// The `terminal_reason`s the vendor stamps on a turn that was **aborted** rather than one that
/// broke.
///
/// An interrupt — Stop, or "send now" on a queued message, which interrupts and then flushes —
/// ends the running turn with `subtype: error_during_execution`, `is_error: true` and one of these.
/// Recorded against the CLI in `docs/superpowers/spikes/2026-08-08-rust-claude-driver-spike.md`
/// (run 5: `terminal_reason=aborted_streaming`) and listed in the pinned Agent SDK's
/// `TerminalReason` union, where `aborted_tools` is the same abort landing while a tool ran. Every
/// other terminal reason (`api_error`, `model_error`, `max_turns`, …) is a real failure and stays
/// an `error` (#1372).
const INTERRUPTED_TERMINAL_REASONS: &[&str] = &["aborted_streaming", "aborted_tools"];

fn is_interrupted_terminal_reason(reason: Option<&Value>) -> bool {
    reason
        .and_then(Value::as_str)
        .is_some_and(|reason| INTERRUPTED_TERMINAL_REASONS.contains(&reason))
}

/// Whether `raw` is the `result` of a turn somebody interrupted (#1372).
///
/// Such a turn did not fail: a person stopped it. Reporting it as an `error` put
/// "failed / error_during_execution" on screen.
#[must_use]
pub fn is_interrupted_result(raw: &Value) -> bool {
    raw.get("type").and_then(Value::as_str) == Some("result")
        && is_interrupted_terminal_reason(raw.get("terminal_reason"))
}

/// What an interrupted turn's `result` normalizes to: the end of a turn, marked `interrupted`, which
/// the session lifecycle settles as `cancelled` rather than `_error`. No `detail`: whatever `result`
/// text the frame carries is the vendor's diagnostic for the abort, not an answer.
fn interrupted_result_status() -> NormalizedEvent {
    NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": "result", "interrupted": true }),
    )
}

/// Map one SDK message. Anything unrecognised produces nothing — the live stream's unknown
/// messages are control-channel traffic, not conversation, and the ones that matter are answered
/// upstream of this function — by the vendor's Agent SDK inside `packages/claude-host`.
#[must_use]
pub fn normalize_claude(raw: &Value) -> Vec<NormalizedEvent> {
    let Some(msg) = raw.as_object() else {
        return Vec::new();
    };
    match msg.get("type").and_then(Value::as_str) {
        Some("assistant") => {
            let mut out: Vec<_> = blocks_of(raw).iter().flat_map(assistant_block).collect();
            if let Some(model) = raw
                .get("message")
                .and_then(|message| message.get("model"))
                .and_then(Value::as_str)
                .filter(|model| !model.trim().is_empty())
            {
                out.insert(
                    0,
                    NormalizedEvent::new(
                        EventKind::Status,
                        json!({ "phase": "session_metadata", "model": model }),
                    ),
                );
            }
            out
        }
        Some("user") => {
            let mut out: Vec<NormalizedEvent> =
                blocks_of(raw).iter().flat_map(user_block).collect();
            attach_edit_patch(&mut out, msg.get("tool_use_result"));
            out
        }
        Some("system") => {
            let phase = msg
                .get("subtype")
                .and_then(Value::as_str)
                .unwrap_or("system");
            // A compact dispatch is only an acknowledgement. Surface the vendor's actual
            // completion/failure instead of dropping the status frame's outcome fields.
            if phase == "status" {
                match msg.get("compact_result").and_then(Value::as_str) {
                    Some("failed") => {
                        return vec![NormalizedEvent::new(
                            EventKind::Error,
                            json!({
                                "message": msg.get("compact_error").and_then(Value::as_str).unwrap_or("context compaction failed"),
                            }),
                        )]
                    }
                    Some("success") => {
                        return vec![NormalizedEvent::new(
                            EventKind::Status,
                            json!({ "phase": "compacted" }),
                        )]
                    }
                    _ => {}
                }
            }
            let mut data = json!({ "phase": phase });
            if phase == "init" {
                for key in ["model", "reasoningEffort"] {
                    if let Some(value) = msg
                        .get(key)
                        .and_then(Value::as_str)
                        .filter(|value| !value.trim().is_empty())
                    {
                        data[key] = json!(value);
                    }
                }
            }
            let mut out = vec![NormalizedEvent::new(EventKind::Status, data)];
            if phase == "init" {
                out.extend(init_mcp_status(msg));
            }
            out
        }
        Some("result") => {
            if is_interrupted_result(raw) {
                vec![interrupted_result_status()]
            } else if msg
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let message = msg
                    .get("result")
                    .and_then(Value::as_str)
                    .or_else(|| msg.get("subtype").and_then(Value::as_str))
                    .unwrap_or("error");
                vec![NormalizedEvent::new(
                    EventKind::Error,
                    json!({ "message": message }),
                )]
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

/// The largest `structuredPatch`, serialized, that rides on a `tool_result`. A patch is bounded by
/// the edit it describes plus three lines of context a side, so this only bites on a `Write` that
/// rewrote a very large file; the client then falls back to diffing the call's own input.
const MAX_EDIT_PATCH_BYTES: usize = 512 * 1024;

/// Carry an edit's `structuredPatch` onto its `tool_result` as `patch`.
///
/// Claude reports what an `Edit` / `MultiEdit` / `Write` really did in the record-level result
/// (`tool_use_result` on the live stream, `toolUseResult` in a transcript): unified-diff hunks with
/// the file's own line numbers, `[{ oldStart, oldLines, newStart, newLines, lines: ["-a", "+b",
/// " c"] }]`. The call's input alone (`old_string` / `new_string`) says *what* changed but not
/// *where*, so this is what gives the client's Review panel real line numbers. Shared by both of
/// this module's normalizers and `claude_tail`, for the reason [`todo_write_plan`] gives.
///
/// Only when the record answers exactly one call: the record-level result belongs to the record,
/// and pinning it on one of several results would be a guess.
pub(crate) fn attach_edit_patch(events: &mut [NormalizedEvent], tool_use_result: Option<&Value>) {
    let Some(patch) = tool_use_result
        .and_then(|result| result.get("structuredPatch"))
        .and_then(Value::as_array)
        .filter(|hunks| !hunks.is_empty() && hunks.iter().all(is_patch_hunk))
    else {
        return;
    };
    let mut results = events
        .iter_mut()
        .filter(|event| event.kind == EventKind::ToolResult);
    let (Some(only), None) = (results.next(), results.next()) else {
        return;
    };
    let patch = Value::Array(patch.clone());
    if serde_json::to_string(&patch).map_or(true, |text| text.len() > MAX_EDIT_PATCH_BYTES) {
        return;
    }
    only.data["patch"] = patch;
}

fn is_patch_hunk(hunk: &Value) -> bool {
    ["oldStart", "oldLines", "newStart", "newLines"]
        .iter()
        .all(|key| hunk.get(key).is_some_and(Value::is_u64))
        && hunk
            .get("lines")
            .and_then(Value::as_array)
            .is_some_and(|lines| lines.iter().all(Value::is_string))
}

/// A `thinking` block, promoted to the one status every Claude normalizer agrees on.
///
/// **The live path used to drop these and the transcript path promoted them**, which is why the
/// thinking line rendered perfectly on a *mirrored* session and was dead on every session CADRE
/// spawned: the renderer keys on this event, and nothing on the live path ever emitted one. The
/// asymmetry was described in a comment here as deliberate; it was not, it was inherited, and the
/// frame table two crates over had already documented `thinking` as a block "CADRE's normalizer
/// reads". Now it does.
///
/// One helper and three callers, for the reason [`todo_write_plan`] gives: two copies of a mapping
/// drifting is exactly the shape of #197. The three are this module's two normalizers -- the
/// `Value` one (transcripts, and the live host since #1182) and the typed one -- and `claude_tail`,
/// which had the only correct copy.
///
/// **Whitespace-only yields nothing**, which is not fussiness: an empty status still sets the
/// renderer's thinking flag, so it would put a bare `Thinking...` on the activity line and an empty
/// disclosure in the transcript, both claiming the model said something it did not.
///
/// `redacted_thinking` is not routed here and must not be. It is encrypted by the API, so there are
/// no words behind the marker -- see the arm in `claude_tail::normalize` that drops it.
pub fn thinking_status(text: &str) -> Vec<NormalizedEvent> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    vec![NormalizedEvent::new(
        EventKind::Status,
        json!({ "phase": THINKING_PHASE, "detail": text }),
    )]
}

/// The `status.phase` a promoted thinking block carries. The renderer matches on this exact string
/// (`convert.ts`'s `THINKING_PHASE`), so it is named rather than spelled in three places.
pub const THINKING_PHASE: &str = "thinking";

/// The tool name Claude uses for its own checklist. Not a CADRE concept and not configurable:
/// it is what the CLI calls the tool, and the only reason this crate knows the string.
pub const TODO_WRITE: &str = "TodoWrite";

/// A `TodoWrite` call, read as the ACP `plan` it already is.
///
/// Claude has no ACP `plan` update — it has this tool, whose input is
/// `{"todos": [{"content", "status", "activeForm"}]}` with `status` drawn from exactly
/// [`cadre_protocol::generated::PlanEntryStatus`]'s three values. So the checklist a Claude session
/// keeps is *already* a plan in CADRE's vocabulary and was being thrown away as an opaque tool
/// input; this promotes it, and the `plan` event is emitted **beside** the `tool_call` rather than
/// instead of it, so `tool_result` correlation is untouched and a client that has never heard of
/// plans loses nothing.
///
/// Two shapes of refusal:
///
/// - **`todos` absent or not an array** — nothing was said about a plan. `None`, never `entries:
///   []`, which the protocol defines as *the plan is now empty* ([`PlanData`]'s docstring).
/// - **any entry with no string `content`** — `None` for the whole list. See [`crate::plan`].
///
/// An explicitly empty `todos: []` *is* a clear, and is reported as one.
///
/// **The middle rule used to be the opposite, and the reasoning here used to defend it**: "an entry
/// with no string `content` — dropped on its own. One malformed row should not cost the rest of the
/// list." That is wrong for a *replacement* event, and it is recorded rather than quietly rewritten
/// because the sentence was persuasive. Dropping one row does not cost the rest of the list — it
/// publishes a list that no longer contains that row, and a reader replacing what it held then shows
/// a plan the agent never had. The cost is not a missing entry; it is a false one.
///
/// `activeForm` — Claude's present-tense phrase for the running entry — has no [`PlanEntry`] field
/// and is dropped. Extending `PlanEntry` was the alternative and is worse: CADRE took the type from
/// ACP verbatim (§3b) and a local field would fall out of `cadre_protocol::acp`'s projection.
///
/// [`PlanData`]: cadre_protocol::generated::PlanData
/// [`PlanEntry`]: cadre_protocol::generated::PlanEntry
#[must_use]
pub fn todo_write_plan(name: &str, input: &Value) -> Option<NormalizedEvent> {
    if name != TODO_WRITE {
        return None;
    }
    let todos = input.get("todos")?.as_array()?;
    // Every rule about the mapping is in `crate::plan`, shared with the Codex path. It used to be
    // inline here and `filter_map`ped past an unreadable entry, which — because a `plan` is a
    // *replacement* — published a checklist missing that step, i.e. reported the agent as having
    // abandoned it. Extracted after an independent review found the same defect in both copies and
    // only one of them fixed.
    let entries = plan_entries(todos, "content", snake_case_status)?;
    Some(NormalizedEvent::new(
        EventKind::Plan,
        json!({ "entries": entries }),
    ))
}

/// The `mcp_status` roster a `system/init` frame carries, read out of the frame's fields.
///
/// One helper for both normalizers, for the reason [`todo_write_plan`] gives. Three fields of the
/// frame take part (all measured against `claude` 2.1.251, `--output-format stream-json`):
///
/// - `mcp_servers: [{name, status}]` — every server the CLI tried, with `status` in exactly the
///   vocabulary [`cadre_protocol::generated::McpServerStatus`] adopted, so it is carried verbatim.
/// - `mcp_server_errors: [{name, type, message}]` — `--mcp-config` entries the CLI *refused* before
///   trying (unknown type, a URL with no type, a reserved name). They are **absent from
///   `mcp_servers`**, so without this they would be the one failure the roster could not show; each
///   becomes a `failed` row carrying the CLI's message. Present only when non-empty (v2.1.219+).
/// - `tools: ["mcp__<server>__<tool>", …]` — from which each server's tool count is derived. The
///   CLI folds a server's name into the tool name by replacing anything outside `[A-Za-z0-9_-]`
///   with `_` (`plugin:playwright:playwright` → `mcp__plugin_playwright_playwright__…`), which
///   [`tool_name_stem`] reproduces. **Each tool is owned by exactly one server — the longest
///   folded name it matches** — because the separator is legal inside a name: with servers `a`
///   and `a__b`, the tool `mcp__a__b__search` begins with both `mcp__a__` and `mcp__a__b__`, and
///   a per-server prefix count would bill it to both. (Raised by an independent review.) A count
///   is only attached when it is positive: a connected server with no tools and a pending one
///   whose tools are not listed yet look the same here, and `0` would claim the first.
///
/// **No roster, no event.** A `system/init` with no `mcp_servers` key at all — an older CLI, or a
/// fixture cut down to the fields under test — says nothing about MCP, and an `mcp_status` is a
/// *replacement*, so emitting `servers: []` for it would report that the session has none.
///
/// Origin is not decided here: the normalizer sees the frame and not the spawn request, so which
/// names CADRE asked for is stamped by the adapter (`adapter::stamp_mcp_origin`). The transcript
/// path has no spawn request to consult and leaves it absent.
fn init_mcp_status(fields: &serde_json::Map<String, Value>) -> Option<NormalizedEvent> {
    let listed = fields.get("mcp_servers")?.as_array()?;
    let names: Vec<&str> = listed
        .iter()
        .filter_map(|s| s.get("name")?.as_str())
        .collect();
    // Every tool billed to the one server whose folded name is the longest prefix it carries.
    let mut counts = std::collections::HashMap::<&str, usize>::new();
    let prefixes: Vec<(&str, String)> = names
        .iter()
        .map(|name| (*name, format!("mcp__{}__", tool_name_stem(name))))
        .collect();
    for tool in fields
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(tool) = tool.as_str() else { continue };
        let owner = prefixes
            .iter()
            .filter(|(_, prefix)| tool.starts_with(prefix.as_str()))
            .max_by_key(|(_, prefix)| prefix.len())
            .map(|(name, _)| *name);
        if let Some(owner) = owner {
            *counts.entry(owner).or_default() += 1;
        }
    }
    let mut servers: Vec<Value> = listed
        .iter()
        .filter_map(|server| {
            let name = server.get("name")?.as_str()?;
            let status = server
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            let mut row = json!({ "name": name, "status": status });
            if let Some(count) = counts.get(name).filter(|c| **c > 0) {
                row["tools"] = json!(count);
            }
            Some(row)
        })
        .collect();
    if let Some(errors) = fields.get("mcp_server_errors").and_then(Value::as_array) {
        for error in errors {
            let Some(name) = error.get("name").and_then(Value::as_str) else {
                continue;
            };
            let mut row = json!({ "name": name, "status": "failed" });
            if let Some(message) = error.get("message").and_then(Value::as_str) {
                row["error"] = json!(message);
            }
            servers.push(row);
        }
    }
    servers.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Some(NormalizedEvent::new(
        EventKind::McpStatus,
        json!({ "servers": servers }),
    ))
}

/// A server name as it appears inside an `mcp__<server>__<tool>` tool name. See [`init_mcp_status`].
fn tool_name_stem(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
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
            // Beside the call, never instead of it. See `todo_write_plan`.
            out.extend(todo_write_plan(name.as_str().unwrap_or_default(), &input));
            out
        }
        Some("thinking") => thinking_status(
            block
                .get("thinking")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        ),
        // `redacted_thinking`, and anything the model API adds next.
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

/// The same mapping, over the **typed** [`crate::claude::wire::Message`].
///
/// **No production caller today.** It was the live path while the Rust driver
/// (`crates/cadre-claude-sdk`, deleted in #1182) handed sessions typed messages; the host driver
/// relays a `Value` and calls [`normalize_claude`]. Only tests call this now, here and in
/// `subagents.rs`.
///
/// Two functions rather than one because the two inputs are genuinely different objects, and
/// converting between them would be the worse choice in both directions. Re-serializing a
/// [`crate::claude::wire::Message`] back to a `Value` just to run [`normalize_claude`] on it would
/// allocate a JSON document per token of assistant output; parsing a transcript line into the
/// typed enum would make the *mirror* fail on any record shape the control protocol does not model,
/// and a transcript file is full of those (`attachment`, `file-history-delta`, …).
///
/// What keeps them in step is that they are asserted against each other:
/// `the_two_normalizers_agree_on_a_message_both_can_read` runs one input through both.
#[must_use]
pub fn normalize_sdk_message(msg: &crate::claude::wire::Message) -> Vec<NormalizedEvent> {
    // `crate::claude::wire`'s own types: this function takes the vocabulary CADRE owns. The
    // shadowing import that used to be here named the deleted crate's copies of the same names,
    // and it stopped compiling the moment the vocabulary moved and the driver went.
    use crate::claude::wire::{ContentBlock, Message};
    match msg {
        Message::Assistant(m) => {
            let mut out: Vec<_> = m
                .message
                .content
                .blocks()
                .iter()
                .flat_map(|block| match block {
                    ContentBlock::Text { text } => vec![NormalizedEvent::new(
                        EventKind::AssistantText,
                        json!({ "text": text }),
                    )],
                    ContentBlock::ToolUse { id, name, input } => {
                        let mut out = vec![NormalizedEvent::new(
                            EventKind::ToolCall,
                            json!({ "toolCallId": id, "name": name, "input": input }),
                        )];
                        out.extend(todo_write_plan(name, input));
                        out
                    }
                    ContentBlock::Thinking { thinking } => thinking_status(thinking),
                    // `redacted_thinking`, and anything the model API adds next. See
                    // [`thinking_status`] for why this arm no longer swallows `thinking` with them.
                    _ => Vec::new(),
                })
                .collect();
            if let Some(model) = m
                .message
                .model
                .as_deref()
                .filter(|model| !model.trim().is_empty())
            {
                out.insert(
                    0,
                    NormalizedEvent::new(
                        EventKind::Status,
                        json!({ "phase": "session_metadata", "model": model }),
                    ),
                );
            }
            out
        }
        Message::User(m) => {
            let mut out: Vec<NormalizedEvent> = m
            .message
            .content
            .blocks()
            .iter()
            .flat_map(|block| match block {
                ContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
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
            .collect();
            attach_edit_patch(&mut out, m.extra.get("tool_use_result"));
            out
        }
        Message::System(m) => {
            let mut data = json!({ "phase": m.subtype });
            if m.subtype == "init" {
                for key in ["model", "reasoningEffort"] {
                    if let Some(value) = m
                        .extra
                        .get(key)
                        .and_then(Value::as_str)
                        .filter(|value| !value.trim().is_empty())
                    {
                        data[key] = json!(value);
                    }
                }
            }
            let mut out = vec![NormalizedEvent::new(EventKind::Status, data)];
            if m.subtype == "init" {
                out.extend(init_mcp_status(&m.extra));
            }
            out
        }
        Message::Result(m) => {
            if is_interrupted_terminal_reason(m.extra.get("terminal_reason")) {
                vec![interrupted_result_status()]
            } else if m.is_error {
                let message = m.result.clone().unwrap_or_else(|| m.subtype.clone());
                vec![NormalizedEvent::new(
                    EventKind::Error,
                    json!({ "message": message }),
                )]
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
    #[test]
    fn explicit_compaction_preserves_provider_completion_and_failure() {
        let success = super::normalize_claude(
            &serde_json::json!({"type":"system","subtype":"status","status":null,"compact_result":"success"}),
        );
        assert_eq!(success[0].data["phase"], "compacted");
        let failure = super::normalize_claude(
            &serde_json::json!({"type":"system","subtype":"status","status":null,"compact_result":"failed","compact_error":"not enough context"}),
        );
        assert_eq!(failure[0].kind, cadre_protocol::generated::EventKind::Error);
        assert_eq!(failure[0].data["message"], "not enough context");
    }

    use super::*;

    fn edit_patch_frame(tool_use_result: Value, blocks: usize) -> Value {
        let content: Vec<Value> = (0..blocks)
            .map(|i| json!({ "type": "tool_result", "tool_use_id": format!("t{i}"), "content": "ok" }))
            .collect();
        json!({
            "type": "user",
            "message": { "role": "user", "content": content },
            "tool_use_result": tool_use_result,
        })
    }

    fn typed(raw: &Value) -> crate::claude::wire::Message {
        let crate::claude::wire::Inbound::Message(typed) =
            crate::claude::wire::Inbound::from_value(raw.clone())
        else {
            panic!("the SDK wire router did not read this as a message");
        };
        typed
    }

    /// The live stream's `tool_use_result.structuredPatch` is what gives the client's Review panel
    /// the file's real line numbers, so both normalizers carry it onto the one result it answers.
    #[test]
    fn an_edit_result_carries_its_structured_patch_on_both_paths() {
        let hunks = json!([{ "oldStart": 12, "oldLines": 1, "newStart": 12, "newLines": 1,
            "lines": ["-let a = 1;", "+let a = 2;"] }]);
        let raw = edit_patch_frame(
            json!({ "filePath": "/p/a.rs", "oldString": "1", "newString": "2", "structuredPatch": hunks }),
            1,
        );
        let events = normalize_claude(&raw);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data["patch"], hunks);
        assert_eq!(events, normalize_sdk_message(&typed(&raw)));
    }

    #[test]
    fn a_patch_is_not_guessed_onto_one_of_several_results_or_read_when_malformed() {
        let hunks = json!([{ "oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": ["-a", "+b"] }]);
        let two = edit_patch_frame(json!({ "structuredPatch": hunks }), 2);
        for raw in [
            two,
            // A `Write` that created its file reports an empty patch; the call's content says it all.
            edit_patch_frame(json!({ "type": "create", "structuredPatch": [] }), 1),
            edit_patch_frame(
                json!({ "structuredPatch": [{ "oldStart": "1", "lines": [] }] }),
                1,
            ),
            // A refused call's result is a bare string.
            edit_patch_frame(json!("User rejected tool use"), 1),
        ] {
            let events = normalize_claude(&raw);
            assert!(
                events.iter().all(|e| e.data.get("patch").is_none()),
                "{raw}"
            );
            assert_eq!(events, normalize_sdk_message(&typed(&raw)));
        }
    }

    #[test]
    fn the_two_normalizers_agree_on_a_message_both_can_read() {
        // The fence between the `Value` normalizer (transcripts) and the typed one (live SDK).
        // Without it the two drift, and the drift is invisible: each has its own test suite.
        let raw = json!({
            "type": "assistant",
            "message": { "role": "assistant", "model": "claude-opus-4-6", "content": [
                { "type": "text", "text": "hi" },
                // Held out of this fence until now, which is how the two drifted for as long as
                // they did: a fence cannot fail on a block it is never handed.
                { "type": "thinking", "thinking": "weighing it up" },
                { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "ls" } },
            ] },
        });
        // Built through the crate's own router rather than a `Deserialize` impl, because that is
        // the only way a `Message` is ever produced — `Inbound::from_value` is the routing point.
        let crate::claude::wire::Inbound::Message(typed) =
            crate::claude::wire::Inbound::from_value(raw.clone())
        else {
            panic!("the SDK wire router did not read this as a message");
        };
        assert_eq!(normalize_claude(&raw), normalize_sdk_message(&typed));
        assert_eq!(
            normalize_claude(&raw)[0].data,
            json!({ "phase": "session_metadata", "model": "claude-opus-4-6" })
        );

        // The `system/init` frame, whose MCP fields both normalizers now read. Held in the same
        // fence for the same reason as `thinking` above.
        let init = init_frame();
        let crate::claude::wire::Inbound::Message(typed_init) =
            crate::claude::wire::Inbound::from_value(init.clone())
        else {
            panic!("the SDK wire router did not read the init frame as a message");
        };
        assert_eq!(normalize_claude(&init), normalize_sdk_message(&typed_init));
    }

    /// A `system/init` as `claude` 2.1.251 emits it, cut to the fields the roster reads. Recorded,
    /// not invented: the plugin server's tool spelling and the `mcp_server_errors` shape are the
    /// CLI's own.
    fn init_frame() -> Value {
        json!({
            "type": "system", "subtype": "init", "session_id": "s-1", "cwd": "/w",
            "model": "claude-fable-5-1", "permissionMode": "default",
            "mcp_servers": [
                { "name": "plugin:playwright:playwright", "status": "connected" },
                { "name": "perforce", "status": "connected" },
                { "name": "monolith", "status": "failed" },
                { "name": "later", "status": "pending" },
            ],
            "mcp_server_errors": [
                { "name": "broken", "type": "url_missing_type", "message": "URL servers need a type" },
            ],
            "tools": [
                "Bash", "Read",
                "mcp__plugin_playwright_playwright__browser_click",
                "mcp__plugin_playwright_playwright__browser_snapshot",
                "mcp__perforce__modify_files",
                "mcp__perforce__query_files",
                "mcp__perforce__query_streams",
            ],
        })
    }

    /*
        **The roster a session's init frame carries reaches the log**, which is the claude half of
        the defect `mcp_status` exists for: this frame used to collapse to `{phase: "init"}`, so a
        session whose only server had failed was indistinguishable from one with none.

        Everything asserted here was measured, not read off a docs page: the tool-name folding of a
        plugin server's colons, the `mcp_server_errors` rows being absent from `mcp_servers`, and
        the vocabulary matching CADRE's without a mapping table.
    */
    #[test]
    fn an_init_frame_yields_the_mcp_roster_beside_its_status() {
        let events = normalize_claude(&init_frame());
        assert_eq!(
            events.len(),
            2,
            "status first, roster beside it: {events:?}"
        );
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(
            events[0].data,
            json!({ "phase": "init", "model": "claude-fable-5-1" })
        );
        assert_eq!(events[1].kind, EventKind::McpStatus);
        assert_eq!(
            events[1].data,
            json!({ "servers": [
                // Refused by config validation: never in `mcp_servers`, so it would otherwise be
                // the one failure the roster could not show.
                { "name": "broken", "status": "failed", "error": "URL servers need a type" },
                // Pending and no tools listed yet: no count, rather than a `0` claiming none.
                { "name": "later", "status": "pending" },
                { "name": "monolith", "status": "failed" },
                { "name": "perforce", "status": "connected", "tools": 3 },
                // The CLI spells this server `plugin_playwright_playwright` inside a tool name.
                { "name": "plugin:playwright:playwright", "status": "connected", "tools": 2 },
            ] }),
            "sorted by name, statuses verbatim, tool counts by folded prefix",
        );
    }

    /// The separator is legal inside a server name, so a prefix count bills one tool to two
    /// servers. Each tool goes to the longest folded name it matches, and only there. (Raised by an
    /// independent review.)
    #[test]
    fn a_tool_belongs_to_the_longest_server_name_it_matches() {
        let events = normalize_claude(&json!({
            "type": "system", "subtype": "init",
            "mcp_servers": [
                { "name": "a", "status": "connected" },
                { "name": "a__b", "status": "connected" },
                // Folds to `a_b`, which is not `a__b` and owns nothing here.
                { "name": "a:b", "status": "connected" },
            ],
            "tools": ["mcp__a__b__search", "mcp__a__b__fetch", "mcp__a__plain"],
        }));
        assert_eq!(
            events[1].data,
            json!({ "servers": [
                { "name": "a", "status": "connected", "tools": 1 },
                { "name": "a:b", "status": "connected" },
                { "name": "a__b", "status": "connected", "tools": 2 },
            ] }),
        );
    }

    /// A replacement event must not be minted from silence: an init frame with no `mcp_servers`
    /// key says nothing about MCP, and `servers: []` would say *there are none*.
    #[test]
    fn an_init_frame_without_a_roster_yields_only_its_status() {
        let events =
            normalize_claude(&json!({ "type": "system", "subtype": "init", "session_id": "s" }));
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].kind, EventKind::Status);

        // And an *empty* roster is a statement the CLI made, and is carried.
        let none =
            normalize_claude(&json!({ "type": "system", "subtype": "init", "mcp_servers": [] }));
        assert_eq!(none.len(), 2, "{none:?}");
        assert_eq!(none[1].data, json!({ "servers": [] }));

        // Other system subtypes carry no roster whatever fields they have.
        let other = normalize_claude(
            &json!({ "type": "system", "subtype": "compact_boundary", "mcp_servers": [] }),
        );
        assert_eq!(other.len(), 1, "{other:?}");
    }

    /// The whole point of the promotion: a Claude session's checklist arrives as a `plan`, and the
    /// `tool_call` it rode in on is still there for `tool_result` to correlate against.
    #[test]
    fn a_todo_write_call_also_yields_a_plan() {
        let events = normalize_claude(&json!({
            "type": "assistant",
            "message": { "content": [{
                "type": "tool_use", "id": "t1", "name": "TodoWrite",
                "input": { "todos": [
                    { "content": "Read the normalizer", "status": "completed", "activeForm": "Reading the normalizer" },
                    { "content": "Map TodoWrite", "status": "in_progress", "activeForm": "Mapping TodoWrite" },
                    { "content": "Wire the lane", "status": "pending", "activeForm": "Wiring the lane" },
                ] },
            }] },
        }));
        assert_eq!(
            events.len(),
            2,
            "the call is emitted beside the plan, not replaced: {events:?}"
        );
        assert_eq!(events[0].kind, EventKind::ToolCall);
        assert_eq!(events[0].data["toolCallId"], json!("t1"));
        assert_eq!(events[1].kind, EventKind::Plan);
        assert_eq!(
            events[1].data["entries"],
            json!([
                { "content": "Read the normalizer", "priority": "medium", "status": "completed" },
                { "content": "Map TodoWrite", "priority": "medium", "status": "in_progress" },
                { "content": "Wire the lane", "priority": "medium", "status": "pending" },
            ]),
            "`activeForm` is dropped and `priority` defaults; see `todo_write_plan`",
        );
    }

    /// `entries: []` is defined by `PlanData` as *the plan is now empty*, so it must be reachable
    /// only from a `todos` that really was empty — never from one that could not be read.
    #[test]
    fn only_a_real_clear_reports_a_clear() {
        let plan = |input: Value| todo_write_plan("TodoWrite", &input);
        let cleared = plan(json!({ "todos": [] })).expect("an empty list is a clear");
        assert_eq!(cleared.data["entries"], json!([]));

        assert!(plan(json!({})).is_none(), "nothing was said about a plan");
        assert!(
            plan(json!({ "todos": "all of them" })).is_none(),
            "not a list"
        );
        assert!(
            plan(json!({ "todos": [{ "activeForm": "x" }] })).is_none(),
            "every row was unreadable, so a clear would delete a plan the agent still holds",
        );
    }

    /// **Inverted deliberately.** This test used to be `one_bad_row_does_not_cost_the_list` and
    /// asserted that a list with one unreadable row published the readable ones — the behaviour an
    /// independent review identified as a defect, and which the docstring above used to defend.
    ///
    /// A `plan` is a *replacement*, so publishing the survivors does not "keep" the list: it states
    /// that the list is now shorter, and a reader shows the agent as having abandoned a step it is
    /// still working on. Rejecting leaves the previous plan standing — stale, but never false.
    ///
    /// Kept as one test rather than deleted and replaced, so the inversion is visible in the history
    /// of the file that asserted the opposite.
    #[test]
    fn one_unreadable_row_rejects_the_whole_list_rather_than_shortening_it() {
        assert!(
            todo_write_plan(
                "TodoWrite",
                &json!({ "todos": [
                    { "content": "kept", "status": "urgent" },
                    { "content": 7, "status": "pending" },
                    { "status": "pending" },
                ] }),
            )
            .is_none(),
            "a partly-unreadable list must publish nothing, not the rows that parsed",
        );
    }

    /// An unrecognised *status*, on the other hand, still costs only that row's precision — it has a
    /// truthful default where a missing `content` has none. `PlanEntryStatus` is an `openEnum`, so
    /// the wire would have carried `urgent` intact to a client with no glyph for it.
    #[test]
    fn an_unrecognised_status_draws_as_pending_without_rejecting_the_list() {
        let plan = todo_write_plan(
            "TodoWrite",
            &json!({ "todos": [
                { "content": "kept", "status": "urgent" },
                { "content": "also kept" },
            ] }),
        )
        .expect("both rows have text, so both are readable");
        assert_eq!(
            plan.data["entries"],
            json!([
                { "content": "kept", "priority": "medium", "status": "pending" },
                { "content": "also kept", "priority": "medium", "status": "pending" },
            ]),
        );
    }

    #[test]
    fn no_other_tool_is_read_as_a_plan() {
        assert!(todo_write_plan("Bash", &json!({ "todos": [{ "content": "x" }] })).is_none());
        assert!(
            todo_write_plan("todowrite", &json!({ "todos": [] })).is_none(),
            "exact name"
        );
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
        // Three, and it used to be two: this test carried the assertion that "the thinking block is
        // not SDK conversation", which is what made the thinking line unreachable on a live session.
        assert_eq!(
            events.len(),
            3,
            "every block is one event, in block order: {events:?}"
        );
        assert_eq!(events[0].kind, EventKind::AssistantText);
        assert_eq!(events[1].kind, EventKind::Status);
        assert_eq!(events[1].data["phase"], json!("thinking"));
        assert_eq!(events[2].kind, EventKind::ToolCall);
        assert_eq!(events[2].data["toolCallId"], json!("t1"));
    }

    /// **The defect this fixes, stated as the renderer sees it.** `activity.ts` and `convert.ts`
    /// both match `status { phase: "thinking" }` carrying a non-empty `detail` and nothing else; the
    /// live adapter emitted no such event for any input, so the thinking block and the words on the
    /// activity line were both unreachable on a session CADRE spawned. Asserted on the *typed* path
    /// specifically, because that is the one a default spawn runs.
    #[test]
    fn a_live_thinking_block_becomes_the_status_the_renderer_matches_on() {
        let raw = json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [
                { "type": "thinking", "thinking": "The ack lands before the flush." },
            ] },
        });
        let crate::claude::wire::Inbound::Message(typed) =
            crate::claude::wire::Inbound::from_value(raw.clone())
        else {
            panic!("the SDK wire router did not read this as a message");
        };
        let events = normalize_sdk_message(&typed);
        assert_eq!(
            events.len(),
            1,
            "one status, not a dropped block: {events:?}"
        );
        assert_eq!(events[0].kind, EventKind::Status);
        assert_eq!(events[0].data["phase"], json!("thinking"));
        assert_eq!(
            events[0].data["detail"],
            json!("The ack lands before the flush.")
        );
        // `structured` absent is load-bearing: `thinkingPiece` refuses a status that carries one.
        assert!(events[0].data.get("structured").is_none(), "{events:?}");
    }

    /// A thought with no words in it. The status would still flip the renderer's thinking flag, so
    /// emitting one puts a bare `Thinking…` on the line and an empty disclosure in the transcript.
    #[test]
    fn a_whitespace_only_thought_says_nothing() {
        for text in ["", "   ", "\n\t"] {
            assert!(
                thinking_status(text).is_empty(),
                "{text:?} was promoted to a status with no words behind it",
            );
        }
    }

    /// Encrypted by the API, so the marker has no text to show. Dropped on every path, and the arm
    /// that drops it must not be the one that used to drop `thinking` alongside it.
    #[test]
    fn a_redacted_thought_stays_dropped() {
        let events = normalize_claude(&json!({
            "type": "assistant",
            "message": { "content": [{ "type": "redacted_thinking", "data": "AAAA" }] },
        }));
        assert!(events.is_empty(), "{events:?}");
    }

    /// The same drop, on the typed path, which has no `redacted_thinking` variant at all: the SDK
    /// enum stops at `Unknown { block_type, raw }`, so a redacted marker arrives there and is
    /// dropped by the wildcard arm. Pinned separately because that wildcard is precisely the arm
    /// `thinking` was rescued from -- the next block moved out of it should have to say so here.
    #[test]
    fn a_live_redacted_thought_stays_dropped() {
        let raw = json!({
            "type": "assistant",
            "message": { "role": "assistant", "content": [
                { "type": "redacted_thinking", "data": "AAAA" },
            ] },
        });
        let crate::claude::wire::Inbound::Message(typed) =
            crate::claude::wire::Inbound::from_value(raw)
        else {
            panic!("the SDK wire router did not read this as a message");
        };
        let events = normalize_sdk_message(&typed);
        assert!(
            events.is_empty(),
            "an encrypted marker has no words to show: {events:?}"
        );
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
        let rendered = events[0].data["output"]
            .as_str()
            .expect("rendered as a JSON string");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(rendered).expect("valid JSON"),
            json!([{ "type": "text", "text": "x" }])
        );
    }

    /// #1372: an interrupted turn is the end of a turn, not an error. The frame is the one the CLI
    /// writes for an interrupt (spike run 5), so `is_error` is `true` and the subtype says
    /// `error_during_execution`, which is exactly what used to become a failure.
    #[test]
    fn an_interrupted_result_is_an_interrupted_end_of_turn_not_an_error() {
        for reason in ["aborted_streaming", "aborted_tools"] {
            let frame = json!({
                "type": "result", "subtype": "error_during_execution", "is_error": true,
                "terminal_reason": reason,
                "errors": ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
            });
            assert!(is_interrupted_result(&frame), "{reason}");
            let events = normalize_claude(&frame);
            assert_eq!(events.len(), 1, "{reason}");
            assert_eq!(events[0].kind, EventKind::Status, "{reason}");
            assert_eq!(
                events[0].data,
                json!({ "phase": "result", "interrupted": true }),
                "{reason}"
            );

            let crate::claude::wire::Inbound::Message(typed) =
                crate::claude::wire::Inbound::from_value(frame)
            else {
                panic!("a result frame is a message");
            };
            let events = normalize_sdk_message(&typed);
            assert_eq!(events.len(), 1, "typed {reason}");
            assert_eq!(events[0].kind, EventKind::Status, "typed {reason}");
            assert_eq!(events[0].data["interrupted"], json!(true), "typed {reason}");
        }
    }

    /// The other half of #1372: only an abort is spared. A turn that really broke, with the same
    /// subtype, is still a failure.
    #[test]
    fn a_result_that_broke_for_another_reason_is_still_an_error() {
        for reason in [json!("api_error"), json!("model_error"), Value::Null] {
            let frame = json!({
                "type": "result", "subtype": "error_during_execution", "is_error": true,
                "terminal_reason": reason,
            });
            assert!(!is_interrupted_result(&frame), "{reason}");
            let events = normalize_claude(&frame);
            assert_eq!(events[0].kind, EventKind::Error, "{reason}");
            assert_eq!(events[0].data["message"], json!("error_during_execution"));
        }
    }

    #[test]
    fn a_failed_result_becomes_an_error_and_a_successful_one_a_status() {
        let err =
            normalize_claude(&json!({ "type": "result", "is_error": true, "result": "boom" }));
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
