//! The session: one `claude` child, its two framed streams, and the correlation maps that make
//! request/response work in both directions at once.
//!
//! # Shape of the thing
//!
//! ```text
//!                    ┌──────────────── Session (Clone, Arc<Inner>) ─────────────────┐
//!   caller ─send─────▶ to_child: mpsc<String> ──▶ writer task ──▶ child stdin       │
//!   caller ─respond──▶      (sync, never awaits)                                     │
//!   caller ─interrupt▶ pending_control: id → oneshot ◀── reader task ◀── child stdout│
//!                    │ pending_perms:   id ↔ tool_use_id                             │
//!   caller ◀─events──── events: mpsc<Event> ◀────────────┘                           │
//!                    └──────────────────────────────────────────────────────────────┘
//! ```
//!
//! Two tasks, no locks held across an `.await`, and every map is drained on teardown. The
//! properties that matter, and why each is arranged the way it is:
//!
//! - **Answering a permission never blocks and never awaits.** [`Session::respond_permission`] is
//!   a plain `fn`: it resolves the key, serializes, and pushes onto an unbounded channel. That is
//!   what "resolvable out-of-band and arbitrarily late" costs — the decision arrives on some other
//!   task, possibly from another machine, possibly minutes later, and it must not need a runtime
//!   context or an await point to be delivered. The rejected alternative, an `async fn` that waits
//!   for the write to flush, would put the human's answer behind the child's stdin backpressure.
//!
//! - **Nothing waits forever on a dead child.** When the reader loop ends it drains
//!   `pending_control` (every waiter gets [`ClaudeError::ControlRequestAbandoned`]) and
//!   `pending_perms` (every prompt gets a
//!   [`Event::PermissionCancelled`] with [`PermissionCancelReason::SessionEnded`]). A hang here is
//!   indistinguishable from a slow model, which is exactly why it has to be impossible rather than
//!   unlikely.
//!
//! - **Inbound control requests we cannot serve are answered, not dropped.** The CLI blocks on
//!   them. Silence would look like a stalled tool call.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::error::{ClaudeError, Result};
use crate::options::ClaudeOptions;
use crate::permission::{PermissionCancelReason, PermissionKey, PermissionResult};
use crate::wire::{
    self, CanUseToolRequest, ControlOutcome, ControlRequestBody, Inbound, Message,
    OutboundControlResponse, Outbound, UserInput,
};

/// The last N bytes of the child's stderr kept for error messages.
///
/// 8 KiB, matching the order of magnitude the vendor SDK keeps. The reason for a bounded tail
/// rather than the whole thing: a child that fails at startup writes a paragraph, and a child that
/// runs for an hour with a noisy hook writes megabytes. Only the former is diagnostic, and it is
/// always at the end.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

/// A permission request the CLI is waiting on.
#[derive(Debug, Clone)]
pub struct PermissionRequest {
    /// The control-frame id. Answer with this, or with [`PermissionRequest::tool_use_id`] —
    /// [`PermissionKey`] explains why both exist.
    pub request_id: String,
    pub request: CanUseToolRequest,
}

impl PermissionRequest {
    pub fn tool_use_id(&self) -> &str {
        &self.request.tool_use_id
    }
}

/// What a session emits.
#[derive(Debug, Clone)]
pub enum Event {
    /// A conversation message. This is what CADRE's normalizer consumes.
    Message(Message),
    /// A tool wants permission. Nothing runs until [`Session::respond_permission`] is called with
    /// this request's id — or until it is withdrawn.
    PermissionRequest(PermissionRequest),
    /// A pending permission stopped being answerable. Anything showing a prompt for it must be
    /// torn down; a decision made after this arrives is reported as
    /// [`ClaudeError::UnknownPermissionRequest`].
    PermissionCancelled {
        request_id: String,
        tool_use_id: String,
        reason: PermissionCancelReason,
    },
    /// A frame arrived that this crate could not place. The runtime half of the drift alarm —
    /// see the module docs in [`crate::wire`] for the other two halves and what each can prove.
    WireDrift { reason: String, raw: Value },
    /// The child ended. Always the last event; the stream closes immediately after.
    Closed { status: Option<String>, stderr_tail: String },
}

/// The receiving half of a session's event stream.
///
/// A thin wrapper rather than a raw `mpsc::Receiver` so the channel type is not part of the public
/// contract, and rather than an `impl Stream` so the crate does not depend on `futures` to hide a
/// `recv()` loop.
pub struct Events {
    rx: mpsc::UnboundedReceiver<Event>,
}

impl std::fmt::Debug for Events {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Hand-written because `mpsc::UnboundedReceiver` is not `Debug` in a way worth printing;
        // what a reader of a log wants to know is only how far behind the consumer is.
        f.debug_struct("Events").field("queued", &self.rx.len()).finish()
    }
}

impl Events {
    /// The next event, or `None` once the session is finished.
    pub async fn next(&mut self) -> Option<Event> {
        self.rx.recv().await
    }
}

/// The result of an `interrupt` control request.
#[derive(Debug, Clone, Default)]
pub struct InterruptReceipt {
    /// Queued commands that survived the interrupt. Present only on builds advertising
    /// `interrupt_receipt_v1` (this one does); an older build answers with no `response` at all,
    /// which is an empty receipt rather than a failure.
    pub still_queued: Vec<String>,
}

/// Bidirectional index over in-flight permission requests. See [`PermissionKey`].
#[derive(Default)]
struct PermissionIndex {
    by_request: HashMap<String, String>,
    by_tool_use: HashMap<String, String>,
}

impl PermissionIndex {
    /// Insert, evicting any stale inverse first.
    ///
    /// The eviction is not paranoia about the happy path — two live asks never share a
    /// `tool_use_id`. It is about the *unhappy* one: a re-delivered or duplicated ask would leave
    /// `by_tool_use[t] -> r2` while `by_request` still held `r1 -> t`, and then cancelling `r1`
    /// would remove `by_tool_use[t]` and make `r2` permanently unanswerable through the only id a
    /// UI has. Keeping the two maps a strict bijection at every step makes a duplicate degrade to
    /// "the older ask is forgotten" — recoverable — instead of "a live ask is unreachable", which
    /// is a tool call that hangs until the session ends.
    fn insert(&mut self, request_id: &str, tool_use_id: &str) {
        if let Some(previous) = self.by_tool_use.insert(tool_use_id.to_string(), request_id.to_string()) {
            if previous != request_id {
                self.by_request.remove(&previous);
            }
        }
        if let Some(previous) = self.by_request.insert(request_id.to_string(), tool_use_id.to_string()) {
            if previous != tool_use_id {
                self.by_tool_use.remove(&previous);
            }
        }
    }

    /// Remove by either id, returning `(request_id, tool_use_id)`.
    fn take(&mut self, key: &PermissionKey) -> Option<(String, String)> {
        let request_id = match key {
            PermissionKey::Request(id) => id.clone(),
            PermissionKey::ToolUse(id) => self.by_tool_use.get(id)?.clone(),
        };
        let tool_use_id = self.by_request.remove(&request_id)?;
        // Only when it still points back at us. Without the check, removing one entry could evict
        // a *different* live ask's inverse — see `insert`.
        if self.by_tool_use.get(&tool_use_id).is_some_and(|r| *r == request_id) {
            self.by_tool_use.remove(&tool_use_id);
        }
        Some((request_id, tool_use_id))
    }

    fn drain(&mut self) -> Vec<(String, String)> {
        let out: Vec<(String, String)> = self.by_request.drain().collect();
        self.by_tool_use.clear();
        out
    }
}

struct Inner {
    to_child: mpsc::UnboundedSender<String>,
    pending_control: Mutex<HashMap<String, oneshot::Sender<ControlOutcome>>>,
    permissions: Mutex<PermissionIndex>,
    stderr_tail: Arc<Mutex<String>>,
    /// The `initialize` response, once it has arrived.
    initialize_result: Mutex<Option<Value>>,
    /// The `request_id` of the handshake `spawn` fired for us, so the reader can file its answer
    /// without a waiter. See `Session::spawn` for why there is no task holding that waiter.
    auto_initialize_id: Mutex<Option<String>>,
    child: Mutex<Option<tokio::process::Child>>,
    close_grace: std::time::Duration,
    /// "Refuse new writes." Set by `close()` **and** by the reader teardown, because a session
    /// whose child is gone must refuse writes just as firmly as one closed on purpose.
    closed: AtomicBool,
    /// "`close()` has already run." Separate from `closed` on purpose. Sharing one flag made
    /// `close()` a no-op whenever teardown had already set it — so a child that closed its stdout
    /// but did **not** exit skipped both the grace period and the kill, and could never be
    /// terminated at all. Two questions, two flags.
    ///
    /// **Honesty note: this split is now defence in depth and has no test of its own.** Once
    /// `teardown` was given a bounded wait and a kill of its own, the symptom above stopped being
    /// reachable through the public API — a mutation that merges the two flags back together makes
    /// no test fail (verified with the sweep in `mutation-sweep.py`). It is kept because one flag answering
    /// two unrelated questions is what allowed the bug in the first place, and because the
    /// alternative is a `close()` whose contract reads "does its work, unless something else
    /// happened to set a flag". Listed as untested rather than presented as fenced.
    close_started: AtomicBool,
}

/// A live `claude` session.
///
/// Cheap to clone (`Arc` inside) and every method takes `&self`, because the approval path and the
/// conversation path are different callers in the daemon and neither owns the other.
#[derive(Clone)]
pub struct Session {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Deliberately does not print the pending maps: they hold tool inputs, which are
        // model-authored and can contain file contents. A `Debug` that leaks a session's payload
        // into a log line is how secrets end up in bug reports.
        f.debug_struct("Session")
            .field("closed", &self.inner.closed.load(Ordering::SeqCst))
            .field(
                "pending_control",
                &self.inner.pending_control.lock().map(|m| m.len()).unwrap_or(0),
            )
            .finish_non_exhaustive()
    }
}

impl Session {
    /// Spawn the executable named by `options` and start driving it.
    ///
    /// Returns once the process exists and the tasks are running — **not** once it is ready. A
    /// failure to launch is reported here; a failure *after* launch (bad flag, missing credential)
    /// arrives as [`Event::Closed`] with the child's stderr tail, because that is when the CLI
    /// reports it.
    ///
    /// `async` despite awaiting nothing: it calls `tokio::spawn` three times, which panics outside
    /// a runtime, and an `async fn` is the signature that makes that requirement obvious at the call
    /// site. (clippy's pedantic `unused_async` flags this; the alternative — a sync `fn` that
    /// panics when called from the wrong place — trades a compile-time hint for a runtime one.)
    pub async fn spawn(options: ClaudeOptions) -> Result<(Session, Events)> {
        let args = options.build_args();
        let mut cmd = tokio::process::Command::new(&options.executable);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Without this, a panicking or cancelled caller leaks a `claude` process that holds an
            // API connection open and keeps writing to a pipe nobody reads. `close()` is the
            // orderly path; this is the one that runs when there is no orderly path.
            .kill_on_drop(true);
        if let Some(cwd) = &options.cwd {
            cmd.current_dir(cwd);
        }
        for (key, value) in wire::child_env_overrides() {
            match value {
                // `env_remove` rather than setting an empty string: the CLI (and Node, for the
                // shim builds) test these for presence, and an empty `DEBUG` is still present.
                None => {
                    cmd.env_remove(key);
                }
                Some(v) => {
                    if std::env::var_os(key).is_none() {
                        cmd.env(key, v);
                    }
                }
            }
        }
        // Caller's environment last, so an explicit override beats ours.
        for (key, value) in &options.env {
            cmd.env(key, value);
        }
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW. Without it a GUI-launched daemon flashes a console window per
            // spawn; the vendor SDK passes Node's `windowsHide` for the same reason.
            // `tokio::process::Command` has its own inherent `creation_flags` on Windows, so the
            // `std::os::windows::process::CommandExt` import that would be needed for a
            // `std::process::Command` is not just unnecessary here — it warns as unused.
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd.spawn().map_err(|source| ClaudeError::Spawn {
            path: options.executable.clone(),
            source,
        })?;
        let stdin = child.stdin.take().expect("stdin was piped");
        let stdout = child.stdout.take().expect("stdout was piped");
        let stderr = child.stderr.take().expect("stderr was piped");

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        tokio::spawn(collect_stderr(stderr, Arc::clone(&stderr_tail)));

        let (session, events) = Session::over_streams(
            stdin,
            stdout,
            Some(child),
            stderr_tail,
            options.close_grace,
        );

        if options.initialize {
            // Fired without waiting: the handshake's *response* is useful (models, commands,
            // account) but a session whose handshake is slow is not a session that failed to
            // spawn, so `spawn` must not block on it.
            //
            // And fired without a **task**, which is the part that took a second attempt. The
            // obvious `tokio::spawn(async move { session.initialize().await })` holds a strong
            // `Session` clone across an await on a response the child may never send — so a child
            // that hangs at startup pins `Inner` forever and defeats the `Weak` above. Instead the
            // request id is recorded and the reader files the answer when it arrives, so nothing
            // is holding anything.
            let request_id = uuid::Uuid::new_v4().to_string();
            *session.inner.auto_initialize_id.lock().expect("init id poisoned") =
                Some(request_id.clone());
            session.write_frame(&Outbound::ControlRequest {
                request_id,
                request: json!({"subtype": "initialize"}),
            })?;
        }
        Ok((session, events))
    }

    /// Drive a session over an arbitrary duplex instead of a child process.
    ///
    /// This is the seam the scripted tests use: a `tokio::io::duplex` pair lets a test *be* the
    /// CLI and replay recorded frames, including the ones that are painful to provoke from a real
    /// binary (a mid-request death, a cancel racing an answer). It is public rather than
    /// `#[cfg(test)]` because integration tests are a separate crate and cannot see private items
    /// — and because a caller who wants to drive `claude` over something other than a local pipe
    /// (a container exec, an ssh channel) needs exactly this and nothing else.
    pub fn over_streams<W, R>(
        stdin: W,
        stdout: R,
        child: Option<tokio::process::Child>,
        stderr_tail: Arc<Mutex<String>>,
        close_grace: std::time::Duration,
    ) -> (Session, Events)
    where
        W: AsyncWrite + Send + Unpin + 'static,
        R: AsyncRead + Send + Unpin + 'static,
    {
        let (to_child, to_child_rx) = mpsc::unbounded_channel::<String>();
        let (events_tx, events_rx) = mpsc::unbounded_channel::<Event>();

        let inner = Arc::new(Inner {
            to_child,
            pending_control: Mutex::new(HashMap::new()),
            permissions: Mutex::new(PermissionIndex::default()),
            stderr_tail,
            initialize_result: Mutex::new(None),
            auto_initialize_id: Mutex::new(None),
            child: Mutex::new(child),
            close_grace,
            closed: AtomicBool::new(false),
            close_started: AtomicBool::new(false),
        });

        tokio::spawn(writer_task(stdin, to_child_rx, Arc::downgrade(&inner)));
        // A **`Weak`**, and this is the difference between a clean teardown and a permanent leak.
        //
        // With a strong `Arc` the reader keeps `Inner` alive, `Inner` owns the `to_child` sender, the
        // sender keeps the writer alive, the writer never closes the child's stdin, the child never
        // sees EOF, the child never exits, and the reader never reaches EOF. Every clone of the
        // `Session` could be dropped and a `claude` process would sit there forever holding an API
        // connection — with `kill_on_drop` unable to help, because the `Child` lives in the `Inner`
        // that is being kept alive. Measured as a hang in a scripted test before the fix; see
        // `dropping_the_session_closes_the_childs_stdin` in `tests/session.rs`.
        //
        // With a `Weak`: dropping the last `Session` drops `Inner`, which drops the sender (ending
        // the writer, which shuts down stdin) *and* drops the `Child` (whose `kill_on_drop` fires).
        // Either path closes the child's stdout, which wakes the reader out of `next_line()`.
        tokio::spawn(reader_task(stdout, Arc::downgrade(&inner), events_tx));

        (Session { inner }, Events { rx: events_rx })
    }

    /// Queue a user turn.
    ///
    /// Not `async`: the frame goes onto an unbounded queue that the writer task drains in order.
    /// A caller that needs to know the CLI *received* it watches the event stream, which is the
    /// only honest acknowledgement anyway — a successful write to a pipe says nothing about the
    /// process on the other end.
    pub fn send_user_message(&self, text: impl Into<String>) -> Result<()> {
        self.write_frame(&Outbound::User(UserInput::text(text)))
    }

    /// Queue an already-shaped input frame.
    ///
    /// The escape hatch for input this crate does not model (content blocks, `shouldQuery: false`,
    /// priorities). Deliberately `Value`-shaped: modelling the whole input union would be a second
    /// copy of the vendor's types with nothing downstream reading it.
    pub fn send_raw(&self, frame: Value) -> Result<()> {
        self.write_line(serde_json::to_string(&frame)?)
    }

    /// Answer a pending tool-permission request.
    ///
    /// Callable from anywhere, at any time, and specifically: **long after the request arrived**.
    /// Verified against a real binary — an `allow` sent 70 s after the ask was accepted and the
    /// tool ran, with no CLI-side deadline in between. That is the property CADRE's multi-human
    /// approval depends on, so it is the property the live test asserts.
    ///
    /// Returns [`ClaudeError::UnknownPermissionRequest`] when nothing is pending under that key.
    /// That is a normal outcome, not a bug: the CLI withdraws requests
    /// ([`Event::PermissionCancelled`]) and a human on another machine can lose the race. It is an
    /// error rather than a silent success so the daemon can close the prompt instead of leaving a
    /// dead question on someone's screen.
    pub fn respond_permission(&self, key: PermissionKey, result: PermissionResult) -> Result<()> {
        let (request_id, tool_use_id) = self
            .inner
            .permissions
            .lock()
            .expect("permission index poisoned")
            .take(&key)
            .ok_or_else(|| {
                ClaudeError::UnknownPermissionRequest(match &key {
                    PermissionKey::Request(id) => format!("request_id {id}"),
                    PermissionKey::ToolUse(id) => format!("tool_use_id {id}"),
                })
            })?;

        // `toolUseID` is echoed because the vendor SDK does (`sdk.mjs`: the result is spread with
        // `toolUseID: e.request.tool_use_id`). It is *not* what correlates the answer — a response
        // sent without it was accepted — but sending what the vendor's own client sends is the
        // cheapest available insurance against a build that starts to care.
        let mut body = serde_json::to_value(&result)?;
        if let Value::Object(map) = &mut body {
            map.insert("toolUseID".into(), Value::String(tool_use_id));
        }
        self.write_frame(&Outbound::ControlResponse {
            response: OutboundControlResponse::Success {
                request_id,
                response: Some(body),
            },
        })
    }

    /// The `initialize` handshake: models, slash commands, account info.
    ///
    /// Sent automatically by [`Session::spawn`] unless [`ClaudeOptions::initialize`] is off.
    /// Calling it again re-runs the handshake, which the CLI permits.
    pub async fn initialize(&self) -> Result<Value> {
        let response = self.control_request("initialize", json!({"subtype": "initialize"})).await?;
        let value = response.unwrap_or(Value::Null);
        *self.inner.initialize_result.lock().expect("init lock poisoned") = Some(value.clone());
        Ok(value)
    }

    /// The stored `initialize` response, if it has arrived.
    pub fn initialize_result(&self) -> Option<Value> {
        self.inner.initialize_result.lock().expect("init lock poisoned").clone()
    }

    /// Stop the turn in flight, leaving the session usable.
    ///
    /// Two measured consequences the caller has to be ready for:
    ///
    /// 1. Any **pending permission request is withdrawn** — the CLI sends
    ///    `control_cancel_request` for it, which surfaces as [`Event::PermissionCancelled`].
    /// 2. The turn ends with `result.subtype = "error_during_execution"` and `is_error: true`.
    ///    That is the interrupt working, not a failure to report as one.
    pub async fn interrupt(&self) -> Result<InterruptReceipt> {
        let response = self.control_request("interrupt", json!({"subtype": "interrupt"})).await?;
        // Absent is fine — an older build without `interrupt_receipt_v1` answers with no body, and
        // that is an empty receipt, not a failure. Present-but-unreadable is NOT fine: coercing
        // `{"still_queued": 42}` into an empty list would report "nothing was queued" for a frame
        // we could not read, which is drift disguised as a result.
        let still_queued = match response.as_ref().and_then(|v| v.get("still_queued")) {
            None => Vec::new(),
            Some(Value::Array(items)) => {
                let queued: Vec<String> =
                    items.iter().filter_map(Value::as_str).map(str::to_string).collect();
                if queued.len() != items.len() {
                    return Err(ClaudeError::ControlRequestFailed {
                        subtype: "interrupt".into(),
                        message: format!(
                            "still_queued contains {} entries that are not strings",
                            items.len() - queued.len()
                        ),
                    });
                }
                queued
            }
            Some(other) => {
                return Err(ClaudeError::ControlRequestFailed {
                    subtype: "interrupt".into(),
                    message: format!("still_queued is not an array: {other}"),
                })
            }
        };
        Ok(InterruptReceipt { still_queued })
    }

    /// Change the model for subsequent turns without restarting the process — the T0 tier of a
    /// rebind (DESIGN.md §4.1). `None` resets to the session default.
    ///
    /// # What this can and cannot tell you
    ///
    /// It reports the one failure the protocol exposes: a build that does not know the
    /// `set_model` subtype answers `control_response/error` with
    /// `Unsupported control request subtype: set_model`, which arrives here as
    /// [`ClaudeError::ControlRequestFailed`] with [`ClaudeError::is_unsupported`] true. That is the
    /// Rust equivalent of the TS adapter's `typeof this.query.setModel !== "function"` throw, and
    /// it exists for the same reason: **a T0 that cannot happen must become a reported T1, never a
    /// silent nothing.**
    ///
    /// It cannot tell you the model *exists*. Measured on claude 2.1.218: `set_model` with
    /// `"no-such-model-xyz"` returned `{"subtype":"success"}` and echoed
    /// `<local-command-stdout>Set model to no-such-model-xyz</local-command-stdout>` as a replayed
    /// user message. The invalid name is not rejected until a turn actually runs. A caller that
    /// needs validation must check against the `models` list from
    /// [`Session::initialize_result`] first — this crate does not do it, because a hardcoded list
    /// here would go stale between vendor releases and start refusing models that work.
    pub async fn set_model(&self, model: Option<&str>) -> Result<()> {
        let mut request = json!({"subtype": "set_model"});
        if let Some(model) = model {
            request["model"] = Value::String(model.to_string());
        }
        self.control_request("set_model", request).await?;
        Ok(())
    }

    /// Send an arbitrary control request and await its response.
    ///
    /// `subtype` is passed separately even though it is inside `request`, because it is what the
    /// error messages name — a failure that says "the set_model control request was refused" is
    /// actionable and one that says "a control request was refused" is not.
    pub async fn control_request(&self, subtype: &str, request: Value) -> Result<Option<Value>> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        // A v4 UUID rather than the vendor SDK's `Math.random().toString(36).substring(2,13)`.
        // The vendor's id is ~57 bits from a non-cryptographic PRNG; ours costs nothing more and
        // cannot collide across a long-lived daemon's sessions. The CLI treats it as an opaque
        // string — it echoes ours back verbatim, verified with the literal id `init-1`.
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.inner
            .pending_control
            .lock()
            .expect("pending control poisoned")
            .insert(request_id.clone(), tx);

        if let Err(e) = self.write_frame(&Outbound::ControlRequest {
            request_id: request_id.clone(),
            request,
        }) {
            self.inner
                .pending_control
                .lock()
                .expect("pending control poisoned")
                .remove(&request_id);
            return Err(e);
        }

        match rx.await {
            Ok(ControlOutcome::Success { response, .. }) => Ok(response),
            Ok(ControlOutcome::Error { error, .. }) => Err(ClaudeError::ControlRequestFailed {
                subtype: subtype.to_string(),
                message: error,
            }),
            // The sender is dropped only by the reader's teardown, which is the child going away
            // with this question unanswered. Never a hang, always a report.
            Err(_) => Err(ClaudeError::ControlRequestAbandoned { subtype: subtype.to_string() }),
        }
    }

    /// End the session: close stdin, give the child [`ClaudeOptions::close_grace`] to exit, then
    /// kill it.
    ///
    /// Idempotent. Does **not** interrupt first — that is the caller's decision, because an
    /// interrupt costs a round-trip on a child that is about to die anyway, and CADRE's `stop()`
    /// already issues one explicitly when it wants the turn stopped cleanly.
    ///
    /// The order matters. Closing stdin first is what lets the CLI exit *cleanly* (verified: it
    /// flushes its final frames and exits 0 within ~200 ms). Killing first would leave the
    /// transcript file mid-write, which is the file the mirror/tail path later reads.
    ///
    /// Frames already queued are still delivered: the writer drains its queue in order and only
    /// then sees the shutdown sentinel, so a permission answered microseconds before `close()`
    /// still reaches the CLI. Only *new* writes are refused.
    ///
    /// **Known wart:** this takes the `Child` in order to enforce the grace period, so the
    /// [`Event::Closed`] the reader emits usually carries `status: None` on the orderly path — the
    /// two race and `close()` normally wins. The status matters when a child dies *unexpectedly*,
    /// and in that case the reader owns the `Child` and reports it correctly, so the gap is in the
    /// case where the answer is always "exit 0". Recorded rather than papered over with a shared
    /// status slot that would still lose the race most of the time.
    pub async fn close(&self) -> Result<()> {
        if self.inner.close_started.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        self.inner.closed.store(true, Ordering::SeqCst);
        // Ending the writer task is what drops the child's stdin handle and gives the CLI its EOF.
        // There is no explicit "close stdin" call because the writer owns that handle — one owner,
        // so there is nothing to race.
        self.close_writer();

        let mut guard = self.inner.child.lock().expect("child lock poisoned").take();
        if let Some(child) = guard.as_mut() {
            match tokio::time::timeout(self.inner.close_grace, child.wait()).await {
                Ok(Ok(_)) => {}
                // Either the wait failed or the grace expired. Both mean the same thing here: this
                // process is not our problem any more, and a daemon shutting down must not block
                // on a child that will not leave.
                //
                // The kill result is **reported**, not discarded. A failed kill is the one outcome
                // where "the child is gone" is false, and a `close()` that returns `Ok` while a
                // `claude` process survives is exactly the silent lie this crate refuses elsewhere.
                // (An already-exited child is not an error: tokio kills a reaped process happily.)
                _ => child.kill().await?,
            }
        }
        Ok(())
    }

    /// Ends the writer task with an in-band sentinel.
    ///
    /// `UnboundedSender` has no `close()`, and the channel ends only when every sender drops — but
    /// the sender lives in `Inner`, which outlives this call for as long as any clone of the
    /// `Session` exists. The rejected alternative was wrapping the sender in an `Option<Mutex<…>>`
    /// so it could be dropped on demand, which adds a lock to the hot path (`respond_permission`)
    /// to serve one code path that runs once. So the sentinel: an **empty line**, which no legal
    /// JSON frame can be, and which the writer treats as "return".
    fn close_writer(&self) {
        let _ = self.inner.to_child.send(String::new());
    }

    fn write_frame(&self, frame: &Outbound) -> Result<()> {
        self.write_line(serde_json::to_string(frame)?)
    }

    /// Queue one line — and refuse to claim success for a line that may have been discarded.
    ///
    /// The re-check after the send is the whole point. `close()` sets `closed` and *then* queues
    /// its shutdown sentinel, so this interleaving exists: we read `closed == false`, `close()`
    /// flips it and queues the sentinel, we queue our line *behind* the sentinel, and the writer
    /// stops at the sentinel without ever writing us. Checking once would return `Ok` for a frame
    /// nobody sent — and when that frame is a permission answer, the daemon believes an approval
    /// was delivered that the CLI never saw.
    ///
    /// Reading the flag again after the send closes that, at the cost of a false negative in the
    /// mirror-image interleaving (our line lands *before* the sentinel and is written, but we still
    /// report `Closed`). That direction is the safe one: "I am not sure this was delivered" is
    /// recoverable; "it was delivered" when it was not is not.
    fn write_line(&self, line: String) -> Result<()> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        self.inner.to_child.send(line).map_err(|_| ClaudeError::Closed)?;
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(ClaudeError::Closed);
        }
        Ok(())
    }
}

/// Drains the outbound queue onto the child's stdin.
///
/// Owns the stdin handle outright, so "close stdin" is expressible as "this task returns" and
/// there is no second owner to race with. The empty-string sentinel is the shutdown signal — a
/// legal JSON line is never empty, so it cannot be confused with a frame.
async fn writer_task<W: AsyncWrite + Unpin>(
    mut stdin: W,
    mut rx: mpsc::UnboundedReceiver<String>,
    weak: Weak<Inner>,
) {
    let mut write_failed = false;
    while let Some(line) = rx.recv().await {
        if line.is_empty() {
            break;
        }
        // A write failure normally means the child exited, and the reader reports *that* with the
        // exit status and the stderr tail — so the diagnosis is not duplicated here.
        //
        // But "normally" is not "always". Stdin can fail while stdout stays open (a half-closed
        // pipe, an `over_streams` transport whose two directions are independent), and then the
        // reader never wakes, nobody sets `closed`, and a control request issued a moment earlier
        // waits for an answer that can no longer be asked for. So the failure is *recorded* here
        // and acted on below: not a second diagnosis, just the one thing only this task knows.
        if stdin.write_all(line.as_bytes()).await.is_err()
            || stdin.write_all(b"\n").await.is_err()
            || stdin.flush().await.is_err()
        {
            write_failed = true;
            break;
        }
    }
    // Explicit rather than implicit: this is the child's EOF, and it is the only clean way to end
    // a `--input-format stream-json` session.
    let _ = stdin.shutdown().await;

    if write_failed {
        if let Some(inner) = weak.upgrade() {
            inner.closed.store(true, Ordering::SeqCst);
            // Same drain-then-drop as `teardown`: the lock is released before the senders are
            // dropped, so a woken waiter cannot deadlock against us on its way back in.
            let abandoned: Vec<oneshot::Sender<ControlOutcome>> = inner
                .pending_control
                .lock()
                .expect("pending control poisoned")
                .drain()
                .map(|(_, tx)| tx)
                .collect();
            drop(abandoned);
        }
    }
}

/// Parses the child's stdout and dispatches every frame.
async fn reader_task<R: AsyncRead + Unpin>(
    stdout: R,
    weak: Weak<Inner>,
    events: mpsc::UnboundedSender<Event>,
) {
    let mut lines = BufReader::new(stdout).lines();
    loop {
        // The only `.await` in this loop happens *before* the `Weak` is upgraded, so the strong
        // reference never spans a suspension point and never keeps `Inner` alive across an idle
        // wait. Everything after the upgrade is synchronous — every dispatch is a channel `send`.
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => break,
            // A read error on the child's stdout is the child going away; the teardown below turns
            // it into the one report everybody gets.
            Err(_) => break,
        };
        let Some(inner) = weak.upgrade() else {
            // Every `Session` clone is gone; `Inner`'s drop has already killed the child. `break`
            // rather than `return` so this exits through `teardown` like every other path — a
            // caller who kept `Events` after dropping the `Session` still gets its `Closed`, which
            // is what makes "`Closed` is always the last event" true rather than usually true.
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                // Not fatal. Something wrote to the child's stdout that is not the protocol — a
                // stray `console.log` in a plugin, a shell banner — and the session is otherwise
                // fine. Reported so it is visible, then skipped.
                let _ = events.send(Event::WireDrift {
                    reason: format!("not JSON: {e}"),
                    raw: Value::String(truncate(&line, 512)),
                });
                continue;
            }
        };

        match Inbound::from_value(value) {
            Inbound::KeepAlive => {}
            Inbound::Message(message) => {
                let _ = events.send(Event::Message(message));
            }
            Inbound::ControlResponse(response) => {
                let outcome = response.response;
                let pending = inner
                    .pending_control
                    .lock()
                    .expect("pending control poisoned")
                    .remove(outcome.request_id());
                match pending {
                    Some(tx) => {
                        // `send` fails only when the waiter has already gone away (its future was
                        // dropped mid-flight). Nothing to do about that, and nothing lost.
                        let _ = tx.send(outcome);
                    }
                    None => {
                        // The waiterless handshake `spawn` fired: file the answer, and report a
                        // failed handshake rather than swallowing it. Checked before the drift path
                        // because it is the one unmatched response that is entirely expected.
                        let is_auto_initialize = inner
                            .auto_initialize_id
                            .lock()
                            .expect("init id poisoned")
                            .as_deref()
                            == Some(outcome.request_id());
                        if is_auto_initialize {
                            *inner.auto_initialize_id.lock().expect("init id poisoned") = None;
                            match outcome {
                                ControlOutcome::Success { response, .. } => {
                                    *inner
                                        .initialize_result
                                        .lock()
                                        .expect("init lock poisoned") =
                                        Some(response.unwrap_or(Value::Null));
                                }
                                ControlOutcome::Error { error, .. } => {
                                    let _ = events.send(Event::WireDrift {
                                        reason: format!("initialize handshake failed: {error}"),
                                        raw: Value::Null,
                                    });
                                }
                            }
                            continue;
                        }
                        // Otherwise: a response to a request we do not remember. The vendor SDK
                        // keeps a bounded cache of these to cover a race in its own re-attach flow;
                        // we have no re-attach, so an unmatched response can only mean drift, and
                        // saying so is more useful than caching it for a waiter that will never
                        // exist.
                        let _ = events.send(Event::WireDrift {
                            reason: format!(
                                "control_response for unknown request_id {}",
                                outcome.request_id()
                            ),
                            raw: Value::Null,
                        });
                    }
                }
            }
            Inbound::ControlRequest(request) => match request.request {
                ControlRequestBody::CanUseTool(ask) => {
                    let tool_use_id = ask.tool_use_id.clone();
                    let request_id = request.request_id.clone();
                    // The index insert and the publication happen under **one** lock hold. Both are
                    // non-blocking (a map write and an unbounded `send`), so nothing is awaited
                    // while it is held.
                    //
                    // Splitting them opened a real window: the `tool_use_id` is already public by
                    // this point — it arrived on the `assistant` frame's `tool_use` block moments
                    // earlier — so a caller that auto-approves from that block could answer between
                    // the insert and the publish. `respond_permission` would succeed, and *then*
                    // this task would publish an approval prompt for a question already answered.
                    // Holding the lock across both makes the responder wait, so it can only observe
                    // the entry after the event is out.
                    let delivered = {
                        let mut index = inner.permissions.lock().expect("permission index poisoned");
                        index.insert(&request_id, &tool_use_id);
                        let sent = events
                            .send(Event::PermissionRequest(PermissionRequest {
                                request_id: request_id.clone(),
                                request: *ask,
                            }))
                            .is_ok();
                        if !sent {
                            index.take(&PermissionKey::Request(request_id.clone()));
                        }
                        sent
                    };
                    if !delivered {
                        // The consumer dropped `Events`. Nobody will ever learn this request
                        // exists, and the CLI is blocked on it — so it is answered here, and
                        // answered **closed**. A gate whose approver has gone away must not become
                        // an open gate; the tool does not run and the model is told why.
                        let frame = Outbound::ControlResponse {
                            response: OutboundControlResponse::Success {
                                request_id,
                                response: serde_json::to_value(PermissionResult::deny(
                                    "denied: no approver is attached to this session",
                                ))
                                .ok(),
                            },
                        };
                        if let Ok(line) = serde_json::to_string(&frame) {
                            let _ = inner.to_child.send(line);
                        }
                    }
                }
                ControlRequestBody::Other(raw) => {
                    // The CLI is *blocking* on this. Answering with the vendor SDK's own wording
                    // for an unservable subtype is what keeps a hook or elicitation request we do
                    // not implement from looking like a stalled tool call.
                    let subtype = raw
                        .get("subtype")
                        .and_then(Value::as_str)
                        .unwrap_or("<none>")
                        .to_string();
                    let frame = Outbound::ControlResponse {
                        response: OutboundControlResponse::Error {
                            request_id: request.request_id,
                            error: format!("Unsupported control request subtype: {subtype}"),
                        },
                    };
                    if let Ok(line) = serde_json::to_string(&frame) {
                        let _ = inner.to_child.send(line);
                    }
                    let _ = events.send(Event::WireDrift {
                        reason: format!("unserved inbound control request subtype {subtype}"),
                        raw,
                    });
                }
            },
            Inbound::ControlCancel { request_id } => {
                let taken = inner
                    .permissions
                    .lock()
                    .expect("permission index poisoned")
                    .take(&PermissionKey::Request(request_id.clone()));
                if let Some((request_id, tool_use_id)) = taken {
                    let _ = events.send(Event::PermissionCancelled {
                        request_id,
                        tool_use_id,
                        reason: PermissionCancelReason::CancelledByCli,
                    });
                }
            }
            Inbound::Unmodelled { reason, raw } => {
                // A frame we could not place is normally just noise to report. Two kinds are not:
                // a control frame that failed to parse still has somebody blocked on it, and
                // leaving it as a log line turns a parse miss into a hang.
                //
                // Both cases are reachable from a single additive vendor change — a third
                // `control_response` subtype, or a required field renamed on `can_use_tool` — which
                // is the most likely kind of drift there is.
                match raw.get("type").and_then(Value::as_str) {
                    // Somebody is awaiting this. Fail the waiter instead of letting it sit until
                    // the process exits.
                    Some("control_response") => {
                        if let Some(id) = raw
                            .get("response")
                            .and_then(|r| r.get("request_id"))
                            .and_then(Value::as_str)
                        {
                            let pending = inner
                                .pending_control
                                .lock()
                                .expect("pending control poisoned")
                                .remove(id);
                            if let Some(tx) = pending {
                                let _ = tx.send(ControlOutcome::Error {
                                    request_id: id.to_string(),
                                    error: format!("unreadable control response: {reason}"),
                                });
                            }
                        }
                    }
                    // The CLI is blocked on this. Answer it, even though we could not read it.
                    Some("control_request") => {
                        if let Some(id) = raw.get("request_id").and_then(Value::as_str) {
                            let frame = Outbound::ControlResponse {
                                response: OutboundControlResponse::Error {
                                    request_id: id.to_string(),
                                    error: format!("unreadable control request: {reason}"),
                                },
                            };
                            if let Ok(line) = serde_json::to_string(&frame) {
                                let _ = inner.to_child.send(line);
                            }
                        }
                    }
                    _ => {}
                }
                let _ = events.send(Event::WireDrift { reason, raw });
            }
        }
    }

    teardown(weak, events).await;
}

/// Everything that must happen exactly once when the child's stdout ends.
///
/// The order is load-bearing: waiters and prompts are released **before** `Closed` is emitted, so
/// a consumer that tears its state down on `Closed` cannot observe a permission it can no longer
/// answer.
async fn teardown(weak: Weak<Inner>, events: mpsc::UnboundedSender<Event>) {
    let Some(inner) = weak.upgrade() else {
        // The session was dropped rather than closed. There are no waiters to release and no maps
        // to drain — but a caller may still hold `Events`, so it is still told the session is over.
        let _ = events.send(Event::Closed { status: None, stderr_tail: String::new() });
        return;
    };
    inner.closed.store(true, Ordering::SeqCst);

    // Dropping each sender is what wakes its waiter with `ControlRequestAbandoned`. Written as an
    // explicit drain-then-drop rather than `.clear()` so that the lock is released before the
    // senders are dropped: a waiter woken while we still hold the lock could immediately re-enter
    // `control_request` and deadlock against us.
    let abandoned: Vec<oneshot::Sender<ControlOutcome>> = inner
        .pending_control
        .lock()
        .expect("pending control poisoned")
        .drain()
        .map(|(_, tx)| tx)
        .collect();
    drop(abandoned);

    let orphaned = inner.permissions.lock().expect("permission index poisoned").drain();
    for (request_id, tool_use_id) in orphaned {
        let _ = events.send(Event::PermissionCancelled {
            request_id,
            tool_use_id,
            reason: PermissionCancelReason::SessionEnded,
        });
    }

    // End the writer, so a child that exited on its own does not leave this task parked in
    // `rx.recv()` for as long as the caller keeps a `Session` handle. Cheap and idempotent: the
    // sentinel is an empty line, which the writer already treats as "return", and a writer that has
    // already returned simply never reads it.
    let _ = inner.to_child.send(String::new());

    // Taken *out* of the mutex before awaiting. A `std::sync::MutexGuard` held across an `.await`
    // makes the future `!Send`, so this would not even compile inside `tokio::spawn` — and the
    // version that does compile (a `tokio::sync::Mutex`) would let `close()` block here on a child
    // that never exits.
    let mut child = inner.child.lock().expect("child lock poisoned").take();
    // **Bounded.** Stdout closing does not prove the process ended, and an unbounded `wait()` here
    // was a genuine trap: this task holds the strong `Arc<Inner>` *and* the `Child`, so a child
    // that closed stdout and then hung would be un-killable — `close()` could not reach the handle,
    // `Inner` could never drop, and `kill_on_drop` could never fire. `Closed` would never be
    // emitted either. Waiting `close_grace` and then killing turns that into a bounded shutdown.
    let status = match child.as_mut() {
        Some(child) => match tokio::time::timeout(inner.close_grace, child.wait()).await {
            Ok(Ok(status)) => Some(status.to_string()),
            Ok(Err(_)) => None,
            Err(_) => {
                let _ = child.kill().await;
                Some("killed after close_grace elapsed with stdout already closed".to_string())
            }
        },
        None => None,
    };
    let stderr_tail = inner.stderr_tail.lock().expect("stderr lock poisoned").clone();
    let _ = events.send(Event::Closed { status, stderr_tail });
}

async fn collect_stderr<R: AsyncRead + Unpin>(stderr: R, tail: Arc<Mutex<String>>) {
    let mut reader = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        let mut guard = tail.lock().expect("stderr lock poisoned");
        guard.push_str(&line);
        guard.push('\n');
        if guard.len() > STDERR_TAIL_BYTES * 2 {
            let cut = guard.len() - STDERR_TAIL_BYTES;
            // Cut on a char boundary — the CLI's stderr is UTF-8 and its warnings contain `⚠`, so
            // a byte-offset slice is a real panic and not a theoretical one.
            let cut = (cut..guard.len())
                .find(|i| guard.is_char_boundary(*i))
                .unwrap_or(guard.len());
            *guard = guard[cut..].to_string();
        }
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let end = (0..=max).rev().find(|i| s.is_char_boundary(*i)).unwrap_or(0);
    format!("{}…", &s[..end])
}
