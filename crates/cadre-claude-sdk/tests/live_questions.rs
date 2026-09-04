//! **The `AskUserQuestion` measurement**: does an agent's *question* reach CADRE at all, and in
//! what shape is its answer accepted?
//!
//! This is the precondition the agent-questions design
//! (`docs/superpowers/specs/2026-09-04-agent-questions-design.md` §0) names before its Claude
//! mapping may be written. Nothing in this repository had ever seen an `AskUserQuestion` ask: the
//! tool appears in every recorded `system/init` tool list and in no recorded `can_use_tool`, so the
//! claim that CADRE can intercept a question at all rested on the tool schema's own wording — its
//! `answers` field is documented as "user answers collected by the permission component" — rather
//! than on a measurement.
//!
//! # Three things it settles, all of which the design's §3 currently *infers*
//!
//! 1. **The source.** Does `AskUserQuestion` arrive as a `can_use_tool` ask like any other tool, or
//!    does the CLI answer it internally and never ask?
//! 2. **The request shape.** Whether `input.questions[]` carries `question`, `header`,
//!    `multiSelect` and `options[]` as the tool schema says, and whether
//!    `requires_user_interaction` is set on it — the flag whose entire purpose is to say
//!    "allow/deny is not the control this needs".
//! 3. **The answer encoding.** Whether `PermissionResult::Allow { updated_input }` is how an answer
//!    travels, and — the detail most likely to be wrong — how a `multiSelect` answer is spelled.
//!    The tool types `answers` as one string per question, which suggests a delimiter rather than
//!    an array; guessing wrong makes an answer arrive as a single nonsense option.
//!
//! # Why it prints more than it asserts
//!
//! A measurement that fails the run when a vendor field is named something else tells you less than
//! one that shows you what it *is* named. So the shape is printed and the two load-bearing facts
//! are asserted: the ask arrives, and the answered tool call does not come back an error.
//!
//! # Why it is a file of its own
//!
//! `tests/live.rs` is the vendor-drift suite and its helpers are private to it. Duplicating twelve
//! lines of setup is cheaper than making them `pub` across an integration-test boundary, and CI
//! shards by file, so a probe that costs a turn does not sit in front of the credential-free
//! handshake tests.
//!
//! ```sh
//! CADRE_CLAUDE_PATH="$HOME/.local/bin/claude.exe" \
//!   cargo test -p cadre-claude-sdk --test live_questions -- --ignored --nocapture
//! ```

use std::path::PathBuf;
use std::time::Duration;

use cadre_claude_sdk::{ClaudeOptions, Event, PermissionKey, PermissionResult, Session};

/// The executable under test, or `None` when the harness has not been told where it is.
fn executable() -> Option<PathBuf> {
    let raw = std::env::var("CADRE_CLAUDE_PATH").ok()?;
    let path = PathBuf::from(raw.trim());
    if path.as_os_str().is_empty() {
        return None;
    }
    Some(path)
}

/// `tests/live.rs`'s options, minus the model. Two of these are load-bearing.
///
/// **`setting_sources(vec![])`.** On this machine `~/.claude/settings.json` carries
/// `"defaultMode": "bypassPermissions"`, and with it loaded the CLI answers permissions itself and
/// never sends `can_use_tool` at all — a run that would conclude "questions do not reach CADRE"
/// from a gate that was switched off.
///
/// **No `.model()`.** `tests/live.rs` pins `claude-haiku-4-5-20251001` to keep its turns cheap, and
/// on this machine that id answers `404` — "It may not exist or you may not have access to it" — so
/// the turn fails before a single tool is considered. Measured: the run took 2.1 s, reported
/// `is_error: true` with `api_error_status: 404`, and looked exactly like the vendor not asking. A
/// probe that pins a model reports the account's model list rather than the question protocol, so
/// the CLI's own default is used and the turn is kept to one tool call instead.
fn options(executable: PathBuf) -> ClaudeOptions {
    ClaudeOptions::new(executable)
        .cwd(std::env::temp_dir())
        .permission_mode("manual")
        .setting_sources(vec![])
        .extra_arg("--strict-mcp-config")
}

#[tokio::test]
#[ignore = "spawns a real `claude` process and costs a turn; needs CADRE_CLAUDE_PATH"]
async fn live_ask_user_question_reaches_the_permission_gate() {
    // The same three-way as `tests/live.rs`'s `require_binary!`, and it must stay the same: a
    // deliberate `--include-ignored` sweep sets `CADRE_CLAUDE_LIVE=skip` to opt out of every test
    // that needs a vendor binary, and a file that hard-failed there while its neighbour skipped
    // would make the sweep unusable. Not running is still reported as a failure to run when the
    // opt-out was *not* asked for — a green line for a test that measured nothing is the failure
    // mode this repository has been bitten by before.
    let path = match executable() {
        Some(path) => path,
        None if std::env::var("CADRE_CLAUDE_LIVE").as_deref() == Ok("skip") => {
            eprintln!(
                "SKIPPED by CADRE_CLAUDE_LIVE=skip. Nothing was measured against a real binary."
            );
            return;
        }
        None => panic!(
            "the AskUserQuestion measurement was requested but CADRE_CLAUDE_PATH is unset, so \
             nothing would be measured against a real binary. Set it to the `claude` executable, \
             or set CADRE_CLAUDE_LIVE=skip to opt out deliberately."
        ),
    };
    let (session, mut events) = Session::spawn(options(path)).await.expect("spawn");

    // Both kinds in one ask: the design ships `multi_select` in v1, and the multi-select answer
    // encoding is the single most likely thing to be wrong.
    session
        .send_user_message(
            "Use the AskUserQuestion tool, right now, to ask me two things: (1) which auth method \
             to use, with the options OAuth and JWT; and (2) which features to enable, with the \
             options SSO, MFA and SCIM, as a multi-select. Ask both in one call. Do not do \
             anything else first.",
        )
        .expect("queue the turn");

    let mut asked = false;
    let mut tool_result: Option<(serde_json::Value, bool)> = None;
    let mut drift = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(180);

    loop {
        let event = match tokio::time::timeout_at(deadline, events.next()).await {
            Ok(Some(event)) => event,
            Ok(None) => break,
            Err(_) => panic!("the live session produced no result within 180 s"),
        };
        match event {
            Event::PermissionRequest(ask) => {
                eprintln!(
                    "\n=== ask: tool={} request_id={} tool_use_id={} requires_user_interaction={:?}",
                    ask.request.tool_name,
                    ask.request_id,
                    ask.tool_use_id(),
                    ask.request.requires_user_interaction,
                );
                eprintln!(
                    "=== input:\n{}",
                    serde_json::to_string_pretty(&ask.request.input).unwrap_or_default()
                );

                if ask.request.tool_name != "AskUserQuestion" {
                    // Something the model reached for on the way. Allow it and keep waiting for the
                    // tool actually under measurement.
                    session
                        .respond_permission(
                            PermissionKey::tool_use(ask.tool_use_id()),
                            PermissionResult::allow(),
                        )
                        .expect("answer the incidental ask");
                    continue;
                }
                asked = true;

                // Answer in the shape §3 infers: the original input plus an `answers` map keyed by
                // question *text*, with a comma-joined multi-select — the delimiter the design
                // flags as unverified.
                let mut updated = ask.request.input.clone();
                let questions = updated
                    .get("questions")
                    .and_then(|q| q.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut answers = serde_json::Map::new();
                let mut first_question: Option<String> = None;
                for (i, q) in questions.iter().enumerate() {
                    let text = q
                        .get("question")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let multi = q
                        .get("multiSelect")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let options: Vec<String> = q
                        .get("options")
                        .and_then(|o| o.as_array())
                        .map(|o| {
                            o.iter()
                                .filter_map(|opt| {
                                    opt.get("label")
                                        .and_then(|l| l.as_str())
                                        .map(str::to_string)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    eprintln!(
                        "=== question[{i}] multiSelect={multi} header={:?} text={text:?} options={options:?}",
                        q.get("header").and_then(|h| h.as_str()),
                    );
                    let value = if multi {
                        options
                            .iter()
                            .take(2)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(", ")
                    } else {
                        options.first().cloned().unwrap_or_default()
                    };
                    if first_question.is_none() {
                        first_question = Some(text.to_string());
                    }
                    answers.insert(text.to_string(), serde_json::Value::String(value));
                }
                if let Some(obj) = updated.as_object_mut() {
                    obj.insert("answers".into(), serde_json::Value::Object(answers));
                    // D13: one card's notes land on the first question's annotation.
                    if let Some(first) = first_question {
                        obj.insert(
                            "annotations".into(),
                            serde_json::json!({ first: { "notes": "measured by CADRE's live probe" } }),
                        );
                    }
                }
                eprintln!(
                    "=== answering with updated_input:\n{}",
                    serde_json::to_string_pretty(&updated).unwrap_or_default()
                );

                session
                    .respond_permission(
                        PermissionKey::tool_use(ask.tool_use_id()),
                        PermissionResult::Allow {
                            updated_input: Some(updated),
                            updated_permissions: None,
                        },
                    )
                    .expect("an answer must be deliverable");
            }
            Event::PermissionCancelled { reason, .. } => {
                panic!("the CLI withdrew the ask: {reason:?}")
            }
            Event::PermissionGateDisabled { permission_mode } => panic!(
                "the CLI resolved permissionMode={permission_mode}: the gate is off, so this run \
                 could not have measured anything"
            ),
            Event::WireDrift { reason, raw } => {
                eprintln!("WIRE DRIFT: {reason}\n  frame: {raw}");
                drift.push(reason);
            }
            Event::Message(message) => {
                use cadre_claude_sdk::wire::Message;
                if let Message::Assistant(a) = &message {
                    for block in a.message.content.blocks() {
                        if let cadre_claude_sdk::ContentBlock::ToolUse { name, input, .. } = block {
                            eprintln!(
                                "=== assistant tool_use name={name} input:\n{}",
                                serde_json::to_string_pretty(input).unwrap_or_default()
                            );
                        }
                    }
                }
                if let Message::User(user) = &message {
                    for block in user.message.content.blocks() {
                        if let cadre_claude_sdk::ContentBlock::ToolResult {
                            content,
                            is_error,
                            ..
                        } = block
                        {
                            eprintln!(
                                "=== tool_result is_error={is_error} content:\n{}",
                                serde_json::to_string_pretty(content).unwrap_or_default()
                            );
                            tool_result = Some((content.clone(), *is_error));
                        }
                    }
                }
                if let Message::Result(result) = &message {
                    eprintln!(
                        "=== result: subtype={} is_error={}",
                        result.subtype, result.is_error
                    );
                    // The whole payload, because a run that fails here fails *before* anything was
                    // measured, and "is_error=true" on its own names no cause.
                    eprintln!("=== result payload: {result:#?}");
                    break;
                }
            }
            Event::Closed {
                status,
                stderr_tail,
            } => {
                panic!("the child exited before the turn finished: {status:?} {stderr_tail}")
            }
        }
    }

    assert!(
        asked,
        "`AskUserQuestion` never reached the permission gate. The design's §3 assumes it does; if \
         this reproduces, the Claude mapping must be rewritten around the `tool_use` content block \
         instead of `can_use_tool`."
    );
    if let Some((content, is_error)) = &tool_result {
        assert!(
            !is_error,
            "the answered AskUserQuestion came back an error, so `updated_input` is not how an \
             answer travels: {content:?}"
        );
    }
    assert!(
        drift.is_empty(),
        "the live session produced frames this crate could not place: {drift:?}"
    );
}
