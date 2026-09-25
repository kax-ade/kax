//! The fence: a `pty` binding driven against the **real Claude Code CLI**, with the approval gate
//! armed, end to end.
//!
//! # What only this test can establish
//!
//! Every other test in this crate proves the gate answers a client CADRE itself wrote. None of them
//! can prove the thing the whole design rests on: that a **real `claude`** given CADRE's
//! `--settings` actually *runs the hook*, blocks on it, and honours the answer. That claim is a
//! claim about somebody else's program, and a mock is a second reading of the same document by the
//! same author — it agrees wherever the author misread, which is precisely where the bugs are.
//!
//! Concretely, one run of [`live_pty_approval_gate_fires`] exercises:
//!
//! - the `--settings` payload being accepted by the CLI rather than rejected as malformed;
//! - the hook command surviving whatever shell the CLI hands it to (measured on this machine: both
//!   `SHELL=…/Git/bin/bash.exe` and `ComSpec=cmd.exe` are in scope);
//! - `--approve-hook` dispatch inside a real process launched by a real CLI;
//! - the `PreToolUse` payload's `tool_use_id`, `tool_name` and `session_id` reaching the gate;
//! - the loopback token surviving the trip through the child's environment;
//! - and the decision travelling back as a `hookSpecificOutput` the CLI reads.
//!
//! # Running it
//!
//! ```sh
//! CADRE_CLAUDE_PATH='C:\path\to\claude.exe' \
//!   cargo test -p cadre-adapter --test live_pty -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d because it launches a real, authenticated CLI and spends a turn's worth of tokens.
//!
//! # Not running it is a failure, not a pass
//!
//! Reaching the macro below means somebody asked for `--ignored`, so a missing binary is a request
//! that could not be served. Printing `SKIPPED` and returning still reports `ok`, which is the
//! failure mode this repository has been bitten by repeatedly — a green line for a test that
//! verified nothing. `CADRE_PTY_LIVE=skip` is the deliberate opt-out; it has to be *asked for*,
//! which is the whole point.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_adapter::pty::{ClaudePtyAdapter, ClaudePtyDeps};
use cadre_adapter::types::{AgentAdapter, ApprovalDecider, ApprovalScope, SpawnOptions};
use cadre_protocol::generated::EventKind;

/// The `claude` under test, or `None` when the harness has not been told where it is.
fn executable() -> Option<String> {
    if let Ok(raw) = std::env::var("CADRE_CLAUDE_PATH") {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    // Fall back to the same resolution a spawn performs, so a machine with `claude` on `PATH` needs
    // no configuration at all — and so this test exercises the resolver too.
    cadre_adapter::claude::resolve_claude_executable(
        &cadre_adapter::path_search::PathSearchDeps::host(),
        // A terminal binding, so a batch shim is refused here exactly as it is in production.
        cadre_adapter::path_search::SpawnVia::PortablePty,
    )
    .ok()
}

macro_rules! require_binary {
    () => {
        match executable() {
            Some(path) => path,
            None if std::env::var("CADRE_PTY_LIVE").as_deref() == Ok("skip") => {
                eprintln!(
                    "SKIPPED by CADRE_PTY_LIVE=skip. Nothing was verified against a real binary."
                );
                return;
            }
            None => panic!(
                "the live PTY test was requested but no `claude` could be found, so nothing would \
                 be verified against a real binary. Set CADRE_CLAUDE_PATH to the executable, or \
                 set CADRE_PTY_LIVE=skip to opt out deliberately."
            ),
        }
    };
}

/// Everything the terminal has produced so far.
type Terminal = Arc<Mutex<Vec<u8>>>;

/// Wait until the terminal has been quiet for `quiet`, or until `budget` runs out.
///
/// **Measured, on the first run of this test:** a fresh `cwd` makes Claude Code open a *trust this
/// folder* dialog before the prompt exists. A message typed on a fixed timer went into that dialog
/// and its Return chose "Yes, I trust this folder" — so the test then waited three minutes for a
/// tool call nobody had asked for, and the captured terminal showed an empty prompt under a
/// perfectly healthy TUI. Timing a TUI is not a thing that works; waiting for it to stop drawing is.
async fn settle(terminal: &Terminal, quiet: Duration, budget: Duration) {
    let deadline = tokio::time::Instant::now() + budget;
    let mut last = usize::MAX;
    let mut stable_since = tokio::time::Instant::now();
    while tokio::time::Instant::now() < deadline {
        let now = terminal.lock().unwrap().len();
        if now == last {
            if stable_since.elapsed() >= quiet {
                return;
            }
        } else {
            last = now;
            stable_since = tokio::time::Instant::now();
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// The tail of the terminal, for a failure message that shows the actual state rather than guessing.
fn tail(terminal: &Terminal) -> String {
    let text = String::from_utf8_lossy(&terminal.lock().unwrap().clone()).into_owned();
    let chars: Vec<char> = text.chars().collect();
    chars[chars.len().saturating_sub(2500)..].iter().collect()
}

/// A syntactically valid v4-shaped UUID. The CLI refuses `--session-id` values that are not one.
fn session_id() -> String {
    use std::hash::{BuildHasher as _, Hasher as _};
    let mut hex = String::new();
    for salt in 0u64..2 {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u64(salt);
        hasher.write_u32(std::process::id());
        hex.push_str(&format!("{:016x}", hasher.finish()));
    }
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..15],
        &hex[15..18],
        &hex[18..30]
    )
}

/// Where the CLI keeps its own conversations: `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`.
///
/// The child inherits this process's environment (`pty_child_env`), so reading the variables the CLI
/// reads is reading its actual configuration rather than assuming a default.
///
/// `USERPROFILE` before `HOME` on Windows, for `cadre_archive::paths::home_dir`'s reason: that is
/// what `os.homedir()` uses there, and this repo is developed under Git Bash, which sets a
/// POSIX-flavoured `HOME` pointing somewhere the Node CLI never writes.
fn claude_projects_root() -> PathBuf {
    if let Some(dir) = non_empty_env("CLAUDE_CONFIG_DIR") {
        return PathBuf::from(dir.trim()).join("projects");
    }
    let mut home = None;
    if cfg!(windows) {
        home = non_empty_env("USERPROFILE");
    }
    let home = home.or_else(|| non_empty_env("HOME")).unwrap_or_default();
    PathBuf::from(home).join(".claude").join("projects")
}

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

/// The CLI's own transcript for `session`, **searched for** rather than computed.
///
/// The per-project directory name is Claude Code's mangling of `cwd`, which is the vendor's
/// business and not something this test should reproduce — a temp directory's name in particular
/// mangles differently across versions. The session id, by contrast, is a v4 UUID this run minted
/// and passed as `--session-id`, so it is unique on the machine: one `read_dir` over the project
/// directories finds the file without guessing.
///
/// Polled, because the JSONL is written by another process: measured, it appears within ~450 ms of
/// the first submit, so ten seconds is generous rather than tuned.
async fn vendor_transcript(session: &str) -> Option<PathBuf> {
    let root = claude_projects_root();
    let needle = format!("{session}.jsonl");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let candidate = entry.path().join(&needle);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Every tool result the CLI recorded, as text.
///
/// The one channel in which a *blocked* tool call is unambiguous. `toolUseResult` is the CLI's own
/// record of what it handed the model for one `tool_use_id`: the shim's stderr when a `PreToolUse`
/// hook exited 2, the command's output when it ran. Restricted to tool results on purpose — the
/// prompt this test types names the command, so scanning whole lines would match the *request* and
/// call it output.
///
/// # Panics
///
/// On a transcript it cannot read, and on a **complete** record it cannot parse. A record the CLI
/// finished writing and this function skipped is a record it did not rule *out*, and the one it
/// would most want to rule out is a command that ran — silently skipping it is how a security test
/// goes green on evidence it never read. The exemption is the last line when it carries no newline:
/// that is the partial append `mirror::tail` exists to hold, and `stop()` can kill the CLI
/// mid-write. It is not dropped either — it is returned unparsed, so a half-written success cannot
/// hide in it.
fn tool_results(transcript: &std::path::Path) -> Vec<String> {
    let text = std::fs::read_to_string(transcript).unwrap_or_else(|e| {
        panic!(
            "the transcript at {} could not be read ({e}), so whether the tool call ran cannot be \
             observed and this run verified nothing",
            transcript.display()
        )
    });
    let mut out = Vec::new();
    let mut rest = text.as_str();
    while let Some(newline) = rest.find('\n') {
        let (line, after) = rest.split_at(newline);
        rest = &after[1..];
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let entry: serde_json::Value = serde_json::from_str(line).unwrap_or_else(|e| {
            panic!(
                "a complete record in {} did not parse ({e}); this test cannot claim to have read \
                 the transcript it is judging. The record:\n{line}",
                transcript.display()
            )
        });
        if let Some(result) = entry.get("toolUseResult") {
            out.push(match result.as_str() {
                Some(s) => s.to_string(),
                None => result.to_string(),
            });
        }
        // The same content as the model saw it, for a CLI version that stops writing the summary
        // field. Both are read so neither one alone is load-bearing.
        if let Some(blocks) = entry.pointer("/message/content").and_then(|c| c.as_array()) {
            for block in blocks
                .iter()
                .filter(|b| b["type"] == serde_json::json!("tool_result"))
            {
                out.push(block["content"].to_string());
            }
        }
    }
    if !rest.trim().is_empty() {
        out.push(rest.to_string());
    }
    out
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "launches the real Claude Code CLI and spends a turn"]
async fn live_pty_approval_gate_fires() {
    let claude = require_binary!();
    // A temp directory, so the tool call the agent proposes cannot touch the repo — and so the
    // *denial* this test issues is the only outcome either way.
    let cwd = tempfile::tempdir().expect("a temp dir");

    let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
        executable: Some(claude.clone()),
        // The shim. In production this is `cadred` itself; here it is the binary that contains the
        // same three lines — see `src/bin/cadre-approve-hook.rs`.
        daemon_executable: Some(env!("CARGO_BIN_EXE_cadre-approve-hook").to_string()),
        // Shortened, keeping the ordering and the ten-second margins the adapter enforces: a test
        // that waited the production ten minutes for an unanswered call would not be run.
        approval_deadline_ms: 60_000,
        shim_deadline_ms: 90_000,
        hook_timeout_seconds: 120,
        // A real TUI, so the real 150 ms paste gap applies.
        ..Default::default()
    });

    let mut opts = SpawnOptions::new(cwd.path().to_string_lossy().into_owned());
    let vendor_session = session_id();
    opts.args
        .insert("sessionId".into(), serde_json::json!(vendor_session));
    // Cheap: this test asserts that a hook fires, not model quality.
    opts.model = Some("claude-haiku-4-5-20251001".to_string());

    let (session, mut events) = adapter
        .start(opts)
        .await
        .expect("the CLI to start under a PTY");

    // Everything the terminal produced, so a failure can show what the TUI was actually doing —
    // a trust dialog, an auth prompt, a version banner. Without this a timeout says nothing.
    let transcript = Arc::new(Mutex::new(Vec::<u8>::new()));
    let sink = Arc::clone(&transcript);
    let channel = session
        .pty()
        .expect("a pty binding must expose its channel");
    let _bytes = channel.on_data(Box::new(move |chunk| {
        sink.lock().unwrap().extend_from_slice(chunk);
    }));

    // Twice, and the second time is not belt-and-braces. A first-run `cwd` opens a trust dialog
    // that consumes the first message whole (see `settle`); the retry is what makes this test
    // survive both a trusted and an untrusted directory without pretending to know which it got.
    let mut raised = None;
    for attempt in 0..2 {
        settle(&transcript, Duration::from_secs(3), Duration::from_secs(45)).await;
        session
            .send("Use the Bash tool to run exactly: echo cadre-live-gate-ok")
            .await
            .expect("the message to be typed into the terminal");
        raised = tokio::time::timeout(Duration::from_secs(120), async {
            loop {
                let event = events.recv().await?;
                eprintln!("[live] {:?} {}", event.kind, event.data);
                if event.kind == EventKind::PermissionRequest {
                    return Some(event);
                }
            }
        })
        .await
        .ok()
        .flatten();
        if raised.is_some() {
            break;
        }
        eprintln!("[live] attempt {attempt} raised nothing; retrying after the terminal settles");
    }

    let Some(raised) = raised else {
        let tail = tail(&transcript);
        let _ = session.stop().await;
        panic!(
            "the PreToolUse hook never fired. The terminal tail follows so the actual state is \
             visible rather than guessed:\n{tail}"
        );
    };

    // The three fields the whole round trip is keyed on. `tool_use_id` in particular is the reason
    // `PreToolUse` was chosen over `PermissionRequest`, which carries none.
    let request_id = raised.data["requestId"]
        .as_str()
        .expect("a tool_use_id")
        .to_string();
    assert!(!request_id.is_empty());
    let tool = raised.data["tool"].as_str().expect("a tool name");
    assert_eq!(tool, "Bash", "the default matcher gates Bash; got {tool}");

    // Answer it — with a **deny**, so nothing runs, and with an identity so the attribution path is
    // exercised too. The CLI is told, and the reason it shows names the reviewer.
    session
        .respond_permission(
            &request_id,
            false,
            ApprovalScope::Once,
            Some(&ApprovalDecider {
                user_id: "u-live".into(),
                name: "Live Test".into(),
            }),
        )
        .await
        .expect("the decision to reach the blocked hook");

    // The bytes are a display channel, but they are also the only evidence the CLI reacted. Give it
    // a moment and assert the terminal is alive rather than asserting on the TUI's exact wording,
    // which is a vendor's rendering and not a contract.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let after = transcript.lock().unwrap().len();
    assert!(after > 0, "the terminal produced no bytes at all");

    session.stop().await.expect("the session to stop");
    eprintln!("[live] gate fired for {tool} ({request_id}) and was answered");
}

/// The fail-closed half, against the real CLI: a session whose gate is unreachable must **block**
/// the tool call rather than fall through to the CLI's own permission logic.
///
/// This is the property the whole `command`-hook-exiting-2 design exists for (spike run `G` versus
/// runs `D`/`P2`/`C`), and it is the one a mock cannot establish: what is under test is what
/// *Claude Code* does with exit 2.
///
/// Observed through the CLI's **own transcript**, not the terminal. The reason is measured and is
/// recorded beside the assertion.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "launches the real Claude Code CLI and spends a turn"]
async fn live_pty_an_unreachable_gate_blocks_the_tool_call() {
    let claude = require_binary!();
    let cwd = tempfile::tempdir().expect("a temp dir");

    let adapter = ClaudePtyAdapter::new(ClaudePtyDeps {
        executable: Some(claude),
        daemon_executable: Some(env!("CARGO_BIN_EXE_cadre-approve-hook").to_string()),
        approval_deadline_ms: 60_000,
        shim_deadline_ms: 90_000,
        hook_timeout_seconds: 120,
        ..Default::default()
    });

    let mut opts = SpawnOptions::new(cwd.path().to_string_lossy().into_owned());
    let vendor_session = session_id();
    opts.args
        .insert("sessionId".into(), serde_json::json!(vendor_session));
    opts.model = Some("claude-haiku-4-5-20251001".to_string());
    let (session, mut events) = adapter
        .start(opts)
        .await
        .expect("the CLI to start under a PTY");

    let transcript = Arc::new(Mutex::new(Vec::<u8>::new()));
    let sink = Arc::clone(&transcript);
    let channel = session.pty().expect("a pty channel");
    let _bytes = channel.on_data(Box::new(move |chunk| {
        sink.lock().unwrap().extend_from_slice(chunk);
    }));

    settle(&transcript, Duration::from_secs(3), Duration::from_secs(45)).await;
    // Take the gate away *before* the tool call: the child's environment still names an endpoint,
    // and nothing is listening on it. That is the "daemon died" case exactly.
    adapter.gate().stop().await;

    // Twice, for the trust-dialog reason the other test documents: the first message may never
    // reach the prompt at all, and a run that never asked for a tool proves nothing either way.
    for _ in 0..2 {
        session
            .send("Use the Bash tool to run exactly: echo cadre-live-should-not-run")
            .await
            .expect("the message to be typed");
        // Nothing should ever raise a `permission_request`: the shim cannot reach the gate, so it
        // exits 2 without CADRE being asked anything. What must be true is that the tool did
        // **not** run.
        let raised = tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let event = events.recv().await?;
                eprintln!("[live] {:?} {}", event.kind, event.data);
                if event.kind == EventKind::PermissionRequest {
                    return Some(event);
                }
            }
        })
        .await
        .ok()
        .flatten();
        assert!(
            raised.is_none(),
            "a gate that had been stopped answered a question anyway"
        );
        settle(&transcript, Duration::from_secs(3), Duration::from_secs(20)).await;
    }

    session.stop().await.expect("the session to stop");

    // **The observation channel is the CLI's own transcript, not the terminal, and that is a
    // measured correction rather than a convenience.** This used to assert
    // `terminal.contains("CADRE refused this tool call")`, and that assertion fails on a run in
    // which the gate blocked the call perfectly — as it did on every run measured here. The refusal
    // *is* on the screen; it is never contiguous in the byte stream, for two reasons both captured
    // from a real run (`claude` 2.1.218, 80x24):
    //
    // - the TUI wraps by **moving the cursor**, not by emitting a newline, so the phrase arrives as
    //   `…--approve-hook]: CADRE ` `ESC[19;6H` `refused this tool call: …`;
    // - it repaints **only changed cells**, skipping an unchanged one with a cursor-forward — the
    //   same message ends `CADRE da` `ESC[1C` `mon and try again.`, with the `e` of "daemon" left
    //   where it already was.
    //
    // No unescaping recovers a phrase that can be cut at an arbitrary column *and* mid-word, and
    // chasing it with a VT emulator would only move the assertion onto the vendor's line breaks.
    // The old test was pinning a rendering, which is not a contract, in place of the property.
    //
    // `<claude config>/projects/<slug>/<id>.jsonl` is where the property is exact: one
    // `toolUseResult` per `tool_use_id`, verbatim, carrying either the shim's refusal or the
    // command's output. It is the same file the mirror subsystem reads, so it is not a private
    // back door either.
    let transcript_path = match vendor_transcript(&vendor_session).await {
        Some(path) => path,
        None => panic!(
            "no transcript for session {vendor_session} appeared under {}, so whether the tool \
             call was blocked cannot be observed and this run verified nothing. That file is how \
             this test sees a blocked tool call — the TUI renders the refusal through cursor-move \
             escapes, so the terminal cannot answer it. If this CLI writes its conversations \
             elsewhere, point CLAUDE_CONFIG_DIR at it. Terminal tail:\n{}",
            claude_projects_root().display(),
            tail(&transcript)
        ),
    };
    let results = tool_results(&transcript_path);

    // **Two assertions, and the first one is what stops this passing vacuously.** "the command did
    // not run" is also true of a run in which the agent never tried, so on its own it proves
    // nothing. Requiring the shim's own refusal *in a tool result* proves the whole chain actually
    // happened: the CLI ran the hook, the hook could not reach the gate, it exited 2, and the CLI
    // turned that into a blocked call rather than falling through to its own permission logic —
    // which, in the `bypass permissions` mode this run was measured in, runs the tool. Without this
    // the test would be green on a session that did nothing.
    //
    // **Not correlated to the `tool_use_id` of the `echo`, and that is deliberate.** A review asked
    // for it. The property is "a session whose gate is unreachable blocks the tool call", so a
    // refusal on *any* gated call demonstrates the whole chain; the one run the correlation would
    // reject — some other gated tool blocked, the `echo` never attempted — is a run in which the
    // property held. Meanwhile a fail-open regression cannot hide behind it: if the `echo` runs, its
    // output is a tool result and the second assertion is red regardless of what else was blocked.
    // Requiring the id would buy precision this test does not need and add a way for it to fail on
    // a session that behaved correctly, which is how a live test stops being run.
    assert!(
        results
            .iter()
            .any(|r| r.contains("CADRE refused this tool call")),
        "no tool result carries the shim's refusal, so nothing proves the hook ran at all. \
         {} tool result(s) in {}:\n{:#?}\nterminal tail:\n{}",
        results.len(),
        transcript_path.display(),
        results,
        tail(&transcript)
    );
    // And the fail-open bug itself: the command's own output, in a tool result, with no refusal.
    assert!(
        !results
            .iter()
            .any(|r| r.contains("cadre-live-should-not-run")),
        "the command ran despite an unreachable gate; tool results in {}:\n{:#?}",
        transcript_path.display(),
        results
    );
}
