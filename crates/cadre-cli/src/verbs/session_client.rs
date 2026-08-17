//! The line-oriented session driver — a port of `packages/cli/src/session-client.ts`.
//!
//! `cadre spawn` and `cadre attach` are both this function with a different `start`. It owns the
//! four things the design calls "real client-side work": the hello/spawn (or attach) handshake,
//! the event stream's rendering, the permission prompt's *two-way* interaction with the input
//! stream, and the turn lease's acquire/release pair.
//!
//! # Where the concurrency moved, and why the behaviour did not
//!
//! In the TypeScript this is one JavaScript thread: `client.onEvent(...)` runs synchronously
//! inside the transport's own dispatch, and the `for await (const line of input)` loop interleaves
//! with it only at `await` points. Nothing is shared under a lock because nothing can run at once.
//!
//! In Rust the event handler runs on the transport's read task while the input loop runs on the
//! caller's, so the state they share — the session id, the message counter, the parked permission
//! answer, the pre-spawn buffer — is behind one [`Mutex`]. One mutex rather than several, because
//! the invariants that matter span fields: "buffer a line **or** send it" reads `session_id` and
//! writes `buffered`, and two locks would let a `spawned` event land between them and lose the
//! line into a buffer nobody flushes again.
//!
//! # `awaitingPromptAnswer` and `awaitingRequestId` are one field here
//!
//! The TypeScript holds a closure *and* the id it answers. The closure only ever calls
//! `respond(requestId, …)`, and every site that clears one clears the other, so the pair carries
//! exactly one bit of information more than the id alone does — and that bit is `is_some()`.
//! Collapsing them is a simplification of the *representation*, not of the behaviour: the
//! withdrawal branch still compares ids before taking the prompt back, which is the whole point of
//! the second variable (`session-client.ts:31-39`).
//!
//! # Schema looseness this preserves
//!
//! Per `docs/superpowers/notes/2026-08-16-cli-zod-serde-parity.md`:
//!
//! - **`event.data` is `z.unknown()`** and is read with JavaScript's coercions, never as a typed
//!   struct. `String(d.requestId ?? "")` renders a number as its decimal form and an object as
//!   `[object Object]`; `d.phase === "spawned"` is strict equality, so a numeric `phase` never
//!   matches. Both go through [`crate::verbs::session_format`]'s helpers, which are the single
//!   copy of those rules.
//! - **`EventKind` stays closed.** An unknown kind fails the frame's decode and is silently
//!   dropped at the transport boundary, exactly as it is in the TypeScript.
//! - **`Turn.holder` is `.nullable()`, not `.optional()`** — required, may be `null`. The
//!   generated `Option<Viewer>` has no `#[serde(default)]`, so an *absent* holder still refuses.

use std::sync::{Arc, Mutex};

use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, PermissionDecision,
    PermissionDecisionDecision, PermissionDecisionScope, SessionAttach, SessionInput, SessionSpawn,
    SpawnArgs, TurnAcquire, TurnRelease, Vendor,
};
use cadre_transport::session_transport::SessionTransport;
use cadre_transport::ClientError;
use tokio::sync::mpsc::UnboundedReceiver;

use super::session_format::{field, format_event, or_chain, or_else, or_empty, strictly_equals};

/// `--permissions allow|deny|prompt`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionPolicy {
    Allow,
    Deny,
    Prompt,
}

/// What this run is starting: a new session, or an existing one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunSessionStart {
    /// `model` and `endpoint` are the **binding's** (design §2), not adapter passthrough.
    Spawn {
        vendor: Vendor,
        cwd: String,
        adapter_id: Option<String>,
        model: Option<String>,
        endpoint: Option<String>,
    },
    Attach {
        session_id: String,
    },
}

/// One line of output. `Arc<dyn Fn>` rather than a generic, because the same sink is captured by
/// the event handler (which must be `Send + Sync + 'static`) and called from the input loop.
pub type LineSink = Arc<dyn Fn(&str) + Send + Sync>;

pub struct RunSessionOptions {
    pub client: Arc<dyn SessionTransport>,
    pub start: RunSessionStart,
    pub permissions: PermissionPolicy,
    pub user_id: String,
    pub name: String,
    pub lock: bool,
    pub stdout: LineSink,
    pub stderr: LineSink,
    /// The user's lines. Dropping every sender is `AsyncEventQueue.close()` — the loop ends and
    /// the `finally` runs, which is what releases the turn.
    pub input: UnboundedReceiver<String>,
}

#[derive(Default)]
struct State {
    session_id: Option<String>,
    counter: u64,
    buffered: Vec<String>,
    /// The request the parked `y/N` answers. See the module docs for why this is one field.
    awaiting: Option<String>,
    turn_acquired: bool,
}

/// Everything both tasks share.
struct Session {
    client: Arc<dyn SessionTransport>,
    permissions: PermissionPolicy,
    user_id: String,
    lock: bool,
    spawning: bool,
    stdout: LineSink,
    stderr: LineSink,
    state: Mutex<State>,
}

impl Session {
    /// `if (!sessionId) return;` — falsy, which for a string means "absent **or** empty".
    ///
    /// Spelled out rather than written as `Option::is_some`, because `Option<String>` and
    /// JavaScript truthiness disagree on exactly one value and it is reachable: `SessionId` is
    /// `z.string().min(1)` on the wire, but `start.sessionId` comes from argv. `cadre attach ""`
    /// is refused earlier by the usage check, so this is belt and braces — but a port that
    /// silently sent `session.input` for an empty id would be sending a command the TypeScript
    /// never sends.
    fn ready(state: &State) -> Option<String> {
        state.session_id.clone().filter(|id| !id.is_empty())
    }

    /// `acquireTurn` — at most once, and only for a run that is playing for the lease.
    fn acquire_turn(&self, state: &mut State) {
        if !self.lock || state.turn_acquired {
            return;
        }
        let Some(session_id) = Self::ready(state) else { return };
        self.client.send(&ClientCommand::TurnAcquire(TurnAcquire {
            session_id,
            r#type: TurnAcquire::TYPE.to_string(),
        }));
        state.turn_acquired = true;
    }

    /// `sendInput` — `clientMsgId` is `${userId}-${counter++}`, per run, from zero.
    fn send_input(&self, state: &mut State, text: &str) {
        let Some(session_id) = Self::ready(state) else { return };
        let client_msg_id = format!("{}-{}", self.user_id, state.counter);
        state.counter += 1;
        self.client.send(&ClientCommand::SessionInput(SessionInput {
            client_msg_id,
            session_id,
            text: text.to_string(),
            r#type: SessionInput::TYPE.to_string(),
            user_id: self.user_id.clone(),
        }));
    }

    /// `respond` — always `scope: "once"`. A CLI answering for a session it may share must not
    /// widen a decision to every later call.
    fn respond(&self, state: &State, request_id: &str, decision: PermissionDecisionDecision) {
        let Some(session_id) = Self::ready(state) else { return };
        self.client.send(&ClientCommand::PermissionDecision(PermissionDecision {
            decision,
            request_id: request_id.to_string(),
            scope: PermissionDecisionScope::Once,
            session_id,
            r#type: PermissionDecision::TYPE.to_string(),
            user_id: self.user_id.clone(),
        }));
    }

    /// The `onEvent` body, verbatim in order.
    fn on_event(&self, event: &DaemonEvent) {
        if let DaemonEvent::Turn(turn) = event {
            // Only for a run that actually takes part in the token. A session started without
            // `--lock` never acquires it, so every acquire and idle-expiry by *other* people
            // produced a line about a lock this run is not playing for.
            if self.lock {
                match turn.holder.as_ref() {
                    Some(holder) => (self.stderr)(&format!("🔑 held by {}", holder.name)),
                    None => (self.stderr)("🔑 keyboard free"),
                }
            }
            return;
        }
        let DaemonEvent::SessionEvent(session_event) = event else { return };
        let kind = session_event.event.kind;
        let d = session_event.event.data.as_ref();

        if self.spawning
            && kind == EventKind::Status
            && strictly_equals(field(d, "phase"), "spawned")
        {
            let mut state = self.state.lock().expect("session state");
            state.session_id = Some(session_event.session_id.clone());
            self.acquire_turn(&mut state);
            // `for (const line of buffered) sendInput(line); buffered.length = 0;`
            let buffered = std::mem::take(&mut state.buffered);
            for line in &buffered {
                self.send_input(&mut state, line);
            }
            return;
        }
        if kind == EventKind::PermissionRequest {
            let request_id = or_empty(field(d, "requestId"));
            match self.permissions {
                PermissionPolicy::Allow => {
                    let state = self.state.lock().expect("session state");
                    self.respond(&state, &request_id, PermissionDecisionDecision::Allow);
                }
                PermissionPolicy::Deny => {
                    let state = self.state.lock().expect("session state");
                    self.respond(&state, &request_id, PermissionDecisionDecision::Deny);
                }
                PermissionPolicy::Prompt => {
                    // Parked **before** the prompt is printed, and the order is the whole point.
                    //
                    // Node cannot get this wrong: its event callback runs to completion before the
                    // input loop resumes, so "print" and "record" are one step whatever their
                    // order. Here the reader is a concurrent task, and printing first opens a
                    // window in which the user can already see `approve? [y/N]`, type `y`, and have
                    // the input loop find nothing awaiting an answer -- sending it to the agent as
                    // ordinary input while the permission stays parked forever.
                    self.state.lock().expect("session state").awaiting = Some(request_id);
                    (self.stderr)(&format!("{} — approve? [y/N]", format_event(session_event)));
                }
            }
            return;
        }
        if kind == EventKind::PermissionWithdrawn {
            let request_id = or_empty(field(d, "requestId"));
            // Cleared before it is announced, for the reason the prompt above is recorded before it
            // is printed: between the two, a concurrently typed `y` would be answered against a
            // request the daemon has already withdrawn.
            {
                let mut state = self.state.lock().expect("session state");
                if state.awaiting.as_deref() == Some(request_id.as_str()) {
                    state.awaiting = None;
                }
            }
            // Said out loud, because the alternative is a prompt that silently stops meaning
            // anything: a user who has been staring at `? Bash — approve? [y/N]` for ten minutes
            // needs to be told the question was taken away, not left to discover it by answering.
            (self.stderr)(&format!(
                "↩ {request_id} withdrawn: {}",
                or_else(field(d, "reason"), "it can no longer be answered")
            ));
            return;
        }
        if kind == EventKind::ApprovalResolved {
            // Somebody else's decision is news; this run's own is not.
            if strictly_equals(field(d, "userId"), &self.user_id) {
                return;
            }
            let verb =
                if strictly_equals(field(d, "decision"), "allow") { "approved" } else { "denied" };
            (self.stdout)(&format!(
                "{} {verb} {}",
                or_chain(field(d, "name"), field(d, "userId"), "?"),
                or_empty(field(d, "requestId"))
            ));
            return;
        }
        if kind == EventKind::Error {
            (self.stderr)(&format_event(session_event));
        } else {
            (self.stdout)(&format_event(session_event));
        }
    }
}

/// Drive one session until its input ends.
///
/// # Errors
///
/// Only [`SessionTransport::connect`] can fail. The TypeScript's `runSession` rejects with
/// whatever `connect()` threw and `cli.ts` prints it as `error: <message>`; the cleanup in the
/// `finally` runs either way, which is what the "unsubscribes even when connect() rejects" test
/// pins.
pub async fn run_session(options: RunSessionOptions) -> Result<(), ClientError> {
    let RunSessionOptions {
        client,
        start,
        permissions,
        user_id,
        name,
        lock,
        stdout,
        stderr,
        mut input,
    } = options;

    let session = Arc::new(Session {
        client: Arc::clone(&client),
        permissions,
        user_id: user_id.clone(),
        lock,
        spawning: matches!(start, RunSessionStart::Spawn { .. }),
        stdout,
        stderr,
        state: Mutex::new(State {
            session_id: match &start {
                RunSessionStart::Attach { session_id } => Some(session_id.clone()),
                RunSessionStart::Spawn { .. } => None,
            },
            ..State::default()
        }),
    });

    let handler = Arc::clone(&session);
    let subscription =
        client.on_event(Arc::new(move |event: &DaemonEvent| handler.on_event(event)));

    let outcome = drive(&session, &client, &start, &user_id, &name, &mut input).await;

    // The `finally`, in its order: release the lease, unsubscribe, close.
    {
        let state = session.state.lock().expect("session state");
        if state.turn_acquired {
            if let Some(session_id) = Session::ready(&state) {
                client.send(&ClientCommand::TurnRelease(TurnRelease {
                    session_id,
                    r#type: TurnRelease::TYPE.to_string(),
                }));
            }
        }
    }
    drop(subscription);
    client.close().await;
    outcome
}

/// The `try` block: handshake, then the input loop.
async fn drive(
    session: &Arc<Session>,
    client: &Arc<dyn SessionTransport>,
    start: &RunSessionStart,
    user_id: &str,
    name: &str,
    input: &mut UnboundedReceiver<String>,
) -> Result<(), ClientError> {
    client.connect().await?;
    client.send(&ClientCommand::ClientHello(ClientHello {
        name: name.to_string(),
        protocol_version: None,
        token: None,
        r#type: ClientHello::TYPE.to_string(),
        user_id: user_id.to_string(),
    }));
    match start {
        RunSessionStart::Spawn { vendor, cwd, adapter_id, model, endpoint } => {
            // The conditional spreads of `session-client.ts:135-139`. `skip_serializing_if` on
            // every optional field is what makes an absent one *absent* rather than an explicit
            // `null`, which is a different message on the wire.
            client.send(&ClientCommand::SessionSpawn(SessionSpawn {
                args: SpawnArgs {
                    adapter_id: adapter_id.clone(),
                    cols: None,
                    endpoint: endpoint.clone(),
                    env: None,
                    mcp_servers: None,
                    mode: None,
                    model: model.clone(),
                    rows: None,
                    extra: std::collections::BTreeMap::new(),
                },
                conversation_id: None,
                cwd: Some(cwd.clone()),
                machine_id: "cli".to_string(),
                request_id: None,
                target: None,
                r#type: SessionSpawn::TYPE.to_string(),
                vendor: *vendor,
            }));
        }
        RunSessionStart::Attach { session_id } => {
            client.send(&ClientCommand::SessionAttach(SessionAttach {
                from_seq: 0,
                session_id: session_id.clone(),
                r#type: SessionAttach::TYPE.to_string(),
            }));
            let mut state = session.state.lock().expect("session state");
            session.acquire_turn(&mut state);
        }
    }

    while let Some(line) = input.recv().await {
        // The lock is taken once per line and released before the next `await`, which is the
        // closest Rust gets to the TypeScript's "nothing else runs until I yield".
        let mut state = session.state.lock().expect("session state");
        if let Some(request_id) = state.awaiting.take() {
            // `/^y(es)?$/i.test(line.trim())` — anchored, case-insensitive, and `yes` or `y` only.
            // `.trim()` is JavaScript's, which strips whitespace at both ends.
            let decision = if is_yes(&line) {
                PermissionDecisionDecision::Allow
            } else {
                PermissionDecisionDecision::Deny
            };
            session.respond(&state, &request_id, decision);
            continue;
        }
        if Session::ready(&state).is_none() {
            state.buffered.push(line);
            continue;
        }
        session.send_input(&mut state, &line);
    }
    Ok(())
}

/// `/^y(es)?$/i.test(line.trim())`.
///
/// Written out rather than pulled in as a regex: three literals, and the crate does not otherwise
/// link a regex engine. `str::trim` and JavaScript's `String.prototype.trim` both strip Unicode
/// whitespace, and `eq_ignore_ascii_case` is the right case fold because the pattern is ASCII —
/// `/i` in JavaScript would also match the Kelvin sign against `k`, which no arm here contains.
fn is_yes(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.eq_ignore_ascii_case("y") || trimmed.eq_ignore_ascii_case("yes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{SessionEvent, SessionEventEvent, Turn, Viewer};
    use cadre_transport::host::{EventHandler, Subscription};
    use cadre_transport::session_transport::BoxFuture;
    use serde_json::{json, Value};
    use tokio::sync::mpsc;

    /// `session-client.test.ts`'s `fakeClient`: a record of what was sent, and one handler slot.
    #[derive(Default)]
    struct FakeTransport {
        sent: Mutex<Vec<Value>>,
        /// Keyed, so [`Subscription`] can undo exactly one registration. `Subscription::noop()`
        /// would have been shorter and would have made "unsubscribes even when connect() rejects"
        /// pass without unsubscribing anything — the fake has to be able to fail the assertion.
        handlers: Arc<Mutex<Vec<(u64, EventHandler)>>>,
        next_handler: Mutex<u64>,
        connect_error: Option<String>,
        closed: Mutex<bool>,
    }

    impl FakeTransport {
        fn sent(&self) -> Vec<Value> {
            self.sent.lock().expect("sent").clone()
        }

        fn find(&self, r#type: &str) -> Option<Value> {
            self.sent().into_iter().find(|c| c["type"] == json!(r#type))
        }

        fn emit(&self, event: &DaemonEvent) {
            let handlers = self.handlers.lock().expect("handlers").clone();
            for (_, handler) in handlers {
                handler(event);
            }
        }
    }

    impl SessionTransport for FakeTransport {
        fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
            Box::pin(async move {
                match self.connect_error.as_ref() {
                    Some(detail) => Err(ClientError::Refused {
                        url: "ws://fake".to_string(),
                        detail: detail.clone(),
                    }),
                    None => Ok(()),
                }
            })
        }

        fn send(&self, command: &ClientCommand) {
            // Compared as JSON rather than as a Rust value on purpose: the TypeScript tests assert
            // *object equality* against a literal, so an extra key — a `requestId` this port sent
            // and the original did not — has to be able to fail the assertion.
            self.sent
                .lock()
                .expect("sent")
                .push(serde_json::to_value(command).expect("a command serializes"));
        }

        fn on_event(&self, handler: EventHandler) -> Subscription {
            let mut next = self.next_handler.lock().expect("next handler");
            let id = *next;
            *next += 1;
            self.handlers.lock().expect("handlers").push((id, handler));
            let handlers = Arc::clone(&self.handlers);
            Subscription::new(move || {
                handlers.lock().expect("handlers").retain(|(found, _)| *found != id);
            })
        }

        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                *self.closed.lock().expect("closed") = true;
            })
        }
    }

    fn spawned(session_id: &str) -> DaemonEvent {
        session_event(session_id, EventKind::Status, json!({ "phase": "spawned" }))
    }

    fn session_event(session_id: &str, kind: EventKind, data: Value) -> DaemonEvent {
        DaemonEvent::SessionEvent(SessionEvent {
            event: SessionEventEvent { data: Some(data), kind },
            request_id: None,
            seq: 0,
            session_id: session_id.to_string(),
            ts: "T".to_string(),
            r#type: SessionEvent::TYPE.to_string(),
        })
    }

    fn turn(holder: Option<(&str, &str)>) -> DaemonEvent {
        DaemonEvent::Turn(Turn {
            expires_at: holder.map(|_| "2026-01-01T00:00:00.000Z".to_string()),
            holder: holder
                .map(|(user_id, name)| Viewer { name: name.into(), user_id: user_id.into() }),
            session_id: "s-1".to_string(),
            taken_from: None,
            r#type: Turn::TYPE.to_string(),
        })
    }

    struct Harness {
        /// `Option`, because closing it is `input.close()` and the run's `finally` only runs once
        /// the sender is gone. Held rather than dropped at the call site so the harness stays
        /// borrowable afterwards for its recorded output.
        input: Option<mpsc::UnboundedSender<String>>,
        out: Arc<Mutex<Vec<String>>>,
        errs: Arc<Mutex<Vec<String>>>,
        run: tokio::task::JoinHandle<Result<(), ClientError>>,
    }

    impl Harness {
        fn out(&self) -> Vec<String> {
            self.out.lock().expect("out").clone()
        }

        fn errs(&self) -> Vec<String> {
            self.errs.lock().expect("errs").clone()
        }

        fn line(&self, text: &str) {
            self.input.as_ref().expect("input").send(text.to_string()).expect("send");
        }

        /// `input.close(); await done;`
        async fn end(&mut self) {
            self.input = None;
            (&mut self.run).await.expect("join").expect("run");
        }

        /// The same, for the one case where the run is expected to reject.
        async fn end_with_error(&mut self) -> ClientError {
            self.input = None;
            (&mut self.run).await.expect("join").expect_err("the run must reject")
        }
    }

    fn start(
        client: Arc<FakeTransport>,
        begin: RunSessionStart,
        permissions: PermissionPolicy,
        lock: bool,
    ) -> Harness {
        let (tx, rx) = mpsc::unbounded_channel();
        let out = Arc::new(Mutex::new(Vec::new()));
        let errs = Arc::new(Mutex::new(Vec::new()));
        let out_sink = Arc::clone(&out);
        let err_sink = Arc::clone(&errs);
        let transport = Arc::clone(&client);
        let run = tokio::spawn(async move {
            run_session(RunSessionOptions {
                client: transport,
                start: begin,
                permissions,
                user_id: "u".to_string(),
                name: "cli".to_string(),
                lock,
                stdout: Arc::new(move |line: &str| {
                    out_sink.lock().expect("out").push(line.to_string());
                }),
                stderr: Arc::new(move |line: &str| {
                    err_sink.lock().expect("errs").push(line.to_string());
                }),
                input: rx,
            })
            .await
        });
        Harness { input: Some(tx), out, errs, run }
    }

    fn spawn_start() -> RunSessionStart {
        RunSessionStart::Spawn {
            vendor: Vendor::Claude,
            cwd: ".".to_string(),
            adapter_id: None,
            model: None,
            endpoint: None,
        }
    }

    /// `await flush()` — the TypeScript's `setTimeout(r, 10)`. Yielding is not enough: the run
    /// task has to reach its next await point, and on a multi-threaded runtime that is a real
    /// wait rather than a scheduling artefact.
    async fn flush() {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    /// `session-client.test.ts`: "sends spawn, captures sessionId, renders text, routes input".
    #[tokio::test]
    async fn sends_spawn_captures_the_session_id_renders_text_and_routes_input() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Spawn {
                vendor: Vendor::Claude,
                cwd: ".".to_string(),
                adapter_id: Some("fake".to_string()),
                model: None,
                endpoint: None,
            },
            PermissionPolicy::Allow,
            false,
        );
        flush().await;
        // The TypeScript asserts *equality*, so the absent keys are part of the assertion: no
        // `requestId`, no `conversationId`, no `target`, and `args` carries only `adapterId`.
        assert_eq!(
            client.sent()[1],
            json!({
                "type": "session.spawn", "machineId": "cli", "vendor": "claude", "cwd": ".",
                "args": { "adapterId": "fake" },
            })
        );

        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::AssistantText,
            json!({ "text": "hi" }),
        ));
        flush().await;
        assert!(harness.out().contains(&"hi".to_string()));

        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-1", "userId": "u",
                "text": "hello", "clientMsgId": "u-0",
            }))
        );

        harness.end().await;
    }

    /// `session-client.test.ts`: "carries the binding's model and endpoint into session.spawn args".
    #[tokio::test]
    async fn carries_the_bindings_model_and_endpoint_into_the_spawn_args() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Spawn {
                vendor: Vendor::Claude,
                cwd: ".".to_string(),
                adapter_id: None,
                model: Some("opus".to_string()),
                endpoint: Some("https://p.test".to_string()),
            },
            PermissionPolicy::Allow,
            false,
        );
        harness.end().await;
        let spawn = client.find("session.spawn").expect("a spawn");
        assert_eq!(spawn["args"], json!({ "model": "opus", "endpoint": "https://p.test" }));
    }

    /// `session-client.test.ts`: "buffers input that arrives before the spawned status".
    #[tokio::test]
    async fn input_that_arrives_before_the_spawned_status_is_buffered_and_then_flushed() {
        let client = Arc::new(FakeTransport::default());
        let mut harness =
            start(Arc::clone(&client), spawn_start(), PermissionPolicy::Allow, false);
        flush().await;
        harness.line("early");
        flush().await;
        assert_eq!(client.find("session.input"), None, "buffered, not sent");

        client.emit(&spawned("s-9"));
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-9", "userId": "u",
                "text": "early", "clientMsgId": "u-0",
            }))
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "attaches to a known session, routes input immediately, and
    /// answers permission prompts".
    #[tokio::test]
    async fn attaches_to_a_known_session_routes_input_at_once_and_answers_a_prompt() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach { session_id: "s-existing".to_string() },
            PermissionPolicy::Prompt,
            false,
        );
        flush().await;
        assert_eq!(
            client.sent()[0],
            json!({ "type": "client.hello", "userId": "u", "name": "cli" })
        );
        assert_eq!(
            client.sent()[1],
            json!({ "type": "session.attach", "sessionId": "s-existing", "fromSeq": 0 })
        );
        assert_eq!(client.find("session.spawn"), None);

        harness.line("hello");
        flush().await;
        assert_eq!(
            client.find("session.input"),
            Some(json!({
                "type": "session.input", "sessionId": "s-existing", "userId": "u",
                "text": "hello", "clientMsgId": "u-0",
            }))
        );

        client.emit(&session_event(
            "s-existing",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-attach", "tool": "Bash" }),
        ));
        flush().await;
        assert!(harness.errs().iter().any(|line| line.contains("approve?")));
        harness.line("yes");
        flush().await;
        assert_eq!(
            client.find("permission.decision"),
            Some(json!({
                "type": "permission.decision", "sessionId": "s-existing", "requestId": "r-attach",
                "userId": "u", "decision": "allow", "scope": "once",
            }))
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "auto-allows and auto-denies permission requests per policy".
    #[tokio::test]
    async fn a_policy_of_allow_or_deny_answers_every_request_without_asking() {
        for (policy, wire) in
            [(PermissionPolicy::Allow, "allow"), (PermissionPolicy::Deny, "deny")]
        {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(Arc::clone(&client), spawn_start(), policy, false);
            flush().await;
            client.emit(&spawned("s-1"));
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            ));
            flush().await;
            assert_eq!(
                client.find("permission.decision"),
                Some(json!({
                    "type": "permission.decision", "sessionId": "s-1", "requestId": "r-1",
                    "userId": "u", "decision": wire, "scope": "once",
                }))
            );
            harness.end().await;
        }
    }

    /// `session-client.test.ts`: "prompt policy consumes the next input line as the answer" and
    /// "prompt policy sends deny when the answer is 'n'".
    #[tokio::test]
    async fn the_prompt_policy_consumes_the_next_line_and_never_sends_it_as_input() {
        for (answer, wire) in [("y", "allow"), ("n", "deny")] {
            let client = Arc::new(FakeTransport::default());
            let mut harness =
                start(Arc::clone(&client), spawn_start(), PermissionPolicy::Prompt, false);
            flush().await;
            client.emit(&spawned("s-1"));
            client.emit(&session_event(
                "s-1",
                EventKind::PermissionRequest,
                json!({ "requestId": "r-1", "tool": "Bash" }),
            ));
            flush().await;
            assert!(harness.errs().iter().any(|line| line.contains("approve?")));
            harness.line(answer);
            flush().await;
            assert_eq!(
                client.find("permission.decision"),
                Some(json!({
                    "type": "permission.decision", "sessionId": "s-1", "requestId": "r-1",
                    "userId": "u", "decision": wire, "scope": "once",
                }))
            );
            // The answer was consumed as the answer, not sent as session input.
            assert_eq!(client.find("session.input"), None);
            harness.end().await;
        }
    }

    /// `session-client.test.ts`: "takes the y/N prompt back when the request is withdrawn".
    ///
    /// Without this, the next line the user typed — a message, most likely, since they have given
    /// up waiting — is eaten as a decision for an id that is no longer pending, refused by the
    /// daemon, and gone with nothing on screen to say where.
    #[tokio::test]
    async fn a_withdrawn_request_takes_the_prompt_back_and_says_so() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Prompt, false);
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-1", "tool": "Bash" }),
        ));
        flush().await;
        assert!(harness.errs().iter().any(|line| line.contains("approve?")));

        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({
                "requestId": "r-1", "cause": "expired",
                "reason": "nobody answered within 600s, so Bash was refused",
            }),
        ));
        flush().await;
        assert!(harness.errs().iter().any(|line| line.contains("withdrawn")
            && line.contains("nobody answered within 600s")));

        harness.line("y");
        flush().await;
        assert_eq!(client.find("permission.decision"), None);
        assert_eq!(
            client.find("session.input").map(|c| c["text"].clone()),
            Some(json!("y")),
            "the next line is the user's message again"
        );
        harness.end().await;
    }

    /// A withdrawal for a **different** request must leave the parked answer armed. The
    /// TypeScript compares ids before clearing (`session-client.ts:107`); collapsing the two
    /// variables into one field must not lose that comparison.
    #[tokio::test]
    async fn a_withdrawal_for_another_request_leaves_this_prompt_armed() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Prompt, false);
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": "r-mine", "tool": "Bash" }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionWithdrawn,
            json!({ "requestId": "r-someone-else", "reason": "expired" }),
        ));
        flush().await;
        harness.line("y");
        flush().await;
        assert_eq!(
            client.find("permission.decision").map(|c| c["requestId"].clone()),
            Some(json!("r-mine")),
            "the parked answer still belongs to r-mine"
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "unsubscribes even when connect() rejects".
    #[tokio::test]
    async fn a_refused_connect_still_unsubscribes_so_a_late_event_reaches_nothing() {
        let client = Arc::new(FakeTransport {
            connect_error: Some("refused".to_string()),
            ..FakeTransport::default()
        });
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Allow, false);
        let err = harness.end_with_error().await;
        assert!(format!("{err}").contains("refused"), "{err}");

        client.emit(&session_event(
            "s-1",
            EventKind::AssistantText,
            json!({ "text": "leaked" }),
        ));
        assert!(harness.out().is_empty(), "the handler must have been dropped");
        assert!(*client.closed.lock().expect("closed"), "and the transport closed");
    }

    /// `session-client.test.ts`: "sends client.hello with the provided name before spawning".
    #[tokio::test]
    async fn the_hello_carries_the_display_name_and_precedes_the_spawn() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Deny, false);
        harness.end().await;
        assert_eq!(
            client.sent()[0],
            json!({ "type": "client.hello", "userId": "u", "name": "cli" })
        );
        assert_eq!(client.sent()[1]["type"], json!("session.spawn"));
    }

    /// `session-client.test.ts`: "acquires the turn on spawn and releases on exit when lock is
    /// set", and "sends no turn commands without lock".
    #[tokio::test]
    async fn the_lease_is_taken_on_spawn_and_handed_back_on_the_way_out_only_with_lock() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Deny, true);
        flush().await;
        client.emit(&spawned("s-1"));
        flush().await;
        harness.end().await;
        assert_eq!(
            client.find("turn.acquire"),
            Some(json!({ "type": "turn.acquire", "sessionId": "s-1" }))
        );
        assert_eq!(
            client.find("turn.release"),
            Some(json!({ "type": "turn.release", "sessionId": "s-1" }))
        );

        let quiet = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&quiet), spawn_start(), PermissionPolicy::Deny, false);
        flush().await;
        quiet.emit(&spawned("s-1"));
        flush().await;
        harness.end().await;
        assert_eq!(quiet.find("turn.acquire"), None);
        assert_eq!(quiet.find("turn.release"), None);
    }

    /// An `attach` acquires the lease immediately rather than waiting for a `spawned` that will
    /// never arrive — `session-client.ts:142-143`, the branch the TypeScript suite never reaches.
    #[tokio::test]
    async fn an_attach_with_lock_takes_the_lease_without_waiting_for_a_spawn() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(
            Arc::clone(&client),
            RunSessionStart::Attach { session_id: "s-existing".to_string() },
            PermissionPolicy::Deny,
            true,
        );
        flush().await;
        assert_eq!(
            client.find("turn.acquire"),
            Some(json!({ "type": "turn.acquire", "sessionId": "s-existing" }))
        );
        harness.end().await;
    }

    /// `session-client.test.ts`: "prints who decided on an approval_resolved event", and "says
    /// nothing about its own decision".
    #[tokio::test]
    async fn somebody_elses_decision_is_news_and_this_runs_own_is_not() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Deny, false);
        flush().await;
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({
                "requestId": "r-1", "userId": "u-2", "name": "Bob",
                "decision": "allow", "scope": "once",
            }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({
                "requestId": "r-2", "userId": "u", "name": "Us",
                "decision": "allow", "scope": "once",
            }),
        ));
        flush().await;
        harness.end().await;
        assert_eq!(harness.out(), vec!["Bob approved r-1".to_string()]);
    }

    /// The `denied` half of the same line, and the `String(d.name ?? d.userId ?? "?")` chain —
    /// neither of which the TypeScript suite exercises.
    #[tokio::test]
    async fn a_denial_names_the_decider_falling_back_through_user_id_to_a_question_mark() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Deny, false);
        flush().await;
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({ "requestId": "r-1", "userId": "u-2", "decision": "deny" }),
        ));
        client.emit(&session_event(
            "s-1",
            EventKind::ApprovalResolved,
            json!({ "requestId": "r-2", "decision": "allow" }),
        ));
        flush().await;
        harness.end().await;
        assert_eq!(
            harness.out(),
            vec!["u-2 denied r-1".to_string(), "? approved r-2".to_string()]
        );
    }

    /// `session-client.test.ts`: "reports turn changes when locking" / "stays quiet about a lock
    /// it is not playing for".
    #[tokio::test]
    async fn turn_changes_are_reported_only_for_a_run_that_is_playing_for_the_lease() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Allow, true);
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&turn(Some(("u-2", "Bob"))));
        client.emit(&turn(None));
        flush().await;
        harness.end().await;
        assert_eq!(
            harness.errs(),
            vec!["🔑 held by Bob".to_string(), "🔑 keyboard free".to_string()]
        );

        let quiet = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&quiet), spawn_start(), PermissionPolicy::Allow, false);
        flush().await;
        quiet.emit(&spawned("s-1"));
        quiet.emit(&turn(Some(("u-2", "Bob"))));
        quiet.emit(&turn(None));
        flush().await;
        harness.end().await;
        assert!(harness.errs().iter().all(|line| !line.contains('🔑')));
    }

    /// The looseness the parity inventory names: `d.phase` is read off a `z.unknown()` payload
    /// with **strict** equality, so a numeric `phase` is not `"spawned"` and the run keeps
    /// waiting. A port that stringified first would adopt a session on `phase: 0`.
    #[tokio::test]
    async fn a_phase_that_is_not_the_string_spawned_does_not_start_the_session() {
        for odd in [json!(0), json!(true), json!(["spawned"]), json!({ "phase": "spawned" })] {
            let client = Arc::new(FakeTransport::default());
            let mut harness =
                start(Arc::clone(&client), spawn_start(), PermissionPolicy::Allow, false);
            flush().await;
            client.emit(&session_event("s-1", EventKind::Status, json!({ "phase": odd })));
            harness.line("hello");
            flush().await;
            assert_eq!(client.find("session.input"), None, "phase={odd}");
            harness.end().await;
        }
    }

    /// `String(d.requestId ?? "")` on a request id that is not a string — the coercion a typed
    /// struct would have refused to perform.
    #[tokio::test]
    async fn a_request_id_of_the_wrong_type_is_stringified_rather_than_dropping_the_event() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), spawn_start(), PermissionPolicy::Allow, false);
        flush().await;
        client.emit(&spawned("s-1"));
        client.emit(&session_event(
            "s-1",
            EventKind::PermissionRequest,
            json!({ "requestId": 42, "tool": "Bash" }),
        ));
        flush().await;
        assert_eq!(
            client.find("permission.decision").map(|c| c["requestId"].clone()),
            Some(json!("42"))
        );
        harness.end().await;
    }

    #[test]
    fn the_yes_pattern_is_anchored_and_case_insensitive() {
        for yes in ["y", "Y", "yes", "YES", "  yes  ", "\tY\n"] {
            assert!(is_yes(yes), "{yes:?}");
        }
        for no in ["n", "", "yep", "y please", "why", "ye"] {
            assert!(!is_yes(no), "{no:?}");
        }
    }
}
