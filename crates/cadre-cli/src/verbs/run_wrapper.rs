//! `cadre run claude` — the wrapper launch of design §3.4. A port of `packages/cli/src/run.ts`.
//!
//! Take-over exists for exactly one reason: the human launched the CLI outside CADRE. A process's
//! stdin cannot be written by a process that does not control its terminal, so a session CADRE did
//! not spawn is physically read-only, and even if injection worked the turn lease could not
//! arbitrate a writer it does not mediate. The wrapper removes the premise instead of fighting the
//! consequence: `cadred` spawns the real CLI under a PTY it owns (§3.1) and this command attaches
//! the human's own terminal to it. The session is **born writable and shared**; every writer —
//! local keystroke or remote GUI — goes through `cadred`, so the lease works and there is no
//! takeover, no second native id, and no lossy transition.
//!
//! Not a local spawn: `cadre run` starts no process itself. Not a resize channel: §7.3 fixes the
//! terminal size when the binding is created, so a later local resize letterboxes rather than
//! reflowing every other viewer's screen.
//!
//! # What Rust changes, and what it does not
//!
//! **`attempt()` is gone, and its reason with it.** The TypeScript wraps every cleanup step in a
//! `try/catch` because the commonest way to reach the `finally` is the connection having already
//! died, and an unguarded `send` on a closed transport *throws* — which would replace a chosen
//! outcome with a rejection and skip the unsubscribes behind it. Here
//! [`SessionTransport::send`] is infallible **by signature**, `close()` returns `()`, and
//! [`TerminalSink::set_raw`] returns `()`. The hazard the guards existed for cannot arise, so
//! reproducing them would be reproducing a workaround rather than a behaviour. The one residual
//! Rust equivalent is a *panic* in a caller-supplied sink, which is not caught here for the same
//! reason nothing else in this crate catches one: a panicking sink is a bug in the host, and
//! swallowing it would hide it.
//!
//! **The pump is cancelled rather than asked to stop.** The TypeScript runs `void pump()` beside
//! `await finished` and the pump re-checks `outcome` after every read. Here the two are a
//! `tokio::select!`, so a settled outcome drops the pump future at its suspension point. The
//! re-check survives anyway, because a chunk that arrives *between* the outcome settling and the
//! cancellation must not be forwarded.
//!
//! **The byte source is closed explicitly.** `keys.return?.()` is [`TerminalBytes::close`], called
//! in the same place and for the same measured reason: a suspended read that outlives the wrapper
//! keeps the iterator alive and swallows the first keystroke of the next attachment.
//!
//! # Schema looseness this preserves
//!
//! - **`dataB64` is decoded leniently.** `PtySnapshot`/`PtyOutput` carry `z.string()` with **no**
//!   base64 regex on the receive side (unlike `PtyInput`), so an invalid payload parses and
//!   `Buffer.from(x, "base64")` silently discards the bad bytes. A strict decoder that errored
//!   would blank a terminal the TypeScript painted. See [`decode_forgiving_base64`].
//! - **`event.data` is `z.unknown()`.** `d.phase === "spawned"` and `d.phase === "exited"` are
//!   strict equality against a JSON value, and `typeof d.exitCode === "number" ? d.exitCode : 0`
//!   means a *string* exit code becomes 0.
//! - **`requestId` has three states**, not two: absent, mine, and someone else's. Each takes a
//!   different branch, so it is `Option<String>` with no default.
//! - **`SpawnArgs` is `.passthrough()`** — `cliArgs` is not a declared key and survives only
//!   because of it. It goes through the generated struct's `#[serde(flatten)] extra` map.

use std::sync::{Arc, Mutex};

use base64::Engine as _;
use cadre_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, EventKind, PtyAttach, PtyDetach, PtyInput,
    SessionLifecycleChange, SessionMode, SessionSpawn, SessionState, SpawnArgs, TurnAcquire,
    TurnRelease, Vendor,
};
use cadre_transport::host::BinaryFrameMessage;
use cadre_transport::session_transport::{
    can_receive_binary_frames, BoxFuture, SessionTransport, TransportCloseInfo,
};
use serde_json::Value;

use super::session_client::LineSink;
use super::session_format::{field, or_else, strictly_equals};

/// `BinaryFrameHeader.type` for a chunk of terminal output.
///
/// `run.ts:316` imports `PTY_OUTPUT_BINARY_TYPE` from `@cadre/protocol`; the Rust constant lives
/// in `cadre-daemon` (`pty/mod.rs:37`), which this crate reaches only transitively through
/// `cadred` and which is the *server* half of the same operation. Re-declaring it here is a second
/// copy of a wire string, so it is written as an assertion against that one rather than as a fresh
/// literal — see the test at the bottom of this module, which fails if the two ever disagree.
const PTY_OUTPUT_BINARY_TYPE: &str = "pty.output";

/// Exit code when the daemon goes away under a live wrapper.
///
/// 75 is `EX_TEMPFAIL` — "the user is invited to retry later" — which is the accurate advice: the
/// lifetime rule means the wrapped CLI went with it, so the work is not lost, it is unbound, and
/// re-running the command resumes it.
pub const EXIT_DAEMON_GONE: u8 = 75;

/// `0x1d`, Ctrl-`]`: leave the terminal, leave the session running.
///
/// The telnet/docker detach byte, chosen because it is the one convention users already have for
/// exactly this operation, and because it is not otherwise produced by any TUI keybinding. It is
/// consumed here and never forwarded — a byte the agent must not see.
const DETACH_BYTE: u8 = 0x1d;

/// Largest raw payload per `pty.input`, in bytes.
///
/// `PtyInput.dataB64` is capped at 64 KiB of base64 by the protocol, so a paste larger than
/// ~48 KiB has to be split or it is rejected at the boundary — silently, from the user's point of
/// view, since the refusal arrives as a session error while the keystrokes simply never appear.
const MAX_INPUT_BYTES: usize = 32 * 1024;

/// Paint bytes on the local screen, and enter or leave raw mode.
///
/// A trait rather than `std::io::stdout()` directly because a test must be able to drive both
/// ends, and because the wrapper's job is precisely to be indifferent to which terminal is on the
/// other side: the same bytes reach an `xterm.js` in the desktop app.
pub trait TerminalSink: Send + Sync {
    /// Paint bytes on the local screen, verbatim — snapshot and deltas alike.
    fn write(&self, data: &[u8]);

    /// Enter or leave raw mode, for a terminal that has one.
    ///
    /// Required for a TUI, not cosmetic: without it the local line discipline eats every keystroke
    /// until Enter, echoes it locally *and* remotely, and turns Ctrl-C into a signal for this
    /// process instead of a byte for the agent.
    ///
    /// Defaulted, which is the TypeScript's `setRaw?`.
    fn set_raw(&self, raw: bool) {
        let _ = raw;
    }
}

/// Raw local keystrokes. Returning `None` means the local terminal is gone.
pub trait TerminalBytes: Send {
    /// The next chunk. **Must be cancel-safe**: the wrapper drops this future when the outcome
    /// settles, and a chunk consumed by a dropped read is a keystroke the agent never sees.
    fn next(&mut self) -> BoxFuture<'_, Option<Vec<u8>>>;

    /// `keys.return?.()` — release the source. Called exactly once, on the way out.
    fn close(&mut self) {}
}

/// The local terminal, as the wrapper needs it — a byte sink, a byte source, and a size.
pub struct WrapperTerminal {
    /// Reported once, at spawn. The binding is created at this size and keeps it (§7.3).
    pub cols: i64,
    pub rows: i64,
    pub sink: Arc<dyn TerminalSink>,
    pub bytes: Box<dyn TerminalBytes>,
}

/// Why the wrapper stopped, which is not the same question as what to exit with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WrapperOutcome {
    /// The wrapped CLI ended (a human typing `/exit`, or a crash). Carries its code.
    Exited { session_id: String, exit_code: i64 },
    /// The local terminal let go; the session is still live under the daemon and can be re-entered
    /// with `cadre attach`. This is the shared-session case, so it is a success.
    Detached { session_id: String },
    /// The connection died under us. See [`EXIT_DAEMON_GONE`].
    DaemonGone { session_id: Option<String> },
    /// The spawn was refused, or the transport never came up.
    Failed { message: String },
}

/// What to exit with, and the line that explains it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DescribedOutcome {
    pub exit_code: i64,
    pub message: Option<String>,
}

pub struct RunWrappedOptions {
    pub client: Arc<dyn SessionTransport>,
    pub vendor: Vendor,
    pub cwd: String,
    pub terminal: WrapperTerminal,
    pub user_id: String,
    pub name: String,
    /// The loopback capability token for `client.hello` (#746), read from `daemon.lock`, with what
    /// is needed to check the listener before it is sent (#995 §1).
    pub loopback: Option<crate::probe::LoopbackDial>,
    /// Flags for the wrapped CLI, forwarded verbatim after the ones the daemon owns.
    pub cli_args: Vec<String>,
    /// The binding's, not adapter passthrough (§2) — same surface as `cadre spawn`.
    pub model: Option<String>,
    pub endpoint: Option<String>,
    /// Progress and refusals. Never the terminal: that stream is the agent's screen.
    pub stderr: LineSink,
}

#[derive(Default)]
struct State {
    session_id: Option<String>,
    outcome: Option<WrapperOutcome>,
    /// `Set<string>` — insertion-ordered, and only ever asked `has`. A `Vec` keeps the order and
    /// the membership test at the sizes this holds (one, or two on a contested daemon).
    candidates: Vec<String>,
}

struct Wrapper {
    client: Arc<dyn SessionTransport>,
    sink: Arc<dyn TerminalSink>,
    stderr: LineSink,
    user_id: String,
    vendor: Vendor,
    cwd: String,
    request_id: String,
    state: Mutex<State>,
    finished: tokio::sync::Notify,
}

impl Wrapper {
    fn session_id(&self) -> Option<String> {
        self.state.lock().expect("wrapper state").session_id.clone()
    }

    fn settled(&self) -> bool {
        self.state.lock().expect("wrapper state").outcome.is_some()
    }

    /// `outcome ??= result; settle?.()` — first outcome wins, and every later one is discarded.
    fn finish(&self, result: WrapperOutcome) {
        self.state
            .lock()
            .expect("wrapper state")
            .outcome
            .get_or_insert(result);
        // `notify_one` rather than `notify_waiters`: it stores a permit when nobody is waiting yet,
        // which is the case for a spawn refused before `await finished` is reached.
        self.finished.notify_one();
    }

    /// `paint` — an empty payload is not written at all, because a zero-byte write to a real
    /// terminal is a syscall for nothing.
    fn paint(&self, data_b64: &str) {
        if data_b64.is_empty() {
            return;
        }
        self.sink.write(&decode_forgiving_base64(data_b64));
    }

    fn send(&self, command: &ClientCommand) {
        self.client.send(command);
    }

    /// The `onEvent` body, branch for branch and in order.
    #[allow(clippy::cognitive_complexity)]
    fn on_event(&self, event: &DaemonEvent) {
        match event {
            DaemonEvent::PtySnapshot(snapshot) => {
                self.paint(&snapshot.data_b64);
                return;
            }
            DaemonEvent::PtyOutput(output) => {
                self.paint(&output.data_b64);
                return;
            }
            // `turn.acquire` is a request, not a guarantee: the daemon refuses a contested lease
            // and answers by re-announcing the holder. Said out loud because the consequence is
            // otherwise mystifying — the terminal renders, the user types, and nothing happens
            // except a refusal per keystroke.
            DaemonEvent::Turn(turn) => {
                if self.session_id().as_deref() == Some(turn.session_id.as_str()) {
                    if let Some(holder) = turn.holder.as_ref() {
                        if holder.user_id != self.user_id {
                            (self.stderr)(&format!(
                                "cadre: {} holds the keyboard for this session; your keystrokes \
                                 are refused until they release it",
                                holder.name
                            ));
                        }
                    }
                }
                return;
            }
            _ => {}
        }

        if let DaemonEvent::SessionLifecycle(lifecycle) = event {
            if lifecycle.change == SessionLifecycleChange::Created {
                // Correlated: this is our session, whatever else is being spawned on this daemon
                // right now.
                if lifecycle.request_id.as_deref() == Some(self.request_id.as_str()) {
                    self.add_candidate(&lifecycle.session_id);
                    return;
                }
                // A `created` that names *someone else's* request is positively not ours, so it
                // must not fall through to the heuristic — that is the crossed-answer case, and
                // the id has just settled it.
                if lifecycle.request_id.is_some() {
                    return;
                }
                let summary = &lifecycle.summary;
                // `cwd` is compared verbatim because the daemon echoes back what this command sent
                // — it only rewrites it for a `target`, which the wrapper never sends. `alive`,
                // not an origin test: what this heuristic needs is a session this daemon is
                // executing and can therefore hand back, which is exactly what the state says.
                if summary.vendor == self.vendor
                    && summary.cwd == self.cwd
                    && summary.state == SessionState::Alive
                {
                    self.add_candidate(&lifecycle.session_id);
                }
                return;
            }
        }

        if let DaemonEvent::SessionEvent(session_event) = event {
            let kind = session_event.event.kind;
            let d = session_event.event.data.as_ref();
            if kind == EventKind::Status && strictly_equals(field(d, "phase"), "spawned") {
                self.adopt(&session_event.session_id);
                return;
            }
            // Scoped to our own session for the same reason the spawn is correlated: every event
            // on this connection is a broadcast, so an unscoped check would end this terminal when
            // some *other* session exited.
            if kind == EventKind::Status
                && strictly_equals(field(d, "phase"), "exited")
                && self.session_id().as_deref() == Some(session_event.session_id.as_str())
            {
                self.finish(WrapperOutcome::Exited {
                    session_id: session_event.session_id.clone(),
                    exit_code: js_number_or_zero(field(d, "exitCode")),
                });
                return;
            }
            if kind == EventKind::Error {
                let message = or_else(field(d, "message"), "spawn failed");
                // A refusal before the session exists — no adapter for the mode, a cwd the daemon
                // rejected, a conversation already bound, a reserved flag in the passthrough, a
                // native id a surviving terminal still holds. Fatal rather than logged: there is
                // no terminal to attach to, and a wrapper that waits anyway hangs with the
                // explanation already on screen.
                //
                // Attributable now: a pre-spawn refusal is stamped with an id the daemon minted
                // and never told us, so `sessionId` can never identify it — but a daemon that
                // echoes our `requestId` says outright that this refusal is ours, and one that
                // names *another* request says it is not, so a colleague's failed spawn no longer
                // kills this terminal.
                match session_event.request_id.as_deref() {
                    Some(stamped) if stamped != self.request_id => return,
                    _ => {}
                }
                // The old behaviour for a daemon that echoes nothing: err towards fatal. The user
                // ran this command a moment ago, so a refusal is overwhelmingly theirs, and the
                // alternative failure is a wrapper that hangs forever having printed nothing.
                match self.session_id() {
                    None => self.finish(WrapperOutcome::Failed { message }),
                    Some(ours) if ours == session_event.session_id => {
                        (self.stderr)(&format!("cadre: {message}"));
                    }
                    Some(_) => {}
                }
            }
            return;
        }

        // The CLI exiting reaches us as a status event above; this is the daemon retiring the
        // session for any other reason (eviction, `stopAll`, a rebind that failed). Either way the
        // terminal is gone.
        if let DaemonEvent::SessionLifecycle(lifecycle) = event {
            if lifecycle.change == SessionLifecycleChange::Ended
                && self.session_id().as_deref() == Some(lifecycle.session_id.as_str())
            {
                self.finish(WrapperOutcome::Exited {
                    session_id: lifecycle.session_id.clone(),
                    exit_code: 0,
                });
            }
        }
    }

    fn add_candidate(&self, session_id: &str) {
        let mut state = self.state.lock().expect("wrapper state");
        if !state.candidates.iter().any(|id| id == session_id) {
            state.candidates.push(session_id.to_string());
        }
    }

    /// The `spawned` branch: adopt this session, take the keyboard, ask for the screen.
    ///
    /// The whole guard is evaluated under one lock, unlike the TypeScript, where nothing else can
    /// run between the four conditions and the assignment. Two `spawned` events arriving on two
    /// transport tasks would otherwise both pass `sessionId === undefined` and send two
    /// `pty.attach`es for different sessions.
    fn adopt(&self, session_id: &str) {
        // The lock spans the sends, not just the assignment, and that is the whole point. The input
        // task publishes keystrokes as `pty.input` the moment `session_id()` answers `Some` — and it
        // reads through this same mutex. Releasing here and sending afterwards leaves a window in
        // which a keystroke becomes `pty.input` for a session this client has not attached to yet.
        //
        // Node cannot produce that ordering: the assignment and both sends are one callback, and
        // the input handler cannot run inside it. Holding the guard is how that indivisibility is
        // reproduced. Safe because `send` only touches `self.client` — it never re-enters `state`.
        let mut state = self.state.lock().expect("wrapper state");
        if state.session_id.is_some()
            || state.outcome.is_some()
            || !state.candidates.iter().any(|id| id == session_id)
        {
            return;
        }
        state.session_id = Some(session_id.to_string());
        // Acquired before the first keystroke, not on it. `pty.input` would arm the lease anyway,
        // but only for whoever types first — and the person sitting at the wrapped terminal is the
        // writer this session was created for, so a remote viewer must not be able to take the
        // keyboard in the window before they touch it.
        self.send(&ClientCommand::TurnAcquire(TurnAcquire {
            session_id: session_id.to_string(),
            r#type: TurnAcquire::TYPE.to_string(),
        }));
        self.send(&ClientCommand::PtyAttach(PtyAttach {
            binary: Some(can_receive_binary_frames(self.client.as_ref())),
            session_id: session_id.to_string(),
            r#type: PtyAttach::TYPE.to_string(),
        }));
    }
}

/// Attach a local terminal to a freshly spawned `pty` binding, and stay until one of them ends.
///
/// The sequence is fixed by what the daemon guarantees rather than by preference: `session.spawn`
/// carries `mode: "pty"` so the *adapter* is resolved by mode (a `pty` binding recorded against an
/// sdk process is the summary-versus-process lie the daemon refuses elsewhere), and `pty.attach`
/// can only follow the `spawned` status because the bridge that answers it is created with the
/// session.
pub async fn run_wrapped(options: RunWrappedOptions) -> WrapperOutcome {
    let RunWrappedOptions {
        client,
        vendor,
        cwd,
        terminal,
        user_id,
        name,
        loopback,
        cli_args,
        model,
        endpoint,
        stderr,
    } = options;
    let WrapperTerminal {
        cols,
        rows,
        sink,
        bytes: mut keys,
    } = terminal;

    let wrapper = Arc::new(Wrapper {
        client: Arc::clone(&client),
        sink: Arc::clone(&sink),
        stderr,
        user_id: user_id.clone(),
        vendor,
        cwd: cwd.clone(),
        request_id: mint_request_id(),
        state: Mutex::new(State::default()),
        finished: tokio::sync::Notify::new(),
    });

    let events = Arc::clone(&wrapper);
    let subscription = client.on_event(Arc::new(move |event: &DaemonEvent| events.on_event(event)));
    let painter = Arc::clone(&sink);
    let binary_subscription = client.on_binary(Arc::new(move |frame: &BinaryFrameMessage| {
        if frame.header.r#type != PTY_OUTPUT_BINARY_TYPE {
            return;
        }
        painter.write(&frame.payload);
    }));
    // Registered before `connect()`: a daemon that dies during the handshake is exactly the case a
    // wrapper must report rather than hang on.
    let closes = Arc::clone(&wrapper);
    let close_subscription = client.on_close(Arc::new(move |_: &TransportCloseInfo| {
        closes.finish(WrapperOutcome::DaemonGone {
            session_id: closes.session_id(),
        });
    }));

    sink.set_raw(true);
    let outcome = match client.connect().await {
        Err(err) => WrapperOutcome::Failed {
            message: err.to_string(),
        },
        Ok(()) => 'connected: {
            let hello = ClientHello {
                name: name.clone(),
                protocol_version: Some(cadre_transport::PROTOCOL_VERSION.to_owned()),
                supported_contribution_kinds: Some(
                    cadre_protocol::plugin_roster::all_contribution_kinds(),
                ),
                token: None,
                r#type: ClientHello::TYPE.to_string(),
                user_id: user_id.clone(),
            };
            match &loopback {
                // The token only after the listener proved it is the daemon (#995 §1).
                Some(dial) => {
                    if let Err(err) = cadre_transport::present_loopback_token(
                        client.as_ref(),
                        &dial.url,
                        &dial.credentials,
                        hello,
                        cadre_transport::IDENTITY_TIMEOUT_MS,
                    )
                    .await
                    {
                        break 'connected WrapperOutcome::Failed {
                            message: err.to_string(),
                        };
                    }
                }
                None => wrapper.send(&ClientCommand::ClientHello(hello)),
            }
            wrapper.send(&ClientCommand::SessionSpawn(SessionSpawn {
                args: spawn_args(cols, rows, &cli_args, model.as_deref(), endpoint.as_deref()),
                conversation_id: None,
                cwd: Some(cwd),
                machine_id: "cli".to_string(),
                request_id: Some(wrapper.request_id.clone()),
                target: None,
                r#type: SessionSpawn::TYPE.to_string(),
                vendor,
            }));
            tokio::select! {
                () = pump(&wrapper, keys.as_mut()) => {}
                () = wrapper.finished.notified() => {}
            }
            // **Cloned, never taken.** `outcome ??= result` is permanent in the TypeScript, and
            // `adopt` reads it as a guard: a `spawned` that lands between here and the
            // unsubscribe below must find the outcome still set, or this wrapper attaches a
            // terminal it is in the middle of tearing down and leaves a lease held on it. An
            // earlier draft used `take()` and the ported "terminal closes before the session
            // starts" test caught it.
            wrapper
                .state
                .lock()
                .expect("wrapper state")
                .outcome
                .clone()
                .unwrap_or(WrapperOutcome::Failed {
                    message: "wrapper ended without an outcome".to_string(),
                })
        }
    };

    // The `finally`. The outcome is decided before cleanup runs; nothing in cleanup may overrule
    // it, which in Rust is a property of the signatures rather than of a `try/catch` — see the
    // module docs.
    sink.set_raw(false);
    // Closes the byte source, so a still-suspended read cannot outlive this call.
    keys.close();
    if let Some(session_id) = wrapper.session_id() {
        // Detaching hands the keyboard back rather than keeping it: it announces the free keyboard
        // to the viewers that remain *before* the socket teardown rather than after it.
        wrapper.send(&ClientCommand::TurnRelease(TurnRelease {
            session_id: session_id.clone(),
            r#type: TurnRelease::TYPE.to_string(),
        }));
        wrapper.send(&ClientCommand::PtyDetach(PtyDetach {
            session_id,
            r#type: PtyDetach::TYPE.to_string(),
        }));
    }
    drop(subscription);
    drop(binary_subscription);
    drop(close_subscription);
    client.close().await;
    outcome
}

/// The keystroke loop. Ends when the terminal does, or when it produces the detach byte.
async fn pump(wrapper: &Wrapper, keys: &mut dyn TerminalBytes) {
    while let Some(chunk) = keys.next().await {
        if wrapper.settled() {
            return;
        }
        // Detach only on a chunk that is *nothing but* the byte. A keypress arrives as its own
        // read, whereas pasted content arrives in large chunks — and 0x1d is a legal byte inside a
        // paste, so scanning for it anywhere would let pasting a file detach the terminal and
        // silently drop everything after the byte. Failing the other way costs a repeated
        // keypress.
        if chunk.len() == 1 && chunk[0] == DETACH_BYTE {
            match wrapper.session_id() {
                None => wrapper.finish(WrapperOutcome::Failed {
                    message: "detached before the session started".to_string(),
                }),
                Some(session_id) => wrapper.finish(WrapperOutcome::Detached { session_id }),
            }
            return;
        }
        // Keystrokes before `spawned` are dropped, deliberately: unlike `session.input` there is
        // nothing to buffer them *for*. A TUI has not drawn its prompt yet, so replaying them into
        // it afterwards would type into whatever it puts on screen first — a trust dialog, a model
        // picker — which is worse than losing them.
        let Some(session_id) = wrapper.session_id() else {
            continue;
        };
        for piece in chunk.chunks(MAX_INPUT_BYTES) {
            wrapper.send(&ClientCommand::PtyInput(PtyInput {
                data_b64: base64::engine::general_purpose::STANDARD.encode(piece),
                session_id: session_id.clone(),
                r#type: PtyInput::TYPE.to_string(),
            }));
        }
    }
    // The local terminal closed without a detach byte. Detached if there is a session — it is not
    // ours to end — and a definite failure if there is not: returning without an outcome here left
    // the wrapper waiting forever for a terminal that no longer existed.
    match wrapper.session_id() {
        None => wrapper.finish(WrapperOutcome::Failed {
            message: "the terminal closed before the session started".to_string(),
        }),
        Some(session_id) => wrapper.finish(WrapperOutcome::Detached { session_id }),
    }
}

/// `args: { mode: "pty", cols, rows, ...cliArgs?, ...model?, ...endpoint? }`.
///
/// `cliArgs` is **not** a declared key of `SpawnArgs`; it survives only because the schema is
/// `.passthrough()`, which is the one in the codebase. Here that is the generated struct's
/// `#[serde(flatten)] extra` map, and the empty case must stay *absent* rather than become `[]` —
/// `run.ts:381` spreads nothing when the array is empty, and an empty `cliArgs` on the wire is a
/// different message from no `cliArgs`.
///
/// `cols`/`rows` are sent **unclamped**, as `run.ts:379` sends them. `TerminalAxis` is
/// `int().positive().max(1000)`, so a terminal wider than 1000 columns is refused by the daemon
/// and the refusal arrives as a session error. That is the TypeScript's behaviour; clamping here
/// would silently create a binding at a size the user is not looking at.
fn spawn_args(
    cols: i64,
    rows: i64,
    cli_args: &[String],
    model: Option<&str>,
    endpoint: Option<&str>,
) -> SpawnArgs {
    let mut extra = std::collections::BTreeMap::new();
    if !cli_args.is_empty() {
        extra.insert(
            "cliArgs".to_string(),
            Value::Array(
                cli_args
                    .iter()
                    .map(|arg| Value::String(arg.clone()))
                    .collect(),
            ),
        );
    }
    SpawnArgs {
        adapter_id: None,
        cols: Some(cols),
        endpoint: endpoint.map(str::to_string),
        env: None,
        mcp_servers: None,
        mode: Some(SessionMode::Pty),
        model: model.map(str::to_string),
        // See `session_client`: no flag from the CLI, so the gate is on.
        permission_mode: None,
        profile_id: None,
        rows: Some(rows),
        extra,
    }
}

/// Correlates every answer to *this* spawn, and nothing else's.
///
/// Every daemon event is broadcast to every connection, so without an id the wrapper has to
/// *infer* which session it asked for and which refusal answered it. The daemon echoes this back
/// on the `created` lifecycle and on a refusal, which turns both inferences into equality checks.
///
/// **The value differs from the TypeScript's and the requirement does not.** `run.ts:216` draws
/// `Math.random().toString(36).slice(2, 10)` twice and its comment states the requirement as
/// entropy — "~62 bits, because the id is broadcast to every connection: a value another client
/// could guess is one it could send a spawn under, and then this terminal would adopt theirs".
/// Reproducing the *string* would mean reproducing V8's PRNG, which is neither possible nor
/// useful: `RequestId` is `z.string().min(1)` on the wire and nothing matches it against a shape.
/// A v4 UUID satisfies the stated requirement with 122 bits from the OS entropy source. The
/// `run-` prefix is kept because it is what a daemon log reader sees.
fn mint_request_id() -> String {
    format!("run-{}", uuid::Uuid::new_v4().simple())
}

/// `typeof d.exitCode === "number" ? d.exitCode : 0`.
///
/// The type test is JavaScript's, so a *string* `"7"` is 0 — the parity inventory names this
/// explicitly. A JSON number that is not an integer has no faithful answer (`process.exitCode =
/// 1.5` throws `ERR_OUT_OF_RANGE` in current Node), so it truncates rather than inventing a
/// second refusal path; no adapter emits one.
fn js_number_or_zero(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float as i64))
            .unwrap_or(0),
        _ => 0,
    }
}

/// `Buffer.from(text, "base64")`, which is **forgiving** where every Rust decoder is strict.
///
/// Node's base64 decoder skips characters outside the alphabet, accepts the URL-safe alphabet in
/// the same call, and stops at the first `=`. The receive-side schemas carry no base64 regex
/// (`pty.ts:272-298`), so an invalid payload *parses* and the bad bytes are silently discarded —
/// and `run.ts:200` relies on that: a strict decoder returning an error here would blank a
/// terminal the TypeScript painted, which is the worst possible failure for this command because
/// the screen is the whole product.
///
/// Filtering to the alphabet and then decoding without padding reproduces the discard. A trailing
/// group of one character carries no whole byte in either implementation and is dropped.
fn decode_forgiving_base64(text: &str) -> Vec<u8> {
    let mut filtered: String = text
        .chars()
        .take_while(|character| *character != '=')
        .filter_map(|character| match character {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(character),
            // The URL-safe alphabet, which `Buffer.from(x, "base64")` also accepts.
            '-' => Some('+'),
            '_' => Some('/'),
            _ => None,
        })
        .collect();
    // A four-character group short by one has no whole byte in it; Node drops the orphan and so
    // does this, because `decode` would otherwise report `InvalidLength` and lose the whole chunk.
    if filtered.len() % 4 == 1 {
        filtered.pop();
    }
    base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(&filtered)
        .unwrap_or_default()
}

/// The exit code for an outcome, and the line that explains it.
///
/// # The two lifetime decisions (§3.4)
///
/// **The daemon's lifetime is an upper bound on the wrapped process's.** `cadred` holds the PTY
/// master, so when it exits the child loses the only handle its terminal has. That is not a
/// limitation to be engineered around — it is the same fact that makes the lease enforceable,
/// because an arbiter cannot outlive its own process. So a wrapper whose connection dies reports
/// [`EXIT_DAEMON_GONE`] and says the session is unbound rather than pretending the agent is still
/// there.
///
/// **The daemon outliving the wrapped process is the ordinary case, and outliving the wrapper is
/// the point.** The CLI exiting ends the binding and this command exits with its code; the
/// conversation row, the transcript and the lineage survive it. The *wrapper* detaching ends
/// nothing at all: the session stays live and shared, which is why `cadre run` is not "run the
/// CLI" but "put this terminal on a session everyone can reach".
#[must_use]
pub fn describe_outcome(outcome: &WrapperOutcome) -> DescribedOutcome {
    match outcome {
        WrapperOutcome::Exited { exit_code, .. } => DescribedOutcome {
            exit_code: *exit_code,
            message: None,
        },
        WrapperOutcome::Detached { session_id } => DescribedOutcome {
            exit_code: 0,
            message: Some(format!(
                "detached; the session is still running as {session_id} — cadre attach {session_id}"
            )),
        },
        WrapperOutcome::DaemonGone { .. } => DescribedOutcome {
            exit_code: i64::from(EXIT_DAEMON_GONE),
            message: Some(
                "the daemon went away; the wrapped CLI went with it (it owned the terminal). \
                 Start the daemon and run this again."
                    .to_string(),
            ),
        },
        WrapperOutcome::Failed { message } => DescribedOutcome {
            exit_code: 1,
            message: Some(format!("error: {message}")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{
        BinaryFrameHeader, PtyOutput, PtySnapshot, SessionEvent, SessionEventEvent,
        SessionLifecycle, SessionStatus, SessionSummary, Turn, Viewer,
    };
    use cadre_transport::host::{EventHandler, Subscription};
    use cadre_transport::session_transport::{BinaryHandler, CloseHandler};
    use cadre_transport::ClientError;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    /// The dial every loopback test uses: this fake answers the challenge for it (#995 §1).
    fn test_dial() -> crate::probe::LoopbackDial {
        crate::probe::LoopbackDial {
            url: "ws://127.0.0.1:7878".to_string(),
            credentials: cadre_transport::LoopbackCredentials {
                token: "t-0746".to_string(),
                boot_nonce: Some("n".to_string()),
            },
        }
    }

    /// What a current daemon answers to the two pre-auth frames, or `None` for any other command.
    fn handshake_reply(command: &ClientCommand, key: &str) -> Option<DaemonEvent> {
        match command {
            ClientCommand::DaemonChallengeCmd(challenge) => {
                Some(DaemonEvent::DaemonChallengeResult(
                    cadre_protocol::generated::DaemonChallengeResult {
                        r#type: "daemon.challenge.result".to_string(),
                        nonce: challenge.nonce.clone(),
                        proof: cadre_transport::identity_proof(key, 7878, &challenge.nonce),
                    },
                ))
            }
            ClientCommand::DaemonInfoCmd(_) => Some(
                serde_json::from_value(json!({
                    "type": "daemon.info.result", "pid": 1, "port": 7878,
                    "url": "ws://127.0.0.1:7878", "stateDir": cadre_protocol::DAEMON_INFO_REDACTED,
                    "logFile": cadre_protocol::DAEMON_INFO_REDACTED,
                    "nonce": cadre_protocol::DAEMON_INFO_REDACTED, "cadreVersion": "0.0.0",
                    "protocolVersion": "0.1.1", "nodeVersion": "none", "startedBy": "foreground",
                    "startedAt": "2026-08-16T00:00:00.000Z", "capabilities": [], "bindings": []
                }))
                .expect("a daemon.info.result"),
            ),
            _ => None,
        }
    }

    fn b64(text: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(text.as_bytes())
    }

    /// `run.test.ts`'s `FakeTransport`: both ends driven by the test.
    #[derive(Default)]
    struct FakeTransport {
        sent: Mutex<Vec<Value>>,
        /// Keyed, so a dropped [`Subscription`] really unsubscribes — the TypeScript fake's
        /// `onEvent` returns `() => this.events.delete(handler)` and several of its assertions
        /// depend on it.
        events: Arc<Mutex<Vec<(u64, EventHandler)>>>,
        next_handler: Mutex<u64>,
        binaries: Mutex<Vec<BinaryHandler>>,
        closes: Mutex<Vec<CloseHandler>>,
        /// Only when the test asked for it, so the negotiation branch is observable both ways.
        with_binary: bool,
        connect_error: Option<String>,
        closed: Mutex<bool>,
        /// The daemon-identity handshake frames (#995 §1), kept apart from `sent` so every ordering
        /// assertion below still starts at the hello.
        handshake: Mutex<Vec<Value>>,
        /// Answer the identity challenge under this key instead of the dial's token: an impostor.
        impostor_key: Option<String>,
    }

    impl FakeTransport {
        fn with_binary() -> Self {
            Self {
                with_binary: true,
                ..Self::default()
            }
        }

        fn sent(&self) -> Vec<Value> {
            self.sent.lock().expect("sent").clone()
        }

        fn types(&self) -> Vec<String> {
            self.sent()
                .iter()
                .filter_map(|c| c["type"].as_str().map(str::to_string))
                .collect()
        }

        fn commands(&self, r#type: &str) -> Vec<Value> {
            self.sent()
                .into_iter()
                .filter(|c| c["type"] == json!(r#type))
                .collect()
        }

        fn emit(&self, event: &DaemonEvent) {
            for (_, handler) in self.events.lock().expect("events").clone() {
                handler(event);
            }
        }

        /// Built through the **real** codec rather than by struct literal, which costs nothing
        /// and buys two things: the header this hands the wrapper is one that survived a
        /// round trip, and the test does not have to name eleven optional fields it has no
        /// opinion about.
        fn emit_binary(&self, r#type: &str, payload: &[u8]) {
            let header = BinaryFrameHeader {
                cols: None,
                content_type: None,
                error: None,
                r#final: None,
                machine_id: None,
                request_id: "pty:s-1".to_string(),
                rows: None,
                seq: None,
                session_id: Some("s-1".to_string()),
                truncated: None,
                r#type: r#type.to_string(),
            };
            let encoded = cadre_transport::binary_frame::encode_binary_frame(&header, payload)
                .expect("a frame this small encodes");
            let frame = cadre_transport::binary_frame::decode_binary_frame(encoded)
                .expect("what was just encoded decodes");
            for handler in self.binaries.lock().expect("binaries").clone() {
                handler(&frame);
            }
        }

        fn drop_connection(&self) {
            let info = TransportCloseInfo {
                code: None,
                reason: Some("socket closed".to_string()),
            };
            for handler in self.closes.lock().expect("closes").clone() {
                handler(&info);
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
            let key = self.impostor_key.as_deref().unwrap_or("t-0746");
            if let Some(reply) = handshake_reply(command, key) {
                self.handshake
                    .lock()
                    .expect("handshake")
                    .push(serde_json::to_value(command).expect("a command serializes"));
                // Answered at once, as the daemon's in-order replies would be.
                self.emit(&reply);
                return;
            }
            self.sent
                .lock()
                .expect("sent")
                .push(serde_json::to_value(command).expect("a command serializes"));
        }

        fn on_event(&self, handler: EventHandler) -> Subscription {
            let mut next = self.next_handler.lock().expect("next handler");
            let id = *next;
            *next += 1;
            self.events.lock().expect("events").push((id, handler));
            let events = Arc::clone(&self.events);
            Subscription::new(move || {
                events
                    .lock()
                    .expect("events")
                    .retain(|(found, _)| *found != id);
            })
        }

        fn on_close(&self, handler: CloseHandler) -> Subscription {
            self.closes.lock().expect("closes").push(handler);
            Subscription::noop()
        }

        fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
            if !self.with_binary {
                return None;
            }
            self.binaries.lock().expect("binaries").push(handler);
            Some(Subscription::noop())
        }

        fn close(&self) -> BoxFuture<'_, ()> {
            Box::pin(async move {
                *self.closed.lock().expect("closed") = true;
            })
        }
    }

    /// `fakeTerminal`: a key queue, a paint log and a record of every raw-mode transition.
    #[derive(Default)]
    struct FakeSink {
        painted: Mutex<Vec<u8>>,
        raw: Mutex<Vec<bool>>,
        /// Run once, from inside `set_raw(false)` — which is the **first** thing the cleanup does,
        /// after the outcome has been chosen and before the subscriptions are dropped. It is the
        /// only handle a test has on that window; see the test that uses it.
        #[allow(clippy::type_complexity)]
        on_leave_raw: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    }

    impl FakeSink {
        fn painted(&self) -> String {
            String::from_utf8_lossy(&self.painted.lock().expect("painted")).into_owned()
        }

        fn raw(&self) -> Vec<bool> {
            self.raw.lock().expect("raw").clone()
        }
    }

    impl TerminalSink for FakeSink {
        fn write(&self, data: &[u8]) {
            self.painted
                .lock()
                .expect("painted")
                .extend_from_slice(data);
        }

        fn set_raw(&self, raw: bool) {
            self.raw.lock().expect("raw").push(raw);
            if !raw {
                if let Some(step) = self.on_leave_raw.lock().expect("on_leave_raw").take() {
                    step();
                }
            }
        }
    }

    struct QueueBytes {
        rx: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
        closed: Arc<AtomicUsize>,
    }

    impl TerminalBytes for QueueBytes {
        fn next(&mut self) -> BoxFuture<'_, Option<Vec<u8>>> {
            Box::pin(self.rx.recv())
        }

        fn close(&mut self) {
            self.closed.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// A source that never yields, so a dropped read is observable.
    struct PendingBytes {
        closed: Arc<AtomicUsize>,
    }

    impl TerminalBytes for PendingBytes {
        fn next(&mut self) -> BoxFuture<'_, Option<Vec<u8>>> {
            Box::pin(std::future::pending())
        }

        fn close(&mut self) {
            self.closed.fetch_add(1, Ordering::SeqCst);
        }
    }

    struct Harness {
        sink: Arc<FakeSink>,
        keys: Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>,
        closed_source: Arc<AtomicUsize>,
        errs: Arc<Mutex<Vec<String>>>,
        run: tokio::task::JoinHandle<WrapperOutcome>,
    }

    impl Harness {
        fn key(&self, bytes: &[u8]) {
            self.keys
                .as_ref()
                .expect("keys")
                .send(bytes.to_vec())
                .expect("send");
        }

        fn errs(&self) -> Vec<String> {
            self.errs.lock().expect("errs").clone()
        }

        async fn outcome(&mut self) -> WrapperOutcome {
            (&mut self.run).await.expect("join")
        }
    }

    fn start(client: Arc<FakeTransport>, cwd: &str, size: (i64, i64)) -> Harness {
        start_with(client, cwd, size, &[], None, None)
    }

    fn start_with(
        client: Arc<FakeTransport>,
        cwd: &str,
        size: (i64, i64),
        cli_args: &[&str],
        model: Option<&str>,
        endpoint: Option<&str>,
    ) -> Harness {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let closed_source = Arc::new(AtomicUsize::new(0));
        let sink = Arc::new(FakeSink::default());
        let errs = Arc::new(Mutex::new(Vec::new()));
        let err_sink = Arc::clone(&errs);
        let options = RunWrappedOptions {
            client: Arc::clone(&client) as Arc<dyn SessionTransport>,
            vendor: Vendor::Claude,
            cwd: cwd.to_string(),
            terminal: WrapperTerminal {
                cols: size.0,
                rows: size.1,
                sink: Arc::clone(&sink) as Arc<dyn TerminalSink>,
                bytes: Box::new(QueueBytes {
                    rx,
                    closed: Arc::clone(&closed_source),
                }),
            },
            user_id: "u".to_string(),
            name: "U".to_string(),
            loopback: Some(test_dial()),
            cli_args: cli_args.iter().map(|arg| (*arg).to_string()).collect(),
            model: model.map(str::to_string),
            endpoint: endpoint.map(str::to_string),
            stderr: Arc::new(move |line: &str| {
                err_sink.lock().expect("errs").push(line.to_string());
            }),
        };
        let run = tokio::spawn(run_wrapped(options));
        Harness {
            sink,
            keys: Some(tx),
            closed_source,
            errs,
            run,
        }
    }

    /// The daemon's summary for a session, as `session.lifecycle` carries it.
    fn lifecycle(
        session_id: &str,
        change: SessionLifecycleChange,
        cwd: &str,
        state: SessionState,
        request_id: Option<&str>,
    ) -> DaemonEvent {
        DaemonEvent::SessionLifecycle(SessionLifecycle {
            change,
            request_id: request_id.map(str::to_string),
            session_id: session_id.to_string(),
            summary: SessionSummary {
                repo_root: None,
                permission_mode: None,
                conversation_id: None,
                cwd: cwd.to_string(),
                done: None,
                user_named: None,
                cleanup_threat: None,
                parent_session_id: None,
                parent_tool_call_id: None,
                subagent_path: None,
                // A session this wrapper just spawned has said nothing yet, so there is nothing to
                // derive a title from.
                title: None,
                title_pending: None,
                endpoint: None,
                last_seq: -1,
                machine_id: "cli".to_string(),
                mode: None,
                model: None,
                profile_id: None,
                pending_model: None,
                model_switch_defers: None,
                modified_at: Some("T".to_string()),
                name: "n".to_string(),
                occupant: None,
                project_id: None,
                session_id: session_id.to_string(),
                started_at: "T".to_string(),
                state,
                status: if change == SessionLifecycleChange::Ended {
                    SessionStatus::Ended
                } else {
                    SessionStatus::Running
                },
                tracked: None,
                vendor: Vendor::Claude,
                worktree_id: None,
                automated: None,
                branched_from: None,
                suspension: None,
                spawn_source: None,
                spawn_source_detail: None,
            },
            r#type: SessionLifecycle::TYPE.to_string(),
        })
    }

    fn status(session_id: &str, data: Value, request_id: Option<&str>) -> DaemonEvent {
        DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            event: SessionEventEvent {
                data: Some(data),
                kind: EventKind::Status,
            },
            request_id: request_id.map(str::to_string),
            seq: 0,
            session_id: session_id.to_string(),
            ts: "T".to_string(),
            r#type: SessionEvent::TYPE.to_string(),
        })
    }

    fn error_event(session_id: &str, message: &str, request_id: Option<&str>) -> DaemonEvent {
        DaemonEvent::SessionEvent(SessionEvent {
            vendor_timestamp: None,
            event: SessionEventEvent {
                data: Some(json!({ "message": message })),
                kind: EventKind::Error,
            },
            request_id: request_id.map(str::to_string),
            seq: -1,
            session_id: session_id.to_string(),
            ts: "T".to_string(),
            r#type: SessionEvent::TYPE.to_string(),
        })
    }

    /// `spawned()`: the pair of events a spawn produces, in the daemon's own order. `created`
    /// first, and it is not decoration — the wrapper correlates its spawn through that summary.
    fn spawned(client: &FakeTransport, session_id: &str, cwd: &str) {
        client.emit(&lifecycle(
            session_id,
            SessionLifecycleChange::Created,
            cwd,
            SessionState::Alive,
            None,
        ));
        client.emit(&status(session_id, json!({ "phase": "spawned" }), None));
    }

    fn exited(client: &FakeTransport, session_id: &str, exit_code: i64) {
        client.emit(&status(
            session_id,
            json!({ "phase": "exited", "exitCode": exit_code }),
            None,
        ));
    }

    /// `waitFor` — the TypeScript's 400 × 5 ms poll.
    async fn wait_for(mut predicate: impl FnMut() -> bool, label: &str) {
        for _ in 0..400 {
            if predicate() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("timed out waiting for {label}");
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    /// `run.test.ts`: "spawns a pty binding at this terminal's size, then takes the keyboard and
    /// the bytes".
    #[tokio::test]
    async fn spawns_a_pty_binding_at_this_terminals_size_then_takes_the_keyboard_and_the_bytes() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start_with(
            Arc::clone(&client),
            "/work",
            (123, 45),
            &["--dangerously-skip-permissions"],
            Some("opus"),
            Some("https://e"),
        );
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        let spawn = client.commands("session.spawn").remove(0);
        assert_eq!(spawn["vendor"], json!("claude"));
        assert_eq!(spawn["cwd"], json!("/work"));
        // `mode` drives adapter resolution in the daemon; without it a pty wrapper gets the sdk
        // adapter. `cliArgs` is there only because `SpawnArgs` is `.passthrough()`.
        assert_eq!(
            spawn["args"],
            json!({
                "mode": "pty", "cols": 123, "rows": 45, "model": "opus", "endpoint": "https://e",
                "cliArgs": ["--dangerously-skip-permissions"],
            })
        );
        // Nothing terminal-shaped before the session exists.
        assert!(client.commands("pty.attach").is_empty());

        spawned(&client, "s-1", "/work");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        // The turn is taken *before* the first keystroke, so a remote viewer cannot grab the
        // keyboard in the window between spawn and the human typing.
        assert_eq!(
            client.types(),
            vec![
                "client.hello",
                "session.spawn",
                "turn.acquire",
                "pty.attach"
            ]
        );

        exited(&client, "s-1", 0);
        harness.outcome().await;
        assert_eq!(harness.sink.raw(), vec![true, false]);
    }

    /// `run.test.ts`: "paints the snapshot and every following chunk into the local terminal".
    #[tokio::test]
    async fn paints_the_snapshot_and_every_following_chunk_into_the_local_terminal() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (100, 30));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;

        client.emit(&DaemonEvent::PtySnapshot(PtySnapshot {
            cols: 100,
            data_b64: b64("SCREEN"),
            rows: 30,
            seq: 3,
            session_id: "s-1".to_string(),
            truncated: false,
            r#type: PtySnapshot::TYPE.to_string(),
        }));
        client.emit(&DaemonEvent::PtyOutput(PtyOutput {
            data_b64: b64("-more"),
            seq: 4,
            session_id: "s-1".to_string(),
            r#type: PtyOutput::TYPE.to_string(),
        }));
        let sink = Arc::clone(&harness.sink);
        wait_for(|| sink.painted() == "SCREEN-more", "paint").await;

        exited(&client, "s-1", 0);
        harness.outcome().await;
    }

    /// `run.test.ts`: "renders terminal bytes from a binary frame, and asks for them only when it
    /// can receive them".
    #[tokio::test]
    async fn renders_binary_frames_and_asks_for_them_only_when_it_can_receive_them() {
        let text = Arc::new(FakeTransport::default());
        let mut text_run = start(Arc::clone(&text), ".", (80, 24));
        wait_for(|| text.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&text, "s-1", ".");
        wait_for(|| text.commands("pty.attach").len() == 1, "attach").await;
        assert_eq!(text.commands("pty.attach")[0]["binary"], json!(false));
        exited(&text, "s-1", 0);
        text_run.outcome().await;

        let client = Arc::new(FakeTransport::with_binary());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        assert_eq!(client.commands("pty.attach")[0]["binary"], json!(true));

        client.emit_binary(PTY_OUTPUT_BINARY_TYPE, b"RAW");
        // A frame of some other kind on the same channel is not screen content.
        client.emit_binary("fs.readFile.chunk", b"NOPE");
        let sink = Arc::clone(&harness.sink);
        wait_for(|| sink.painted() == "RAW", "binary paint").await;

        exited(&client, "s-1", 0);
        harness.outcome().await;
    }

    /// `run.test.ts`: "forwards keystrokes as base64 pty.input, and splits a paste too large for
    /// one frame".
    #[tokio::test]
    async fn forwards_keystrokes_and_splits_a_paste_too_large_for_one_frame() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;

        harness.key(&[0x03]);
        harness.key(b"hi\r");
        wait_for(|| client.commands("pty.input").len() == 2, "keystrokes").await;
        let decoded: Vec<Vec<u8>> = client
            .commands("pty.input")
            .iter()
            .map(|c| decode_forgiving_base64(c["dataB64"].as_str().expect("dataB64")))
            .collect();
        assert_eq!(decoded, vec![vec![0x03], b"hi\r".to_vec()]);

        // 80 KiB of base64 would be refused by `PtyInput`'s own cap, so a big paste has to arrive
        // as several frames rather than one that never reaches the process. The payload is
        // *reconstructed* and compared, not merely counted: equal-length frames in the wrong
        // order, or with bytes substituted, would satisfy a length assertion and corrupt the paste.
        let paste: Vec<u8> = (0..70 * 1024)
            .map(|at| u8::try_from(at % 251).unwrap_or(0))
            .collect();
        harness.key(&paste);
        wait_for(|| client.commands("pty.input").len() >= 4, "split paste").await;
        let split: Vec<Value> = client.commands("pty.input").split_off(2);
        assert!(split
            .iter()
            .all(|c| c["dataB64"].as_str().expect("dataB64").len() <= 64 * 1024));
        let rejoined: Vec<u8> = split
            .iter()
            .flat_map(|c| decode_forgiving_base64(c["dataB64"].as_str().expect("dataB64")))
            .collect();
        assert_eq!(rejoined, paste);

        exited(&client, "s-1", 0);
        harness.outcome().await;
    }

    /// `run.test.ts`: "drops keystrokes that arrive before the session exists rather than
    /// replaying them into a TUI".
    #[tokio::test]
    async fn keystrokes_before_the_session_exists_are_dropped_rather_than_replayed() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        harness.key(b"early\r");
        settle().await;
        assert!(client.commands("pty.input").is_empty());

        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        settle().await;
        // Not buffered and flushed: a TUI has not drawn its prompt yet.
        assert!(client.commands("pty.input").is_empty());

        exited(&client, "s-1", 0);
        harness.outcome().await;
    }

    /// `run.test.ts`: "exits with the wrapped CLI's own code".
    #[tokio::test]
    async fn exits_with_the_wrapped_clis_own_code() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        exited(&client, "s-1", 7);
        assert_eq!(
            harness.outcome().await,
            WrapperOutcome::Exited {
                session_id: "s-1".to_string(),
                exit_code: 7
            }
        );
        assert_eq!(
            describe_outcome(&WrapperOutcome::Exited {
                session_id: "s-1".to_string(),
                exit_code: 7,
            }),
            DescribedOutcome {
                exit_code: 7,
                message: None
            }
        );
    }

    /// `run.test.ts`: "ends when the daemon retires the session for a reason that is not an exit".
    #[tokio::test]
    async fn a_retired_session_ends_the_terminal_even_without_an_exit_status() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        client.emit(&lifecycle(
            "s-1",
            SessionLifecycleChange::Ended,
            ".",
            SessionState::Alive,
            None,
        ));
        assert_eq!(
            harness.outcome().await,
            WrapperOutcome::Exited {
                session_id: "s-1".to_string(),
                exit_code: 0
            }
        );
    }

    /// `run.test.ts`: "Ctrl-] detaches: the session stays live, the byte never reaches the agent,
    /// the lease is handed back".
    #[tokio::test]
    async fn ctrl_right_bracket_detaches_and_the_byte_never_reaches_the_agent() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;

        // 0x1d is a legal byte *inside* pasted content, so a chunk that merely contains one is
        // forwarded whole. Detaching on it would drop the byte and everything after it.
        harness.key(&[0x61, 0x1d, 0x62]);
        wait_for(|| client.commands("pty.input").len() == 1, "the paste").await;
        // Only the byte on its own — which is how a keypress arrives — detaches.
        harness.key(&[0x1d]);
        let outcome = harness.outcome().await;
        assert_eq!(
            outcome,
            WrapperOutcome::Detached {
                session_id: "s-1".to_string()
            }
        );
        let forwarded: Vec<u8> = client
            .commands("pty.input")
            .iter()
            .flat_map(|c| decode_forgiving_base64(c["dataB64"].as_str().expect("dataB64")))
            .collect();
        assert_eq!(forwarded, b"a\x1db".to_vec());
        // Nothing that would end the session, and nothing that would leave the keyboard locked for
        // the viewers that remain.
        assert!(client.types().contains(&"turn.release".to_string()));
        assert!(client.types().contains(&"pty.detach".to_string()));
        assert!(!client.types().contains(&"session.stop".to_string()));
        let described = describe_outcome(&outcome);
        assert_eq!(described.exit_code, 0);
        assert!(described
            .message
            .expect("message")
            .contains("cadre attach s-1"));
    }

    /// `run.test.ts`: "ignores a spawn that is not the one it asked for, and the exit of a session
    /// that is not its own".
    #[tokio::test]
    async fn a_spawn_it_did_not_ask_for_is_ignored_and_so_is_a_stranger_exiting() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), "/mine", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;

        // Somebody else's session, in another directory: created, spawned, and exited.
        spawned(&client, "theirs", "/theirs");
        exited(&client, "theirs", 3);
        settle().await;
        assert!(client.commands("pty.attach").is_empty());

        // A discovered mirror in our own cwd is not a spawn either.
        client.emit(&lifecycle(
            "mirror",
            SessionLifecycleChange::Created,
            "/mine",
            SessionState::Occupied,
            None,
        ));
        client.emit(&status("mirror", json!({ "phase": "spawned" }), None));
        settle().await;
        assert!(client.commands("pty.attach").is_empty());

        spawned(&client, "ours", "/mine");
        wait_for(|| client.commands("pty.attach").len() == 1, "our attach").await;
        assert_eq!(client.commands("pty.attach")[0]["sessionId"], json!("ours"));

        // And an unrelated session exiting does not end this terminal.
        exited(&client, "theirs", 9);
        settle().await;
        exited(&client, "ours", 0);
        assert_eq!(
            harness.outcome().await,
            WrapperOutcome::Exited {
                session_id: "ours".to_string(),
                exit_code: 0
            }
        );
    }

    /// `run.test.ts`: "says who has the keyboard when the lease is contested".
    #[tokio::test]
    async fn a_contested_lease_says_who_holds_the_keyboard_rather_than_dropping_keystrokes() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;

        let turn = |holder: Option<(&str, &str)>| {
            DaemonEvent::Turn(Turn {
                expires_at: holder.map(|_| "T".to_string()),
                holder: holder.map(|(user_id, name)| Viewer {
                    name: name.to_string(),
                    user_id: user_id.to_string(),
                    avatar: None,
                }),
                session_id: "s-1".to_string(),
                taken_from: None,
                r#type: Turn::TYPE.to_string(),
            })
        };
        client.emit(&turn(Some(("other", "Dana"))));
        let errs = Arc::clone(&harness.errs);
        wait_for(
            || errs.lock().expect("errs").len() == 1,
            "the contested-lease line",
        )
        .await;
        assert!(harness.errs()[0].contains("Dana holds the keyboard"));
        // Our own hold is not news, and neither is a free keyboard.
        client.emit(&turn(Some(("u", "U"))));
        client.emit(&turn(None));
        settle().await;
        assert_eq!(harness.errs().len(), 1);

        exited(&client, "s-1", 0);
        harness.outcome().await;
    }

    /// `run.test.ts`: "treats the local terminal closing as a detach, not as an end".
    #[tokio::test]
    async fn the_local_terminal_closing_is_a_detach_rather_than_an_end() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        harness.keys = None;
        assert_eq!(
            harness.outcome().await,
            WrapperOutcome::Detached {
                session_id: "s-1".to_string()
            }
        );
    }

    /// `run.test.ts`: "ends with a reason when the terminal closes before the session ever starts".
    #[tokio::test]
    async fn a_terminal_that_closes_before_the_session_starts_ends_with_a_reason() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        harness.keys = None;
        let outcome = harness.outcome().await;
        assert_eq!(
            outcome,
            WrapperOutcome::Failed {
                message: "the terminal closed before the session started".to_string(),
            }
        );
        // The wrapper has already unsubscribed by now, exactly as the TypeScript's fake makes it,
        // so this reaches nothing at all.
        spawned(&client, "s-1", ".");
        settle().await;
        assert!(client.commands("pty.attach").is_empty());
    }

    /// `run.test.ts`: "closes the byte source on the way out, so a suspended read cannot outlive
    /// the wrapper".
    #[tokio::test]
    async fn the_byte_source_is_closed_so_a_suspended_read_cannot_outlive_the_wrapper() {
        let client = Arc::new(FakeTransport::default());
        let closed = Arc::new(AtomicUsize::new(0));
        let sink = Arc::new(FakeSink::default());
        let run = tokio::spawn(run_wrapped(RunWrappedOptions {
            client: Arc::clone(&client) as Arc<dyn SessionTransport>,
            vendor: Vendor::Claude,
            cwd: ".".to_string(),
            terminal: WrapperTerminal {
                cols: 80,
                rows: 24,
                sink: Arc::clone(&sink) as Arc<dyn TerminalSink>,
                bytes: Box::new(PendingBytes {
                    closed: Arc::clone(&closed),
                }),
            },
            user_id: "u".to_string(),
            name: "U".to_string(),
            loopback: Some(test_dial()),
            cli_args: Vec::new(),
            model: None,
            endpoint: None,
            stderr: Arc::new(|_: &str| {}),
        }));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        exited(&client, "s-1", 0);
        run.await.expect("join");
        assert_eq!(closed.load(Ordering::SeqCst), 1);
    }

    /// **The window a settled outcome has to survive**, and the one an earlier draft of this file
    /// got wrong by returning the outcome with `take()`.
    ///
    /// Cleanup is not instantaneous: between the outcome being chosen and the subscriptions being
    /// dropped, the wrapper sends `turn.release` and `pty.detach` and leaves raw mode — and the
    /// event handler is still registered for all of it. A `spawned` arriving there must find the
    /// outcome still set and refuse to adopt, or this wrapper attaches a terminal it is in the
    /// middle of tearing down and walks away holding that session's lease.
    ///
    /// The hook is `set_raw(false)`, which is the first cleanup step, so the event lands in the
    /// window rather than near it. Without it the defect is invisible: every other assertion runs
    /// after the unsubscribe, where nothing reaches the wrapper at all.
    #[tokio::test]
    async fn an_event_that_arrives_while_the_wrapper_is_tearing_down_adopts_nothing() {
        let client = Arc::new(FakeTransport::default());
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = Arc::new(FakeSink::default());
        let late = Arc::clone(&client);
        *sink.on_leave_raw.lock().expect("on_leave_raw") = Some(Box::new(move || {
            spawned(&late, "s-late", ".");
        }));
        let run = tokio::spawn(run_wrapped(RunWrappedOptions {
            client: Arc::clone(&client) as Arc<dyn SessionTransport>,
            vendor: Vendor::Claude,
            cwd: ".".to_string(),
            terminal: WrapperTerminal {
                cols: 80,
                rows: 24,
                sink: Arc::clone(&sink) as Arc<dyn TerminalSink>,
                bytes: Box::new(QueueBytes {
                    rx,
                    closed: Arc::new(AtomicUsize::new(0)),
                }),
            },
            user_id: "u".to_string(),
            name: "U".to_string(),
            loopback: Some(test_dial()),
            cli_args: Vec::new(),
            model: None,
            endpoint: None,
            stderr: Arc::new(|_: &str| {}),
        }));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        client.emit(&error_event(
            "s-1",
            "no adapter for vendor claude in mode pty",
            None,
        ));
        let outcome = run.await.expect("join");

        assert!(
            matches!(outcome, WrapperOutcome::Failed { .. }),
            "{outcome:?}"
        );
        assert!(
            client.commands("pty.attach").is_empty(),
            "a session offered during cleanup must not be adopted"
        );
        assert!(
            client.commands("turn.acquire").is_empty(),
            "and its keyboard must not be taken"
        );
    }

    /// `run.test.ts`: "reports the daemon going away as its own outcome, with the lifetime rule in
    /// the message".
    #[tokio::test]
    async fn the_daemon_going_away_is_its_own_outcome_and_names_the_lifetime_rule() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        client.drop_connection();
        let outcome = harness.outcome().await;
        assert_eq!(
            outcome,
            WrapperOutcome::DaemonGone {
                session_id: Some("s-1".to_string())
            }
        );
        let described = describe_outcome(&outcome);
        assert_eq!(described.exit_code, i64::from(EXIT_DAEMON_GONE));
        // The decision, stated where the user meets it: the CLI did not survive the daemon.
        assert!(described.message.expect("message").contains("went with it"));
        // And the byte source was released even though nothing ever came out of it.
        assert_eq!(harness.closed_source.load(Ordering::SeqCst), 1);
    }

    /// `run.test.ts`: "fails fast when the spawn is refused, instead of waiting for a terminal
    /// that will never exist".
    #[tokio::test]
    async fn a_refused_spawn_fails_fast_rather_than_waiting_for_a_terminal_that_never_exists() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        client.emit(&error_event(
            "s-1",
            "no adapter for vendor claude in mode pty (this daemon has: sdk)",
            None,
        ));
        // Synchronously, before the run task is polled again: the handler runs on this thread, so
        // both events are processed while the subscription is still live. That is what pins the
        // **outcome guard** in `adopt` rather than the unsubscribe that follows it — a wrapper
        // that adopted here would send `turn.acquire` for a session it is about to abandon.
        spawned(&client, "s-1", ".");
        assert!(
            client.commands("pty.attach").is_empty(),
            "a settled outcome refuses adoption"
        );

        let outcome = harness.outcome().await;
        assert_eq!(
            outcome,
            WrapperOutcome::Failed {
                message: "no adapter for vendor claude in mode pty (this daemon has: sdk)"
                    .to_string(),
            }
        );
        assert_eq!(describe_outcome(&outcome).exit_code, 1);
        assert!(*client.closed.lock().expect("closed"));
    }

    /// `run.test.ts`: "reports a refusal that arrives mid-session on stderr without ending the
    /// terminal".
    #[tokio::test]
    async fn a_mid_session_refusal_goes_to_stderr_without_ending_the_terminal() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", ".");
        wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
        client.emit(&error_event(
            "s-1",
            "U holds the turn; acquire it before writing to this session",
            None,
        ));
        let errs = Arc::clone(&harness.errs);
        wait_for(|| errs.lock().expect("errs").len() == 1, "stderr line").await;
        assert!(harness.errs()[0].contains("holds the turn"));
        exited(&client, "s-1", 0);
        assert!(matches!(
            harness.outcome().await,
            WrapperOutcome::Exited { .. }
        ));
    }

    /// `run.test.ts`: "restores the terminal even when connect throws".
    #[tokio::test]
    async fn the_terminal_is_restored_even_when_connect_is_refused() {
        let client = Arc::new(FakeTransport {
            connect_error: Some("ECONNREFUSED 127.0.0.1:7878".to_string()),
            ..FakeTransport::default()
        });
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        let outcome = harness.outcome().await;
        // The message is the transport's own words, as `err.message` is in the TypeScript.
        assert!(
            matches!(&outcome, WrapperOutcome::Failed { message }
                if message.contains("ECONNREFUSED 127.0.0.1:7878")),
            "{outcome:?}"
        );
        assert_eq!(harness.sink.raw(), vec![true, false]);
    }

    /// `run.test.ts`: "sends a requestId, and adopts only the session the daemon stamps with it".
    #[tokio::test]
    async fn only_the_session_the_daemon_stamps_with_our_request_id_is_adopted() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), "/work", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        let ours = client.commands("session.spawn")[0]["requestId"]
            .as_str()
            .expect("a requestId is sent")
            .to_string();

        client.emit(&lifecycle(
            "s-theirs",
            SessionLifecycleChange::Created,
            "/work",
            SessionState::Alive,
            Some("someone-else"),
        ));
        client.emit(&status("s-theirs", json!({ "phase": "spawned" }), None));
        settle().await;
        // Same vendor, same cwd, same instant — and not adopted, because the id says whose it is.
        assert!(client.commands("pty.attach").is_empty());

        client.emit(&lifecycle(
            "s-ours",
            SessionLifecycleChange::Created,
            "/work",
            SessionState::Alive,
            Some(&ours),
        ));
        client.emit(&status("s-ours", json!({ "phase": "spawned" }), None));
        wait_for(
            || client.commands("pty.attach").len() == 1,
            "attach to our own session",
        )
        .await;
        assert_eq!(
            client.commands("pty.attach")[0]["sessionId"],
            json!("s-ours")
        );
        exited(&client, "s-ours", 0);
        assert!(matches!(
            harness.outcome().await,
            WrapperOutcome::Exited { ref session_id, .. } if session_id == "s-ours"
        ));
    }

    /// `run.test.ts`: "ignores a refusal that answers somebody else's spawn, instead of dying on
    /// it".
    #[tokio::test]
    async fn a_refusal_stamped_with_another_request_is_survived_rather_than_fatal() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), "/work", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        let ours = client.commands("session.spawn")[0]["requestId"]
            .as_str()
            .expect("a requestId is sent")
            .to_string();

        client.emit(&error_event(
            "s-stranger",
            "--resume is reserved by the daemon and cannot be passed in args.cliArgs",
            Some("someone-else"),
        ));
        settle().await;

        client.emit(&lifecycle(
            "s-ours",
            SessionLifecycleChange::Created,
            "/work",
            SessionState::Alive,
            Some(&ours),
        ));
        client.emit(&status("s-ours", json!({ "phase": "spawned" }), None));
        wait_for(
            || client.commands("pty.attach").len() == 1,
            "attach after the stranger's refusal",
        )
        .await;
        exited(&client, "s-ours", 0);
        assert!(matches!(
            harness.outcome().await,
            WrapperOutcome::Exited { ref session_id, .. } if session_id == "s-ours"
        ));
    }

    /// `run.test.ts`: "still fails fast on a refusal stamped with its own requestId".
    #[tokio::test]
    async fn a_refusal_stamped_with_our_own_request_id_still_fails_fast() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), "/work", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        let ours = client.commands("session.spawn")[0]["requestId"]
            .as_str()
            .expect("a requestId is sent")
            .to_string();
        client.emit(&error_event(
            "s-minted",
            "--from-pr is reserved by the daemon",
            Some(&ours),
        ));
        assert_eq!(
            harness.outcome().await,
            WrapperOutcome::Failed {
                message: "--from-pr is reserved by the daemon".to_string(),
            }
        );
    }

    /// `run.test.ts`: "falls back to vendor+cwd matching against a daemon that echoes nothing".
    #[tokio::test]
    async fn the_vendor_and_cwd_heuristic_survives_underneath_the_correlation() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), "/work", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        spawned(&client, "s-1", "/work");
        wait_for(
            || client.commands("pty.attach").len() == 1,
            "attach via the fallback",
        )
        .await;
        exited(&client, "s-1", 0);
        assert!(matches!(
            harness.outcome().await,
            WrapperOutcome::Exited { ref session_id, .. } if session_id == "s-1"
        ));
    }

    /// An empty `cliArgs` must be **absent** rather than `[]`. The TypeScript spreads nothing;
    /// `[]` on the wire is a different message, and `SpawnArgs` is `.passthrough()`, so nothing
    /// downstream would strip it.
    #[tokio::test]
    async fn an_empty_cli_args_is_absent_from_the_spawn_rather_than_an_empty_array() {
        let client = Arc::new(FakeTransport::default());
        let mut harness = start(Arc::clone(&client), ".", (80, 24));
        wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
        let args = client.commands("session.spawn")[0]["args"].clone();
        assert_eq!(args, json!({ "mode": "pty", "cols": 80, "rows": 24 }));
        harness.keys = None;
        harness.outcome().await;
    }

    /// `typeof d.exitCode === "number" ? d.exitCode : 0` — the coercion the parity inventory
    /// names. A **string** exit code is 0, not 7.
    #[tokio::test]
    async fn an_exit_code_that_is_not_a_number_is_zero() {
        for (payload, want) in [
            (json!({ "phase": "exited", "exitCode": "7" }), 0),
            (json!({ "phase": "exited" }), 0),
            (json!({ "phase": "exited", "exitCode": null }), 0),
            (json!({ "phase": "exited", "exitCode": 7 }), 7),
            // Negatives are legal on the wire (`z.number().int()` is unbounded).
            (json!({ "phase": "exited", "exitCode": -1 }), -1),
        ] {
            let client = Arc::new(FakeTransport::default());
            let mut harness = start(Arc::clone(&client), ".", (80, 24));
            wait_for(|| client.commands("session.spawn").len() == 1, "spawn").await;
            spawned(&client, "s-1", ".");
            wait_for(|| client.commands("pty.attach").len() == 1, "attach").await;
            client.emit(&status("s-1", payload.clone(), None));
            assert_eq!(
                harness.outcome().await,
                WrapperOutcome::Exited {
                    session_id: "s-1".to_string(),
                    exit_code: want
                },
                "{payload}"
            );
        }
    }

    /// The **looseness this module exists for**: an invalid base64 payload must paint what it can
    /// rather than blanking the screen. Every case here is one `Buffer.from(x, "base64")` accepts.
    #[test]
    fn an_invalid_base64_payload_is_decoded_as_far_as_it_goes_rather_than_discarded() {
        // Measured against node: `Buffer.from(x, "base64").toString()`.
        assert_eq!(decode_forgiving_base64("aGk="), b"hi".to_vec());
        assert_eq!(decode_forgiving_base64("aGk"), b"hi".to_vec());
        // Characters outside the alphabet are skipped, not fatal.
        assert_eq!(decode_forgiving_base64("a G!k="), b"hi".to_vec());
        assert_eq!(decode_forgiving_base64("aGk=trailing"), b"hi".to_vec());
        // The URL-safe alphabet decodes in the same call: `Buffer.from("Pz8_", "base64")`.
        assert_eq!(decode_forgiving_base64("Pz8_"), b"???".to_vec());
        // A one-character orphan group carries no whole byte and is dropped by both.
        assert_eq!(decode_forgiving_base64("aGkX"), vec![0x68, 0x69, 0x17]);
        assert_eq!(decode_forgiving_base64("aGkXY"), b"hi\x17".to_vec());
        // Nothing decodable at all is an empty paint rather than an error.
        assert_eq!(decode_forgiving_base64("!!!!"), Vec::<u8>::new());
        assert_eq!(decode_forgiving_base64(""), Vec::<u8>::new());
    }

    /// The wire string this module re-declares must equal the daemon's. Two copies of a protocol
    /// constant is exactly how a binary path goes quietly dark.
    #[test]
    fn the_binary_frame_type_matches_the_one_the_daemon_sends() {
        assert_eq!(
            PTY_OUTPUT_BINARY_TYPE,
            cadre_daemon::pty::PTY_OUTPUT_BINARY_TYPE
        );
    }

    #[test]
    fn every_outcome_has_the_exit_code_and_the_sentence_the_typescript_prints() {
        assert_eq!(
            describe_outcome(&WrapperOutcome::Detached {
                session_id: "s-9".to_string()
            }),
            DescribedOutcome {
                exit_code: 0,
                message: Some(
                    "detached; the session is still running as s-9 — cadre attach s-9".to_string()
                ),
            }
        );
        assert_eq!(
            describe_outcome(&WrapperOutcome::DaemonGone { session_id: None }),
            DescribedOutcome {
                exit_code: 75,
                message: Some(
                    "the daemon went away; the wrapped CLI went with it (it owned the terminal). \
                     Start the daemon and run this again."
                        .to_string()
                ),
            }
        );
        assert_eq!(
            describe_outcome(&WrapperOutcome::Failed {
                message: "boom".to_string()
            }),
            DescribedOutcome {
                exit_code: 1,
                message: Some("error: boom".to_string())
            }
        );
    }
}
