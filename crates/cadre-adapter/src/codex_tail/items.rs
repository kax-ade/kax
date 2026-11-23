//! The structured tool items a rollout persists, as the tool calls a live session already draws.
//!
//! # Why this exists
//!
//! A current Codex runs its tools inside one code-mode `exec` call — a JavaScript cell calling
//! `tools.apply_patch(…)`, `tools.exec_command(…)`, `tools.view_image(…)` — and persists that call as
//! a `custom_tool_call` named `exec` with the script as its body. Normalized verbatim, every edit in
//! a mirrored or archived Codex session was a row reading "Used exec": no diff, no "Edited N files"
//! card after the round, no file in the Review panel.
//!
//! The edit is not lost, though. After each tool runs, Codex writes an `event_msg` `item_completed`
//! carrying the **same item** the app-server sends live — a `FileChange`, `CommandExecution`,
//! `ImageView` or `WebSearch` — and this module turns each into the tool call and result the live
//! driver (`codex_app_server/normalize.rs`) already emits for it, under the same names, so the
//! client's diff model, tool rows and turn summary need no Codex-specific path at all.
//!
//! Measured over the 646 rollouts on the machine this was written on (CLI 0.156.1 - 0.162.1):
//! 1,838 `FileChange`, 19,457 `CommandExecution`, 402 `ImageView` items in the last 60 alone; **no**
//! `custom_tool_call` named `apply_patch` anywhere. A September run that called `exec_command`
//! directly writes the same items with the `function_call`'s own `call_id` as the item id.
//!
//! # The two wire spellings, and the one this emits
//!
//! The rollout spells an item in the vendor's Rust casing; the app-server in its JSON-RPC casing.
//! This emits the app-server's, because that is the one the client already reads:
//!
//! ```text
//! rollout FileChange.changes  {"<path>": {type, unified_diff | content, move_path}}
//! live    fileChange.changes  [{path, kind: {type, move_path}, diff}]
//!
//! rollout CommandExecution    command: [argv], parsed_cmd, exit_code, duration {secs, nanos}
//! live    commandExecution    command: "line", commandActions, exitCode, durationMs
//! ```
//!
//! # What it does *not* do
//!
//! **The wrapper stays.** An `exec` call is still drawn — it is what the model wrote — and its
//! nested items land after it. A script whose tools wrote no item (`write_stdin`, a failed
//! `apply_patch` that never ran) is visible only as that call, which is the honest position.
//!
//! **A direct call is not duplicated.** When an item's id is a `call_…` id the rollout already drew
//! a `function_call` under (a September `exec_command`), the item is *its* call, and a second row
//! would show every command twice. Only the result is enriched then: a `FileChange` still emits its
//! `fileChange` pair, because the call it shares an id with is a shell command and cannot carry a
//! diff — see [`file_change`].

use serde_json::{json, Map, Value};

use crate::types::NormalizedEvent;
use cadre_protocol::generated::EventKind;

/// Whether an item id is one Codex minted for a tool run *inside* a code-mode cell, rather than the
/// `call_id` of a call the rollout already persisted. Every nested item observed starts `exec-`.
fn nested(id: &str) -> bool {
    id.starts_with("exec-")
}

/// One persisted tool item as zero or more tool events, or `None` when the item is not a tool.
pub(super) fn tool_item(item: &Value) -> Option<Vec<NormalizedEvent>> {
    let id = item.get("id").and_then(Value::as_str)?;
    match item.get("type").and_then(Value::as_str)? {
        "FileChange" => Some(file_change(id, item)),
        "CommandExecution" => Some(command_execution(id, item)),
        "ImageView" => Some(image_view(id, item)),
        // Twinned by `web_search_call`, which now carries its id and so pairs with this result.
        "WebSearch" => Some(vec![NormalizedEvent::new(
            EventKind::ToolResult,
            json!({ "toolCallId": id, "output": "", "isError": false }),
        )]),
        _ => None,
    }
}

/// An `apply_patch` that ran, as the `fileChange` pair the live driver emits.
///
/// Emitted whether or not the id names a call already drawn. A nested one has no call at all; a
/// direct one shares its id with a shell `exec_command` (`apply_patch <<'PATCH' …`), and the diff
/// model pairs a result with the *earliest unanswered* call under its id — so the `fileChange` call
/// is given its own id, suffixed, rather than one that would steal the shell call's result.
fn file_change(id: &str, item: &Value) -> Vec<NormalizedEvent> {
    let status = item
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let changes = changes_of(item.get("changes"));
    let call_id = if nested(id) {
        id.to_string()
    } else {
        format!("{id}:fileChange")
    };
    vec![
        NormalizedEvent::new(
            EventKind::ToolCall,
            json!({ "toolCallId": call_id, "name": "fileChange", "input": { "changes": changes } }),
        ),
        NormalizedEvent::new(
            EventKind::ToolResult,
            json!({
                "toolCallId": call_id,
                "output": status,
                "isError": matches!(status, "failed" | "declined"),
                "changes": changes,
            }),
        ),
    ]
}

/// The rollout's path-keyed object as the app-server's list, in the order the patch named the files.
/// That order survives only because the workspace builds `serde_json` with `preserve_order` (another
/// crate enables it, and features unify); a build of this crate alone sorts the keys instead, which
/// changes the order of the card's rows and nothing else.
fn changes_of(raw: Option<&Value>) -> Value {
    let Some(Value::Object(by_path)) = raw else {
        return json!([]);
    };
    let list: Vec<Value> = by_path
        .iter()
        .map(|(path, change)| {
            let kind = change
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("update");
            // Each candidate by type, as the TypeScript twin reads them: a `null` `unified_diff`
            // beside a real `content` must yield the content, not an empty diff.
            let diff = change
                .get("unified_diff")
                .and_then(Value::as_str)
                .or_else(|| change.get("content").and_then(Value::as_str))
                .unwrap_or("");
            let mut kind_obj = Map::new();
            kind_obj.insert("type".into(), json!(kind));
            if kind == "update" {
                kind_obj.insert(
                    "move_path".into(),
                    change.get("move_path").cloned().unwrap_or(Value::Null),
                );
            }
            json!({ "path": path, "kind": Value::Object(kind_obj), "diff": diff })
        })
        .collect();
    Value::Array(list)
}

/// Whether a command item ran unsuccessfully -- **or never said that it ran successfully**. An
/// item with no exit code and no `completed` status (`declined`, or a build that stopped writing
/// either) is not a success: commit and pull-request attribution read `isError: false` as "this ran
/// and git printed that", and a command that was never shown to have run must not claim a sha.
fn command_failed(exit_code: Option<i64>, status: &str) -> bool {
    match exit_code {
        Some(code) => code != 0 || status == "failed",
        None => status != "completed",
    }
}

/// A shell command that ran inside a cell, as a `commandExecution` pair.
///
/// A *direct* one (its id a `call_…` the rollout drew as `exec_command`) emits nothing: that call
/// and its `function_call_output` are already the row, and a second would print it twice.
fn command_execution(id: &str, item: &Value) -> Vec<NormalizedEvent> {
    if !nested(id) {
        return Vec::new();
    }
    let mut input = json!({ "command": command_line(item.get("command")) });
    if let Some(cwd) = item.get("cwd").and_then(Value::as_str) {
        input["cwd"] = json!(cwd.strip_prefix("file://").unwrap_or(cwd));
    }
    if let Some(actions) = command_actions(item.get("parsed_cmd")) {
        input["commandActions"] = actions;
    }
    let exit_code = item.get("exit_code").and_then(Value::as_i64);
    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
    let mut result = json!({
        "toolCallId": id,
        "output": item.get("aggregated_output").and_then(Value::as_str).unwrap_or(""),
        "isError": command_failed(exit_code, status),
    });
    if let Some(code) = exit_code {
        result["exitCode"] = json!(code);
    }
    if let Some(pid) = item.get("process_id").and_then(Value::as_str) {
        result["processId"] = json!(pid);
    }
    if let Some(ms) = duration_ms(item.get("duration")) {
        result["durationMs"] = json!(ms);
    }
    vec![
        NormalizedEvent::new(
            EventKind::ToolCall,
            json!({ "toolCallId": id, "name": "commandExecution", "input": input }),
        ),
        NormalizedEvent::new(EventKind::ToolResult, result),
    ]
}

/// An argv array as the one command line the live item carries. `bash -lc <script>` wrappers are
/// left whole here; the client peels them, for both vendors, in one place.
fn command_line(raw: Option<&Value>) -> Value {
    match raw {
        Some(Value::Array(parts)) => {
            let argv: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
            match argv.as_slice() {
                [shell, flag, script]
                    if shell.rsplit(['/', '\\']).next().is_some_and(|name| {
                        ["pwsh", "pwsh.exe", "powershell", "powershell.exe"]
                            .iter()
                            .any(|candidate| name.eq_ignore_ascii_case(candidate))
                    }) && flag.eq_ignore_ascii_case("-Command") =>
                {
                    json!(script)
                }
                [shell, flag, script]
                    if matches!(shell.rsplit('/').next(), Some("bash" | "sh" | "zsh"))
                        && matches!(*flag, "-lc" | "-c") =>
                {
                    json!(script)
                }
                _ => json!(argv.join(" ")),
            }
        }
        Some(other) => other.clone(),
        None => Value::Null,
    }
}

/// `parsed_cmd` in the live spelling: `list_files` is `listFiles`, `cmd` is `command`.
fn command_actions(raw: Option<&Value>) -> Option<Value> {
    let parsed = raw?.as_array()?;
    let actions: Vec<Value> = parsed
        .iter()
        .filter_map(Value::as_object)
        .map(|action| {
            let mut out = action.clone();
            if let Some(cmd) = out.remove("cmd") {
                out.insert("command".into(), cmd);
            }
            if out.get("type") == Some(&json!("list_files")) {
                out.insert("type".into(), json!("listFiles"));
            }
            Value::Object(out)
        })
        .collect();
    Some(Value::Array(actions))
}

/// Rust's `Duration`, `{secs, nanos}`, as whole milliseconds.
fn duration_ms(raw: Option<&Value>) -> Option<i64> {
    let duration = raw?;
    let secs = duration.get("secs").and_then(Value::as_i64)?;
    let nanos = duration.get("nanos").and_then(Value::as_i64).unwrap_or(0);
    (secs >= 0 && nanos >= 0).then(|| secs * 1000 + nanos / 1_000_000)
}

/// An image the agent looked at, as the `view_image` call the client draws as "Viewed <path>".
fn image_view(id: &str, item: &Value) -> Vec<NormalizedEvent> {
    if !nested(id) {
        return Vec::new();
    }
    let path = item.get("path").and_then(Value::as_str).unwrap_or("");
    let path = path.strip_prefix("file://").unwrap_or(path);
    vec![
        NormalizedEvent::new(
            EventKind::ToolCall,
            json!({ "toolCallId": id, "name": "view_image", "input": { "path": path } }),
        ),
        NormalizedEvent::new(
            EventKind::ToolResult,
            json!({ "toolCallId": id, "output": "", "isError": false }),
        ),
    ]
}
