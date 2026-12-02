//! The handshake, driven against a **real `gemini --acp`**.
//!
//! # What only this test can establish
//!
//! Everything else in this crate is a pure function over shapes taken from `schema/v1`, and the
//! crate shipped saying so: "no live handshake, no live turn and no live permission round trip has
//! been observed". A schema is a document, and a mock built from it is a second reading of that
//! document by the same author — it agrees wherever the author misread, which is exactly where the
//! bugs are. This file asks the binary instead.
//!
//! One run of [`live_handshake_and_session`] exercises:
//!
//! - `--acp` being the flag this build of Gemini CLI accepts (the crate sends only the current
//!   spelling and never falls back to the deprecated `--experimental-acp`);
//! - the executable resolution, including the `.cmd`-shim rule an npm-installed `gemini` hits;
//! - `initialize` at `protocolVersion: 1`, and [`cadre_acp::accept_initialize`] agreeing that the
//!   reply is one CADRE can proceed on;
//! - `session/new`, and the `modes` menu reaching the event log rather than being discarded;
//! - `vendor_session_id()` carrying the agent's own session id;
//! - `stop()` ending the process group.
//!
//! And [`live_unauthenticated_prompt_is_actionable`] exercises the one thing a first-run user hits
//! first: a `session/prompt` with no credentials on the machine. It asserts the sentence they get
//! is a sentence, not the triply-nested JSON envelope the SDK's `Display` produces.
//!
//! # Cost
//!
//! **Neither test spends model tokens.** `initialize` and `session/new` are free, and the prompt
//! test only reaches the model on a machine that *is* authenticated — where it sends four words to
//! whatever model the agent defaults to. On an unauthenticated machine (which is where the defect
//! it covers lives) the request is rejected before any model runs.
//!
//! # Running it
//!
//! ```sh
//! cargo test -p cadre-acp --test live_acp -- --ignored --nocapture
//! ```
//!
//! `#[ignore]`d because it spawns a real agent process, takes tens of seconds, and reaches the
//! network. It **skips** — loudly, saying what went unverified — when no `gemini` can be found,
//! because unlike `crates/cadre-adapter/tests/live_pty.rs` this crate's agent is not something
//! most machines have. `CADRE_ACP_LIVE=require` turns the skip back into the failure that
//! repository's convention prefers, for a machine that is *supposed* to have one.

use std::time::Duration;

use cadre_adapter::path_search::PathSearchDeps;
use cadre_adapter::{AgentAdapter as _, Events, SpawnOptions};
use cadre_protocol::generated::EventKind;
use serde_json::Value;

/// The `gemini` under test, through the same resolution a spawn performs — so the resolver is part
/// of what this test covers, and `CADRE_GEMINI_PATH` configures it for free.
fn executable() -> Option<String> {
    let resolved = cadre_acp::executable::resolve_gemini_command(&PathSearchDeps::host()).ok()?;
    // A `lookup_failure` means the walk found nothing spawnable and `command` is the bare-name last
    // resort. Treating that as "found" would make the skip below unreachable and the test fail with
    // a spawn error instead of saying what is missing.
    resolved
        .lookup_failure
        .is_none()
        .then_some(resolved.command)
}

/// Skips when the agent is absent, unless the machine says it should be there.
///
/// Printing `SKIPPED` still reports `ok`, which this repository has been bitten by — a green line
/// for a test that verified nothing. The escape hatch is therefore inverted from the sibling live
/// suites: they fail by default and skip on request, and this one skips by default and fails on
/// request, because `gemini` is a third-party agent most contributors will not have installed.
macro_rules! require_gemini {
    () => {
        match executable() {
            Some(path) => path,
            None if std::env::var("CADRE_ACP_LIVE").as_deref() == Ok("require") => panic!(
                "CADRE_ACP_LIVE=require, but no spawnable `agy` was found. Install Antigravity CLI \
                 (https://antigravity.google/docs/getting-started) or set CADRE_GEMINI_PATH to the executable."
            ),
            None => {
                eprintln!(
                    "SKIPPED: no spawnable `agy` on this machine, so the ACP wire is \
                     unverified — every assertion in this file went unrun. Install \
                     Antigravity CLI or set CADRE_GEMINI_PATH, and set CADRE_ACP_LIVE=require \
                     to make this a failure instead."
                );
                return;
            }
        }
    };
}

/// How a [`collect_until`] run ended. Three outcomes, not two, because "the stream closed" and
/// "the budget ran out" mean opposite things about a session that was supposed to end — and a
/// caller that conflates them either waits forever or passes on a leak.
#[derive(Debug, PartialEq, Eq)]
enum Ended {
    /// The predicate matched an event.
    Matched,
    /// Every sink was dropped: the session's log is over.
    Closed,
    /// Neither, within the budget.
    OutOfTime,
}

/// Collect events until `predicate` matches one, the stream closes, or the budget runs out.
///
/// Returns everything seen, matched or not, so a failure message can show the log rather than
/// asserting against a guess about it.
async fn collect_until(
    events: &mut Events,
    budget: Duration,
    mut predicate: impl FnMut(EventKind, &Value) -> bool,
) -> (Vec<(EventKind, Value)>, Ended) {
    let deadline = tokio::time::Instant::now() + budget;
    let mut seen = Vec::new();
    loop {
        match tokio::time::timeout_at(deadline, events.recv()).await {
            Ok(Some(event)) => {
                let matched = predicate(event.kind, &event.data);
                seen.push((event.kind, event.data));
                if matched {
                    return (seen, Ended::Matched);
                }
            }
            Ok(None) => return (seen, Ended::Closed),
            Err(_) => return (seen, Ended::OutOfTime),
        }
    }
}

/// A log rendering for a failure message: the kinds, and each payload truncated.
fn render(seen: &[(EventKind, Value)]) -> String {
    seen.iter()
        .map(|(kind, data)| {
            let text = data.to_string();
            let shown: String = text.chars().take(300).collect();
            format!("  {kind:?}: {shown}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn spawn_options() -> SpawnOptions {
    // A temp dir, so nothing the agent decides to do can touch the repository.
    SpawnOptions::new(std::env::temp_dir().to_string_lossy().into_owned())
}

/// `initialize` + `session/new` against the real agent. No model runs, so no tokens.
#[tokio::test]
#[ignore = "spawns a real `gemini --acp`; no model tokens, but tens of seconds and network access"]
async fn live_handshake_and_session() {
    let path = require_gemini!();
    eprintln!("driving {path}");
    let adapter = cadre_acp::GeminiAcpAdapter::new();
    let (session, mut events) = adapter.start(spawn_options()).await.expect("start");

    // The mode snapshot is emitted immediately after `session/new` returns, so waiting for it
    // waits for the whole handshake — and asserts the thing #238 discarded in the same breath.
    let (seen, ended) = collect_until(&mut events, Duration::from_secs(90), |kind, data| {
        kind == EventKind::Status && data.get("phase") == Some(&Value::String("mode".into()))
    })
    .await;
    assert_eq!(
        ended,
        Ended::Matched,
        "no mode snapshot arrived; the log was:\n{}",
        render(&seen)
    );

    let (_, snapshot) = seen
        .iter()
        .rfind(|(kind, data)| {
            *kind == EventKind::Status && data.get("phase") == Some(&Value::String("mode".into()))
        })
        .expect("just asserted present");
    let current = snapshot["currentModeId"]
        .as_str()
        .expect("an agent in some mode");
    let offered = snapshot["availableModes"].as_array().expect("a menu");
    assert!(
        !offered.is_empty(),
        "an agent that sent `modes` sent at least one: {snapshot}"
    );
    assert!(
        offered
            .iter()
            .any(|mode| mode["id"] == Value::String(current.to_owned())),
        "the current mode is not on the menu: {snapshot}"
    );
    eprintln!("modes: current={current}, offered={}", offered.len());

    // The agent's own session id, which the daemon claims for discovery dedup. Only a live
    // `session/new` can produce one.
    let vendor_id = session
        .vendor_session_id()
        .expect("session/new returned an id");
    assert!(
        !vendor_id.is_empty(),
        "an empty vendor session id is not an id"
    );
    eprintln!("vendor session id: {vendor_id}");

    // No `error` event may have arrived: `initialize` is where a version refusal would land, and
    // this build must be one CADRE accepts.
    for (kind, data) in &seen {
        assert_ne!(*kind, EventKind::Error, "the handshake reported: {data}");
    }

    session.stop().await.expect("stop");
    // The stream must end, which is what proves the driver tore down rather than leaking a
    // process. Generous, because it waits on a real process group dying — and bounded, because an
    // unbounded `recv()` here would **hang on exactly the leak it is looking for** rather than
    // failing. (Raised by an independent review.)
    let (tail, ended) = collect_until(&mut events, Duration::from_secs(30), |_, _| false).await;
    assert_eq!(
        ended,
        Ended::Closed,
        "the event stream outlived the session; tail was:\n{}",
        render(&tail)
    );
}

/// The first-run failure, end to end: a prompt with no credentials must produce a sentence.
///
/// **This is the test the fix exists for.** Measured on an unauthenticated machine, `gemini --acp`
/// 0.55.1 answers `session/prompt` with `{"code":400,"message":"{\"error\":{\"message\":\"{\\n
/// \\\"error\\\": …"}}` — the readable sentence three JSON encodings down. So the assertion is not
/// "an error arrived" but "the error is not an envelope": no braces, no backslashes, and a fix
/// naming the agent's own login flow.
///
/// On an authenticated machine the prompt **succeeds**, and the test asserts the other half of the
/// same claim — that a working turn produces assistant text rather than an error. Both outcomes
/// are real information; only "neither happened" is a failure.
#[tokio::test]
#[ignore = "spawns a real `gemini --acp` and sends one prompt; free while unauthenticated, one \
            cheap turn if the machine has credentials"]
async fn live_unauthenticated_prompt_is_actionable() {
    let path = require_gemini!();
    eprintln!("driving {path}");
    let adapter = cadre_acp::GeminiAcpAdapter::new();
    let (session, mut events) = adapter.start(spawn_options()).await.expect("start");

    // Wait for the handshake before prompting, so a failure here is about the prompt.
    let (_, ready) = collect_until(&mut events, Duration::from_secs(90), |kind, data| {
        kind == EventKind::Status && data.get("phase") == Some(&Value::String("mode".into()))
    })
    .await;
    assert_eq!(ready, Ended::Matched, "the handshake did not complete");

    session
        .send("Reply with the single word: ok")
        .await
        .expect("send");
    let (seen, settled) = collect_until(&mut events, Duration::from_secs(120), |kind, _| {
        matches!(kind, EventKind::Error | EventKind::AssistantText)
    })
    .await;
    assert_eq!(
        settled,
        Ended::Matched,
        "the turn neither failed nor produced text; the log was:\n{}",
        render(&seen)
    );

    let (kind, data) = seen.last().expect("just asserted present");
    if *kind == EventKind::AssistantText {
        eprintln!("this machine is authenticated; the turn ran: {data}");
        session.stop().await.expect("stop");
        return;
    }

    let message = data["message"]
        .as_str()
        .expect("an error carries a message");
    eprintln!("--- the sentence a first-run user sees ---\n{message}\n---");
    // The defect, asserted directly: the envelope must not survive into the transcript.
    assert!(
        !message.contains('{'),
        "a JSON envelope reached the user: {message}"
    );
    assert!(
        !message.contains('\\'),
        "an escaped envelope reached the user: {message}"
    );
    assert!(
        !message.contains("spawned_at"),
        "the SDK's task wrapper put a CADRE source location in the transcript: {message}"
    );
    // …and, because this failure is a credentials failure, it must carry the fix.
    //
    // **Asserted against the agent's own advertised methods, not just against the word "gemini".**
    // A weaker check ("the message mentions gemini") passes on any Gemini error at all, including
    // a service outage that has nothing to do with credentials — so it would not notice
    // `needs_authentication` silently ceasing to fire. (Raised by an independent review.) The
    // method ids are Gemini's, and hard-coding one is the point of a live test: if it renames
    // them, this says so.
    assert!(
        message.contains("CADRE does not sign you in"),
        "the credentials diagnosis did not fire, so `needs_authentication` missed this \
         wording: {message}"
    );
    assert!(
        message.contains("The agent says it accepts:"),
        "the advertised methods did not reach the diagnosis: {message}"
    );
    assert!(
        message.contains("(oauth-personal)"),
        "the agent's own method ids are not in the diagnosis: {message}"
    );

    // **The session must have survived it.** A `?` on the spawned prompt returns `Err` from the
    // connection future, which drops the agent's `ProcessGroup` and kills the agent — so before this fix the
    // first failed turn ended the session, and on an unauthenticated machine that is the *only*
    // turn there is. Asserted by sending another one and getting another answer, which a dead
    // driver cannot give.
    session
        .send("Reply with the single word: ok")
        .await
        .expect("a dead session refuses this");
    let (again, answered) = collect_until(&mut events, Duration::from_secs(120), |kind, _| {
        matches!(kind, EventKind::Error | EventKind::AssistantText)
    })
    .await;
    assert_eq!(
        answered,
        Ended::Matched,
        "the session died with the first failed turn; the log was:\n{}",
        render(&again)
    );

    session.stop().await.expect("stop");
}
