//! The client side of the local WebSocket link. Port of `packages/transport/src/client.ts`.
//!
//! # Why `connect()` and `close()` are `fn`s that return futures
//!
//! Both do work *synchronously at the call site* in the TypeScript, and both are relied upon for
//! it:
//!
//! - `connect()` assigns `this.socket` before it awaits anything, which is what makes a `send()`
//!   issued microseconds later land in the pending buffer instead of being dropped. Its own test
//!   depends on the ordering: `client.connect()` is called **without** `await`, then two commands
//!   are sent, then the socket opens and both arrive in order.
//! - `close()` sets `closeAnnounced` before it awaits, which is what makes the `close` event that
//!   its own `socket.close()` provokes *not* be reported to `onClose` subscribers.
//!
//! An `async fn` runs none of its body until first poll, so either would have become a race. A
//! plain `fn` that mutates and then returns a future reproduces the TypeScript's ordering exactly.
//!
//! # The state machine, and what each state means for `send`
//!
//! ```text
//!   Idle ──connect()──▶ Connecting ──socket opens──▶ Open ──peer closes / close()──▶ Closed
//!    │                      │                                                          ▲
//!    │ send: dropped        │ send: buffered                    send: dropped ─────────┘
//!    │                      └── connect fails ──────────────────────────────────────────
//! ```
//!
//! `Connecting` buffers because `WebSocket.send` throws `InvalidStateError` while the handshake is
//! in flight and a caller has no reasonable way to know. That throw escaped a React mount effect
//! and unmounted the whole tree, so the app came up blank whenever a session panel attached during
//! boot. Buffering rather than dropping, because the racing command is usually a `session.attach` —
//! a dropped one leaves a panel that never receives its transcript, which is a subtler failure than
//! the crash it replaced.
//!
//! `Closed` drops rather than buffers, and so does a failed connect: the next socket is a
//! *different connection*, and replaying a dead session's commands onto it would re-issue its work.
//!
//! `Idle` drops too, which is the TypeScript's `if (!socket) return;`. This is the one behaviour
//! ported despite being arguably wrong — the same argument that justifies buffering in `Connecting`
//! justifies it one instant earlier — because changing it would make the Rust and TypeScript
//! clients disagree about whether a pre-connect command is delivered.
//!
//! # Two consequences of `connect()` returning a future the caller owns
//!
//! Both are Rust-only, both were raised in review, and both are accepted rather than fixed:
//!
//! - **Dropping the returned future without awaiting it leaves the client in `Connecting`.** The
//!   state change happens at call time and the dial happens at first poll, so a caller that
//!   abandons the future cancels the dial and leaves nothing to flush the buffer — `send` then
//!   accumulates. `close()` is the recovery and does the right thing (it moves to `Closed`,
//!   dropping the buffer). Not fixed, because the alternative is spawning the dial eagerly, which
//!   would make `connect()` uncancellable and leak a task for a caller who changed their mind.
//!   The connect *deadline* also starts at first poll for the same reason, where the TypeScript's
//!   starts at the call.
//! - **`close()` cannot cancel a dial the caller's future owns.** It marks the client `Closed` and
//!   returns; when the abandoned attempt finishes it finds the state is no longer `Connecting`,
//!   aborts the socket it just opened, and returns `Ok(())`. So the socket is dropped, but a beat
//!   later than `close()` returned. The TypeScript's `close()` during a connect is worse in a
//!   different way: its connect promise has no rejection path for a close and simply never settles.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use bytes::Bytes;
use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, DaemonProtocolMismatch,
};
use futures::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use crate::binary_frame::{decode_binary_frame, encode_binary_frame};
use crate::frame::{decode_daemon_frame, encode_client_command};
use crate::host::{EventHandler, Subscription};
use crate::session_transport::{
    BinaryHandler, BoxFuture, CloseHandler, SessionTransport, TransportCloseInfo, TransportInfo,
    TransportMode,
};
use crate::version::{PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_MISMATCH_HINT};

/// Generous for a loopback daemon, short enough that a UI can report the failure.
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 10_000;

/// How long a graceful close may take before the connection is dropped outright.
pub const CLOSE_HANDSHAKE_GRACE_MS: u64 = 1_000;

/// What a connection attempt can fail with.
///
/// The two message strings are the TypeScript's, verbatim, because a UI that already matches on
/// them exists.
#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    /// Neither an open nor a failure arrived within the window. Distinct from [`Self::Connect`]:
    /// something answered the TCP connect and then said nothing, which is a squatter or a firewall
    /// rather than an absent daemon.
    #[error("connection to {url} timed out after {timeout_ms}ms")]
    Timeout {
        /// The URL that was dialled.
        url: String,
        /// The window that elapsed.
        timeout_ms: u64,
    },
    /// The handshake was refused or failed.
    #[error("websocket connection error")]
    Connect(#[source] tokio_tungstenite::tungstenite::Error),
    /// The peer's certificate was refused, or the URL could not be reached with the TLS this build
    /// has.
    ///
    /// Separate from [`Self::Connect`] on purpose: a certificate this client will not accept is
    /// **not** a transient network fault, and a caller that retried it on the same schedule as a
    /// dropped connection would present a misconfiguration as an outage. It also carries the
    /// reason, because "the daemon is not running" and "the daemon's certificate is signed by a CA
    /// this process does not trust" are the same `websocket connection error` otherwise.
    #[error("TLS to {url} was refused: {detail}")]
    Tls {
        /// The URL that was dialled.
        url: String,
        /// The certificate/trust/proxy failure, as rustls or this crate's policy described it.
        detail: String,
    },
    /// The far side answered and said no, for a reason that is not a socket fault.
    ///
    /// Added for [`crate::SessionTransport`] implementations that connect through something other
    /// than a bare WebSocket dial — the relay transport authenticates over REST, joins a room, and
    /// fetches key grants before it is usable, and every one of those can refuse a connection that
    /// TCP and TLS both completed. Folding those into [`Self::Connect`] would mean inventing a
    /// `tungstenite::Error` for "the relay denied `machine.join`", which reads as a protocol fault
    /// in this client rather than a decision the relay made.
    #[error("connection to {url} was refused: {detail}")]
    Refused {
        /// What was being connected to — a relay origin, not necessarily a WebSocket URL.
        url: String,
        /// What refused it, and why.
        detail: String,
    },
}

/// Options for [`TransportClient`].
#[derive(Clone, Copy, Debug)]
pub struct TransportClientOptions {
    /// How long [`TransportClient::connect`] waits before giving up. See
    /// [`DEFAULT_CONNECT_TIMEOUT_MS`].
    pub connect_timeout_ms: u64,
}

impl Default for TransportClientOptions {
    fn default() -> Self {
        Self {
            connect_timeout_ms: DEFAULT_CONNECT_TIMEOUT_MS,
        }
    }
}

/// A set of registered callbacks, with an id per registration so unsubscribing is exact.
///
/// A `Vec` rather than a `HashMap`: these sets hold single digits of handlers, iteration order is
/// the registration order the TypeScript's `Set` also guarantees, and a linear removal of one
/// element from a list of five is not a cost worth a hash of.
struct HandlerSet<H> {
    next_id: AtomicU64,
    entries: Mutex<Vec<(u64, H)>>,
}

impl<H: Clone + Send + 'static> HandlerSet<H> {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            entries: Mutex::new(Vec::new()),
        }
    }

    fn add(self: &Arc<Self>, handler: H) -> Subscription {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.entries
            .lock()
            .expect("handler set poisoned")
            .push((id, handler));
        let weak = Arc::downgrade(self);
        Subscription::new(move || {
            if let Some(set) = weak.upgrade() {
                set.entries
                    .lock()
                    .expect("handler set poisoned")
                    .retain(|(each, _)| *each != id);
            }
        })
    }

    /// A snapshot, because a handler is free to unsubscribe — or subscribe — from inside itself,
    /// and iterating the live list under its own lock would deadlock on the first one that does.
    fn snapshot(&self) -> Vec<H> {
        self.entries
            .lock()
            .expect("handler set poisoned")
            .iter()
            .map(|(_, handler)| handler.clone())
            .collect()
    }
}

enum Conn {
    Idle,
    Connecting {
        pending: Vec<ClientCommand>,
    },
    Open {
        outbox: mpsc::UnboundedSender<Outgoing>,
        task: JoinHandle<()>,
    },
    Closed,
}

enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

struct Inner {
    url: String,
    connect_timeout: Duration,
    /// How a `wss://` peer's certificate is verified. Unused for a `ws://` URL, which is still the
    /// overwhelming majority of this client's traffic (the loopback daemon link).
    tls: crate::tls::TlsPolicy,
    /// The resolved trust decision, computed at most once.
    ///
    /// Resolving reads the platform trust store, which is milliseconds and a pile of syscalls;
    /// doing it per dial would put that on every reconnect. Caching the `Err` too is deliberate: a
    /// policy that cannot produce anchors is a configuration problem, and re-reading the store on
    /// each attempt to get the same answer just makes the failure slower. The cost, stated because
    /// it is real: a root added to the machine's store after this client was built is not picked
    /// up until a new client is built. Rebuilding the `TransportClient` is the refresh.
    ///
    /// The whole [`crate::tls::TrustDecision`] is kept rather than just the connector, because its
    /// `refusal_note` is what turns a later "UnknownIssuer" into a sentence that says whether this
    /// process ever managed to read the machine's trust store.
    trust: std::sync::OnceLock<Result<crate::tls::TrustDecision, crate::tls::TlsError>>,
    conn: Mutex<Conn>,
    events: Arc<HandlerSet<EventHandler>>,
    binaries: Arc<HandlerSet<BinaryHandler>>,
    closes: Arc<HandlerSet<CloseHandler>>,
    /// Guards [`Inner::announce_close`]: one notification per connection, and none once
    /// [`TransportClient::close`] has been called. A socket produces both an error and a close for
    /// a single failure, and a peer-initiated close is also what `close()` provokes — a caller told
    /// about all three would treat a connection it hung up on as one that died under it.
    close_announced: AtomicBool,
    /// Which connection attempt is current.
    ///
    /// Every path that writes a *terminal* state — a failed dial, and a connection task on its way
    /// out — carries the generation it belongs to and stands down if it is no longer the current
    /// one. Without it a slow attempt A, finishing after a fresh attempt B has opened, writes
    /// `Conn::Closed` over B's `Conn::Open`: the socket stays up, its sender is dropped, and every
    /// later `send` is silently discarded on a connection that looks alive. The same overwrite
    /// happens on a plain reconnect, where the previous task's exit races the new attempt.
    ///
    /// The TypeScript has no counterpart because its handlers close over `socket` and compare
    /// against `this.socket`; a generation counter is the same identity test where there is no
    /// object to compare.
    generation: AtomicU64,
    /// Set when the daemon refused this connection for protocol skew — either because it sent a
    /// `daemon.protocol.mismatch` event, or because the close code was
    /// [`PROTOCOL_MISMATCH_CLOSE_CODE`]. Either signal alone is enough, which is the point: a
    /// refusal stays legible whether the client reads events or only watches the socket, and it is
    /// never confused with a network failure (no dropped connection produces 4426).
    refusal: Mutex<Option<DaemonProtocolMismatch>>,
}

/// The direct WebSocket client.
///
/// `Clone` is a handle clone: every clone drives the same connection. When the **last** one is
/// dropped the connection task's outbox sender goes with it and the task tears the socket down —
/// something the TypeScript cannot offer, where a dropped reference leaves a live socket rooted by
/// the runtime until GC. Documented rather than hidden because it changes what "forgetting the
/// client" does.
#[derive(Clone)]
pub struct TransportClient {
    inner: Arc<Inner>,
}

impl TransportClient {
    /// Build a client for `url`. Nothing is dialled until [`Self::connect`].
    ///
    /// A `wss://` URL is verified against the machine's trust store
    /// ([`crate::tls::TlsPolicy::default`]). Use [`Self::with_tls`] to say otherwise.
    #[must_use]
    pub fn new(url: impl Into<String>, options: TransportClientOptions) -> Self {
        Self::with_tls(url, options, crate::tls::TlsPolicy::default())
    }

    /// Build a client with an explicit TLS trust policy.
    ///
    /// A separate constructor rather than a field on [`TransportClientOptions`] for a boring
    /// reason worth writing down: that struct is `Copy` and is built with struct literals at
    /// several call sites in this workspace, so adding a `Vec`-carrying field to it would be a
    /// breaking change to every one of them for a setting almost none of them has an opinion
    /// about. The loopback link is `ws://` and never consults this.
    #[must_use]
    pub fn with_tls(
        url: impl Into<String>,
        options: TransportClientOptions,
        tls: crate::tls::TlsPolicy,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                url: url.into(),
                connect_timeout: Duration::from_millis(options.connect_timeout_ms),
                tls,
                trust: std::sync::OnceLock::new(),
                conn: Mutex::new(Conn::Idle),
                events: Arc::new(HandlerSet::new()),
                binaries: Arc::new(HandlerSet::new()),
                closes: Arc::new(HandlerSet::new()),
                close_announced: AtomicBool::new(false),
                generation: AtomicU64::new(0),
                refusal: Mutex::new(None),
            }),
        }
    }

    /// Open the connection.
    ///
    /// Moves to `Connecting` **at call time**, not at first poll — see the module docs.
    ///
    /// # Errors
    ///
    /// [`ClientError::Timeout`] when neither an open nor a failure arrives within the configured
    /// window: a host that accepts the TCP connection and never completes the upgrade — a firewall
    /// DROP, or something squatting the port that is not a daemon — produces nothing at all, and
    /// without a deadline the caller would wait with no way to report why.
    ///
    /// [`ClientError::Connect`] for a refused or failed handshake.
    ///
    /// [`ClientError::Tls`] for a URL this build cannot reach at all (a non-WebSocket scheme, a
    /// configured proxy) or a `wss://` peer whose certificate is not trusted. Never a silent
    /// downgrade to plaintext; see [`crate::tls`].
    pub fn connect(
        &self,
    ) -> impl std::future::Future<Output = Result<(), ClientError>> + Send + '_ {
        // Claimed at call time, with the state change, so a `send` or a second `connect` racing
        // this line is ordered against it rather than around it.
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut conn = self.inner.conn.lock().expect("client state mutex poisoned");
            let pending = match std::mem::replace(&mut *conn, Conn::Idle) {
                // A reconnect keeps whatever a caller handed over before it; every other state
                // starts empty. Commands held for a *previous* socket are cleared when that socket
                // fails, not here.
                Conn::Connecting { pending } => pending,
                _ => Vec::new(),
            };
            *conn = Conn::Connecting { pending };
        }
        self.inner.close_announced.store(false, Ordering::SeqCst);
        let inner = Arc::clone(&self.inner);
        async move { Inner::finish_connect(inner, generation).await }
    }

    /// Queue a command. Never fails and never blocks; see the module docs for what each state does
    /// with it.
    pub fn send(&self, command: &ClientCommand) {
        let mut conn = self.inner.conn.lock().expect("client state mutex poisoned");
        match &mut *conn {
            Conn::Connecting { pending } => pending.push(command.clone()),
            Conn::Open { outbox, .. } => {
                let _ = outbox.send(Outgoing::Text(encode_client_command(command)));
            }
            Conn::Idle | Conn::Closed => {}
        }
    }

    /// Send a bulk payload as a raw binary frame.
    ///
    /// Unlike [`Self::send`] it is **not** buffered while the socket is connecting: a bulk payload
    /// is large, and holding megabytes for a socket that may never open trades a dropped request
    /// for a memory leak. Returns `false` when nothing was sent.
    pub fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        let conn = self.inner.conn.lock().expect("client state mutex poisoned");
        let Conn::Open { outbox, .. } = &*conn else {
            return false;
        };
        let Ok(frame) = encode_binary_frame(header, payload) else {
            return false;
        };
        outbox.send(Outgoing::Binary(frame)).is_ok()
    }

    /// Subscribe to decoded daemon events.
    pub fn on_event(&self, handler: EventHandler) -> Subscription {
        self.inner.events.add(handler)
    }

    /// Subscribe to inbound binary frames.
    pub fn on_binary(&self, handler: BinaryHandler) -> Subscription {
        self.inner.binaries.add(handler)
    }

    /// Subscribe to the connection going away on its own. See [`SessionTransport::on_close`].
    pub fn on_close(&self, handler: CloseHandler) -> Subscription {
        self.inner.closes.add(handler)
    }

    /// The refusal, if this connection was rejected for protocol skew.
    #[must_use]
    pub fn protocol_mismatch(&self) -> Option<DaemonProtocolMismatch> {
        self.inner
            .refusal
            .lock()
            .expect("refusal mutex poisoned")
            .clone()
    }

    /// Always [`TransportMode::Direct`]: this client is the loopback path by construction.
    #[must_use]
    pub fn transport_info(&self) -> TransportInfo {
        TransportInfo {
            mode: TransportMode::Direct,
            relay_only: false,
        }
    }

    /// Close the connection.
    ///
    /// Marks the close as ours **at call time** — from here on a close event is the answer to this
    /// call, not news — and then waits for the handshake.
    pub fn close(&self) -> impl std::future::Future<Output = ()> + Send + '_ {
        self.inner.close_announced.store(true, Ordering::SeqCst);
        let inner = Arc::clone(&self.inner);
        async move { Inner::finish_close(inner).await }
    }
}

impl std::fmt::Debug for TransportClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransportClient")
            .field("url", &self.inner.url)
            .finish_non_exhaustive()
    }
}

impl Inner {
    /// The connector for this client's URL, and the note to attach to a later TLS failure.
    ///
    /// `(None, None)` means plaintext: a `ws://` URL needs no TLS configuration and must not pay
    /// for reading the trust store. `tokio-tungstenite` would treat `Connector::Rustls` on a
    /// `ws://` URL as `Mode::Plain` anyway, but resolving it would still hit the platform store on
    /// every loopback connect — which is the whole of this client's normal traffic.
    fn connector(
        &self,
    ) -> Result<(Option<tokio_tungstenite::Connector>, Option<String>), crate::tls::TlsError> {
        if !self.url.to_ascii_lowercase().starts_with("wss://") {
            return Ok((None, None));
        }
        let decision = self.trust.get_or_init(|| self.tls.resolve()).clone()?;
        Ok((Some(decision.connector()), decision.refusal_note()))
    }

    async fn finish_connect(inner: Arc<Self>, generation: u64) -> Result<(), ClientError> {
        let url = inner.url.clone();
        // Refuse before dialling. A scheme this client cannot speak, or a proxy it would silently
        // bypass, is a configuration answer rather than a network one — and dialling first would
        // report it as `websocket connection error`, which names nothing. See `crate::tls`.
        let (connector, tls_note) =
            match crate::tls::refuse_unreachable_url(&url).and_then(|()| inner.connector()) {
                Ok(resolved) => resolved,
                Err(err) => {
                    inner.fail_connect(generation);
                    let detail = err.to_string();
                    inner.announce_close(
                        generation,
                        &TransportCloseInfo {
                            code: None,
                            reason: Some(detail.clone()),
                        },
                    );
                    return Err(ClientError::Tls { url, detail });
                }
            };
        let attempt = tokio::time::timeout(
            inner.connect_timeout,
            tokio_tungstenite::connect_async_tls_with_config(&url, None, false, connector),
        );
        let socket = match attempt.await {
            Ok(Ok((socket, _response))) => socket,
            Ok(Err(err)) => {
                // The `error` event path. Nothing will carry the held commands now; keeping them
                // would replay a dead session's work onto whatever socket comes next.
                inner.fail_connect(generation);
                // A refused certificate is reported as itself. Folding it into
                // `websocket connection error` would leave an operator with a message that fits an
                // absent daemon equally well, when the two need opposite fixes.
                if let Some(refusal) = crate::tls::certificate_refusal(&err) {
                    // The note says *which* trust store was consulted. Without it "UnknownIssuer"
                    // is equally consistent with "this relay's CA is private" and "this process
                    // could not read your corporate root", which need opposite fixes.
                    let detail = tls_note
                        .map_or_else(|| refusal.clone(), |note| format!("{refusal} — {note}"));
                    inner.announce_close(
                        generation,
                        &TransportCloseInfo {
                            code: None,
                            reason: Some(detail.clone()),
                        },
                    );
                    return Err(ClientError::Tls { url, detail });
                }
                inner.announce_close(
                    generation,
                    &TransportCloseInfo {
                        code: None,
                        reason: Some("websocket connection error".to_owned()),
                    },
                );
                return Err(ClientError::Connect(err));
            }
            Err(_elapsed) => {
                // Dropping the in-flight `connect_async` future closes the socket, which is what
                // the TypeScript's explicit `socket.close()` does on the same path.
                inner.fail_connect(generation);
                let timeout_ms = inner.connect_timeout.as_millis() as u64;
                let reason = format!("connection to {url} timed out after {timeout_ms}ms");
                inner.announce_close(
                    generation,
                    &TransportCloseInfo {
                        code: None,
                        reason: Some(reason),
                    },
                );
                return Err(ClientError::Timeout { url, timeout_ms });
            }
        };

        let (outbox_tx, outbox_rx) = mpsc::unbounded_channel::<Outgoing>();
        let task = tokio::spawn(pump(Arc::downgrade(&inner), generation, socket, outbox_rx));

        {
            // Swap into `Open` **and** drain the held commands under one lock. Releasing it between
            // the two would let a `send` from another task queue ahead of commands that were handed
            // over first — the TypeScript's `open` handler flushes the whole array synchronously,
            // and "in order" is what its own test asserts. `send` on an unbounded channel never
            // blocks, so holding the lock across the drain costs nothing.
            let mut conn = inner.conn.lock().expect("client state mutex poisoned");
            let pending = match std::mem::replace(&mut *conn, Conn::Idle) {
                Conn::Connecting { pending } => pending,
                // `close()` won the race. Leave it closed and drop the socket we just opened.
                other => {
                    *conn = other;
                    task.abort();
                    return Ok(());
                }
            };
            for command in pending {
                let _ = outbox_tx.send(Outgoing::Text(encode_client_command(&command)));
            }
            *conn = Conn::Open {
                outbox: outbox_tx,
                task,
            };
        }
        Ok(())
    }

    /// Move to `Closed` and drop whatever was held for the socket that never opened — unless a
    /// newer attempt has already taken over. See [`Inner::generation`].
    fn fail_connect(&self, generation: u64) {
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        *self.conn.lock().expect("client state mutex poisoned") = Conn::Closed;
    }

    async fn finish_close(inner: Arc<Self>) {
        let open = {
            let mut conn = inner.conn.lock().expect("client state mutex poisoned");
            match std::mem::replace(&mut *conn, Conn::Closed) {
                Conn::Open { outbox, task } => Some((outbox, task)),
                // Idle, a connect that already failed, or a peer that already hung up: there is
                // nothing to hand shake with, and waiting would be waiting for an event that will
                // never fire.
                _ => None,
            }
        };
        let Some((outbox, mut task)) = open else {
            return;
        };
        let _ = outbox.send(Outgoing::Close);
        // `close()` starts a handshake the peer has to finish. A peer that never replies — a
        // stalled process, or a test server torn down without draining — would leave this pending
        // forever and the peer holding a socket it will never read. Bounded window, then drop the
        // connection outright so the peer sees a TCP close instead of an idle socket.
        if tokio::time::timeout(Duration::from_millis(CLOSE_HANDSHAKE_GRACE_MS), &mut task)
            .await
            .is_err()
        {
            task.abort();
            // `abort()` is a *request*: it returns before the task has been dropped, so returning
            // here would let the socket outlive the `close()` that promised to drop it. Awaiting
            // the handle is what makes the promise true; a cancelled task resolves at the next
            // yield point.
            let _ = task.await;
        }
    }

    fn on_text(&self, raw: &str) {
        let Some(event) = decode_daemon_frame(raw) else {
            return;
        };
        if let DaemonEvent::DaemonProtocolMismatch(mismatch) = &event {
            *self.refusal.lock().expect("refusal mutex poisoned") = Some(mismatch.clone());
        }
        for handler in self.events.snapshot() {
            handler(&event);
        }
    }

    fn on_binary(&self, bytes: Bytes) {
        if let Some(frame) = decode_binary_frame(bytes.clone()) {
            for handler in self.binaries.snapshot() {
                handler(&frame);
            }
            return;
        }
        // Not one of ours as a binary frame. The TypeScript falls back to the text decoder here
        // because `ws` in Node delivers *text* frames as Buffers, so a JSON event can arrive on
        // this path. tungstenite keeps `Text` and `Binary` apart, so that particular cause cannot
        // occur — but a peer that puts JSON in a binary frame is accepted by the TypeScript client
        // today, and a Rust client that silently dropped it would be the stricter of the two ends
        // on a link where both must agree.
        if let Ok(text) = std::str::from_utf8(&bytes) {
            self.on_text(text);
        }
    }

    /// Tell subscribers this connection is over — once, and never for a close we asked for.
    ///
    /// A handler that panics must not stop the others from hearing: this is the notification a
    /// caller fails its in-flight work from, and a half-delivered one leaves half the app believing
    /// it is still connected. `catch_unwind` is the Rust spelling of the TypeScript's `try`/`catch`
    /// around each handler, and `AssertUnwindSafe` is sound here because nothing this function owns
    /// is observed after the unwind — the snapshot is dropped and the next handler gets a fresh
    /// borrow of `info`.
    fn announce_close(&self, generation: u64, info: &TransportCloseInfo) {
        // A close belonging to a superseded attempt is not news about the live one. Checked before
        // the flag is taken, so a stale report cannot consume the one notification the current
        // connection is entitled to.
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        if self.close_announced.swap(true, Ordering::SeqCst) {
            return;
        }
        for handler in self.closes.snapshot() {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(info)));
        }
    }
}

/// The connection task: reads frames, writes queued ones, and reports the close exactly once.
async fn pump<S>(
    inner: Weak<Inner>,
    generation: u64,
    socket: S,
    mut outbox: mpsc::UnboundedReceiver<Outgoing>,
) where
    S: futures::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
        + futures::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + Send
        + 'static,
{
    futures::pin_mut!(socket);
    let mut close_frame: Option<(u16, String)> = None;
    // Distinct from `close_frame`, which is `None` for a `Close` carrying no status at all. The
    // two are different facts: "the peer said goodbye without a code" is a **clean** close, and
    // conflating it with "the stream ended for some other reason" reported a cooperative hang-up
    // as `"websocket connection error"`. Caught by `says_so_even_when_the_peer_gave_no_reason`,
    // which failed on arrival: `tungstenite` follows the peer's close with a transport error once
    // the peer drops the TCP connection, and that error was overwriting the verdict the close
    // frame had already settled.
    let mut saw_close = false;
    let mut errored = false;

    loop {
        tokio::select! {
            outgoing = outbox.recv() => {
                // `None` means every sender is gone, which happens when the last `TransportClient`
                // handle is dropped. Tearing the socket down then is the point of holding a `Weak`.
                let Some(outgoing) = outgoing else { break };
                let message = match outgoing {
                    Outgoing::Text(text) => Message::Text(text.into()),
                    Outgoing::Binary(bytes) => Message::Binary(Bytes::from(bytes)),
                    Outgoing::Close => Message::Close(None),
                };
                if socket.send(message).await.is_err() {
                    errored = true;
                    break;
                }
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let Some(inner) = inner.upgrade() else { break };
                        inner.on_text(text.as_str());
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        let Some(inner) = inner.upgrade() else { break };
                        inner.on_binary(bytes);
                    }
                    Some(Ok(Message::Close(frame))) => {
                        saw_close = true;
                        close_frame = frame.map(|frame| (u16::from(frame.code), frame.reason.to_string()));
                        // Do not break: tungstenite still has to echo the close, and the stream
                        // ends on the following poll.
                    }
                    Some(Ok(_)) => {}
                    // The clean end of a stream that has already completed its handshake.
                    Some(Err(tokio_tungstenite::tungstenite::Error::ConnectionClosed)) | None => break,
                    Some(Err(_)) => { errored = true; break; }
                }
            }
        }
    }

    let Some(inner) = inner.upgrade() else { return };
    // Only this connection's own generation may declare the client closed. A task winding down
    // after a newer `connect()` has already installed its socket would otherwise strand it: the
    // state would say Closed, its sender would be dropped, and every later `send` would disappear
    // into a connection that is in fact alive.
    if inner.generation.load(Ordering::SeqCst) == generation {
        *inner.conn.lock().expect("client state mutex poisoned") = Conn::Closed;
    }

    if let Some((code, _)) = close_frame {
        if code == PROTOCOL_MISMATCH_CLOSE_CODE {
            let mut refusal = inner.refusal.lock().expect("refusal mutex poisoned");
            if refusal.is_none() {
                // The event may have been lost with the close; synthesise what we know so a caller
                // watching only `protocol_mismatch()` still gets a legible answer rather than
                // silence.
                let reason = close_frame
                    .as_ref()
                    .map(|(_, reason)| reason.clone())
                    .filter(|reason| !reason.is_empty())
                    .unwrap_or_else(|| "daemon refused this protocol version".to_owned());
                *refusal = Some(DaemonProtocolMismatch {
                    r#type: DaemonProtocolMismatch::TYPE.to_owned(),
                    daemon_version: "unknown".to_owned(),
                    client_version: "unknown".to_owned(),
                    reason,
                    hint: PROTOCOL_MISMATCH_HINT.to_owned(),
                });
            }
        }
    }

    let refusal_reason = inner
        .refusal
        .lock()
        .expect("refusal mutex poisoned")
        .as_ref()
        .map(|r| r.reason.clone());
    let reason = refusal_reason
        .or_else(|| {
            close_frame
                .as_ref()
                .map(|(_, reason)| reason.clone())
                .filter(|r| !r.is_empty())
        })
        .unwrap_or_else(|| {
            if errored && !saw_close {
                // An error after the socket opened is a connection that has gone away
                // mid-session. Announcing from this path as well as from a clean close (and
                // de-duplicating in `announce_close`) is what makes "the daemon died" reportable
                // rather than merely eventual.
                "websocket connection error".to_owned()
            } else {
                "the daemon connection closed".to_owned()
            }
        });
    inner.announce_close(
        generation,
        &TransportCloseInfo {
            code: close_frame.map(|(code, _)| code),
            reason: Some(reason),
        },
    );
}

impl SessionTransport for TransportClient {
    fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
        Box::pin(TransportClient::connect(self))
    }

    fn send(&self, command: &ClientCommand) {
        TransportClient::send(self, command);
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        TransportClient::on_event(self, handler)
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(TransportClient::close(self))
    }

    fn on_close(&self, handler: CloseHandler) -> Subscription {
        TransportClient::on_close(self, handler)
    }

    fn transport_info(&self) -> TransportInfo {
        TransportClient::transport_info(self)
    }

    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        TransportClient::send_binary(self, header, payload)
    }

    fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
        Some(TransportClient::on_binary(self, handler))
    }
}
