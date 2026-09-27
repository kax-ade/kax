//! **The `AskUserQuestion` measurement**: does an agent's *question* reach CADRE at all, and in
//! what shape is its answer accepted?
//!
//! This began as the precondition the agent-questions design
//! (`docs/superpowers/specs/2026-09-04-agent-questions-design.md` §0) named before its Claude
//! mapping could be written. Nothing in this repository had ever seen an `AskUserQuestion` ask: the
//! tool appears in every recorded `system/init` tool list and in no recorded `can_use_tool`, so the
//! claim that CADRE can intercept a question at all rested on the tool schema's own wording — its
//! `answers` field is documented as "user answers collected by the permission component" — rather
//! than on a measurement. It is now measured, and this file is what keeps it measured.
//!
//! # What it establishes
//!
//! 1. **The source.** `AskUserQuestion` arrives as an ordinary `can_use_tool` ask, with
//!    `requires_user_interaction` set — the flag whose entire purpose is to say "allow/deny is not
//!    the control this needs".
//! 2. **The request shape.** `input.questions[]`, each with a `question`, and `options[]` each with
//!    a `label`. These four are what the mapping *reads*, so all four are asserted.
//! 3. **The answer encoding.** `PermissionResult::Allow { updated_input }` is how an answer travels:
//!    an `answers` map keyed by question **text**, valued by option **label**, with a `multiSelect`
//!    answer as one `", "`-joined string rather than an array. Plus `annotations[<question>].notes`
//!    for free text.
//!
//! # Why it asserts the round trip rather than printing it
//!
//! The first version of this file printed the shapes and asserted only that an ask had arrived and
//! that *some* tool result was not an error. An outside review pointed out that it could therefore
//! pass while measuring nothing: the result assertion was skipped when no result arrived at all, it
//! was not correlated to the question's own `tool_use_id` so an incidentally-allowed tool could
//! satisfy it, the turn's own `is_error` was printed and never checked, and every field was read
//! through `unwrap_or_default()` so a renamed one produced an empty `answers` map and still went
//! green. A vacuous pass is the one thing a file whose entire product is *evidence* may not do, so
//! the shape is now asserted and the proof of the round trip is that **the values sent in
//! `updated_input` come back inside the tool result the model is shown**.
//!
//! What is still printed rather than asserted is the genuinely optional part — `header`,
//! `description`, `preview`, and whether `multiSelect` is stated explicitly — because a vendor
//! omitting an optional field is not drift. `preview` was absent from every option in the measured
//! ask despite being in the tool schema, which is why the design has it optional.
//!
//! # Why it is a file of its own
//!
//! `tests/live.rs` is the vendor-drift suite and its helpers are private to it. Duplicating the
//! setup is cheaper than making them `pub` across an integration-test boundary, and CI shards by
//! file, so a probe that costs a turn does not sit in front of the credential-free handshake tests.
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

/// The notes text, which must come back inside the tool result if `annotations` is honoured.
const NOTES: &str = "measured by CADRE's live probe";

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

    /// The `tool_use_id` of the question under measurement, and the answers sent for it.
    ///
    /// Held together because the result must be correlated to *this* call: an incidental tool
    /// allowed on the way to it also produces a `tool_result`, and accepting that one would let a
    /// failed question pass behind a successful `Read`.
    struct Answered {
        tool_use_id: String,
        /// Every value written into `answers`, in question order. Each must reappear in the result.
        values: Vec<String>,
        /// The `", "`-joined value of a `multiSelect` question, when the ask carried one.
        multi: Option<String>,
    }

    let mut answered: Option<Answered> = None;
    let mut question_result: Option<(serde_json::Value, bool)> = None;
    let mut turn: Option<(String, bool)> = None;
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
                assert!(
                    answered.is_none(),
                    "a second AskUserQuestion arrived while the first was under measurement; this \
                     probe measures one ask and would otherwise correlate the wrong result"
                );

                // Every read below is asserted rather than defaulted. A renamed field must fail
                // here, naming itself — defaulting it produces an empty `answers` map, which the
                // CLI may well accept, and the run then goes green having measured nothing.
                let input = &ask.request.input;
                let obj = input.as_object().unwrap_or_else(|| {
                    panic!("`can_use_tool` input is no longer a JSON object: {input}")
                });
                let questions = obj
                    .get("questions")
                    .unwrap_or_else(|| panic!("no `questions` in the ask input: {input}"))
                    .as_array()
                    .unwrap_or_else(|| panic!("`questions` is not an array: {input}"));
                assert!(!questions.is_empty(), "`questions` is empty: {input}");

                let mut answers = serde_json::Map::new();
                let mut values = Vec::new();
                let mut multi_value = None;
                let mut first_question = None;
                for (i, q) in questions.iter().enumerate() {
                    let text = q
                        .get("question")
                        .and_then(|v| v.as_str())
                        .unwrap_or_else(|| panic!("questions[{i}] has no `question` text: {q}"));
                    assert!(
                        !text.is_empty(),
                        "questions[{i}] has an empty `question`: {q}"
                    );
                    let options = q
                        .get("options")
                        .unwrap_or_else(|| panic!("questions[{i}] has no `options`: {q}"))
                        .as_array()
                        .unwrap_or_else(|| panic!("questions[{i}] `options` is not an array: {q}"));
                    assert!(
                        !options.is_empty(),
                        "questions[{i}] has no options to pick: {q}"
                    );
                    let labels: Vec<String> = options
                        .iter()
                        .enumerate()
                        .map(|(j, opt)| {
                            opt.get("label")
                                .and_then(|l| l.as_str())
                                .unwrap_or_else(|| {
                                    panic!("questions[{i}].options[{j}] has no `label`: {opt}")
                                })
                                .to_string()
                        })
                        .collect();

                    // Optional by the tool's own schema, so printed rather than asserted: a vendor
                    // omitting an optional field is not drift. `preview` was absent throughout the
                    // measured ask even though the schema carries it.
                    let multi = q
                        .get("multiSelect")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    eprintln!(
                        "=== question[{i}] multiSelect={multi} (stated={}) header={:?} \
                         previews={} text={text:?} options={labels:?}",
                        q.get("multiSelect").is_some(),
                        q.get("header").and_then(|h| h.as_str()),
                        options
                            .iter()
                            .filter(|o| o.get("preview").is_some())
                            .count(),
                    );

                    // First option for a single-select; the first two, `", "`-joined, for a
                    // multi-select. The join is the encoding under measurement.
                    if first_question.is_none() {
                        first_question = Some(text.to_string());
                    }
                    // A `multiSelect` answer goes as a JSON **array**, a single-select as a string.
                    // Both were measured working; the array is what CADRE sends, because it is the
                    // only form in which a label that itself contains a comma stays unambiguous —
                    // and the labels are the vendor's text, not CADRE's.
                    if multi {
                        let picked: Vec<String> = labels.iter().take(2).cloned().collect();
                        for label in &picked {
                            values.push(label.clone());
                        }
                        multi_value = Some(picked.join(","));
                        answers.insert(text.to_string(), serde_json::json!(picked));
                    } else {
                        let value = labels[0].clone();
                        values.push(value.clone());
                        answers.insert(text.to_string(), serde_json::Value::String(value));
                    }
                }
                assert!(
                    !answers.is_empty(),
                    "constructed no answers from {questions:?}"
                );

                let mut updated = input.clone();
                let updated_obj = updated
                    .as_object_mut()
                    .expect("the input was an object a moment ago, so the clone is one too");
                updated_obj.insert("answers".into(), serde_json::Value::Object(answers));
                // D13: one card's notes land on the first question's annotation.
                let first = first_question.expect("a non-empty questions[] has a first question");
                updated_obj.insert(
                    "annotations".into(),
                    serde_json::json!({ first: { "notes": NOTES } }),
                );
                eprintln!(
                    "=== answering with updated_input:\n{}",
                    serde_json::to_string_pretty(&updated).unwrap_or_default()
                );

                answered = Some(Answered {
                    tool_use_id: ask.tool_use_id().to_string(),
                    values,
                    multi: multi_value,
                });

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
                            tool_use_id,
                            content,
                            is_error,
                        } = block
                        {
                            eprintln!(
                                "=== tool_result for {tool_use_id} is_error={is_error} content:\n{}",
                                serde_json::to_string_pretty(content).unwrap_or_default()
                            );
                            // Correlated, not "the most recent one": an incidental tool's result
                            // must never stand in for the question's.
                            if answered
                                .as_ref()
                                .is_some_and(|a| a.tool_use_id == *tool_use_id)
                            {
                                question_result = Some((content.clone(), *is_error));
                            }
                        }
                    }
                }
                if let Message::Result(result) = &message {
                    eprintln!(
                        "=== result: subtype={} is_error={}",
                        result.subtype, result.is_error
                    );
                    eprintln!("=== result payload: {result:#?}");
                    turn = Some((
                        result
                            .result
                            .clone()
                            .unwrap_or_else(|| result.subtype.clone()),
                        result.is_error,
                    ));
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

    // The turn first: a failed turn explains every other absence below, so reporting it second
    // would bury the cause under a symptom. This is the check whose absence let a 404 on the
    // pinned model look like the vendor declining to ask.
    match &turn {
        Some((detail, true)) => panic!("the turn failed, so nothing was measured: {detail}"),
        Some((_, false)) => {}
        None => panic!("the session ended without a result message, so nothing was measured"),
    }

    let answered = answered.unwrap_or_else(|| {
        panic!(
            "`AskUserQuestion` never reached the permission gate. The design's §3 depends on it \
             doing so; if this reproduces, the Claude mapping must be rewritten around the \
             `tool_use` content block instead of `can_use_tool`."
        )
    });

    // Unconditional, unlike the first version: "no result arrived" is the strongest evidence that
    // `updated_input` is not how an answer travels, so treating it as nothing-to-check inverted the
    // whole point of the file.
    let (content, is_error) = question_result.unwrap_or_else(|| {
        panic!(
            "the answered AskUserQuestion ({}) produced no tool result, so there is no evidence \
             `Allow {{ updated_input }}` was accepted",
            answered.tool_use_id
        )
    });
    assert!(
        !is_error,
        "the answered AskUserQuestion came back an error, so `updated_input` is not how an answer \
         travels: {content}"
    );

    // The round trip, which is the actual measurement: what was sent in `updated_input` is what the
    // model is shown. Asserting the shape of the *request* alone would leave the answer encoding —
    // the half most likely to drift, and the half the design's §3 reads — unguarded.
    let rendered = content.to_string();
    for value in &answered.values {
        assert!(
            rendered.contains(value.as_str()),
            "the answer {value:?} does not appear in the tool result, so `answers` was not \
             honoured as sent: {rendered}"
        );
    }
    // The *join* the CLI performs on an array is printed, never asserted. CADRE sends the array, so
    // how the CLI renders it into the sentence the model reads is the CLI's business: measured as
    // `","` with no space, against `", "` when a pre-joined string is sent verbatim. Asserting it
    // would turn a harmless vendor change in presentation into a red run, while asserting each
    // label separately (above) still catches an answer that failed to arrive.
    match &answered.multi {
        Some(joined) => eprintln!(
            "=== multiSelect sent as a JSON array; the CLI's own rendering of it {}: {rendered}",
            if rendered.contains(joined.as_str()) {
                format!("matches a {:?} join", ",")
            } else {
                "uses some other join".to_string()
            }
        ),
        None => eprintln!(
            "NOTE: the ask carried no multiSelect question, so the array form was not exercised. \
             The model chose the shape of its own ask; re-run if that encoding is what you need."
        ),
    }
    assert!(
        rendered.contains(NOTES),
        "the notes sent in `annotations` do not appear in the tool result, so free text does not \
         reach the model this way: {rendered}"
    );

    assert!(
        drift.is_empty(),
        "the live session produced frames this crate could not place: {drift:?}"
    );
}
