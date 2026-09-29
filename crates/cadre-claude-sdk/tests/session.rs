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

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use cadre_claude_sdk::wire::{ControlOutcome, Inbound};
use cadre_claude_sdk::{
    ClaudeError, Event, Events, Message, PermissionCancelReason, PermissionKey, PermissionResult,
    Session, SessionTuning,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream, Lines};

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
        serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("session wrote non-JSON {line:?}: {e}"))
    }

    /// The next frame the session wrote, skipping the `initialize` handshake if present.
    async fn next_frame_ignoring_initialize(&mut self) -> Value {
        loop {
            let frame = self.next_frame().await;
            if frame
                .get("request")
                .and_then(|r| r.get("subtype"))
                .and_then(Value::as_str)
                == Some("initialize")
            {
                continue;
            }
            return frame;
        }
    }

    async fn send(&mut self, frame: &Value) {
        let line = format!("{frame}\n");
        self.to_session
            .write_all(line.as_bytes())
            .await
            .expect("write to session");
        self.to_session.flush().await.expect("flush");
    }

    async fn send_line(&mut self, line: &str) {
        self.to_session
            .write_all(line.as_bytes())
            .await
            .expect("write to session");
        self.to_session
            .write_all(b"\n")
            .await
            .expect("write newline");
        self.to_session.flush().await.expect("flush");
    }

    /// The child dying: its stdout closes.
    fn die(self) {
        drop(self.to_session);
        drop(self.from_session);
    }
}

/// A session whose **stdin is unwritable while its stdout stays open**.
///
/// The half-closed transport is not exotic: a container exec channel, an ssh session, or a plain
/// pipe whose reader died all produce it, and it is the one failure the writer task is the only
/// witness to. Returns the CLI's stdout writer so the test can still feed frames in.
fn scripted_with_dead_stdin(
    child: Option<tokio::process::Child>,
    close_grace: Duration,
) -> (Session, Events, DuplexStream) {
    let (session_stdin, cli_stdin_reader) = tokio::io::duplex(1 << 16);
    let (cli_stdout_writer, session_stdout) = tokio::io::duplex(1 << 20);
    // The child's end of *our* stdin goes away; writes to it now fail.
    drop(cli_stdin_reader);
    let (session, events) = Session::over_streams(
        session_stdin,
        session_stdout,
        child,
        Arc::new(Mutex::new(String::new())),
        close_grace,
    );
    (session, events, cli_stdout_writer)
}

/// A session stdin that **parks** every write until the test breaks it.
///
/// `scripted_with_dead_stdin` fails on the very first write, which is too early to reproduce the
/// ordering finding 1 turns on: the writer has to be holding an already-accepted permission answer
/// at the moment a *second* ask is indexed, and only then discover that stdin is gone. Parking the
/// write puts the test in charge of that instant instead of a sleep.
#[derive(Clone)]
struct GatedStdin {
    state: Arc<Mutex<GateState>>,
}

#[derive(Default)]
struct GateState {
    broken: bool,
    open: bool,
    written: Vec<u8>,
    waker: Option<Waker>,
}

impl GatedStdin {
    fn new() -> Self {
        GatedStdin {
            state: Arc::new(Mutex::new(GateState::default())),
        }
    }

    /// Stdin dies: the parked write fails, and so does every write after it.
    fn break_pipe(&self) {
        let mut state = self.state.lock().expect("gate poisoned");
        state.broken = true;
        if let Some(waker) = state.waker.take() {
            waker.wake();
        }
    }

    /// Stdin starts working: the parked write **succeeds**, at an instant the test chooses.
    ///
    /// The mirror of `break_pipe`, and it exists for the half of the contract that is about not
    /// crying wolf: a decision is recorded as in flight before it is queued, so the only thing that
    /// keeps a *delivered* answer from being withdrawn at teardown is the writer getting to confirm
    /// it. Testing that needs a write that is still parked when teardown begins and completes while
    /// it is waiting.
    fn open(&self) {
        let mut state = self.state.lock().expect("gate poisoned");
        state.open = true;
        if let Some(waker) = state.waker.take() {
            waker.wake();
        }
    }

    /// Everything the writer got through the gate.
    fn written(&self) -> String {
        String::from_utf8(self.state.lock().expect("gate poisoned").written.clone())
            .expect("the session writes UTF-8")
    }

    fn poll_gate(&self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        let mut state = self.state.lock().expect("gate poisoned");
        if state.broken {
            return Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "gated stdin",
            )));
        }
        if state.open {
            return Poll::Ready(Ok(()));
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl AsyncWrite for GatedStdin {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.poll_gate(cx) {
            Poll::Ready(Ok(())) => {
                self.state
                    .lock()
                    .expect("gate poisoned")
                    .written
                    .extend_from_slice(buf);
                Poll::Ready(Ok(buf.len()))
            }
            other => other.map_ok(|()| buf.len()),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.poll_gate(cx)
    }

    /// Always ready: the writer shuts stdin down on its way out, and a shutdown that parked would
    /// stop it before it could report what it failed to deliver.
    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

/// Writes one frame to a raw CLI-side stdout handle.
async fn feed(stream: &mut DuplexStream, frame: &Value) {
    stream
        .write_all(format!("{frame}\n").as_bytes())
        .await
        .expect("write to session");
    stream.flush().await.expect("flush");
}

fn scripted() -> (Session, Events, ScriptedCli) {
    // A bare `Duration` is the close grace; the control bound stays at the shipping default, which
    // is what every test here that is not *about* that bound wants.
    scripted_with(Duration::from_millis(50))
}

fn scripted_with(
    tuning: impl Into<cadre_claude_sdk::SessionTuning>,
) -> (Session, Events, ScriptedCli) {
    // Two independent pipes. `duplex` is bidirectional, so one call per direction: writes into `a`
    // are reads out of `b`.
    let (session_stdin, cli_stdin_reader) = tokio::io::duplex(1 << 20);
    let (cli_stdout_writer, session_stdout) = tokio::io::duplex(1 << 20);
    let (session, events) = Session::over_streams(
        session_stdin,
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        tuning,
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
async fn settled<T>(
    task: tokio::task::JoinHandle<T>,
) -> std::result::Result<T, tokio::task::JoinError> {
    tokio::time::timeout(BUDGET, task)
        .await
        .expect("a control request must settle, not hang")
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
                "file_path": "C:\\Users\\you\\AppData\\Local\\Temp\\claude-wire\\cadre-probe-late.txt",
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
        .respond_permission(
            PermissionKey::tool_use(ASK_TOOL_USE_ID),
            PermissionResult::allow(),
        )
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame,
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": ASK_REQUEST_ID,
                "response": {
                    "behavior": "allow",
                    // Echoed from the ask. Required on the allow branch of the vendor's
                    // `PermissionResult`; see `an_allow_carries_the_asks_original_input`.
                    "updatedInput": {
                        "file_path": "C:\\Users\\you\\AppData\\Local\\Temp\\claude-wire\\cadre-probe-late.txt",
                        "content": "hi."
                    },
                    "toolUseID": ASK_TOOL_USE_ID
                }
            }
        }),
        "the outbound frame must match the one a real binary accepted"
    );
    session.close().await.expect("close");
}

/// `PermissionResult::allow()` says nothing about the input, and the frame must still carry one.
///
/// The vendor's `PermissionResult` requires `updatedInput` on the allow branch. Omitting it — which
/// is what `Allow { updated_input: None }` serialized to before this test existed — is rejected by
/// builds that validate the control response strictly, and the resulting ZodError names every field
/// of the union (`updatedInput` must be a record, `behavior` must be `"deny"`, `message` must be a
/// string) rather than the one that is absent. That reads as a broken tool, so every gated call in
/// the session fails and none of them explains why. Newer builds substitute the original input
/// themselves, which is the same value asserted here: the point is not to depend on that.
#[tokio::test]
async fn an_allow_carries_the_asks_original_input() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;

    let Event::PermissionRequest(ask) = next_event(&mut events).await else {
        panic!("expected a permission request");
    };
    let asked_input = ask.request.input.clone();

    session
        .respond_permission(
            PermissionKey::tool_use(ASK_TOOL_USE_ID),
            PermissionResult::allow(),
        )
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    let response = &frame["response"]["response"];
    assert_eq!(response["behavior"], json!("allow"));
    assert_eq!(
        response["updatedInput"], asked_input,
        "an allow must carry the input the model proposed, not omit the field"
    );
    session.close().await.expect("close");
}

/// A non-object input is left out rather than echoed into a field the vendor types as a record.
///
/// No recorded `can_use_tool` frame is shaped this way, and `input` is a required field, so this
/// guards a case the CLI is not known to produce. It is here because the failure mode is
/// asymmetric: omitting an optional field leaves a lenient build to fill in the original input
/// itself, whereas sending `updatedInput: "…"` fails validation on every build. Echoing blindly
/// would make this path *worse* than the omission it replaced.
#[tokio::test]
async fn a_non_object_input_is_not_echoed() {
    let (session, mut events, mut cli) = scripted();
    let mut ask = recorded_ask();
    ask["request"]["input"] = json!("not-an-object");
    cli.send(&ask).await;

    let Event::PermissionRequest(_) = next_event(&mut events).await else {
        panic!("expected a permission request");
    };

    session
        .respond_permission(
            PermissionKey::tool_use(ASK_TOOL_USE_ID),
            PermissionResult::allow(),
        )
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    let response = &frame["response"]["response"];
    assert_eq!(response["behavior"], json!("allow"));
    assert!(
        response.get("updatedInput").is_none(),
        "a non-object input must be omitted, not sent as updatedInput: {response}"
    );
    session.close().await.expect("close");
}

/// The substitution must not overwrite an input the caller supplied on purpose.
///
/// This is the `AskUserQuestion` path (`AgentSession::answer_question` answers with an `Allow`
/// carrying the selected options), where a rewrite would silently discard the person's answer and
/// hand the model the empty question it started from.
#[tokio::test]
async fn an_explicit_updated_input_survives() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;

    let Event::PermissionRequest(_) = next_event(&mut events).await else {
        panic!("expected a permission request");
    };

    let replacement = json!({ "file_path": "somewhere/else.txt", "content": "replaced." });
    session
        .respond_permission(
            PermissionKey::tool_use(ASK_TOOL_USE_ID),
            PermissionResult::Allow {
                updated_input: Some(replacement.clone()),
                updated_permissions: None,
            },
        )
        .expect("answer accepted");

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame["response"]["response"]["updatedInput"], replacement,
        "a supplied updated_input is the caller's replacement and must reach the CLI unchanged"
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
        .respond_permission(
            PermissionKey::tool_use(ASK_TOOL_USE_ID),
            PermissionResult::allow(),
        )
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

    cli.send(&json!({ "type": "control_cancel_request", "request_id": ASK_REQUEST_ID }))
        .await;

    match next_event(&mut events).await {
        Event::PermissionCancelled {
            request_id,
            tool_use_id,
            reason,
        } => {
            assert_eq!(request_id, ASK_REQUEST_ID);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
            assert_eq!(reason, PermissionCancelReason::CancelledByCli);
        }
        other => panic!("expected a cancellation, got {other:?}"),
    }

    // Both keys must now be unknown — the index is bidirectional, so a half-cleaned entry would
    // leave one of them resolving to a request the CLI has forgotten.
    for key in [
        PermissionKey::tool_use(ASK_TOOL_USE_ID),
        PermissionKey::request(ASK_REQUEST_ID),
    ] {
        let err = session
            .respond_permission(key, PermissionResult::allow())
            .expect_err("a cancelled ask must not accept an answer");
        assert!(
            matches!(err, ClaudeError::UnknownPermissionRequest(_)),
            "got {err:?}"
        );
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
    cli.send(&json!({ "type": "control_cancel_request", "request_id": "never-seen" }))
        .await;
    // Then a real ask, to prove the reader is still running and in order.
    cli.send(&recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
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

    let result = tokio::time::timeout(BUDGET, pending)
        .await
        .expect("the waiter must not hang");
    let err = result
        .expect("task panicked")
        .expect_err("a dead child cannot answer");
    assert!(
        matches!(err, ClaudeError::ControlRequestAbandoned { .. }),
        "got {err:?}"
    );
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
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    cli.die();

    match next_event(&mut events).await {
        Event::PermissionCancelled {
            reason,
            tool_use_id,
            ..
        } => {
            assert_eq!(reason, PermissionCancelReason::SessionEnded);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
        }
        other => panic!("expected the cancellation before Closed, got {other:?}"),
    }
    assert!(matches!(
        next_event(&mut events).await,
        Event::Closed { .. }
    ));
    // And the stream really ends, so a `while let Some(..)` consumer terminates.
    assert!(tokio::time::timeout(BUDGET, events.next())
        .await
        .expect("no hang")
        .is_none());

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
    assert_eq!(
        frame["request"],
        json!({ "subtype": "set_model", "model": "claude-opus-5" })
    );
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();

    cli.send(&json!({
        "type": "control_response",
        "response": {
            "subtype": "error",
            "request_id": request_id,
            "error": "Unsupported control request subtype: set_model"
        }
    }))
    .await;

    let err = settled(pending)
        .await
        .expect("task")
        .expect_err("must not report success");
    assert!(
        err.is_unsupported(),
        "must be recognisable as unavailable, not just failed: {err:?}"
    );
    assert!(
        matches!(err, ClaudeError::ControlRequestFailed { ref subtype, .. } if subtype == "set_model")
    );
}

/// The frame `set_permission_mode` puts on the wire, and the refusal an older build answers with.
///
/// Both halves in one case because they are one claim: CADRE reaches for this only to enter the
/// vendor's `plan` mode, and a build that cannot do it has to *say so* — otherwise the picker sits
/// on a mode the session is not in, which is the silent-wrong-state shape `set_model`'s own
/// unsupported test exists for.
///
/// The mode string is asserted verbatim. It is the vendor's spelling rather than CADRE's
/// (`PermissionMode::Plan` is `"plan"` and happens to agree today), and a translation layer that
/// started sending CADRE's own vocabulary would be sending the CLI a mode it has never heard of.
#[tokio::test]
async fn set_permission_mode_sends_the_vendors_spelling_and_reports_an_incapable_build() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_permission_mode("plan").await }
    });

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(
        frame["request"],
        json!({ "subtype": "set_permission_mode", "mode": "plan" })
    );
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();

    cli.send(&json!({
        "type": "control_response",
        "response": {
            "subtype": "error",
            "request_id": request_id,
            "error": "Unsupported control request subtype: set_permission_mode"
        }
    }))
    .await;

    let err = settled(pending)
        .await
        .expect("task")
        .expect_err("must not report success");
    assert!(
        err.is_unsupported(),
        "must be recognisable as unavailable, not just failed: {err:?}"
    );
    assert!(
        matches!(err, ClaudeError::ControlRequestFailed { ref subtype, .. }
            if subtype == "set_permission_mode"),
        "the report must name the operation so the daemon can say which one failed",
    );
}

/// A build that *does* know the subtype acknowledges it, and the acknowledgement carries no
/// `response` — which must not be read as failure.
///
/// The same shape `set_model` relies on (`wire.rs`: "`response` is absent on a bare
/// acknowledgement"), pinned here too because this call is the only thing standing between the
/// picker and a mode the session really is in.
#[tokio::test]
async fn set_permission_mode_treats_a_bare_acknowledgement_as_success() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_permission_mode("plan").await }
    });

    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id }
    }))
    .await;

    settled(pending)
        .await
        .expect("task")
        .expect("a bare acknowledgement is a success");
}

/// **#142, the plumbing half: a malformed answer must not strand its waiter.**
///
/// The frame is the one #100 measured — a `control_response` whose `request_id` is missing
/// altogether. It parses as JSON, so it is not the non-JSON path; it fails the typed parse, so it
/// arrives as [`Inbound::Unmodelled`]; and the recovery there can only wake a waiter it can *name*,
/// which this frame does not. The child then stays alive, so nothing tears the session down either.
/// Before the bound existed this test did not fail — it **hung**, and `settled`'s five-second budget
/// is what turned that into a failed assertion rather than a wedged test binary (measured: the same
/// body against the previous revision panicked with `a control request must settle, not hang`).
///
/// The assertions on the message are as load-bearing as the one on the variant. A timeout that says
/// only "timed out" is #187 again: three attempts spent working out *which* silent thing was silent.
#[tokio::test]
async fn a_control_response_with_no_request_id_is_reported_not_left_pending() {
    // A quarter of a second in place of the shipping 120 s. The number under test is not the
    // default — that is `ClaudeOptions`' to state — it is that *some* bound is applied at all.
    let (session, mut events, mut cli) = scripted_with(SessionTuning {
        close_grace: Duration::from_millis(50),
        control_timeout: Duration::from_millis(250),
    });
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.set_model(Some("claude-opus-5")).await }
    });

    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["request"]["subtype"], "set_model");
    cli.send(&json!({ "type": "control_response", "response": { "subtype": "success" } }))
        .await;

    let err = settled(pending)
        .await
        .expect("task")
        .expect_err("an unattributable answer is not one");
    assert!(
        matches!(err, ClaudeError::ControlRequestTimedOut { .. }),
        "got {err:?}"
    );
    let text = err.to_string();
    assert!(
        text.contains("set_model"),
        "the report must name the operation: {text}"
    );
    assert!(
        text.contains(frame["request_id"].as_str().expect("request_id")),
        "the report must name the request that stalled: {text}"
    );
    assert!(
        text.contains("0.25s"),
        "the report must name the bound that was applied: {text}"
    );

    // The unattributable frame is still *reported*, so the timeout is not the only trace of it.
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(reason.contains("control_response"), "{reason}"),
        other => {
            panic!("the frame that stalled the request must be reported as drift, got {other:?}")
        }
    }

    // The correlation entry went with the timeout. Proven by answering *properly*, late: a leaked
    // entry would find its waiter and file the response against a future nobody holds, where a
    // removed one leaves the honest description of a reply to a question nobody is still asking.
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id }
    }))
    .await;
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(
            reason.contains("unknown request_id") && reason.contains(&request_id),
            "a straggling answer must be reported as unmatched, got {reason}"
        ),
        other => panic!("expected drift for the straggler, got {other:?}"),
    }

    // And the child is still alive and still being read: the bound ended one *request*, not the
    // session. A session torn down by its own timeout would trade a hang for a lost conversation.
    cli.send(&recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
}

/// **#142, the human half: the plumbing's bound must not reach the approver.**
///
/// The fence for the decision, and the thing that makes it a decision rather than an omission. A
/// human's question is left open *while a piece of plumbing actually times out beside it* — the
/// deadline is not merely configured here, it fires — and the answer still reaches the CLI
/// afterwards, because a permission decision is not a `control_request` and does not share its
/// clock.
///
/// Making the timeout really fire is the difference between this and a test that proves nothing.
/// Two wrong implementations of #142 exist and only the second is caught by a session that idles: a
/// per-ask expiry timer, and a sweep of [`Session::respond_permission`]'s index performed *when an
/// outbound request times out*. Both turn a slow approver into a denial, and both fail here on
/// `respond_permission`'s own error.
///
/// It does not replace `live.rs`'s 70-second round trip against the real binary — that one proves
/// the *vendor* still waits, which no scripted CLI can. This one proves **we** still do.
#[tokio::test]
async fn a_pending_approval_outlives_the_control_request_bound() {
    let (session, mut events, mut cli) = scripted_with(SessionTuning {
        close_grace: Duration::from_millis(50),
        control_timeout: Duration::from_millis(150),
    });
    cli.send(&recorded_ask()).await;
    let ask = match next_event(&mut events).await {
        Event::PermissionRequest(ask) => ask,
        other => panic!("expected the ask, got {other:?}"),
    };

    // The plumbing stalls while the human's question is open. Nothing answers this one at all,
    // which is the plainest way to reach the timeout arm.
    let stalled = tokio::spawn({
        let session = session.clone();
        async move { session.set_model(Some("claude-opus-5")).await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["request"]["subtype"], "set_model");
    let err = settled(stalled)
        .await
        .expect("task")
        .expect_err("nothing answered it");
    assert!(
        matches!(err, ClaudeError::ControlRequestTimedOut { .. }),
        "got {err:?}"
    );

    // Whatever that expiry reached, it must not have been the human's question.
    session
        .respond_permission(
            PermissionKey::tool_use(ask.tool_use_id()),
            PermissionResult::allow(),
        )
        .expect("a late answer must still be deliverable: nothing may expire a human's decision");
    let answer = cli.next_frame().await;
    assert_eq!(answer["response"]["request_id"], json!(ask.request_id));
    assert_eq!(answer["response"]["response"]["behavior"], json!("allow"));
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
    settled(pending)
        .await
        .expect("task")
        .expect("a bare acknowledgement is success");
}

/// `interrupt` reads its receipt, and tolerates its absence.
#[tokio::test]
async fn interrupt_reads_still_queued_and_tolerates_an_older_build() {
    for (body, expected) in [
        (
            json!({ "still_queued": ["cmd-a", "cmd-b"] }),
            vec!["cmd-a", "cmd-b"],
        ),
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
        cli.send(&json!({ "type": "control_response", "response": response }))
            .await;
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
    cli.send_line("Warning: something wrote to stdout that is not the protocol")
        .await;
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(reason.starts_with("not JSON"), "{reason}"),
        other => panic!("expected drift, got {other:?}"),
    }
    cli.send(&recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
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
    session
        .send_user_message("Say the single word: ok")
        .expect("queued");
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
        session
            .send_user_message(format!("turn {i}"))
            .expect("queued");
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
    assert!(matches!(
        session.send_user_message("nope"),
        Err(ClaudeError::Closed)
    ));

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
    assert_eq!(
        closed_positions.len(),
        1,
        "Closed must be emitted exactly once: {seen:?}"
    );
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
    assert!(
        eof.is_none(),
        "the child's stdin must reach EOF, got {eof:?}"
    );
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
        assert!(matches!(
            next_event(&mut events).await,
            Event::PermissionRequest(_)
        ));
    }

    // Answered out of arrival order, which is what a human queue actually does.
    session
        .respond_permission(
            PermissionKey::tool_use("toolu_b"),
            PermissionResult::deny("no"),
        )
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
    // The body's other keys are pinned by `initialize_declares_the_per_task_stop_affordance`.
    assert_eq!(frame["request"]["subtype"], "initialize");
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

/// A waiter registered **before** the handshake answers is woken by it, and gets the real
/// `models[]` array.
///
/// This is the property the model advertisement rests on. `Session::spawn` fires the handshake
/// without waiting for it, so the only way a caller can use the models is to await them beside a
/// session that is already running — and a waiter that has to poll for the answer either burns CPU
/// or arrives late. The subscription is therefore taken before the value is read, which is what
/// makes an answer landing in that window impossible to miss.
///
/// Replayed from the recorded corpus rather than hand-built, so the field names are the vendor's:
/// `value` is the id a spawn sends and `displayName` is what a picker shows, and a rename of either
/// would fail here rather than silently produce a menu of blank rows.
#[tokio::test]
async fn a_waiter_gets_the_recorded_model_list_when_the_handshake_answers() {
    let (session, _events, mut cli) = scripted();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/recorded/01-basic-turn.jsonl");
    let corpus = std::fs::read_to_string(path).expect("fixture");
    let recorded: Value = corpus
        .lines()
        .filter(|line| line.starts_with("<< "))
        .map(|line| serde_json::from_str::<Value>(&line[3..]).expect("json"))
        .find(|value| value["response"]["response"]["models"].is_array())
        .expect("the recorded initialize response");

    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.initialize().await }
    });
    let frame = cli.next_frame().await;
    let request_id = frame["request_id"].as_str().unwrap().to_string();

    // Registered while the answer is still in flight: the whole point.
    let waiting = tokio::spawn({
        let session = session.clone();
        async move { session.initialize_result_within(BUDGET).await }
    });
    // A brief yield so the waiter is actually parked before the answer is written. Without it the
    // test could pass through the fast path (value already present) and prove nothing about the
    // wake-up.
    tokio::time::sleep(Duration::from_millis(20)).await;

    let mut answer = recorded.clone();
    answer["response"]["request_id"] = json!(request_id);
    cli.send(&answer).await;

    settled(pending).await.expect("task").expect("initialize");
    // **Woken, not timed out.** The waiter's own budget is `BUDGET`, and it re-reads the value after
    // a timeout rather than reporting absence — so without the wake-up it would still answer
    // correctly, five seconds later. A tighter bound here is the only thing that tells the two
    // apart, and five seconds of latency per session start is worth telling apart.
    let response = tokio::time::timeout(Duration::from_secs(1), waiting)
        .await
        .expect("the waiter was not woken by the answer; it timed out and re-read")
        .expect("task")
        .expect("a waiter that was woken");
    let models = response["models"]
        .as_array()
        .expect("the recorded models array");
    let ids: Vec<&str> = models.iter().filter_map(|m| m["value"].as_str()).collect();
    assert!(
        ids.contains(&"default"),
        "the vendor's own default id is missing: {ids:?}"
    );
    assert!(ids.len() >= 2, "only {ids:?} survived the round trip");
    assert!(
        models[0]["displayName"]
            .as_str()
            .is_some_and(|name| !name.is_empty()),
        "a model with no displayName would render as a blank row: {}",
        models[0]
    );
}

/// A session whose handshake never answers reports "no list" rather than hanging.
///
/// The bound is the reason the harvest can be a detached task at all: an unbounded wait on a child
/// that went quiet would leave one task per such session alive for the life of the daemon.
#[tokio::test(start_paused = true)]
async fn a_handshake_that_never_answers_times_out_rather_than_hanging() {
    let (session, _events, _cli) = scripted();
    assert!(session
        .initialize_result_within(Duration::from_secs(30))
        .await
        .is_none());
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
            Inbound::ControlRequest(_)
                | Inbound::ControlResponse(_)
                | Inbound::ControlCancel { .. }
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
    assert!(
        drift.is_empty(),
        "recorded conversation frames must not drift: {drift:?}"
    );
    assert!(assistant_text >= 1);
    assert_eq!(results, 1);
    // The ids and names, not just the block counts. A parser that filled every required field with
    // a default would have satisfied the counting version of this test while producing a
    // `tool_call` with an empty id — which in CADRE means an approval prompt that can never be
    // matched to its tool call.
    assert_eq!(
        tool_use.len(),
        1,
        "fixture 03 has exactly one tool_use block"
    );
    let (id, name, input) = &tool_use[0];
    assert!(id.starts_with("toolu_"), "tool_use id {id:?}");
    assert_eq!(name, "Write");
    assert!(input["file_path"]
        .as_str()
        .is_some_and(|p| p.ends_with("cadre-probe-deny.txt")));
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

    let err = settled(pending)
        .await
        .expect("task")
        .expect_err("must not report success");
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
        frame["response"]["error"]
            .as_str()
            .unwrap()
            .contains("unreadable control request"),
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
        session.respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow()
        ),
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
    let err = settled(pending)
        .await
        .expect("task")
        .expect_err("must not report an empty receipt");
    assert!(
        matches!(err, ClaudeError::ControlRequestFailed { .. }),
        "{err:?}"
    );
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

/// Two asks that collide on one `tool_use_id` must not make each other unreachable — and the ask
/// that loses the collision must be **cancelled and answered**, not forgotten.
///
/// Should never happen: two live asks never share a `tool_use_id` on any recorded build. But the
/// index has to stay a strict bijection anyway (a stale inverse would make a *live* ask unanswerable
/// through the only id a UI has), and the eviction that keeps it one is not free: the evicted ask is
/// still live inside the CLI, which is blocked on it. Finding 3. Before the fix the crate dropped it
/// silently — no answer, so the CLI waited forever, and no cancellation, so a human's prompt for it
/// stayed on screen with both of its ids now unknown.
#[tokio::test]
async fn a_superseded_ask_is_cancelled_and_answered_rather_than_forgotten() {
    let (session, mut events, mut cli) = scripted();
    let ask = |request_id: &str| {
        json!({
            "type": "control_request",
            "request_id": request_id,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": {},
                "tool_use_id": "toolu_dup"
            }
        })
    };

    cli.send(&ask("r-1")).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    cli.send(&ask("r-2")).await;

    // The prompt is withdrawn *before* the replacement is published, so a UI keyed on the shared
    // `tool_use_id` closes the dead question before it is handed the live one.
    match next_event(&mut events).await {
        Event::PermissionCancelled {
            request_id,
            tool_use_id,
            reason,
        } => {
            assert_eq!(request_id, "r-1");
            assert_eq!(tool_use_id, "toolu_dup");
            assert_eq!(reason, PermissionCancelReason::Superseded);
        }
        other => panic!("the superseded ask must be withdrawn, got {other:?}"),
    }
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    // And the CLI is not left blocked on it: a gate whose question can no longer be routed to a
    // human is answered closed.
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["response"]["request_id"], "r-1");
    assert_eq!(frame["response"]["response"]["behavior"], "deny");

    // The superseded ask is no longer answerable …
    assert!(matches!(
        session.respond_permission(PermissionKey::request("r-1"), PermissionResult::allow()),
        Err(ClaudeError::UnknownPermissionRequest(_))
    ));
    // … and the live one still is, through the id a UI actually has.
    session
        .respond_permission(
            PermissionKey::tool_use("toolu_dup"),
            PermissionResult::allow(),
        )
        .expect("the surviving ask must remain answerable");
    let frame = cli.next_frame_ignoring_initialize().await;
    assert_eq!(frame["response"]["request_id"], "r-2");
    assert_eq!(frame["response"]["response"]["behavior"], "allow");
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
            status
                .as_deref()
                .is_some_and(|s| s.contains("killed after close_grace")),
            "the child should have been killed, got status {status:?}"
        ),
        other => panic!("expected Closed, got {other:?}"),
    }
    session
        .close()
        .await
        .expect("close after teardown must still succeed");
}

// ------------------------------------------------------------------------------------------------
// Second review round (Codex, 2026-08-15). Each test below names the finding it settles, and each
// one failed before the fix that follows it.
// ------------------------------------------------------------------------------------------------

/// The CLI announcing that it is answering permissions **itself** must be reported, loudly.
///
/// Finding 1's residue. `--setting-sources=` keeps a machine's `~/.claude/settings.json` out of the
/// session, but the vendor's own docs say the *managed* policy tier is still read from disk — so a
/// policy-managed `bypassPermissions` can still switch the gate off with no flag of ours able to
/// stop it. `system/init` carries the mode the CLI actually resolved, which makes the bypass
/// detectable at runtime, before a single tool has run. Silence here is a session that looks gated
/// and is not.
#[tokio::test]
async fn an_init_frame_that_reports_a_bypassed_gate_says_so() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "system",
        "subtype": "init",
        "session_id": "s-1",
        "permissionMode": "bypassPermissions",
        "tools": ["Write"]
    }))
    .await;

    match next_event(&mut events).await {
        Event::PermissionGateDisabled { permission_mode } => {
            assert_eq!(permission_mode, "bypassPermissions");
        }
        other => panic!("a bypassed gate must be reported, got {other:?}"),
    }
    // The frame itself still reaches the consumer: this is an alarm, not a filter.
    assert!(matches!(
        next_event(&mut events).await,
        Event::Message(Message::System(_))
    ));
    session.close().await.expect("close");
}

/// #893: `auto` is the CLI's classifier approving tool calls — the CLI answering for itself.
#[tokio::test]
async fn an_init_frame_in_auto_mode_says_the_gate_is_open() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "system",
        "subtype": "init",
        "session_id": "s-1",
        "permissionMode": "auto"
    }))
    .await;
    match next_event(&mut events).await {
        Event::PermissionGateDisabled { permission_mode } => assert_eq!(permission_mode, "auto"),
        other => panic!("auto mode must be reported, got {other:?}"),
    }
    session.close().await.expect("close");
}

/// …and the mode the recordings actually carry raises no alarm, so the signal means something.
#[tokio::test]
async fn an_init_frame_with_a_gating_mode_raises_no_alarm() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "system",
        "subtype": "init",
        "session_id": "s-1",
        "permissionMode": "default"
    }))
    .await;
    assert!(
        matches!(
            next_event(&mut events).await,
            Event::Message(Message::System(_))
        ),
        "a gating mode must not be reported as a bypass"
    );
    session.close().await.expect("close");
}

/// An answer the writer could not deliver must be **reported**, not assumed delivered.
///
/// Finding 2. `respond_permission` commits the correlation entry (it can never be answered twice)
/// and then queues the frame; if the writer's stdin has failed by the time the queue drains, the
/// decision is gone and the id is no longer indexed, so nothing can retry it. Before the fix the
/// caller held an `Ok` for an approval the CLI never saw and the event stream said nothing at all.
#[tokio::test]
async fn an_undelivered_permission_answer_is_reported_rather_than_assumed_delivered() {
    let (session, mut events, mut cli) = scripted_with_dead_stdin(None, Duration::from_millis(50));
    feed(&mut cli, &recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    // Accepted — the queue is the only thing that can accept it, and it does.
    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect("the answer is accepted");

    match next_event(&mut events).await {
        Event::PermissionCancelled {
            request_id,
            tool_use_id,
            reason,
        } => {
            assert_eq!(request_id, ASK_REQUEST_ID);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
            assert_eq!(reason, PermissionCancelReason::SessionEnded);
        }
        other => panic!("an undelivered decision must be reported, got {other:?}"),
    }
    assert!(matches!(
        next_event(&mut events).await,
        Event::Closed { .. }
    ));
}

/// A stdin failure ends the whole session, rather than half of it.
///
/// Finding 5. The writer is the only witness to "stdin died while stdout is fine". Before the fix it
/// recorded the failure, released the control waiters, and stopped there: pending permission prompts
/// stayed live with no way to answer them, no `Closed` was emitted, the reader stayed parked on
/// stdout, and the child outlived the transport for as long as any `Session` handle existed.
#[tokio::test]
async fn a_stdin_failure_tears_the_session_down_instead_of_stranding_it() {
    let child = spawn_sleeper();
    let (session, mut events, mut cli) =
        scripted_with_dead_stdin(Some(child), Duration::from_millis(200));
    feed(&mut cli, &recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    // The first write that discovers the broken pipe. Queuing succeeds; delivery cannot.
    session
        .send_user_message("this can never be delivered")
        .expect("queued");

    match next_event(&mut events).await {
        Event::PermissionCancelled {
            reason,
            tool_use_id,
            ..
        } => {
            assert_eq!(reason, PermissionCancelReason::SessionEnded);
            assert_eq!(tool_use_id, ASK_TOOL_USE_ID);
        }
        other => panic!("the stranded prompt must be released, got {other:?}"),
    }
    match next_event(&mut events).await {
        // And the child does not outlive the transport it can no longer be driven over.
        Event::Closed { status, .. } => assert!(
            status
                .as_deref()
                .is_some_and(|s| s.contains("killed after close_grace")),
            "the child should have been killed, got status {status:?}"
        ),
        other => panic!("expected Closed, got {other:?}"),
    }
}

/// A cancelled `control_request` must not leave its correlation entry behind.
///
/// Finding 7. The entry is inserted before the write and removed only by a response or by teardown,
/// so a caller who wraps `interrupt()` in a `timeout` leaks one entry per attempt against a child
/// that never answers. The leak is invisible from outside — except that a *late* answer for that id
/// is either quietly delivered to a dropped receiver (entry still there) or reported as unknown
/// (entry gone), which is what this asserts.
#[tokio::test]
async fn a_cancelled_control_request_does_not_leak_its_correlation_entry() {
    let (session, mut events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.interrupt().await }
    });
    let frame = cli.next_frame().await;
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();

    // The caller gives up: its future is dropped mid-flight.
    pending.abort();
    let _ = pending.await;

    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id }
    }))
    .await;
    match next_event(&mut events).await {
        Event::WireDrift { reason, .. } => assert!(
            reason.contains("unknown request_id"),
            "the abandoned entry is still in the map: {reason}"
        ),
        other => panic!("expected the answer to find no waiter, got {other:?}"),
    }
}

/// A second `close()` must not report success while the child is still alive.
///
/// Finding 8. An early-success flag made "close is idempotent" mean "the second caller is told the
/// session is closed before it is" — and if the first caller is then cancelled, nobody is waiting on
/// the process at all. Timed rather than instrumented: the lower bound is the safe direction to
/// assert, and before the fix the second call returned in microseconds.
#[tokio::test]
async fn a_second_close_waits_for_the_first_rather_than_reporting_success_early() {
    let child = spawn_sleeper();
    let (session_stdin, _cli_stdin_reader) = tokio::io::duplex(1 << 16);
    let (_cli_stdout_writer, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, _events) = Session::over_streams(
        session_stdin,
        session_stdout,
        Some(child),
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(600),
    );

    let first = tokio::spawn({
        let session = session.clone();
        async move { session.close().await }
    });
    // Long enough for the first caller to take the child and enter its grace period.
    tokio::time::sleep(Duration::from_millis(100)).await;

    let started = std::time::Instant::now();
    session.close().await.expect("second close");
    let waited = started.elapsed();
    assert!(
        waited >= Duration::from_millis(300),
        "a second close returned after {waited:?}, while the first was still waiting on a live child"
    );
    first.await.expect("task").expect("first close");
}

/// `close()` must emit `Closed` even when there is no child whose death would end the read side.
///
/// Finding 9. `over_streams` is public precisely so a caller can drive `claude` over a container
/// exec or an ssh channel, and those transports do not close their output half just because we
/// closed our input half. Before the fix `close()` returned `Ok` with the reader still parked, so
/// the session never reported `Closed` and its event stream never ended — a consumer looping over
/// events would hang forever on a session it had itself closed.
#[tokio::test]
async fn close_emits_closed_even_when_no_child_can_die() {
    // `_cli` stays alive on purpose: the transport is still open, which is the whole point.
    let (session, mut events, _cli) = scripted();
    session.close().await.expect("close");

    let event = tokio::time::timeout(BUDGET, events.next())
        .await
        .expect("close must end the read side too")
        .expect("an event");
    assert!(
        matches!(event, Event::Closed { .. }),
        "expected Closed, got {event:?}"
    );
    assert!(
        tokio::time::timeout(BUDGET, events.next())
            .await
            .expect("no hang")
            .is_none(),
        "the stream must end after Closed"
    );
}

/// Ending the read side must not throw away what the child already said.
///
/// The other half of the finding-9 fix. `close()` now stops the reader, and a reader that stopped
/// one frame early would drop the `result` frame the CLI flushes on its way out — the frame the
/// transcript is built from. Hence the ordering the fix relies on: the shutdown signal is raised
/// only *after* the child has been waited on or killed, and the reader prefers an available line
/// over the signal.
#[tokio::test]
async fn close_does_not_discard_frames_already_on_the_wire() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&json!({
        "type": "result",
        "subtype": "success",
        "is_error": false,
        "num_turns": 1,
        "session_id": "s-1"
    }))
    .await;
    session.close().await.expect("close");

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    assert!(
        matches!(seen.first(), Some(Event::Message(Message::Result(_)))),
        "the frame the child flushed before the close must survive it: {seen:?}"
    );
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
}

/// **Fence, not a fix.** The event channel is deliberately unbounded, and this is what a bound would
/// break.
///
/// Review finding 4 asked for bounds on both queues. Bounding the *event* channel makes the reader
/// task block in `send` whenever the consumer is behind — and the reader is also the only thing that
/// dispatches control responses, so a caller that awaits `interrupt()` without concurrently draining
/// events would wait forever for an answer the reader can no longer deliver. That pattern is not
/// hypothetical: several tests in this file, and any caller that awaits `set_model` before its event
/// loop starts, do exactly it. This test pins the property so a future "just add backpressure"
/// change fails here instead of deadlocking a daemon.
#[tokio::test]
async fn a_control_request_settles_while_the_consumer_never_drains_events() {
    let (session, events, mut cli) = scripted();
    for i in 0..2048 {
        cli.send(&json!({ "type": "system", "subtype": "task_notification", "seq": i }))
            .await;
    }

    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.interrupt().await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"]
        .as_str()
        .expect("request_id")
        .to_string();
    cli.send(&json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id }
    }))
    .await;

    settled(pending)
        .await
        .expect("task")
        .expect("a control request must settle even with 2048 events undrained");
    drop(events);
}

// ------------------------------------------------------------------------------------------------
// Third review round (Codex, 2026-08-15). Both findings are about the *reporting* half of an answer
// that never reached the CLI: one lost a live ask to the report, the other lost the report itself.
// ------------------------------------------------------------------------------------------------

/// Reporting an undelivered answer must not evict the ask that took its place.
///
/// Finding 1, and a regression introduced by the previous round's fix. That fix handed an
/// undelivered decision back to the permission index so teardown would report it — but the index is
/// a bijection over *live* asks, and a dead answer re-inserted into it evicts whatever now holds its
/// `tool_use_id`. The CLI re-asking under the same `tool_use_id` is exactly the case the index's
/// eviction logic exists for, so the sequence is reachable: answer `r-1`, watch `r-2` arrive while
/// the answer is still in the writer, then break stdin. Before the fix `r-2` vanished from the index
/// without a cancellation, leaving the CLI blocked on a question no id could resolve and a human
/// prompt on screen with nothing left to answer it.
#[tokio::test]
async fn an_undelivered_answer_does_not_evict_the_ask_that_replaced_it() {
    let stdin = GatedStdin::new();
    let (mut cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(50),
    );
    let ask = |request_id: &str| {
        json!({
            "type": "control_request",
            "request_id": request_id,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": {},
                "tool_use_id": "toolu_dup"
            }
        })
    };

    feed(&mut cli, &ask("r-1")).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(PermissionKey::request("r-1"), PermissionResult::allow())
        .expect("the answer is accepted");
    // The writer takes it off the queue and parks on the gated write, so the decision is in flight —
    // committed by the index, not yet on the wire — for everything that follows.
    tokio::task::yield_now().await;

    // The CLI re-asks under the same `tool_use_id`. Nothing collides: the answered ask is gone from
    // the index, so this is simply the live one.
    feed(&mut cli, &ask("r-2")).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    stdin.break_pipe();

    let mut cancelled: Vec<(String, String)> = Vec::new();
    loop {
        match next_event(&mut events).await {
            Event::PermissionCancelled {
                request_id,
                tool_use_id,
                reason,
            } => {
                assert_eq!(reason, PermissionCancelReason::SessionEnded);
                cancelled.push((request_id, tool_use_id));
            }
            Event::Closed { .. } => break,
            other => panic!("unexpected {other:?}"),
        }
    }
    assert!(
        cancelled.contains(&("r-1".to_string(), "toolu_dup".to_string())),
        "the decision the writer could not deliver must still be reported: {cancelled:?}"
    );
    assert!(
        cancelled.contains(&("r-2".to_string(), "toolu_dup".to_string())),
        "the live ask must not be evicted by the report of a dead one: {cancelled:?}"
    );
}

/// An answer the queue refuses must leave its ask **cancellable**, not consume it.
///
/// Finding 2. `respond_permission` consumed the correlation entry and only then discovered that the
/// queue would not take the frame — so the caller was told `Closed`, the CLI was left blocked, and
/// teardown had nothing left in the index to withdraw the human's prompt with. Codex reached it
/// through the narrow window where an answer lands *behind* the shutdown sentinel; the same lost
/// entry is reachable through the wide one: on a single-threaded runtime `close()` returns with the
/// reader still queued, so this call sees `closed` set and the index still populated. Both are the
/// same defect — a commit that happens before the thing it is committing to.
#[tokio::test(flavor = "current_thread")]
async fn an_answer_the_queue_refuses_leaves_its_prompt_cancellable() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));

    session.close().await.expect("close");

    // Refused, because nothing can be delivered any more …
    let err = session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect_err("a closed session cannot deliver an answer");
    assert!(
        matches!(
            err,
            ClaudeError::Closed | ClaudeError::UnknownPermissionRequest(_)
        ),
        "got {err:?}"
    );

    // … and refusing it must not be what makes the prompt unwithdrawable — nor what withdraws it
    // twice. A refusal commits nothing, so the ask is still in the index and *only* there: the
    // in-flight record taken out in anticipation of queueing the line has to be put back. One
    // question is one withdrawal, in both directions.
    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    let withdrawals = seen
        .iter()
        .filter(|event| {
            matches!(
                event,
                Event::PermissionCancelled { request_id, tool_use_id, reason }
                    if request_id == ASK_REQUEST_ID
                        && tool_use_id == ASK_TOOL_USE_ID
                        && *reason == PermissionCancelReason::SessionEnded
            )
        })
        .count();
    assert_eq!(
        withdrawals, 1,
        "a refused answer leaves exactly one withdrawable ask: {seen:?}"
    );
}

/// A decision in the writer when the *child* starts teardown is still withdrawn.
///
/// The third round found this one and fixed it by making teardown wait for the writer; the fourth
/// found the timeout in that wait and fixed it by recording the decision before it is queued
/// instead. The scenario is worth keeping either way — it is the ordering the whole defect lives in.
/// Here the reader reaches teardown first by construction: closing the CLI's stdout wakes it, and
/// only then does stdin break.
#[tokio::test(flavor = "current_thread")]
async fn a_decision_in_the_writer_when_the_child_starts_teardown_is_still_reported() {
    let stdin = GatedStdin::new();
    let (cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(200),
    );

    let mut cli = cli;
    feed(&mut cli, &recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect("the answer is accepted");
    // The decision is in the writer, parked on a write that has not returned.
    tokio::task::yield_now().await;

    // The child's stdout closes: teardown starts with the answer still in flight …
    drop(cli);
    // … and stdin only fails afterwards, so the report cannot precede the teardown that must carry
    // it. Neither task has run since: this is a wake-up queued behind the reader's.
    stdin.break_pipe();

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    assert!(
        seen.iter().any(|event| matches!(
            event,
            Event::PermissionCancelled { request_id, reason, .. }
                if request_id == ASK_REQUEST_ID
                    && *reason == PermissionCancelReason::SessionEnded
        )),
        "the lost decision must be reported even when teardown got there first: {seen:?}"
    );
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
}

// ------------------------------------------------------------------------------------------------
// Fourth review round (Codex, 2026-08-15). Both findings are the same defect the previous three
// rounds chased one task further out each time, and the fix is the one that removes the handoff
// rather than narrowing it: a decision is filed as *in flight* before it is queued, and cleared only
// when the write has actually returned. Whoever drains the list reports exactly what was unconfirmed
// at that instant, so no ordering between the writer and teardown can lose or merge a report.
// ------------------------------------------------------------------------------------------------

/// A decision still in the writer when teardown gives up waiting must be reported anyway.
///
/// Finding 1. The previous round made teardown *wait* for the writer, but bounded that wait by
/// `close_grace` — and a timeout is not the writer finishing. A writer parked on a transport that
/// neither flushes nor fails (a half-open socket, a container exec channel wedged behind a full
/// buffer) leaves teardown draining an empty list, emitting `Closed`, and closing the event stream;
/// the report the writer files afterwards has nowhere to go. Reachable with no stdin failure at all,
/// which is what makes it worse than the case it replaced: the answer here is simply *slow*.
#[tokio::test(flavor = "current_thread")]
async fn a_decision_still_in_flight_when_teardown_gives_up_waiting_is_still_reported() {
    let stdin = GatedStdin::new();
    let (cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(50),
    );

    let mut cli = cli;
    feed(&mut cli, &recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect("the answer is accepted");
    // The writer has the decision and is parked on the gated write.
    tokio::task::yield_now().await;

    // The child's stdout closes. The write is *never* released, so teardown's bounded wait for the
    // writer expires and the writer is still holding the decision when `Closed` goes out.
    drop(cli);

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    let cancelled = seen
        .iter()
        .position(|event| {
            matches!(
                event,
                Event::PermissionCancelled { request_id, tool_use_id, reason }
                    if request_id == ASK_REQUEST_ID
                        && tool_use_id == ASK_TOOL_USE_ID
                        && *reason == PermissionCancelReason::SessionEnded
            )
        })
        .unwrap_or_else(|| {
            panic!("a decision the writer never confirmed must still be withdrawn: {seen:?}")
        });
    // And before `Closed`, which is the only place it is any use: the stream ends there.
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
    assert!(cancelled < seen.len() - 1, "{seen:?}");

    // Release the writer so the task can end with the test.
    stdin.break_pipe();
}

/// Two lost decisions are two withdrawals, even when the CLI reused both ids.
///
/// Finding 2. The previous round deduplicated the teardown report on `(request_id, tool_use_id)`,
/// which is not an identity for an ask — the CLI is free to reuse a `request_id` once the ask it
/// named is over, and the index's own eviction logic exists because it does reuse ids. Two separate
/// asks answered under the same pair produced two accepted answers, two lost decisions, and one
/// withdrawal: a human prompt left open with nothing to close it, which is the exact failure the
/// report exists to prevent.
#[tokio::test(flavor = "current_thread")]
async fn two_decisions_lost_under_one_reused_id_pair_are_two_withdrawals() {
    let stdin = GatedStdin::new();
    let (mut cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(50),
    );
    let ask = json!({
        "type": "control_request",
        "request_id": "r-reused",
        "request": {
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "input": {},
            "tool_use_id": "toolu_reused"
        }
    });

    // Answered, committed, and parked in the writer — so the index no longer holds it and the ids
    // are free for the CLI to use again.
    feed(&mut cli, &ask).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request("r-reused"),
            PermissionResult::allow(),
        )
        .expect("the first answer is accepted");
    tokio::task::yield_now().await;

    // A second, unrelated ask that happens to carry the same two ids. Nothing collides: the first is
    // gone from the index.
    feed(&mut cli, &ask).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request("r-reused"),
            PermissionResult::allow(),
        )
        .expect("the second answer is accepted");

    // Neither answer ever reaches the wire.
    stdin.break_pipe();

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    let withdrawals = seen
        .iter()
        .filter(|event| {
            matches!(
                event,
                Event::PermissionCancelled { request_id, tool_use_id, reason }
                    if request_id == "r-reused"
                        && tool_use_id == "toolu_reused"
                        && *reason == PermissionCancelReason::SessionEnded
            )
        })
        .count();
    assert_eq!(
        withdrawals, 2,
        "two lost decisions are two withdrawals: {seen:?}"
    );
}

/// However many answers pile up behind a wedged writer, every one of them is withdrawn.
///
/// **A fence on an accepted residue, not a fix.** `Inner::answers_in_flight` has no cap: the writer
/// clears an entry only when its write returns, so a writer parked on a transport that neither
/// drains nor fails accumulates one entry per decision for as long as the consumer keeps answering.
/// The field documents why that is accepted — each entry is co-indexed with a strictly larger
/// retention in the unbounded outbound queue, and the eviction-style cap that would "fix" it drops a
/// withdrawal, which is the one thing the list exists to guarantee.
///
/// This is what such a cap would break. Sixty-four answers go in behind a gate that never opens; if
/// a future round bounds the list by dropping entries, the count comes back short and this fails
/// here instead of leaving that many human prompts open in a daemon. Sixty-four rather than two
/// because two is under every plausible cap.
#[tokio::test(flavor = "current_thread")]
async fn every_unconfirmed_answer_is_withdrawn_however_many_are_queued() {
    const ANSWERS: usize = 64;

    let stdin = GatedStdin::new();
    let (mut cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(50),
    );

    // Distinct ids, so these are 64 separate asks rather than one ask re-answered: the index takes
    // an entry out when it is answered, and a repeat of the same id would be refused.
    for i in 0..ANSWERS {
        let ask = json!({
            "type": "control_request",
            "request_id": format!("r-{i}"),
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": {},
                "tool_use_id": format!("toolu_{i}")
            }
        });
        feed(&mut cli, &ask).await;
        assert!(matches!(
            next_event(&mut events).await,
            Event::PermissionRequest(_)
        ));
        session
            .respond_permission(
                PermissionKey::request(format!("r-{i}")),
                PermissionResult::allow(),
            )
            .unwrap_or_else(|e| panic!("answer {i} must be accepted: {e}"));
    }

    // The writer has been parked on the first of them since answer 0; none of the 64 ever reached
    // the wire.
    assert_eq!(
        stdin.written(),
        "",
        "the gate never opened, so nothing was written"
    );
    stdin.break_pipe();

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    let mut withdrawn: Vec<String> = seen
        .iter()
        .filter_map(|event| match event {
            Event::PermissionCancelled {
                request_id,
                tool_use_id,
                reason,
            } if *reason == PermissionCancelReason::SessionEnded => {
                assert_eq!(
                    tool_use_id,
                    &request_id.replace("r-", "toolu_"),
                    "each withdrawal must carry its own ask's pair"
                );
                Some(request_id.clone())
            }
            _ => None,
        })
        .collect();
    withdrawn.sort();
    withdrawn.dedup();
    assert_eq!(
        withdrawn.len(),
        ANSWERS,
        "every unconfirmed answer is one withdrawal, whatever the depth: got {} of {ANSWERS}",
        withdrawn.len()
    );
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
}

/// A decision that *did* reach the wire is not withdrawn.
///
/// The other half of the inversion, and the one that keeps it honest: filing every answer before it
/// is written only works if the writer clears it once the write has returned. Without that, a
/// perfectly delivered approval would be reported as cancelled at the end of every session — the
/// same lie as a lost one, in the opposite direction.
#[tokio::test(flavor = "current_thread")]
async fn a_delivered_answer_is_not_withdrawn_at_teardown() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect("the answer is accepted");
    // Read it off the wire: the write has returned, so the decision is delivered, not in flight.
    let frame = cli.next_frame().await;
    assert_eq!(frame["response"]["request_id"], ASK_REQUEST_ID);

    cli.die();
    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    assert!(
        !seen
            .iter()
            .any(|event| matches!(event, Event::PermissionCancelled { .. })),
        "a delivered answer must not be withdrawn: {seen:?}"
    );
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
}

/// An answer the writer is still holding when teardown begins is **written**, not withdrawn.
///
/// What the bounded wait for the writer is worth now that it is no longer what makes a lost decision
/// reportable. Recording every decision before it is queued means teardown withdraws whatever the
/// writer has not confirmed — so a teardown that does not give the writer its chance withdraws
/// prompts whose approvals were a scheduler tick from the wire, and a consumer that closes a prompt
/// per withdrawal loses an approval that in fact arrived.
///
/// Ordered without a sleep: dropping the CLI's stdout wakes the reader, opening the gate afterwards
/// wakes the writer behind it, so teardown is entered with the write still parked and the write
/// completes only while teardown is waiting on it.
#[tokio::test(flavor = "current_thread")]
async fn an_answer_the_writer_still_holds_at_teardown_is_written_rather_than_withdrawn() {
    let stdin = GatedStdin::new();
    let (cli, session_stdout) = tokio::io::duplex(1 << 16);
    let (session, mut events) = Session::over_streams(
        stdin.clone(),
        session_stdout,
        None,
        Arc::new(Mutex::new(String::new())),
        Duration::from_millis(200),
    );

    let mut cli = cli;
    feed(&mut cli, &recorded_ask()).await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::PermissionRequest(_)
    ));
    session
        .respond_permission(
            PermissionKey::request(ASK_REQUEST_ID),
            PermissionResult::allow(),
        )
        .expect("the answer is accepted");
    // Parked in the writer, mid-write.
    tokio::task::yield_now().await;

    // The child's stdout closes — the reader is woken first …
    drop(cli);
    // … and the write is only released behind it, so teardown starts with the answer unconfirmed.
    stdin.open();

    let mut seen = Vec::new();
    while let Ok(Some(event)) = tokio::time::timeout(BUDGET, events.next()).await {
        seen.push(event);
    }
    assert!(
        stdin.written().contains(ASK_REQUEST_ID),
        "the answer did reach the wire: {:?}",
        stdin.written()
    );
    assert!(
        !seen
            .iter()
            .any(|event| matches!(event, Event::PermissionCancelled { .. })),
        "an answer that reached the wire must not be withdrawn: {seen:?}"
    );
    assert!(
        matches!(seen.last(), Some(Event::Closed { .. })),
        "{seen:?}"
    );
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

/// A directory that does not exist, under the platform's temporary directory rather than at a fixed
/// absolute path: a hard-coded `/cadre-...` is a fixture that another process could create out from
/// under the test. (Raised by an independent review.)
fn missing_cwd() -> std::path::PathBuf {
    std::env::temp_dir()
        .join("cadre-no-such-directory-9f3a")
        .join("nested")
}

/// **A working directory that does not exist must not be reported as a missing executable.**
///
/// Measured over a real two-machine relay: a client on Windows named a POSIX cwd for a Linux
/// machine, and because the shell had rewritten the path into one that existed on neither, the
/// daemon answered `could not spawn the Claude Code executable at /usr/bin/claude: No such file or
/// directory` — about a file that was present and worked. `Command::spawn` reports a missing cwd as
/// an error against the *program*: `ENOENT` on POSIX, indistinguishable from a missing binary, and
/// `ERROR_DIRECTORY` (os error 267, "The directory name is invalid") on Windows. Neither names the
/// directory, and cross-machine spawning is exactly where the directory is the likely mistake.
///
/// The executable here is this test binary, which certainly exists and is certainly runnable, so the
/// assertion can only hold if the cwd is what gets blamed.
#[tokio::test]
async fn a_missing_working_directory_is_named_rather_than_the_executable() {
    let real_executable = std::env::current_exe().expect("this test binary has a path");
    let missing = missing_cwd();
    assert!(
        !missing.exists(),
        "the fixture directory must not exist: {}",
        missing.display()
    );

    let err = cadre_claude_sdk::Session::spawn(
        cadre_claude_sdk::ClaudeOptions::new(&real_executable).cwd(&missing),
    )
    .await
    .expect_err("a spawn into a directory that does not exist must fail");

    let message = err.to_string();
    assert!(
        message.contains(&missing.to_string_lossy().into_owned()),
        "the message must name the working directory: {message}"
    );
    assert!(message.contains("does not exist"), "{message}");
    assert!(
        !message.contains("executable"),
        "and must not blame the executable, which exists: {message}"
    );
}

/// The same failure with the cwd present: then the executable really is the thing at fault, and the
/// original wording is the correct one. Without this the fix could name the cwd unconditionally and
/// mislead in the other direction.
#[tokio::test]
async fn a_bad_executable_in_a_real_directory_still_blames_the_executable() {
    let here = std::env::current_dir().expect("a cwd");
    let err = cadre_claude_sdk::Session::spawn(
        cadre_claude_sdk::ClaudeOptions::new(here.join("definitely-not-an-executable-9f3a"))
            .cwd(&here),
    )
    .await
    .expect_err("a spawn of a file that is not there must fail");

    let message = err.to_string();
    assert!(
        message.contains("executable"),
        "a present cwd leaves the executable as the fault: {message}"
    );
}

/// The other half of the same distinction: a cwd that is a file must not be called absent.
#[tokio::test]
async fn a_working_directory_that_is_a_file_is_not_called_missing() {
    let real_executable = std::env::current_exe().expect("this test binary has a path");

    let err = cadre_claude_sdk::Session::spawn(
        cadre_claude_sdk::ClaudeOptions::new(&real_executable).cwd(&real_executable),
    )
    .await
    .expect_err("a spawn whose cwd is a file must fail");

    let message = err.to_string();
    assert!(message.contains("is not a directory"), "{message}");
    assert!(!message.contains("does not exist"), "{message}");
}

// ---- per-task stop (#1032) ------------------------------------------------------------------

fn task_started(id: &str, kind: &str, background: bool) -> Value {
    json!({ "type": "system", "subtype": "task_started", "task_id": id, "task_type": kind,
            "tool_use_id": format!("toolu_{id}"), "is_backgrounded": background,
            "description": "d", "session_id": "s" })
}

/// Answer the next control request with success and `body`, returning the request it answered.
async fn answer_next_control(cli: &mut ScriptedCli, body: Value) -> Value {
    let frame = cli.next_frame_ignoring_initialize().await;
    let request_id = frame["request_id"]
        .as_str()
        .expect("a control request")
        .to_string();
    cli.send(&json!({ "type": "control_response",
        "response": { "subtype": "success", "request_id": request_id, "response": body } }))
        .await;
    frame["request"].clone()
}

/// The handshake declares `perTaskStopAffordance`, without which every `interrupt` the daemon
/// sends — a queue flush, a model rebind — would kill the session's background agents.
#[tokio::test]
async fn initialize_declares_the_per_task_stop_affordance() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.initialize().await }
    });
    let frame = cli.next_frame().await;
    assert_eq!(
        frame["request"],
        json!({ "subtype": "initialize", "perTaskStopAffordance": true, "forwardSubagentText": true })
    );
    let id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({ "type": "control_response",
        "response": { "subtype": "success", "request_id": id, "response": {} } }))
        .await;
    settled(pending).await.expect("task").expect("initialize");
}

/// Progress summaries are asked for only when requested: each one is a model call (#1034).
#[tokio::test]
async fn initialize_asks_for_progress_summaries_only_when_requested() {
    let (session, _events, mut cli) = scripted();
    session.request_progress_summaries(true);
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.initialize().await }
    });
    let frame = cli.next_frame().await;
    assert_eq!(frame["request"]["agentProgressSummaries"], true);
    let id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({ "type": "control_response",
        "response": { "subtype": "success", "request_id": id, "response": {} } }))
        .await;
    settled(pending).await.expect("task").expect("initialize");
}

/// Stopping the whole session names every running agent and workflow — and leaves a background
/// shell alone, as the CLI's own fail-closed interrupt did (measured on 2.1.280).
#[tokio::test]
async fn stop_all_tasks_stops_every_agent_and_workflow_but_no_shell() {
    let (session, mut events, mut cli) = scripted();
    for frame in [
        task_started("a1", "local_agent", true),
        task_started("a2", "local_agent", false),
        task_started("w1", "local_workflow", true),
        task_started("b1", "local_bash", true),
        task_started("gone", "local_agent", true),
        json!({ "type": "system", "subtype": "task_notification", "task_id": "gone",
                "status": "completed", "output_file": "", "summary": "", "session_id": "s" }),
    ] {
        cli.send(&frame).await;
        next_event(&mut events).await;
    }
    assert_eq!(session.running_tasks().len(), 4);

    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.stop_all_tasks().await }
    });
    let mut stopped = Vec::new();
    for _ in 0..3 {
        let request = answer_next_control(&mut cli, json!({})).await;
        assert_eq!(request["subtype"], "stop_task");
        stopped.push(request["task_id"].as_str().unwrap().to_string());
    }
    let report = settled(pending).await.expect("task");
    stopped.sort();
    assert_eq!(stopped, ["a1", "a2", "w1"]);
    assert_eq!(report.stopped.len(), 3);
    assert!(report.failed.is_empty());
}

/// An agent the woken parent spawns while the first stops are in flight is stopped by the next
/// round — one snapshot would have left it running past Stop (review finding on #1032).
#[tokio::test]
async fn stop_all_tasks_sweeps_again_for_an_agent_started_meanwhile() {
    let (session, mut events, mut cli) = scripted();
    cli.send(&task_started("a1", "local_agent", true)).await;
    next_event(&mut events).await;
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.stop_all_tasks().await }
    });
    let first = cli.next_frame_ignoring_initialize().await;
    assert_eq!(first["request"]["task_id"], "a1");
    // Born before the answer to the first stop.
    cli.send(&task_started("a2", "local_agent", true)).await;
    next_event(&mut events).await;
    let id = first["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({ "type": "control_response",
        "response": { "subtype": "success", "request_id": id, "response": {} } }))
        .await;
    let second = answer_next_control(&mut cli, json!({})).await;
    assert_eq!(second, json!({ "subtype": "stop_task", "task_id": "a2" }));
    let report = settled(pending).await.expect("task");
    assert_eq!(report.stopped, ["a1", "a2"]);
}

/// A refusal is a task that already ended, which is what Stop wanted. A CLI that does not know
/// `stop_task`, or does not answer, may have left the agent running, and that is reported.
#[tokio::test]
async fn stop_all_tasks_tells_an_ended_task_from_one_that_may_still_run() {
    let (session, mut events, mut cli) = scripted_with(SessionTuning {
        close_grace: Duration::from_millis(50),
        control_timeout: Duration::from_millis(300),
    });
    for id in ["a1", "a2", "a3"] {
        cli.send(&task_started(id, "local_agent", true)).await;
        next_event(&mut events).await;
    }
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.stop_all_tasks().await }
    });
    for _ in 0..3 {
        let frame = cli.next_frame_ignoring_initialize().await;
        let id = frame["request_id"].as_str().unwrap().to_string();
        let error = match frame["request"]["task_id"].as_str().unwrap() {
            "a1" => "No task found with ID: a1".to_string(),
            "a2" => "Unsupported control request subtype: stop_task".to_string(),
            _ => continue, // a3: never answered
        };
        cli.send(&json!({ "type": "control_response",
            "response": { "subtype": "error", "request_id": id, "error": error } }))
            .await;
    }
    let report = settled(pending).await.expect("task");
    assert_eq!(report.already_ended, ["a1"]);
    let failed: Vec<&str> = report.failed.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(failed, ["a2", "a3"]);
}

/// One agent's Stop names that agent and nothing else; a refused stop (the task already ended) is
/// reported to the caller.
#[tokio::test]
async fn stop_task_names_exactly_one_task() {
    let (session, _events, mut cli) = scripted();
    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.stop_task("a1").await }
    });
    let request = answer_next_control(&mut cli, json!({})).await;
    assert_eq!(request, json!({ "subtype": "stop_task", "task_id": "a1" }));
    settled(pending).await.expect("task").expect("stop_task");

    let pending = tokio::spawn({
        let session = session.clone();
        async move { session.stop_task("nope").await }
    });
    let frame = cli.next_frame_ignoring_initialize().await;
    let id = frame["request_id"].as_str().unwrap().to_string();
    cli.send(&json!({ "type": "control_response",
        "response": { "subtype": "error", "request_id": id, "error": "No task found with ID: nope" } }))
        .await;
    assert!(settled(pending).await.expect("task").is_err());
}

/// Send-to-background targets one tool call and reads the vendor's `backgrounded` answer, absent
/// meaning `true` as the vendor SDK reads it.
#[tokio::test]
async fn background_tasks_targets_one_tool_call_and_reads_the_answer() {
    let (session, _events, mut cli) = scripted();
    for (body, expected) in [(json!({ "backgrounded": false }), false), (json!({}), true)] {
        let pending = tokio::spawn({
            let session = session.clone();
            async move { session.background_tasks(Some("toolu_x")).await }
        });
        let request = answer_next_control(&mut cli, body).await;
        assert_eq!(
            request,
            json!({ "subtype": "background_tasks", "tool_use_id": "toolu_x" })
        );
        assert_eq!(
            settled(pending).await.expect("task").expect("answer"),
            expected
        );
    }
}

/// The handshake `spawn` sends itself carries the option, and leaves it out by default (#1034).
/// A fake CLI records the first line it is sent.
#[cfg(unix)]
#[tokio::test]
async fn the_spawned_handshake_asks_for_summaries_only_when_the_option_says_so() {
    use std::os::unix::fs::PermissionsExt;
    for on in [true, false] {
        let dir = std::env::temp_dir().join(format!(
            "cadre-sdk-summaries-{on}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("first-line");
        let script = dir.join("claude");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nhead -n 1 > '{}'\ncat > /dev/null\n",
                out.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut options = cadre_claude_sdk::ClaudeOptions::new(&script).cwd(&dir);
        options.agent_progress_summaries = on;
        let (session, _events) = Session::spawn(options).await.expect("spawned");
        let mut line = String::new();
        for _ in 0..200 {
            line = std::fs::read_to_string(&out).unwrap_or_default();
            if line.ends_with('\n') {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let frame: Value = serde_json::from_str(line.trim()).expect("the handshake frame");
        assert_eq!(frame["request"]["subtype"], "initialize");
        assert_eq!(
            frame["request"].get("agentProgressSummaries").is_some(),
            on,
            "{frame}"
        );
        let _ = session.close().await;
    }
}
