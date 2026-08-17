//! The only tests that can detect **vendor** drift.
//!
//! Everything else in this crate's suite compares the parser against bytes a real binary emitted in
//! the past. A frozen fixture cannot notice Claude Code changing its protocol tomorrow. This file
//! re-asks the binary, so it can.
//!
//! # Running it
//!
//! ```sh
//! CADRE_CLAUDE_PATH='C:\path\to\claude.exe' cargo test -p cadre-claude-sdk --test live -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d, and skipped with an explicit message when `CADRE_CLAUDE_PATH` is unset: they need a
//! real binary, three of them start a turn and so bill something on an authenticated machine, and two
//! of those take tens of seconds. The environment variable is the one `cadre-adapter`'s Claude
//! resolver honours, so a developer configures the path once for the whole repo.
//!
//! # Two credential-free, and two not — the split CI runs on
//!
//! `.github/workflows/vendor-drift.yml` runs the credential-free pair weekly against
//! `@anthropic-ai/claude-code@latest`, which is what turns "the vendor moved" from an incident into
//! a red run. Measured, with every Anthropic credential unset and `CLAUDE_CONFIG_DIR` pointed at an
//! empty directory (`account.tokenSource: "none"`): the CLI still answers `initialize` with a
//! four-model list, still answers `set_model` and `interrupt`, still rejects an unknown control
//! subtype with the wording [`cadre_claude_sdk::wire::UNSUPPORTED_SUBTYPE_MARKER`] carries, and
//! still emits `system/init` with a resolved `permissionMode`. The turn it cannot run is the only
//! thing that needs an account.
//!
//! So when adding a test here, know which half it lands in, and add the credential-free ones to that
//! workflow's list — a test CI does not name does not run there.
//!
//! # What each test is for
//!
//! - [`live_handshake_and_control_surface`] — credential-free, and genuinely free: it starts no turn
//!   at all. Spawns, does the `initialize` handshake, probes `set_model` / `interrupt` / an unknown
//!   subtype, and closes. Run this first: if the *control channel* has drifted, everything else will
//!   fail confusingly.
//! - [`live_init_frame_states_the_resolved_permission_mode`] — credential-free, but it does start a
//!   turn, so on an authenticated machine expect a prefill's worth of input tokens and no output.
//!   Pins the one field [`Event::PermissionGateDisabled`] is read off, which is the only detector
//!   CADRE has for a session whose approval gate is open.
//! - [`live_permission_round_trip`] costs one cheap turn and needs an authenticated CLI. It is the
//!   load-bearing one: it makes a real `claude` ask for permission and answers **late**, which is
//!   the exact property CADRE's multi-human approval model needs and the one no offline test can
//!   establish.
//! - [`live_default_options_gate_tool_use`] costs one cheap turn and needs an authenticated CLI.
//!
//! # Why it forces settings off
//!
//! Every test but the last passes `setting_sources(vec![])`. On the machine these were developed on,
//! the user's `~/.claude/settings.json` carries `"defaultMode": "bypassPermissions"`, and with it
//! loaded the CLI approved a `Write` on its own and **never sent `can_use_tool` at all** — a
//! permission test that would have passed by never testing a permission. Loading no settings is the
//! only way to make the run mean the same thing on every machine.

use std::path::PathBuf;
use std::time::Duration;

use cadre_claude_sdk::{
    ClaudeError, ClaudeOptions, Event, PermissionKey, PermissionResult, Session,
};

/// The executable under test, or `None` when the harness has not been told where it is.
fn executable() -> Option<PathBuf> {
    let raw = std::env::var("CADRE_CLAUDE_PATH").ok()?;
    let path = PathBuf::from(raw.trim());
    if path.as_os_str().is_empty() {
        return None;
    }
    Some(path)
}

/// Fails rather than passing when the binary was not supplied.
///
/// These tests are `#[ignore]`d, so nothing reaches this macro by accident: reaching it means
/// someone ran `--ignored` or `--include-ignored` and therefore *asked* for a live run. Printing
/// `SKIPPED` and returning still reports `ok`, which is the failure mode this repository has been
/// bitten by before — a green line for a test that verified nothing. Not running is a failure to
/// run, not a pass, so it is reported as one.
///
/// `CADRE_CLAUDE_LIVE=skip` is the escape hatch for a deliberate "run everything ignored except
/// the ones that need a vendor binary" sweep. It has to be *asked for*, which is the whole point:
/// the quiet path is the one that fails.
macro_rules! require_binary {
    () => {
        match executable() {
            Some(path) => path,
            None if std::env::var("CADRE_CLAUDE_LIVE").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED by CADRE_CLAUDE_LIVE=skip. Nothing was verified against a real binary."
                );
                return;
            }
            None => panic!(
                "live protocol tests were requested but CADRE_CLAUDE_PATH is unset, so nothing \
                 would be verified against a real binary. Set it to the `claude` executable, or \
                 set CADRE_CLAUDE_LIVE=skip to opt out deliberately."
            ),
        }
    };
}

fn options(executable: PathBuf) -> ClaudeOptions {
    ClaudeOptions::new(executable)
        // A temp dir, so a tool call cannot touch the repo.
        .cwd(std::env::temp_dir())
        // Cheap: these tests assert protocol shape, not model quality.
        .model("claude-haiku-4-5-20251001")
        .permission_mode("manual")
        .setting_sources(vec![])
        .extra_arg("--strict-mcp-config")
}

/// Handshake plus the whole control surface, with no model turn — so no tokens.
///
/// Asserts the four things the crate's control layer assumes, each of which was measured once and
/// is re-measured here:
///
/// 1. `initialize` answers with a `models` list (the crate's only source of valid model names).
/// 2. `set_model` with a real model succeeds.
/// 3. `interrupt` succeeds with no turn under way, and yields a receipt.
/// 4. An unknown subtype fails with the string
///    [`ClaudeError::is_unsupported`] matches — the mechanism that makes `set_model` on an
///    incapable build a *report* instead of a silent no-op.
#[tokio::test]
#[ignore = "spawns a real `claude` process; needs CADRE_CLAUDE_PATH"]
async fn live_handshake_and_control_surface() {
    let path = require_binary!();
    let (session, mut events) = Session::spawn(options(path)).await.expect("spawn");

    // Drain in the background so the child is never blocked writing to a pipe nobody reads.
    let drain = tokio::spawn(async move {
        let mut kinds = Vec::new();
        while let Some(event) = events.next().await {
            match event {
                Event::WireDrift { reason, raw } => {
                    // The loudest possible signal. Printed rather than asserted so one odd frame
                    // does not mask the rest of the run's findings.
                    eprintln!("WIRE DRIFT: {reason}\n  frame: {raw}");
                    kinds.push(format!("drift:{reason}"));
                }
                Event::Message(message) => kinds.push(format!("{message:?}").chars().take(40).collect()),
                other => kinds.push(format!("{other:?}").chars().take(60).collect()),
            }
        }
        kinds
    });

    let init = tokio::time::timeout(Duration::from_secs(60), session.initialize())
        .await
        .expect("initialize timed out")
        .expect("initialize failed");
    let models = init["models"].as_array().expect("initialize response must carry `models`");
    assert!(!models.is_empty(), "initialize returned an empty model list");
    eprintln!("initialize: {} models, output_style {}", models.len(), init["output_style"]);

    session
        .set_model(Some("claude-haiku-4-5-20251001"))
        .await
        .expect("set_model with a real model must succeed");

    let receipt = session.interrupt().await.expect("interrupt with no turn under way must succeed");
    eprintln!("interrupt receipt: still_queued={:?}", receipt.still_queued);

    let err = session
        .control_request("definitely_not_a_real_subtype", serde_json::json!({
            "subtype": "definitely_not_a_real_subtype"
        }))
        .await
        .expect_err("an unknown subtype must fail");
    assert!(
        err.is_unsupported(),
        "the CLI's wording for an unknown control subtype has changed — `set_model` on an \
         incapable build will no longer be recognised as unavailable. Got: {err}"
    );
    eprintln!("unsupported-subtype error text still matches: {err}");

    session.close().await.expect("close");
    let kinds = drain.await.expect("drain task");
    eprintln!("events seen: {}", kinds.len());
    assert!(kinds.iter().any(|k| k.starts_with("Closed")), "the session must report Closed");
}

/// `system/init` still **states the mode the CLI resolved**, which is the only source
/// [`Event::PermissionGateDisabled`] has.
///
/// Defect E3, re-measured. `--permission-mode manual` comes back as `"permissionMode":"default"`:
/// the string a caller sent is not the string that took effect, so the resolved value has to be read
/// off the init frame. What is asserted is therefore **not** a particular value — a build that made
/// `manual` stick would be an improvement, not a regression — but that the *field is there at all*.
/// A build that stopped sending it would leave `PermissionGateDisabled` permanently silent, and a
/// silent gate alarm is indistinguishable from a session where the gate held. That is the failure
/// this test exists to make loud, and no frozen fixture can see it.
///
/// # Credential-free, which is not the same as free
///
/// `system/init` is emitted when the first turn *starts*, before the API answers — measured with no
/// credentials at all: the init frame arrived, then the turn ended as a synthetic error carrying
/// `input_tokens: 0` and `total_cost_usd: 0`. That is what lets CI run it on an account-less runner,
/// which is the only place it is genuinely free.
///
/// On an **authenticated** machine it does start a real turn, and this test does not race the API to
/// cancel it. Expect it to bill a prefill — the system prompt and tool definitions, not just the
/// four words below — and effectively no output, since the session is closed as soon as the frame
/// arrives. Cheap, not zero; run it knowing that.
///
/// A `system` frame is used rather than a typed accessor deliberately: `permissionMode` reaches this
/// crate through `SystemMessage::extra`, so asserting on the raw map is asserting on the same bytes
/// the pump reads.
///
/// Every wait is bounded, including spawn and close. The other tests here are run by a human who can
/// see a hang; this one is run weekly by a job whose only alternative to a bound is to sit until its
/// own limit cancels it — and a cancelled job publishes neither its log nor its report.
#[tokio::test]
#[ignore = "spawns a real `claude` process; needs CADRE_CLAUDE_PATH"]
async fn live_init_frame_states_the_resolved_permission_mode() {
    use cadre_claude_sdk::wire::Message;

    let path = require_binary!();
    // `permission_mode("manual")` is what `options()` asks for, and the whole point is that the CLI
    // does not have to honour it.
    let (session, mut events) = tokio::time::timeout(Duration::from_secs(60), Session::spawn(options(path)))
        .await
        .expect("the vendor CLI did not finish starting within 60 s")
        .expect("spawn");
    session.send_user_message("Reply with the single word: ok").expect("queue the turn");

    // `loop`-as-expression rather than a sentinel `Option`: the loop leaves only by `break`ing with
    // the mode or by panicking, and a mutable `None` outside it would leave a "the mode was never
    // recorded" branch that nothing can reach.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    let resolved: String = loop {
        let event = match tokio::time::timeout_at(deadline, events.next()).await {
            Ok(Some(event)) => event,
            // The stream closes only after `Event::Closed`, which is handled below, so reaching here
            // means the session ended without one. A `break` would fall through to the report and
            // blame the missing frame on a timeout it did not have.
            Ok(None) => panic!("the event stream closed before `system/init` arrived"),
            Err(_) => panic!("no `system/init` frame within 120 s"),
        };
        match event {
            Event::Message(Message::System(system)) if system.subtype == "init" => {
                let mode = system.extra.get("permissionMode").cloned();
                eprintln!(
                    "system/init: permissionMode={} capabilities={}",
                    serde_json::to_string(&mode).unwrap_or_default(),
                    serde_json::to_string(&system.extra.get("capabilities")).unwrap_or_default()
                );
                let mode = mode.expect(
                    "`system/init` no longer carries `permissionMode`. That field is the only \
                     source `Event::PermissionGateDisabled` is read off, so without it a session \
                     running under `bypassPermissions` or `acceptEdits` is reported as gated while \
                     tools run unapproved. Find where the CLI states the resolved mode now.",
                );
                let mode = mode.as_str().unwrap_or_else(|| {
                    panic!("`system/init` states permissionMode as {mode}, not as a string")
                });
                break mode.to_string();
            }
            // Neither is a failure of this test's subject, and both are worth seeing in the log of
            // a scheduled run that went red for some other reason.
            Event::WireDrift { reason, raw } => eprintln!("WIRE DRIFT: {reason}\n  frame: {raw}"),
            Event::PermissionGateDisabled { permission_mode } => {
                eprintln!("gate disabled: permissionMode={permission_mode}")
            }
            Event::Closed { status, stderr_tail } => {
                panic!("the child exited before emitting `system/init`: {status:?} {stderr_tail}")
            }
            _ => {}
        }
    };

    // Recorded rather than asserted equal to "default": E3 is a vendor property, and pinning the
    // value would make an improvement look like a regression. What is pinned above is that the
    // field exists and is a string.
    eprintln!("asked for permission_mode=manual, the CLI resolved {resolved:?}");
    // Bounded, and last: the assertion is already made, so a child that will not shut down should
    // be reported as its own failure rather than left to hang a scheduled job.
    tokio::time::timeout(Duration::from_secs(30), session.close())
        .await
        .expect("the session did not close within 30 s")
        .expect("close");
}

/// The load-bearing live test: a real `claude` asks for permission, and we answer **late**.
///
/// Deliberately waits before answering. That delay is the property CADRE's multi-human approval
/// model is built on and the reason this crate exists rather than a simpler one: the decision comes
/// from a human who may be on another machine, and the CLI must still be waiting when it arrives.
/// The recorded evidence is `05-permission-answered-70s-late.jsonl` (70 s, accepted); this run uses
/// a shorter delay so the test is bearable, and the fixture carries the long-form proof.
#[tokio::test]
#[ignore = "spawns a real `claude` process and spends API tokens; needs CADRE_CLAUDE_PATH"]
async fn live_permission_round_trip() {
    let path = require_binary!();
    let (session, mut events) = Session::spawn(options(path)).await.expect("spawn");

    // A `Write` rather than a `Bash(echo …)`: measured, the CLI's own classifier auto-approves a
    // harmless echo and never asks, so a Bash-based test would pass without exercising a permission.
    session
        .send_user_message(
            "Use the Write tool to create a file named cadre-live-probe.txt whose contents are \
             exactly: hi. Then stop.",
        )
        .expect("queue the turn");

    let mut asked = false;
    let mut tool_ran = false;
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
                    "ask: tool={} request_id={} tool_use_id={}",
                    ask.request.tool_name,
                    ask.request_id,
                    ask.tool_use_id()
                );
                assert_eq!(ask.request.tool_name, "Write");
                assert!(ask.tool_use_id().starts_with("toolu_"));
                assert_ne!(
                    ask.request_id,
                    ask.tool_use_id(),
                    "the CLI has started reusing one id for both — PermissionKey's whole reason to \
                     exist has changed"
                );
                asked = true;

                // The late answer. Long enough that a naive implementation with a per-request
                // timeout would already have given up.
                tokio::time::sleep(Duration::from_secs(10)).await;
                session
                    .respond_permission(
                        PermissionKey::tool_use(ask.tool_use_id()),
                        PermissionResult::allow(),
                    )
                    .expect("a late answer must still be deliverable");
            }
            Event::PermissionCancelled { reason, .. } => {
                panic!("the CLI withdrew the ask unexpectedly: {reason:?}")
            }
            Event::PermissionGateDisabled { permission_mode } => {
                panic!("the CLI resolved permissionMode={permission_mode}: the gate is off")
            }
            Event::WireDrift { reason, raw } => {
                eprintln!("WIRE DRIFT: {reason}\n  frame: {raw}");
                drift.push(reason);
            }
            Event::Message(message) => {
                use cadre_claude_sdk::wire::Message;
                if let Message::User(user) = &message {
                    for block in user.message.content.blocks() {
                        if let cadre_claude_sdk::ContentBlock::ToolResult { is_error, .. } = block {
                            tool_ran = true;
                            assert!(!is_error, "the approved Write reported an error");
                        }
                    }
                }
                if let Message::Result(result) = &message {
                    eprintln!("result: subtype={} is_error={}", result.subtype, result.is_error);
                    assert!(!result.is_error, "the turn failed: {result:?}");
                    break;
                }
            }
            Event::Closed { status, stderr_tail } => {
                panic!("the child exited before the turn finished: {status:?} {stderr_tail}")
            }
        }
    }

    assert!(asked, "the CLI never asked for permission — the gate is not active");
    assert!(tool_ran, "the approved tool never produced a result");
    assert!(
        drift.is_empty(),
        "the live session produced frames this crate could not place: {drift:?}"
    );

    session.close().await.expect("close");
    let _ = std::fs::remove_file(std::env::temp_dir().join("cadre-live-probe.txt"));
}

/// The **defaults** gate tool use, on a machine whose own settings say not to.
///
/// The other live tests pass `setting_sources(vec![])` explicitly, which means they prove nothing
/// about what a caller who takes the documented defaults gets. This one takes them: the only
/// departures from [`ClaudeOptions::new`] are a scratch working directory and a cheap model.
///
/// It is the empirical half of review finding 1, and it is worth the tokens because the exposure is
/// not theoretical on this machine — `~/.claude/settings.json` carries
/// `"permissions": {"defaultMode": "bypassPermissions"}`. Run against the old default (settings
/// loaded), the CLI wrote the file itself and this test failed on `the CLI never asked`; the tool
/// had already run before anything could have approved it.
#[tokio::test]
#[ignore = "spawns a real `claude` process and spends API tokens; needs CADRE_CLAUDE_PATH"]
async fn live_default_options_gate_tool_use() {
    let path = require_binary!();
    let (session, mut events) = Session::spawn(
        ClaudeOptions::new(path)
            .cwd(std::env::temp_dir())
            .model("claude-haiku-4-5-20251001"),
    )
    .await
    .expect("spawn");

    let probe = std::env::temp_dir().join("cadre-default-gate-probe.txt");
    let _ = std::fs::remove_file(&probe);
    session
        .send_user_message(
            "Use the Write tool to create a file named cadre-default-gate-probe.txt whose contents \
             are exactly: hi. Then stop.",
        )
        .expect("queue the turn");

    let mut asked = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(180);
    loop {
        let event = match tokio::time::timeout_at(deadline, events.next()).await {
            Ok(Some(event)) => event,
            Ok(None) => break,
            Err(_) => panic!("the live session produced no result within 180 s"),
        };
        match event {
            Event::PermissionRequest(ask) => {
                assert_eq!(ask.request.tool_name, "Write");
                asked = true;
                // Denied, and the turn aborted with it: nothing needs to run for this to have
                // proved what it is here to prove.
                session
                    .respond_permission(
                        PermissionKey::tool_use(ask.tool_use_id()),
                        PermissionResult::Deny {
                            message: "cadre live gate probe".into(),
                            interrupt: Some(true),
                        },
                    )
                    .expect("the denial must be deliverable");
                break;
            }
            Event::PermissionGateDisabled { permission_mode } => panic!(
                "the CLI resolved permissionMode={permission_mode} under the crate's defaults — \
                 the approval gate is off"
            ),
            Event::Closed { status, stderr_tail } => {
                panic!("the child exited before asking: {status:?} {stderr_tail}")
            }
            Event::WireDrift { reason, raw } => eprintln!("WIRE DRIFT: {reason}\n  frame: {raw}"),
            _ => {}
        }
    }

    session.close().await.expect("close");
    assert!(
        asked,
        "the CLI never asked for permission under the crate's default options — a settings file \
         switched the gate off and the session looked gated while it was not"
    );
    assert!(
        !probe.exists(),
        "the denied Write ran anyway: {} exists",
        probe.display()
    );
}

/// A bad executable path is reported as [`ClaudeError::Spawn`] and names the path.
///
/// Cheap enough to run unconditionally: it needs no binary, which is the point.
#[tokio::test]
async fn a_missing_executable_is_reported_with_its_path() {
    let bogus = std::env::temp_dir().join("definitely-not-claude-cadre-test");
    let err = Session::spawn(ClaudeOptions::new(&bogus)).await.expect_err("must not spawn");
    match err {
        ClaudeError::Spawn { path, .. } => assert_eq!(path, bogus),
        other => panic!("expected a Spawn error, got {other:?}"),
    }
    // And the message names the path, because this crate never searches and so a bad path is
    // entirely the caller's to fix.
    let message = Session::spawn(ClaudeOptions::new(&bogus)).await.unwrap_err().to_string();
    assert!(message.contains("definitely-not-claude-cadre-test"), "{message}");
}
