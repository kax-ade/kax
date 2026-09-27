//! Replays the fixture corpus through the real parser.
//!
//! # PROVENANCE — read this before trusting any of it
//!
//! ## `tests/fixtures/recorded/` — recorded from a real binary
//!
//! Every line was captured from an actual `claude` process on 2026-08-15, Windows 11 x64,
//! `claude 2.1.218 (Claude Code)`, spawned from
//! `…/WinGet/Packages/Anthropic.ClaudeCode_…/claude.exe`. `<< ` prefixes a line the CLI wrote to
//! its stdout; `>> ` prefixes a line that was written to its stdin **and that the CLI accepted**.
//! The recorder was a throwaway Node script that spoke the protocol by hand — not the vendor SDK —
//! so the `>> ` lines are evidence that *this* shape works, not merely that the vendor's does.
//!
//! | file | what it captures |
//! |---|---|
//! | `01-basic-turn.jsonl` | `initialize` handshake, one text-only turn, `result`. Session hooks fire here (`system/hook_started`, `system/hook_response`) because this run loaded the machine's real settings. |
//! | `02-permission-allow-and-control-probe.jsonl` | A `can_use_tool` ask for `Write`, allowed **1.5 s later**; then `set_model` (valid *and* invalid model), `interrupt`, and a deliberately bogus subtype — the four control round-trips whose response shapes the crate depends on. |
//! | `03-permission-deny.jsonl` | The same ask, denied with a message. |
//! | `04-permission-cancelled-by-interrupt.jsonl` | An `interrupt` sent while a `can_use_tool` was pending. **This is where `control_cancel_request` comes from**, and it is the frame a reference implementation this crate was compared against does not handle at all. |
//! | `05-permission-answered-70s-late.jsonl` | The same ask answered **70 s late**, with no `toolUseID` in the response body. Both facts matter: there is no CLI-side deadline, and the control `request_id` alone correlates the answer. |
//!
//! **One documented redaction, applied uniformly.** These files are otherwise byte-identical to
//! what crossed the pipe. Two mechanical transforms were applied to keep 5 sessions under 60 KB and
//! to keep a developer's private plugin inventory out of the repo:
//!
//! 1. In the `initialize` response and the `system/init` frame, the arrays `commands`, `agents`,
//!    `skills`, `plugins`, `tools`, `slash_commands`, `mcp_servers` and `memory_paths` were cut to
//!    their first two entries plus a `{"_redacted": "N further entries removed…"}` marker.
//! 2. Free-text strings longer than 300 characters under the keys `output`, `thinking`,
//!    `signature`, `additionalContext`, `stdout` and `description` were cut to 120 characters plus
//!    `…[TRUNCATED FOR FIXTURE SIZE]`.
//!
//! Neither transform changes a frame's *shape*, which is what these tests assert. No key was
//! renamed, added or removed anywhere else, and nothing in a `control_request`,
//! `control_response`, `control_cancel_request` or `can_use_tool` frame was touched at all — the
//! frames the crate actually correlates on are untouched originals.
//!
//! ## `tests/fixtures/synthetic/` — hand-written, never observed
//!
//! Frames this crate must survive but that could not be provoked from a real binary here. They are
//! **inferred from the vendor's own TypeScript SDK** (`sdk.d.ts` / `sdk.mjs` v0.3.224) and are
//! labelled as such in [`cadre_claude_sdk::CONTRACT`]:
//!
//! - `01-inbound-oddities.jsonl` — `keep_alive`; inbound `hook_callback` and `mcp_message` control
//!   requests; an `Unsupported control request subtype: set_model` error (what an older CLI would
//!   answer, and the case `set_model`'s error path exists for); an unmodelled content-block type;
//!   an unmodelled message `type`; a cancel for a request we never saw; a frame with no `type`.
//! - `02-permission-fields-not-recorded.jsonl` — a `can_use_tool` carrying every optional field
//!   the vendor documents, including a `decision_reason` with real ANSI escapes and a
//!   `matched_ask_rule`. Nothing here was observed; a `Write` ask against a real binary carried
//!   only `permission_suggestions`.
//!
//! ## What a green run of this file does and does not prove
//!
//! It proves the parser still agrees with bytes a real binary emitted **in the past**. A frozen
//! file cannot detect the vendor changing the protocol tomorrow; only `tests/live.rs` can, because
//! only it re-asks the binary. Do not read green here as "the protocol is unchanged".

use std::path::{Path, PathBuf};

use cadre_claude_sdk::wire::{ControlOutcome, ControlRequestBody, Message};
use cadre_claude_sdk::{ClaudeError, ContentBlock, Inbound};
use serde_json::Value;

/// One recorded or synthetic line, with its direction.
struct Line {
    file: String,
    number: usize,
    to_cli: bool,
    value: Value,
}

fn fixtures_dir(kind: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(kind)
}

fn load(kind: &str) -> Vec<Line> {
    let dir = fixtures_dir(kind);
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", dir.display()))
        .map(|e| e.expect("dir entry").path())
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
        .collect();
    // Sorted so a failure names a stable line number across machines.
    files.sort();
    assert!(!files.is_empty(), "no fixtures in {}", dir.display());

    let mut out = Vec::new();
    for path in files {
        let text = std::fs::read_to_string(&path).expect("read fixture");
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        for (i, raw) in text.lines().enumerate() {
            if raw.trim().is_empty() {
                continue;
            }
            let (prefix, body) = raw.split_at(3);
            let to_cli = match prefix {
                ">> " => true,
                "<< " => false,
                other => panic!("{name}:{} bad direction prefix {other:?}", i + 1),
            };
            let value: Value = serde_json::from_str(body)
                .unwrap_or_else(|e| panic!("{name}:{} is not JSON: {e}", i + 1));
            out.push(Line {
                file: name.clone(),
                number: i + 1,
                to_cli,
                value,
            });
        }
    }
    out
}

/// Every inbound line in the corpus must route to something other than `Unmodelled`, except the
/// two lines that are *deliberately* unmodelled.
///
/// This is the regression fence: if a refactor breaks the router, 100-odd real frames stop
/// resolving and the failure names the exact file and line.
#[test]
fn every_recorded_inbound_frame_is_understood() {
    let mut counted = 0;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        counted += 1;
        if let Inbound::Unmodelled { reason, .. } = Inbound::from_value(line.value.clone()) {
            panic!(
                "{}:{} did not parse: {reason}\n{}",
                line.file, line.number, line.value
            );
        }
    }
    // A floor rather than an exact count: adding a recording must not require editing this test,
    // but silently *losing* the corpus must fail.
    assert!(
        counted >= 90,
        "expected the recorded corpus to be substantial, got {counted} frames"
    );
}

/// The four `can_use_tool` asks in the corpus each carry both ids and a non-empty tool name.
///
/// These three fields are the entire correlation contract. If a vendor release drops `tool_use_id`
/// from the ask, CADRE's approval UI loses the only handle it has on the tool call — so they are
/// asserted individually rather than as "it parsed".
#[test]
fn recorded_permission_asks_carry_both_ids() {
    let mut asks = 0;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        let Inbound::ControlRequest(request) = Inbound::from_value(line.value.clone()) else {
            continue;
        };
        let ControlRequestBody::CanUseTool(ask) = request.request else {
            continue;
        };
        asks += 1;
        assert!(
            !request.request_id.is_empty(),
            "{}:{} ask has an empty control request_id",
            line.file,
            line.number
        );
        assert!(
            ask.tool_use_id.starts_with("toolu_"),
            "{}:{} tool_use_id {:?} does not look like a model tool id",
            line.file,
            line.number,
            ask.tool_use_id
        );
        assert_ne!(
            ask.tool_name, "",
            "{}:{} ask has no tool_name",
            line.file, line.number
        );
        // The two ids are different strings. Asserted because the cheapest possible bug in a
        // reimplementation of this protocol is assuming they are the same one.
        assert_ne!(
            request.request_id, ask.tool_use_id,
            "{}:{} the control request_id and the tool_use_id are the same string — the \
             assumption this crate is built to avoid",
            line.file, line.number
        );
    }
    assert_eq!(
        asks, 4,
        "the corpus should contain exactly the four recorded asks"
    );
}

/// The measured `control_response/error` text is what [`cadre_claude_sdk::ClaudeError::is_unsupported`]
/// matches on.
///
/// Fenced here because that match is a substring test against a vendor string, which is the most
/// fragile thing in the crate. If the wording changes, `set_model` on an incapable build goes back
/// to being reported as a generic failure — recoverable, but the fixture is what makes the change
/// visible rather than quiet.
#[test]
fn recorded_control_error_text_is_the_string_we_match_on() {
    let mut found = false;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        let Inbound::ControlResponse(response) = Inbound::from_value(line.value.clone()) else {
            continue;
        };
        if let ControlOutcome::Error { error, .. } = response.response {
            assert_eq!(
                error, "Unsupported control request subtype: definitely_not_a_real_subtype",
                "{}:{} unexpected control error text",
                line.file, line.number
            );
            // Assert the *classifier*, not just the string. Checking only the fixture's text would
            // leave `is_unsupported` free to stop matching it — which is the mutation that turns
            // `set_model` on an incapable build from a reported T1 back into an unexplained
            // failure. Feeding the recorded text through the real predicate is what closes that.
            let as_error = ClaudeError::ControlRequestFailed {
                subtype: "set_model".into(),
                message: error,
            };
            assert!(
                as_error.is_unsupported(),
                "the recorded error text is no longer recognised as `unavailable`: {as_error}"
            );
            found = true;
        }
    }
    assert!(
        found,
        "the corpus must contain the recorded unsupported-subtype error"
    );

    // And the converse: an ordinary control failure must NOT be classified as unavailable, or
    // every transient error would be reported as a missing capability.
    let transient = ClaudeError::ControlRequestFailed {
        subtype: "set_model".into(),
        message: "model is overloaded".into(),
    };
    assert!(!transient.is_unsupported());
}

/// `interrupt` answers with `still_queued`, and `set_model` answers with no body at all.
///
/// The second half is the trap: a naive implementation reads "no `response` key" as failure and
/// reports a model change that in fact happened.
#[test]
fn recorded_control_successes_have_the_two_observed_shapes() {
    let mut bare = 0;
    let mut with_body = 0;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        let Inbound::ControlResponse(response) = Inbound::from_value(line.value.clone()) else {
            continue;
        };
        if let ControlOutcome::Success { response, .. } = response.response {
            match response {
                None => bare += 1,
                Some(_) => with_body += 1,
            }
        }
    }
    assert!(
        bare >= 2,
        "expected the bodyless `set_model` acknowledgements, saw {bare}"
    );
    assert!(
        with_body >= 2,
        "expected `initialize`/`interrupt` bodies, saw {with_body}"
    );
}

/// Exactly one `control_cancel_request` in the corpus, in the interrupt-races-permission recording.
#[test]
fn the_cancel_recording_cancels_the_ask_it_followed() {
    let lines = load("recorded");
    let mut pending: Option<String> = None;
    let mut cancelled: Option<String> = None;
    for line in &lines {
        if line.to_cli || !line.file.starts_with("04-") {
            continue;
        }
        match Inbound::from_value(line.value.clone()) {
            Inbound::ControlRequest(request) => {
                if matches!(request.request, ControlRequestBody::CanUseTool(_)) {
                    pending = Some(request.request_id);
                }
            }
            Inbound::ControlCancel { request_id } => cancelled = Some(request_id),
            _ => {}
        }
    }
    assert_eq!(
        pending, cancelled,
        "the cancel must name the ask that was in flight — otherwise the crate cannot know which \
         human prompt to tear down"
    );
    assert!(
        pending.is_some(),
        "fixture 04 must contain the ask/cancel pair"
    );
}

/// Tool results arrive on a **user** frame, and tool calls on an **assistant** frame.
///
/// Non-obvious enough that CADRE's own normalizer has a dedicated branch for it
/// (`packages/adapter/src/claude/normalize.ts`: `userBlock` reads `tool_result`).
#[test]
fn tool_calls_and_results_land_on_the_frames_the_normalizer_expects() {
    let mut tool_uses = 0;
    let mut tool_results = 0;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        let Inbound::Message(message) = Inbound::from_value(line.value.clone()) else {
            continue;
        };
        match message {
            Message::Assistant(a) => {
                for block in a.message.content.blocks() {
                    if let ContentBlock::ToolUse { id, name, .. } = block {
                        assert!(id.starts_with("toolu_"), "tool_use id {id:?}");
                        assert!(!name.is_empty());
                        tool_uses += 1;
                    }
                }
            }
            Message::User(u) => {
                for block in u.message.content.blocks() {
                    if let ContentBlock::ToolResult { tool_use_id, .. } = block {
                        assert!(tool_use_id.starts_with("toolu_"));
                        tool_results += 1;
                    }
                }
            }
            _ => {}
        }
    }
    assert!(
        tool_uses >= 3,
        "expected recorded tool_use blocks, saw {tool_uses}"
    );
    assert!(
        tool_results >= 2,
        "expected recorded tool_result blocks, saw {tool_results}"
    );
}

/// A `set_model` produces an `isReplay: true` user frame echoing a local command.
///
/// A consumer that renders replays as user input shows a human words they never typed, so the flag
/// has to survive parsing.
#[test]
fn the_set_model_echo_is_marked_as_a_replay() {
    let mut replays = 0;
    for line in load("recorded") {
        if line.to_cli {
            continue;
        }
        if let Inbound::Message(Message::User(u)) = Inbound::from_value(line.value.clone()) {
            if u.is_replay {
                replays += 1;
            }
        }
    }
    assert!(
        replays >= 1,
        "expected the recorded `Set model to …` replay, saw {replays}"
    );
}

/// Every hand-written frame routes somewhere deliberate, including the two that must be
/// `Unmodelled`.
#[test]
fn synthetic_frames_route_as_designed() {
    let mut saw_keep_alive = false;
    let mut saw_unserved_control = 0;
    let mut saw_unknown_block = false;
    let mut saw_unknown_type = false;
    let mut saw_unmodelled = 0;
    let mut saw_rich_ask = false;

    for line in load("synthetic") {
        match Inbound::from_value(line.value.clone()) {
            Inbound::KeepAlive => saw_keep_alive = true,
            Inbound::ControlRequest(request) => match request.request {
                ControlRequestBody::CanUseTool(ask) => {
                    // The point of this fixture: none of these optional fields may be dropped, and
                    // the ANSI escape has to survive so a caller can be seen failing to sanitize.
                    assert_eq!(ask.tool_use_id, "toolu_synthetic_rich");
                    assert!(ask
                        .decision_reason
                        .as_deref()
                        .is_some_and(|r| r.contains('\u{1b}')));
                    assert_eq!(ask.decision_reason_type.as_deref(), Some("safetyCheck"));
                    assert_eq!(ask.requires_user_interaction, Some(true));
                    assert!(ask.permission_suggestions.is_some());
                    // Fields the crate does not model must still be reachable.
                    assert!(ask.extra.contains_key("matched_ask_rule"));
                    assert!(ask.extra.contains_key("classifier_approvable"));
                    saw_rich_ask = true;
                }
                ControlRequestBody::Other(_) => saw_unserved_control += 1,
            },
            Inbound::ControlResponse(_) => {}
            Inbound::ControlCancel { .. } => {}
            Inbound::Message(Message::Assistant(a)) => {
                for block in a.message.content.blocks() {
                    if let ContentBlock::Unknown { block_type, .. } = block {
                        assert_eq!(block_type, "server_tool_use");
                        saw_unknown_block = true;
                    }
                }
            }
            Inbound::Message(Message::Other { message_type, .. }) => {
                assert_eq!(message_type, "some_future_message_type");
                saw_unknown_type = true;
            }
            Inbound::Message(_) => {}
            Inbound::Unmodelled { .. } => saw_unmodelled += 1,
        }
    }

    assert!(saw_keep_alive);
    assert_eq!(
        saw_unserved_control, 2,
        "hook_callback and mcp_message must both be `Other`"
    );
    assert!(
        saw_unknown_block,
        "an unmodelled content block must not fail its message"
    );
    assert!(
        saw_unknown_type,
        "an unmodelled message type must pass through"
    );
    assert!(saw_rich_ask);
    assert_eq!(
        saw_unmodelled, 1,
        "only the `no_type_field` line may be Unmodelled"
    );
}
