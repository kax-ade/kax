//! Behavioural tests against a **scripted CLI**: a `tokio::io::duplex` pair where the test plays
//! the `claude` process.
//!
//! Why not the real binary. Three of the properties that matter most here are the ones a real
//! binary will not reliably produce on demand — a child that dies with a control request in
//! flight, a cancel arriving in the same millisecond as an answer, an inbound control subtype we do
//! not serve. Provoking those from a live process means racing it, and a test that races a
//! 263 MiB program is a test that fails on someone else's machine. So the frames replayed here are
//! **real bytes from `tests/fixtures/recorded/`** (see `tests/fixtures.rs` for provenance), driven
//! at times the test chooses.
//!
//! The live counterpart is `tests/live.rs`, and it asserts the same permission round-trip against
//! the real thing. Neither replaces the other: this file proves the state machine, that one proves
//! the vendor still speaks this dialect.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_claude_sdk::wire::{ControlOutcome, Inbound};
use cadre_claude_sdk::{
    ClaudeError, Event, Events, Message, PermissionCancelReason, PermissionKey, PermissionResult,
    Session,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines};

/// Anything in this file that waits does so with this budget. Long enough that a loaded CI box does
/// not flake, short enough that a genuine deadlock is a failed test rather than a hung suite —
/// which is the whole point, since "no deadlock if the child dies mid-request" is one of the
/// properties under test.
const BUDGET: Duration = Duration::from_secs(5);

/// The test's end of the pipes: read what the session writes, write what the CLI would.
struct ScriptedCli {
    from_session: Lines<BufReader<DuplexStream>>,
    to_session: DuplexStream,
}

impl ScriptedCli {
    /// The next frame the session wrote to "stdin".
    async fn next_frame(&mut self) -> Value {
        let line = tokio::time::timeout(BUDGET, self.from_session.next_line())
            .await
            .expect("timed out waiting for the session to write a frame")
            .expect("read error")
            .expect("the session closed its stdin");
        serde_json::from_str(&line).unwrap_or_else(|e| panic!("session wrote non-JSON {line:?}: {e}"))
    }

    /// The next frame the session wrote, skipping the `initialize` handshake if present.
    async fn next_frame_ignoring_initialize(&mut self) -> Value {
        loop {
            let frame = self.next_frame().await;
            if frame.get("request").and_then(|r| r.get("subtype")).and_then(Value::as_str)
                == Some("initialize")
            {
                continue;
            }
            return frame;
        }
    }

    async fn send(&mut self, frame: &Value) {
        let line = format!("{frame}\n");
        self.to_session.write_all(line.as_bytes()).await.expect("write to session");
        self.to_session.flush().await.expect("flush");
    }

    async fn send_line(&mut self, line: &str) {
        self.to_session.write_all(line.as_bytes()).await.expect("write to session");
        self.to_session.write_all(b"\n").await.expect("write newline");
        self.to_session.flush().await.expect("flush");
    }

    /// The child dying: its stdout closes.
    fn die(self) {
        drop(self.to_session);
        drop(self.from_session);
    }
}

fn scripted() -> (Session, Events, ScriptedCli) {
    // Two independent pipes. `duplex` is bidirectional, so one call per direction: writes into `a`
    // are reads out of `b`.
    let (session_stdin, cli_stdin_reader) = tokio::io::duplex(1 << 20);
    let (cli_stdout_writer, session_stdout) = tokio::io::duplex(1 << 20);
    let (session, events) = Session::over_streams(
        session_stdin,
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(50),
    );
    (
        session,
        events,
        ScriptedCli {
            from_session: BufReader::new(cli_stdin_reader).lines(),
            to_session: cli_stdout_writer,
        },
    )
}

/// Awaits a spawned control round-trip under [`BUDGET`].
///
/// Bounded on purpose: these tasks exist to prove that a control request always *settles*, so an
/// unbounded `.await` here would turn a regression in exactly that property into a hung test binary
/// instead of a failed assertion. Measured: reverting the unreadable-control-frame fix stalled the
/// mutation sweep for its full 300 s timeout rather than failing in five seconds.
async fn settled<T>(task: tokio::task::JoinHandle<T>) -> std::result::Result<T, tokio::task::JoinError> {
    tokio::time::timeout(BUDGET, task).await.expect("a control request must settle, not hang")
}

async fn next_event(events: &mut Events) -> Event {
    tokio::time::timeout(BUDGET, events.next())
        .await
        .expect("timed out waiting for an event")
        .expect("the event stream closed")
}

/// One `can_use_tool` frame lifted verbatim from `05-permission-answered-70s-late.jsonl`.
fn recorded_ask() -> Value {
    json!({
        "type": "control_request",
        "request_id": "5871ffcb-b9fa-47af-b39f-efe73ce37fbe",
        "request": {
            "subtype": "can_use_tool",
            "tool_name": "Write",
            "display_name": "Write",
            "input": {
                "file_path": "C:\\Users\\ADMIN\\AppData\\Local\\Temp\\claude-wire\\cadre-probe-late.txt",
                "content": "hi."
            },
            "description": "cadre-probe-late.txt",
            "permission_suggestions": [
                { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
            ],
            "tool_use_id": "toolu_016SR8Zf4aXNfP4YxPyZFWh4"
        }
    })
}

const ASK_REQUEST_ID: &str = "5871ffcb-b9fa-47af-b39f-efe73ce37fbe";
const ASK_TOOL_USE_ID: &str = "toolu_016SR8Zf4aXNfP4YxPyZFWh4";

/// The core of the crate: an ask arrives, is answered by `tool_use_id`, and the answer goes out
/// addressed by the **control** `request_id`.
///
/// Answering by `tool_use_id` is not a convenience — it is the id CADRE's daemon has
/// (`packages/adapter/src/claude/adapter.ts` keys its `pending` map on `toolUseID` and passes it as
/// `requestId`), and the id the CLI ignores. Getting the translation wrong produces a response the
/// CLI silently discards, i.e. a tool call that hangs forever.
#[tokio::test]
async fn a_permission_answered_by_tool_use_id_is_addressed_by_the_control_request_id() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;

    let Event::PermissionRequest(ask) = next_event(&mut events).await else {
        panic!("expected a permission request");
    };
    assert_eq!(ask.request_id, ASK_REQUEST_ID);
    assert_eq!(ask.tool_use_id(), ASK_TOOL_USE_ID);
    assert_eq!(ask.request.tool_name, "Write");

    session
        .respond_permission(PermissionKey::tool_use(ASK_TOOL_USE_ID), PermissionResult::allow())
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame,
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": ASK_REQUEST_ID,
                "response": { "behavior": "allow", "toolUseID": ASK_TOOL_USE_ID }
            }
        }),
        "the outbound frame must match the one a real binary accepted"
    );
    session.close().await.expect("close");
}

/// A denial carries its message. The message is prompt content, not a log line: the model reads it
/// and decides what to do next, so a denial with no reason makes it retry the same call.
#[tokio::test]
async fn a_denial_carries_its_reason_to_the_model() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    let _ = next_event(&mut events).await;

    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::deny("denied by cadre test"),
        )
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame["response"]["response"],
        json!({
            "behavior": "deny",
            "message": "denied by cadre test",
            "toolUseID": ASK_TOOL_USE_ID
        })
    );
    session.close().await.expect("close");
}

/// The late-resolution property, with the clock moved ten minutes.
///
/// The *evidence* that the CLI tolerates this is `05-permission-answered-70s-late.jsonl`: a real
/// binary accepted an allow 70 s after asking and ran the tool. What this test adds is that **the
/// crate itself imposes no deadline** — no timer, no reaper, no bounded queue that drops the
/// pending entry. Ten simulated minutes pass with nothing else happening and the answer is still
/// deliverable.
#[tokio::test(start_paused = true)]
async fn a_permission_is_still_answerable_ten_minutes_later() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    let _ = next_event(&mut events).await;

    tokio::time::sleep(Duration::from_secs(600)).await;

    session
        .respond_permission(PermissionKey::tool_use(ASK_TOOL_USE_ID), PermissionResult::allow())
        .expect("an answer ten minutes late is still an answer");
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["response"]["request_id"], ASK_REQUEST_ID);
    session.close().await.expect("close");
}

/// The CLI withdrawing an ask, replayed from `04-permission-cancelled-by-interrupt.jsonl`.
///
/// Two things have to happen, and the second is the one that is easy to miss: the consumer is told
/// (so a human's prompt can be closed), and a decision that arrives afterwards is **reported**
/// rather than written to a CLI that is no longer listening. A silently-dropped answer would leave
/// the daemon believing an approval was delivered.
#[tokio::test]
async fn a_cancelled_ask_is_reported_and_a_late_answer_is_refused() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    let _ = next_event(&mut events).await;

    cli.send(&json!({ "type": "control_cancel_request", "request_id": ASK_REQUEST_ID })).await;

    match next_event(&mut events).await {
        Event::PermissionCancelled { request_id, tool_use_id, reason } => {
            assert_eq!(request_id, ASK_REQUEST_ID);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
            assert_eq!(reason, PermissionCancelReason::CancelledByCli);
        }
        other => panic!("expected a cancellation, got {other:?}"),
    }

    // Both keys must now be unknown — the index is bidirectional, so a half-cleaned entry would
    // leave one of them resolving to a request the CLI has forgotten.
    for key in [PermissionKey::tool_use(ASK_TOOL_USE_ID), PermissionKey::request(ASK_REQUEST_ID)] {
        let err = session
            .respond_permission(key, PermissionResult::allow())
            .expect_err("a cancelled ask must not accept an answer");
        assert!(matches!(err, ClaudeError::UnknownPermissionRequest(_)), "got {err:?}");
    }
    session.close().await.expect("close");
}

/// A cancel for an ask we never saw is ignored rather than fatal.
///
/// The vendor's own SDK has a bounded cache for the mirror-image race on responses, which says the
/// vendor considers out-of-order control traffic normal. A panic here would turn a benign
/// re-delivery into a dead session.
#[tokio::test]
async fn a_cancel_for_an_unknown_request_is_harmless() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({ "type": "control_cancel_request", "request_id": "never-seen" })).await;
    // Then a real ask, to prove the reader is still running and in order.
    cli.send(&recorded_ask()).await;
    assert!(matches!(next_event(&mut events).await, Event::PermissionRequest(_)));
    session.close().await.expect("close");
}

/// The deadlock case, and the reason `close_grace`/`teardown` exist at all.
///
/// A caller awaiting `interrupt()` when the child dies must get an error, promptly. The failure
/// mode this guards against is not a wrong value — it is a future that never completes, which in a
/// daemon means a session that can never be reaped and a `stop()` that never returns.
#[tokio::test]
async fn a_control_request_outstanding_when_the_child_dies_reports_instead_of_hanging() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.interrupt().await }
    });

    // Read the interrupt off the wire, so it is demonstrably in flight — and not merely queued —
    // before the child dies. (`over_streams` sends no `initialize`; only `spawn` does, so this is
    // the first and only frame.)
    let frame = cli.next_frame().await;
    assert_eq!(
        frame["request"]["subtype"], "interrupt",
        "the interrupt must have reached the CLI before it dies, got {frame}"
    );

    cli.die();

    let result = tokio::time::timeout(BUDGET, pending).await.expect("the waiter must not hang");
    let err = result.expect("task panicked").expect_err("a dead child cannot answer");
    assert!(matches!(err, ClaudeError::ControlRequestAbandoned { .. }), "got {err:?}");
}

/// A child that dies with an ask pending must release the human prompt, and must do it **before**
/// `Closed`.
///
/// The ordering is the point. A consumer that tears its state down on `Closed` would otherwise
/// have already discarded the map it needs to find the prompt in.
#[tokio::test]
async fn a_child_that_dies_cancels_pending_permissions_before_closing() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    assert!(matches!(next_event(&mut events).await, Event::PermissionRequest(_)));

    cli.die();

    match next_event(&mut events).await {
        Event::PermissionCancelled { reason, tool_use_id, .. } => {
            assert_eq!(reason, PermissionCancelReason::SessionEnded);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
        }
        other => panic!("expected the cancellation before Closed, got {other:?}"),
    }
    assert!(matches!(next_event(&mut events).await, Event::Closed { .. }));
    // And the stream really ends, so a `while let Some(..)` consumer terminates.
    assert!(tokio::time::timeout(BUDGET, events.next()).await.expect("no hang").is_none());

    // Every later attempt is reported, never silently accepted.
    assert!(matches!(
        session.send_user_message("too late"),
        Err(ClaudeError::Closed)
    ));
}

/// `set_model` on a build that does not know the subtype is a **reported** failure, and is
/// recognisable as "unavailable" rather than "went wrong".
///
/// This is the Rust equivalent of the TS adapter's
/// `if (typeof this.query.setModel !== "function") throw` — and it exists for the same stated
/// reason: a T0 rebind that cannot happen must become a reported T1, never a silent nothing. The
/// error string is the one a real binary produced for an unknown subtype.
#[tokio::test]
async fn set_model_on_an_incapable_build_is_reported_as_unsupported() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_model(Some("claude-opus-5")).await }
    });

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["request"], json!({ "subtype": "set_model", "model": "claude-opus-5" }));
    let request_id = frame["request_id"].as_str().expect("request_id").to_string();

    cli.send(&json!({
        "type": "control_response",
        "response": {
            "subtype": "error",
            "request_id": request_id,
            "error": "Unsupported control request subtype: set_model"
        }
    }))
    .await;

    let err = settled(pending).await.expect("task").expect_err("must not report success");
    assert!(err.is_unsupported(), "must be recognisable as unavailable, not just failed: {err:?}");
    assert!(matches!(err, ClaudeError::ControlRequestFailed { ref subtype, .. } if subtype == "set_model"));
}

/// `set_model(None)` omits the key entirely, which is how the vendor documents "reset to the
/// session default". Sending `"model": null` would be a different request.
#[tokio::test]
async fn set_model_none_omits_the_model_key() {
    let (session, _events, mut cli) = scripted();
    tokio::spawn({
        let session = session.clone();
        async move { session.set_model(None).await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["request"], json!({ "subtype": "set_model" }));
    assert!(frame["request"].get("model").is_none());
}

/// A bodyless success is a success.
///
/// Measured: `set_model` answers `{"subtype":"success","request_id":…}` with no `response` key at
/// all. Reading absence as failure would report every model change as broken.
#[tokio::test]
async fn a_control_success_with_no_body_is_not_a_failure() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_model(Some("claude-haiku-4-5-20251001")).await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id }
    }))
    .await;
    settled(pending).await.expect("task").expect("a bare acknowledgement is success");
}

/// `interrupt` reads its receipt, and tolerates its absence.
#[tokio::test]
async fn interrupt_reads_still_queued_and_tolerates_an_older_build() {
    for (body, expected) in [
        (json!({ "still_queued": ["cmd-a", "cmd-b"] }), vec!["cmd-a", "cmd-b"]),
        (Value::Null, vec![]),
    ] {
        let (session, _events, mut cli) = scripted();
        let pending = tokio::spawn({
            let session = session.clone();
            async move { session.interrupt().await }
        });
        let frame = cli.next_frame_ignoring_initialize().await;
        assert_eq!(frame["request"], json!({ "subtype": "interrupt" }));
        let request_id = frame["request_id"].as_str().unwrap().to_string();
        let mut response = json!({ "subtype": "success", "request_id": request_id });
        if !body.is_null() {
            response["response"] = body;
        }
        cli.send(&json!({ "type": "control_response", "response": response })).await;
        let receipt = settled(pending).await.expect("task").expect("interrupt");
        assert_eq!(receipt.still_queued, expected);
    }
}

/// An inbound control request we cannot serve is **answered**, because the CLI is blocking on it.
///
/// Silence here would look exactly like a slow tool call. The wording is the vendor SDK's own, so a
/// CLI that special-cases its own error text still recognises the answer.
#[tokio::test]
async fn an_unservable_inbound_control_request_is_answered_not_dropped() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "control_request",
        "request_id": "hook-1",
        "request": { "subtype": "hook_callback", "callback_id": "hook_0", "input": {} }
    }))
    .await;

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame,
        json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": "hook-1",
                "error": "Unsupported control request subtype: hook_callback"
            }
        })
    );
    // And it is surfaced, so a daemon can see that the CLI is asking for something we do not do.
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(reason.contains("hook_callback"), "{reason}"),
        other => panic!("expected a drift event, got {other:?}"),
    }
    session.close().await.expect("close");
}

/// A non-JSON line is reported and skipped; the session keeps working.
///
/// This is not hypothetical — a plugin or a shell profile writing to the child's stdout is a
/// mundane misconfiguration, and killing a session over it would be a worse outcome than a log
/// line.
#[tokio::test]
async fn a_non_json_line_does_not_end_the_session() {
    let (session, mut events, mut cli) = scripted();
    cli.send_line("Warning: something wrote to stdout that is not the protocol").await;
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(reason.starts_with("not JSON"), "{reason}"),
        other => panic!("expected drift, got {other:?}"),
    }
    cli.send(&recorded_ask()).await;
    assert!(matches!(next_event(&mut events).await, Event::PermissionRequest(_)));
    session.close().await.expect("close");
}

/// A `control_response` for a request we do not remember is drift, not a panic and not a hang.
#[tokio::test]
async fn an_unmatched_control_response_is_reported() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": "not-ours" }
    }))
    .await;
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(reason.contains("not-ours"), "{reason}"),
        other => panic!("expected drift, got {other:?}"),
    }
    session.close().await.expect("close");
}

/// A user turn serializes to the shape a real binary accepted, `parent_tool_use_id: null` and all.
#[tokio::test]
async fn a_user_turn_serializes_to_the_recorded_shape() {
    let (session, _events, mut cli) = scripted();
    session.send_user_message("Say the single word: ok").expect("queued");
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame,
        json!({
            "type": "user",
            "message": { "role": "user", "content": "Say the single word: ok" },
            "parent_tool_use_id": null
        })
    );
}

/// Streaming input, not one-shot: turns keep going out **after** a turn has ended.
///
/// The first version of this test queued five frames back to back and read five frames back, which
/// an implementation that stopped accepting input after its first `result` would also have passed —
/// it never let a turn end. Each turn is now completed with a real `result` frame from the recorded
/// corpus before the next is sent, so "the session survives the end of a turn" is actually
/// exercised.
///
/// What a scripted test still cannot prove is that the *CLI* keeps accepting turns; that is the
/// live test's job, and fixture `02` shows a real session reaching `num_turns: 2`.
#[tokio::test]
async fn turns_continue_after_a_turn_has_ended() {
    let (session, mut events, mut cli) = scripted();
    for i in 0..3 {
        session.send_user_message(format!("turn {i}")).expect("queued");
        let frame = cli.next_frame_ignoring_initialize().await;
        assert_eq!(frame["message"]["content"], json!(format!("turn {i}")));

        cli.send(&json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "num_turns": i + 1,
            "session_id": "s-1"
        }))
        .await;
        match next_event(&mut events).await {
            Event::Message(Message::Result(result)) => assert_eq!(result.subtype, "success"),
            other => panic!("expected a result, got {other:?}"),
        }
    }
    session.close().await.expect("close");
}

/// `close` is idempotent, ends the event stream, and refuses later writes.
#[tokio::test]
async fn close_is_idempotent_and_final() {
    let (session, mut events, cli) = scripted();
    session.close().await.expect("first close");
    session.close().await.expect("second close");
    assert!(matches!(session.send_user_message("nope"), Err(ClaudeError::Closed)));

    // The CLI sees stdin end, which is its cue to exit; here we simply confirm the session's own
    // stream terminates rather than dangling.
    cli.die();
    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    // "Exactly once, last" asserted as written, not as a boolean that a second `Closed` or a
    // trailing event would still satisfy.
    let closed_positions: Vec<usize> = seen
        .iter()
        .enumerate()
        .filter(|(_, e)| matches!(e, Event::Closed { .. }))
        .map(|(i, _)| i)
        .collect();
    assert_eq!(closed_positions.len(), 1, "Closed must be emitted exactly once: {seen:?}");
    assert_eq!(
        closed_positions[0],
        seen.len() - 1,
        "Closed must be the final event: {seen:?}"
    );
}

/// **Dropping** the session — not closing it — must still close the child's stdin.
///
/// This is the test that found a real leak. The reader task originally held a strong `Arc<Inner>`,
/// and `Inner` owns the outbound channel's sender, which keeps the writer alive, which never closes
/// stdin, so the child never sees EOF, never exits, and never closes its stdout — so the reader
/// never finishes and never releases the `Arc`. A caller who dropped a `Session` without awaiting
/// `close()` (a panic, a cancelled future, a `?` on an early return) orphaned a 263 MiB process
/// holding an API connection, and `kill_on_drop` could not help because the `Child` was inside the
/// `Inner` being kept alive. Before the fix this test hung on `next_line`; now stdin closes.
///
/// A scripted test is the right place for it: with a real child, "did the process get reaped"
/// depends on OS timing, and stdin closing is the mechanism that makes reaping happen at all.
#[tokio::test]
async fn dropping_the_session_closes_the_childs_stdin() {
    let (session, events, mut cli) = scripted();
    session.send_user_message("hello").expect("queued");
    assert_eq!(cli.next_frame().await["type"], "user");

    // Everything the caller holds goes away, with no `close()`.
    drop(session);
    drop(events);

    let eof = tokio::time::timeout(BUDGET, cli.from_session.next_line())
        .await
        .expect("dropping the session must not leave the writer running")
        .expect("read");
    assert!(eof.is_none(), "the child's stdin must reach EOF, got {eof:?}");
}

/// Two concurrent asks stay distinct in both directions of the index.
///
/// Parallel tool calls are routine, so the index cannot be a single slot — and a keyed map that
/// only indexes one of the two ids would answer the wrong request under exactly this load.
#[tokio::test]
async fn concurrent_asks_are_answered_independently() {
    let (session, mut events, mut cli) = scripted();
    for (rid, tuid) in [("r-1", "toolu_a"), ("r-2", "toolu_b")] {
        cli.send(&json!({
            "type": "control_request",
            "request_id": rid,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": { "command": "echo hi" },
                "tool_use_id": tuid
            }
        }))
        .await;
        assert!(matches!(next_event(&mut events).await, Event::PermissionRequest(_)));
    }

    // Answered out of arrival order, which is what a human queue actually does.
    session
        .respond_permission(PermissionKey::tool_use("toolu_b"), PermissionResult::deny("no"))
        .expect("second answered first");
    session
        .respond_permission(PermissionKey::request("r-1"), PermissionResult::allow())
        .expect("first answered second");

    let first = cli.next_frame_ignoring_initialize().await;
    assert_eq!(first["response"]["request_id"], "r-2");
    assert_eq!(first["response"]["response"]["behavior"], "deny");
    let second = cli.next_frame_ignoring_initialize().await;
    assert_eq!(second["response"]["request_id"], "r-1");
    assert_eq!(second["response"]["response"]["behavior"], "allow");
}

/// The handshake is sent on spawn (here: on `over_streams` it is not, so this exercises the
/// explicit call) and its response is retained for later reads.
#[tokio::test]
async fn the_initialize_response_is_retained() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.initialize().await }
    });
    let frame = cli.next_frame().await;
    assert_eq!(frame["request"], json!({ "subtype": "initialize" }));
    let request_id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": { "models": [{ "value": "claude-opus-5" }], "output_style": "default" }
        }
    }))
    .await;
    settled(pending).await.expect("task").expect("initialize");
    let stored = session.initialize_result().expect("retained");
    assert_eq!(stored["models"][0]["value"], "claude-opus-5");
}

/// Messages reach the consumer typed the way CADRE's normalizer needs them.
///
/// Replays the assistant/user pair out of the recorded corpus rather than a hand-built one, so this
/// asserts against real field names and not against our own idea of them.
#[tokio::test]
async fn recorded_messages_arrive_typed() {
    let (session, mut events, mut cli) = scripted();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/recorded/03-permission-deny.jsonl");
    let corpus = std::fs::read_to_string(path).expect("fixture");
    let mut sent = 0;
    for raw in corpus.lines() {
        if !raw.starts_with("<< ") {
            continue;
        }
        let value: Value = serde_json::from_str(&raw[3..]).expect("json");
        // Skip the control traffic; this test is about the conversation channel.
        if matches!(
            Inbound::from_value(value.clone()),
            Inbound::ControlRequest(_) | Inbound::ControlResponse(_) | Inbound::ControlCancel { .. }
        ) {
            continue;
        }
        cli.send(&value).await;
        sent += 1;
    }
    assert!(sent > 5);

    let mut assistant_text = 0;
    let mut results = 0;
    let mut drift = Vec::new();
    let mut tool_use: Vec<(String, String, Value)> = Vec::new();
    for _ in 0..sent {
        match next_event(&mut events).await {
            Event::Message(Message::Assistant(a)) => {
                for block in a.message.content.blocks() {
                    match block {
                        cadre_claude_sdk::ContentBlock::Text { .. } => assistant_text += 1,
                        cadre_claude_sdk::ContentBlock::ToolUse { id, name, input } => {
                            tool_use.push((id.clone(), name.clone(), input.clone()));
                        }
                        cadre_claude_sdk::ContentBlock::Unknown { block_type, .. } => {
                            panic!("a recorded content block became Unknown: {block_type}")
                        }
                        _ => {}
                    }
                }
            }
            Event::Message(Message::Result(r)) => {
                assert!(!r.subtype.is_empty());
                results += 1;
            }
            Event::Message(_) => {}
            Event::WireDrift { reason, .. } => drift.push(reason),
            other => panic!("unexpected {other:?}"),
        }
    }
    assert!(drift.is_empty(), "recorded conversation frames must not drift: {drift:?}");
    assert!(assistant_text >= 1);
    assert_eq!(results, 1);
    // The ids and names, not just the block counts. A parser that filled every required field with
    // a default would have satisfied the counting version of this test while producing a
    // `tool_call` with an empty id — which in CADRE means an approval prompt that can never be
    // matched to its tool call.
    assert_eq!(tool_use.len(), 1, "fixture 03 has exactly one tool_use block");
    let (id, name, input) = &tool_use[0];
    assert!(id.starts_with("toolu_"), "tool_use id {id:?}");
    assert_eq!(name, "Write");
    assert!(input["file_path"].as_str().is_some_and(|p| p.ends_with("cadre-probe-deny.txt")));
    assert_eq!(input["content"], json!("hi."));
    session.close().await.expect("close");
}

/// A `ControlOutcome` round-trips through its own request-id accessor for both variants — the tiny
/// invariant the reader's dispatch depends on.
#[test]
fn control_outcome_exposes_its_request_id_in_both_variants() {
    let success: ControlOutcome =
        serde_json::from_value(json!({ "subtype": "success", "request_id": "a" })).unwrap();
    let failure: ControlOutcome =
        serde_json::from_value(json!({ "subtype": "error", "request_id": "b", "error": "x" }))
            .unwrap();
    assert_eq!(success.request_id(), "a");
    assert_eq!(failure.request_id(), "b");
}


// ------------------------------------------------------------------------------------------------
// Regression fences for defects found in review. Each of these hung, lied, or corrupted before its
// fix; each fails if the fix is reverted.
// ------------------------------------------------------------------------------------------------

/// A `control_response` we cannot parse must still release its waiter.
///
/// Before the fix this was a hang: an unreadable control response became a `WireDrift` event and the
/// entry stayed in `pending_control`, so `set_model` / `interrupt` / `initialize` waited until the
/// process exited. One additive vendor change — a third `control_response` subtype — is all it
/// takes, and the symptom would be a model change that simply never returns.
#[tokio::test]
async fn an_unreadable_control_response_fails_its_waiter_instead_of_hanging() {
    let (session, mut events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_model(Some("claude-opus-5")).await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"].as_str().unwrap().to_string();

    // A subtype from the future: readable enough to know who it is for, not enough to act on.
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "deferred", "request_id": request_id, "eta_ms": 5000 }
    }))
    .await;

    let err = settled(pending).await.expect("task").expect_err("must not report success");
    assert!(
        matches!(err, ClaudeError::ControlRequestFailed { .. }),
        "an unreadable answer is a failed request, not a hang: {err:?}"
    );
    // And it is still reported as drift, so the cause is visible rather than inferred.
    match next_event(&mut events).await {
        Event::WireDrift { .. } => {}
        other => panic!("expected drift, got {other:?}"),
    }
}

/// A `control_request` we cannot parse must still be answered, because the CLI is blocked on it.
///
/// The realistic trigger is a required field renamed on `can_use_tool`: the subtype still says
/// `can_use_tool`, the body no longer deserializes, and before the fix the crate logged drift and
/// said nothing back — leaving the CLI waiting forever on a tool call that merely looks slow.
#[tokio::test]
async fn an_unreadable_control_request_is_still_answered() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "control_request",
        "request_id": "malformed-1",
        "request": { "subtype": "can_use_tool", "toolName": "Write", "input": {} }
    }))
    .await;

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["type"], "control_response");
    assert_eq!(frame["response"]["subtype"], "error");
    assert_eq!(frame["response"]["request_id"], "malformed-1");
    assert!(
        frame["response"]["error"].as_str().unwrap().contains("unreadable control request"),
        "{frame}"
    );
    match next_event(&mut events).await {
        Event::WireDrift { .. } => {}
        other => panic!("expected drift, got {other:?}"),
    }
    session.close().await.expect("close");
}

/// An ask that reaches nobody is **denied**, not left pending.
///
/// With `Events` dropped, no human will ever see the request and no answer can ever arrive — but
/// the CLI is still blocked on it. Before the fix the failed publish was ignored and the tool call
/// hung for the life of the session. A gate whose approver has gone away must fail closed.
#[tokio::test]
async fn an_ask_nobody_can_hear_is_denied_rather_than_left_pending() {
    let (session, events, mut cli) = scripted();
    drop(events);
    cli.send(&recorded_ask()).await;

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["response"]["request_id"], ASK_REQUEST_ID);
    assert_eq!(frame["response"]["response"]["behavior"], "deny");
    assert!(
        frame["response"]["response"]["message"]
            .as_str()
            .unwrap()
            .contains("no approver is attached"),
        "{frame}"
    );
    // And it is no longer pending, so a stale answer is refused rather than double-sent.
    assert!(matches!(
        session
            .respond_permission(PermissionKey::request(ASK_REQUEST_ID), PermissionResult::allow()),
        Err(ClaudeError::UnknownPermissionRequest(_))
    ));
}

/// A malformed `still_queued` is reported, not coerced into "nothing was queued".
#[tokio::test]
async fn a_malformed_interrupt_receipt_is_reported() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.interrupt().await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": { "still_queued": 42 }
        }
    }))
    .await;
    let err = settled(pending).await.expect("task").expect_err("must not report an empty receipt");
    assert!(matches!(err, ClaudeError::ControlRequestFailed { .. }), "{err:?}");
}

/// A recognised block whose required field is missing becomes `Unknown`, never a default.
///
/// The failure this prevents is silent: `.unwrap_or_default()` turned a renamed `id` into
/// `ToolUse { id: "" }`, CADRE would emit a `tool_call` with an empty id, and every approval prompt
/// for that call would fail to match with nothing anywhere saying why.
#[tokio::test]
async fn a_tool_use_block_missing_its_id_is_not_silently_defaulted() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "assistant",
        "parent_tool_use_id": null,
        "message": {
            "role": "assistant",
            "content": [
                { "type": "tool_use", "identifier": "toolu_renamed", "name": "Bash", "input": {} },
                { "type": "text", "text": "still readable" }
            ]
        }
    }))
    .await;

    let Event::Message(Message::Assistant(a)) = next_event(&mut events).await else {
        panic!("expected an assistant message");
    };
    let blocks = a.message.content.blocks();
    assert_eq!(blocks.len(), 2);
    match &blocks[0] {
        cadre_claude_sdk::ContentBlock::Unknown { block_type, raw } => {
            assert_eq!(block_type, "tool_use");
            // The payload survives, so whoever debugs the drift can see what actually arrived.
            assert_eq!(raw["identifier"], "toolu_renamed");
        }
        other => panic!("a tool_use with no `id` must not parse as one: {other:?}"),
    }
    // And one bad block does not spoil its neighbours.
    assert!(
        matches!(&blocks[1], cadre_claude_sdk::ContentBlock::Text { text } if text == "still readable")
    );
    session.close().await.expect("close");
}

/// Two asks that collide on one `tool_use_id` must not make each other unreachable.
///
/// Should never happen — but the old index overwrote each map independently, so a duplicate left
/// `by_request` holding a stale pair, and cancelling the *first* ask deleted the *second* ask's only
/// UI-facing handle. The acceptable degradation is "the older ask is forgotten", not "a live ask can
/// never be answered".
#[tokio::test]
async fn a_duplicated_tool_use_id_never_strands_the_live_ask() {
    let (session, mut events, mut cli) = scripted();
    for request_id in ["r-1", "r-2"] {
        cli.send(&json!({
            "type": "control_request",
            "request_id": request_id,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": {},
                "tool_use_id": "toolu_dup"
            }
        }))
        .await;
        assert!(matches!(next_event(&mut events).await, Event::PermissionRequest(_)));
    }

    // The superseded ask is gone …
    assert!(matches!(
        session.respond_permission(PermissionKey::request("r-1"), PermissionResult::allow()),
        Err(ClaudeError::UnknownPermissionRequest(_))
    ));
    // … and the live one is still answerable through the id a UI actually has.
    session
        .respond_permission(PermissionKey::tool_use("toolu_dup"), PermissionResult::allow())
        .expect("the surviving ask must remain answerable");
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["response"]["request_id"], "r-2");
}

/// A child that outlives its stdout is killed rather than waited on forever.
///
/// The worst defect found in review. `teardown` took the `Child` and awaited `wait()` with no
/// deadline while holding the only strong `Arc<Inner>`, so a process that closed stdout but did not
/// exit could never be reached: `close()` returned early (one flag was serving two questions),
/// `Inner` could never drop, `kill_on_drop` could never fire, and no `Closed` was ever emitted. A
/// permanently stuck `claude` process and a session that never ends.
///
/// Reproduced with no unsafe code by handing `over_streams` a *real* long-lived child together with
/// a duplex standing in for its stdout, then closing the duplex. Before the fix this times out;
/// after it, teardown kills the child and says so.
#[tokio::test]
async fn a_child_that_outlives_its_stdout_is_killed_rather_than_awaited_forever() {
    let child = spawn_sleeper();
    let (session_stdin, _cli_stdin_reader) = tokio::io::duplex(1 << 16);
    let (cli_stdout_writer, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        session_stdin,
        session_stdout,
        Some(child),
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(200),
    );

    // "stdout closed" while the process keeps running.
    drop(cli_stdout_writer);

    let event = tokio::time::timeout(BUDGET, events.next())
        .await
        .expect("teardown must not wait on the child forever")
        .expect("an event");
    match event {
        Event::Closed { status, .. } => assert!(
            status.as_deref().is_some_and(|s| s.contains("killed after close_grace")),
            "the child should have been killed, got status {status:?}"
        ),
        other => panic!("expected Closed, got {other:?}"),
    }
    session.close().await.expect("close after teardown must still succeed");
}

/// Environment variable that turns this test binary into a long-lived child process.
const FAKE_CHILD_ENV: &str = "CADRE_CLAUDE_SDK_FAKE_CHILD";

/// Re-runs this test binary as a process that simply lives for a while.
///
/// `current_exe` rather than a shell one-liner because every alternative is platform-specific
/// (`sleep` vs `ping -n`), and this crate is developed on Windows and expected to run on Linux.
/// Nothing about the child matters except that it does not exit on its own.
fn spawn_sleeper() -> tokio::process::Child {
    let exe = std::env::current_exe().expect("test binary path");
    tokio::process::Command::new(exe)
        .args(["fake_child_sleeper", "--exact", "--test-threads=1"])
        .env(FAKE_CHILD_ENV, "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn the fake child")
}

/// The fake child's body. A no-op in a normal run; only [`spawn_sleeper`] sets the variable.
#[test]
fn fake_child_sleeper() {
    if std::env::var(FAKE_CHILD_ENV).is_err() {
        return;
    }
    // Longer than any `close_grace` a test uses, so the only way this process ends is being killed.
    std::thread::sleep(Duration::from_secs(120));
}
