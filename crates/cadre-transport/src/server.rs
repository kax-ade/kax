//! The loopback daemon-side WebSocket server. Port of `packages/transport/src/server.ts`.
//!
//! # Shape of one connection
//!
//! ```text
//!   TcpListener(127.0.0.1)
//!        │  accept
//!        ▼
//!   accept task ──spawn──▶ connection task ────────────────────────────────────┐
//!                             │                                                │
//!    host.on_event ───────────┤ (Subscription: taken only once authenticated,   │
//!                             │  dropped on every exit path)                   │
//!                             │                                                │
//!    ┌── select ──────────────┴────────────────────────────────────────┐       │
//!    │  read.next()      → decode → auth gate → host.handle(cmd, ctx)  │       │
//!    │  outbox.recv()    → write.send(frame), buffered -= len          │◀──────┤
//!    │  auth deadline    → close + drop (only while unauthenticated)   │  ctx.reply
//!    │  outbox overflow  → drop (slow consumer)                        │  (any task)
//!    │  shutdown.changed → close                                       │
//!    └─────────────────────────────────────────────────────────────────┘       │
//!                             │ on exit: host.on_disconnect(connection_id) ────┘
//! ```
//!
//! **One task per connection, not two.** A separate writer task would let the reader keep
//! consuming while a 10 MiB reply is in flight, and would also let the connection outlive a
//! shutdown that the writer is blocked through. Selecting over both halves in one loop makes
//! "every exit path unsubscribes and reports the disconnect" a property of the function's control
//! flow rather than of remembering to do it in two places. The price is that a stalled peer stops
//! us reading — which is what TCP backpressure would produce anyway.
//!
//! # What replaced `bufferedAmount`
//!
//! `ws` reports bytes it has queued but not flushed, and `ReplyContext.bufferedBytes` is how a host
//! notices a subscriber falling behind on a stream it cannot ask to be re-sent.
//! `tokio-tungstenite` has no such counter, so [`SocketReplyChannel`] keeps one: incremented when a
//! frame is queued, decremented when `SinkExt::send` — which is `start_send` followed by `flush` —
//! returns. That is the same quantity `ws` reports, measured at the same two moments, and it is a
//! *better*-defined one: `bufferedAmount` in `ws` is documented as an approximation.
//!
//! # Nothing is sent before authentication (#868, #874)
//!
//! A connection that has not presented the token receives **no daemon traffic at all**: it is not
//! subscribed to the host's broadcast until the hello authenticates it, and the only command it may
//! send is one `daemon.info` (the adoption handshake). The token therefore excludes another local
//! user from *reading* the daemon, not only from driving it. The pre-auth deadline also races any
//! in-flight write, so a peer that never reads cannot hold the connection open past it, and every
//! connection's outbox is byte-bounded: a consumer that falls [`DEFAULT_MAX_OUTBOX_BYTES`] behind
//! is dropped and reported as [`ServerError::SlowConsumer`] rather than buffered without limit.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonChallengeResult, DaemonEvent, DaemonProtocolMismatch,
};
use futures::{SinkExt, StreamExt};
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::binary_frame::{decode_binary_frame, encode_binary_frame};
use crate::frame::{decode_client_frame, encode_daemon_event};
use crate::host::{CallerIdentity, ReplyChannel, ReplyContext, SessionHost, Subscription};
use crate::origin::OriginPolicy;
use crate::version::{
    describe_protocol_mismatch, is_protocol_compatible, PROTOCOL_MISMATCH_CLOSE_CODE,
    PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION,
};

/// How long a connection may stay unauthenticated before the server drops it.
pub const AUTH_DEADLINE_MS: u64 = 2_000;

/// How long the server spends trying to deliver a close frame to a connection it is dropping for
/// missing the auth deadline. The peer is not obliged to read it, and must not be able to use that
/// to outlive the deadline (#874).
const DEADLINE_CLOSE_GRACE_MS: u64 = 250;

/// How many bytes may sit in one connection's outbox, queued but not yet written, before the
/// connection is dropped as a slow consumer (#874).
///
/// Sized for bursts, not for a steady state. It was 1 GiB while one `fs.readFile` queued its whole
/// file (up to 64 MiB) at once with no cap on concurrent reads. `cadre-fs` now streams a read
/// against this outbox — it stops queueing at `DEFAULT_READ_HIGH_WATER_BYTES` (4 MiB) and lets
/// four reads per connection stream at once, so all of a connection's reads together hold about
/// 7 MiB here — and the PTY pauses at 1 MiB per subscriber and cuts one off at 8 MiB (#995).
///
/// What is still queued whole, without looking at this outbox, sets the number. The largest such
/// replies are a plugin asset (`machine.plugins.asset.read`, a 64 MiB ceiling and no concurrency
/// cap), a Gear Zero download (up to 32 MiB), and a single large text event such as a session
/// snapshot. The ceilings are not what a webview actually loads: a plugin's assets are its frame
/// bundles, and the largest whole frame `dist/` in `plugins/` measured 3.2 MiB (2026-10-16). So
/// 256 MiB holds every real burst many times over, and holds four ceiling-sized assets at once —
/// a fifth, all queued before the socket drains any, is the case it does not cover, and it is a
/// pathological one. It is a quarter of the old bound for a consumer that has stopped reading. Only an authenticated connection can ask for any of that — before the token a
/// connection receives at most one `daemon.info` — so the bound is what stops a stalled consumer
/// taking the daemon's memory, not a limit on an attacker. Pacing those remaining producers the way
/// `fs.readFile` is paced is what would let it come down further.
pub const DEFAULT_MAX_OUTBOX_BYTES: u64 = 256 * 1024 * 1024;

/// How many connections may be open and **not yet authenticated** at once (#893).
///
/// Each one can be sent a frame of up to tungstenite's `max_message_size` (64 MiB) inside the auth
/// deadline, before the server knows whether the token is coming. The size limit cannot be lowered
/// for that window alone — `tokio-tungstenite` offers no way to change a split stream's config after
/// the upgrade — so what is bounded instead is how many such windows can be open together, which is
/// what bounds the memory a flood of them can pin.
///
/// **Over the limit, the oldest unauthenticated connection is dropped to admit the new one** —
/// not the new one refused. Refusing would trade the memory bound for a lockout: 32 idle sockets,
/// replaced every two seconds, would keep the owner's own clients from ever connecting. Evicting
/// the oldest instead means a slot is only held by being newer than everyone else's, and a real
/// client holds one for the milliseconds between connecting and sending its token, so crowding it
/// out takes a continuous flood rather than a few idle sockets. Far above what a desktop, its CLI
/// invocations and the Godot bridge ever hold unauthenticated at once.
pub const DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS: usize = 32;

/// The unauthenticated connections, oldest first, each with the signal that evicts it.
struct PreAuthSlots {
    limit: usize,
    next_id: AtomicU64,
    queue: Mutex<std::collections::VecDeque<(u64, Arc<Notify>)>>,
}

/// One connection's place in [`PreAuthSlots`]. Dropping it — on authenticating, or when the
/// connection ends — gives the place back.
struct PreAuthSlot {
    slots: Arc<PreAuthSlots>,
    id: u64,
    evicted: Arc<Notify>,
}

impl PreAuthSlots {
    fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            limit: limit.max(1),
            next_id: AtomicU64::new(0),
            queue: Mutex::new(std::collections::VecDeque::new()),
        })
    }

    /// Admit a connection, evicting the oldest unauthenticated one if the limit is reached.
    /// Answers whether anything was evicted, so the caller can report it.
    fn admit(self: &Arc<Self>) -> (PreAuthSlot, bool) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let evicted = Arc::new(Notify::new());
        let mut queue = self.queue.lock().expect("pre-auth slots poisoned");
        let mut evicted_any = false;
        while queue.len() >= self.limit {
            let Some((_, oldest)) = queue.pop_front() else {
                break;
            };
            // `notify_one` stores the permit when nobody is waiting yet, so an eviction that lands
            // before the connection's task first polls is still seen.
            oldest.notify_one();
            evicted_any = true;
        }
        queue.push_back((id, Arc::clone(&evicted)));
        drop(queue);
        (
            PreAuthSlot {
                slots: Arc::clone(self),
                id,
                evicted,
            },
            evicted_any,
        )
    }
}

impl Drop for PreAuthSlot {
    fn drop(&mut self) {
        if let Ok(mut queue) = self.slots.queue.lock() {
            queue.retain(|(id, _)| *id != self.id);
        }
    }
}

/// Answerable before authentication, **once** per connection: it is the adoption handshake, and
/// publishes only ids, versions and paths. Everything else waits for the token.
fn is_pre_auth_command(command: &ClientCommand) -> bool {
    matches!(command, ClientCommand::DaemonInfoCmd(_))
}

/// What the server reports through [`TransportServerOptions::on_error`].
#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    /// The listener could not be bound. The only variant [`TransportServer::start`] returns; every
    /// other one reaches the caller through the hook, because by then there is no call to fail.
    #[error("failed to bind 127.0.0.1:{port}: {source}")]
    Bind {
        /// The port that was asked for — `0` when the OS was asked to choose.
        port: u16,
        /// What the OS said.
        #[source]
        source: std::io::Error,
    },
    /// One `accept` failed. `EMFILE` and a peer that vanished mid-handshake both land here, and
    /// neither is a reason to stop serving the connections that already exist.
    #[error("accepting a connection failed: {0}")]
    Accept(#[source] std::io::Error),
    /// A TCP connection was accepted but never became a WebSocket.
    #[error("the websocket handshake failed: {0}")]
    Handshake(#[source] tokio_tungstenite::tungstenite::Error),
    /// A connection's outbox exceeded its byte budget: the peer stopped reading while the daemon
    /// kept producing. The connection is dropped after this, and nothing further is queued for it.
    #[error("dropped a slow consumer: {buffered} bytes queued, limit {limit}")]
    SlowConsumer {
        /// Bytes queued but unwritten when the connection was dropped.
        buffered: u64,
        /// The budget, [`TransportServerOptions::max_outbox_bytes`].
        limit: u64,
    },
    /// The oldest unauthenticated connection was dropped to admit a new one, because
    /// [`TransportServerOptions::max_unauthenticated_connections`] were already open.
    #[error("dropped the oldest connection that had not authenticated: too many were waiting")]
    EvictedUnauthenticated,
    /// A queued frame could not be written; the connection is torn down after this.
    #[error("writing to a connection failed: {0}")]
    Write(#[source] tokio_tungstenite::tungstenite::Error),
    /// The read half failed; the connection is torn down after this.
    #[error("reading from a connection failed: {0}")]
    Read(#[source] tokio_tungstenite::tungstenite::Error),
    /// An upgrade carried an `Origin` outside [`TransportServerOptions::origin_policy`] and was
    /// answered `403` (#746). Reported so a daemon log shows *which* page tried; the origin is
    /// peer-supplied, so it is truncated before it gets here.
    #[error("refused a websocket upgrade from origin {origin:?}")]
    OriginRefused {
        /// The refused `Origin`, at most 200 bytes of it.
        origin: String,
    },
}

/// Reported for anything that goes wrong after `start()` has returned.
pub type ErrorHook = Arc<dyn Fn(&ServerError) + Send + Sync>;

/// Options for [`TransportServer`].
#[derive(Clone, Default)]
pub struct TransportServerOptions {
    /// `0` asks the OS for a free port; the bound one is then readable from
    /// [`TransportServer::port`].
    pub port: u16,
    /// Called for anything that goes wrong after `start()` returned. `None` drops those reports,
    /// which is what the TypeScript's optional `onError` does.
    pub on_error: Option<ErrorHook>,
    /// When set, a connection must present this exact token in `client.hello` before any command
    /// other than `daemon.info` is dispatched, and is closed if it has not done so within
    /// [`AUTH_DEADLINE_MS`].
    ///
    /// This is a *capability* protected by file permissions — the token lives in `daemon.lock`
    /// alongside the daemon's other local state — not a boundary against an attacker already
    /// running as this user, who can simply read that file. What it does remove is the class of
    /// caller that can reach a loopback port but cannot read local files, notably a web page in a
    /// browser, and another user on a shared machine. Relay-mode clients never see the lock file
    /// and have their identity stamped by the relay, which is why the requirement lives here rather
    /// than in the protocol. `cadred` sets it by default (#746); only `CADRE_REQUIRE_TOKEN=0` and
    /// the tests leave it `None`.
    pub require_token: Option<String>,
    /// The key the daemon identity challenge (#995 §1) is answered with. `None` falls back to
    /// [`Self::require_token`]; `cadred` sets it to its token **always**, so a daemon started with
    /// `CADRE_REQUIRE_TOKEN=0` can still prove it is the daemon `daemon.lock` names. With neither
    /// set, the challenge is not answered, which a client treats as "cannot prove itself".
    pub identity_key: Option<String>,
    /// The protocol version this daemon speaks. Defaults to [`PROTOCOL_VERSION`]; injectable so
    /// the gate is testable without shipping two builds.
    pub protocol_version: Option<String>,
    /// Refuse a `client.hello` that carries no `protocolVersion` at all.
    ///
    /// **Off by default, and that default is the compatibility promise.** Every client built
    /// before `client.hello.protocolVersion` existed omits it; turning this on would lock them out
    /// on upgrade, which is exactly the breaking change the gate exists to prevent. It is the lever
    /// for a future release that has given clients time to adopt the field — flipping it is itself
    /// a breaking change.
    pub require_protocol_version: bool,
    /// Which `Origin` an upgrade may carry. The default is the desktop policy — no header, the
    /// Tauri origins, and loopback `http` in a debug build — so a server nobody configured still
    /// refuses a web page. See [`crate::origin`].
    pub origin_policy: OriginPolicy,
    /// The per-connection outbox budget in bytes. `None` is [`DEFAULT_MAX_OUTBOX_BYTES`];
    /// injectable so the bound is testable without queuing a gigabyte.
    pub max_outbox_bytes: Option<u64>,
    /// How many connections may be unauthenticated at once. `None` is
    /// [`DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS`]; injectable so the bound is testable.
    pub max_unauthenticated_connections: Option<usize>,
}

impl std::fmt::Debug for TransportServerOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransportServerOptions")
            .field("port", &self.port)
            .field("on_error", &self.on_error.is_some())
            // Never the token itself: this type ends up in a daemon's debug log.
            .field("require_token", &self.require_token.is_some())
            .field("identity_key", &self.identity_key.is_some())
            .field("protocol_version", &self.protocol_version)
            .field("require_protocol_version", &self.require_protocol_version)
            .field("origin_policy", &self.origin_policy)
            .field("max_outbox_bytes", &self.max_outbox_bytes)
            .field(
                "max_unauthenticated_connections",
                &self.max_unauthenticated_connections,
            )
            .finish()
    }
}

struct Running {
    port: u16,
    shutdown: watch::Sender<bool>,
    /// Held only so that dropping every clone (one per live connection, one in the accept loop)
    /// closes the channel. [`TransportServer::stop`] drops this one and then waits for the
    /// receiver to report the channel closed, which is exactly "all connections have finished".
    /// A `JoinHandle` list would do the same and would grow without bound as connections come and
    /// go.
    alive: mpsc::Sender<()>,
    done: mpsc::Receiver<()>,
}

/// The daemon-side WebSocket server.
///
/// `Debug` is written by hand rather than derived because the derive would have to print the host
/// (a trait object, which has no `Debug` and should not be forced to grow one) and the options
/// (which hold the auth token).
pub struct TransportServer {
    host: Arc<dyn SessionHost>,
    options: Arc<TransportServerOptions>,
    running: Mutex<Option<Running>>,
}

impl std::fmt::Debug for TransportServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransportServer")
            .field("port", &self.port())
            .field("options", &self.options)
            .finish_non_exhaustive()
    }
}

impl TransportServer {
    /// Build a server. Nothing is bound until [`Self::start`].
    #[must_use]
    pub fn new(host: Arc<dyn SessionHost>, options: TransportServerOptions) -> Self {
        Self {
            host,
            options: Arc::new(options),
            running: Mutex::new(None),
        }
    }

    /// The bound port, or `0` before [`Self::start`] has returned.
    #[must_use]
    pub fn port(&self) -> u16 {
        self.running
            .lock()
            .expect("server state mutex poisoned")
            .as_ref()
            .map_or(0, |r| r.port)
    }

    /// Bind and begin accepting. Returns once the port is bound, so [`Self::port`] is meaningful
    /// to the caller that has to write it into `daemon.lock`.
    ///
    /// # Errors
    ///
    /// [`ServerError::Bind`] when the port is unavailable.
    pub async fn start(&self) -> Result<(), ServerError> {
        // `127.0.0.1` and nothing else. The token is a capability, not a network boundary;
        // refusing non-loopback is what keeps the daemon off the LAN in the first place.
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, self.options.port));
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|source| ServerError::Bind {
                port: self.options.port,
                source,
            })?;
        let port = listener
            .local_addr()
            .map_err(|source| ServerError::Bind {
                port: self.options.port,
                source,
            })?
            .port();

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (alive, done) = mpsc::channel::<()>(1);

        let host = Arc::clone(&self.host);
        let options = Arc::clone(&self.options);
        let accept_alive = alive.clone();
        let spawn_alive = alive.clone();
        let mut accept_shutdown = shutdown_rx.clone();
        let pre_auth = PreAuthSlots::new(
            options
                .max_unauthenticated_connections
                .unwrap_or(DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS),
        );
        tokio::spawn(async move {
            // `accept_alive` is moved in and never sent on; it exists so that `stop()` cannot
            // observe "all done" while the accept loop is still capable of spawning one more.
            let _accept_alive = accept_alive;
            loop {
                let accepted = tokio::select! {
                    result = listener.accept() => result,
                    _ = accept_shutdown.changed() => break,
                };
                match accepted {
                    Ok((stream, peer)) => {
                        // Over the unauthenticated limit, the oldest such connection is dropped to
                        // make room. See `DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS` for why it is
                        // the oldest and not this one.
                        let (permit, evicted) = pre_auth.admit();
                        if evicted {
                            report(
                                options.on_error.as_ref(),
                                &ServerError::EvictedUnauthenticated,
                            );
                        }
                        spawn_connection(
                            Arc::clone(&host),
                            Arc::clone(&options),
                            stream,
                            Some(peer),
                            shutdown_rx.clone(),
                            spawn_alive.clone(),
                            permit,
                        );
                    }
                    Err(err) => {
                        // A failed accept is one client's problem: `EMFILE` and a peer that
                        // vanished mid-handshake both land here, and neither is a reason to stop
                        // serving the connections that already exist.
                        report(options.on_error.as_ref(), &ServerError::Accept(err));
                    }
                }
            }
        });

        *self.running.lock().expect("server state mutex poisoned") = Some(Running {
            port,
            shutdown: shutdown_tx,
            alive,
            done,
        });
        Ok(())
    }

    /// Stop accepting, close every live connection, and wait for them to finish.
    ///
    /// Waiting is the part that matters: a test that dropped the server while a connection task
    /// still held a `ReplyContext` would leak the task into the next test's runtime, and a daemon
    /// restarting its listener would race the old one for the port.
    pub async fn stop(&self) {
        let running = self
            .running
            .lock()
            .expect("server state mutex poisoned")
            .take();
        let Some(Running {
            shutdown,
            alive,
            mut done,
            ..
        }) = running
        else {
            return;
        };
        // Ignore the error: it only means every receiver is already gone, which is the state we
        // are asking for.
        let _ = shutdown.send(true);
        drop(alive);
        // Resolves with `None` once the accept loop and every connection task have dropped their
        // clone of the sender. Nothing ever sends, so `Some` is unreachable.
        while done.recv().await.is_some() {}
    }
}

fn spawn_connection(
    host: Arc<dyn SessionHost>,
    options: Arc<TransportServerOptions>,
    stream: TcpStream,
    peer: Option<SocketAddr>,
    shutdown: watch::Receiver<bool>,
    alive: mpsc::Sender<()>,
    pre_auth_permit: PreAuthSlot,
) {
    // The port this connection reached, read from the socket: it is what the identity challenge
    // binds (#995 §1), so a listener on one port cannot pass off another port's answer.
    let local_port = stream.local_addr().map_or(options.port, |addr| addr.port());
    tokio::spawn(async move {
        let _alive = alive;
        // The upgrade races shutdown, and that is not tidiness. `accept_async` waits for HTTP
        // headers with no deadline of its own, and this task holds a clone of the `alive` sender
        // that `stop()` waits to see dropped — so one peer that opens a TCP connection and sends
        // nothing would make `stop()` hang for as long as it cared to hold the socket. `ws` has no
        // equivalent hazard: `wss.close()` destroys sockets still in the upgrade.
        let mut handshake_shutdown = shutdown.clone();
        // The `Origin` check runs inside the upgrade, so a refused page gets a `403` and never a
        // socket: nothing it could send reaches the auth gate, not even `daemon.info` (#746).
        let mut refused_origin: Option<String> = None;
        let check = OriginCheck {
            policy: &options.origin_policy,
            refused: &mut refused_origin,
        };
        //
        // It also races the auth deadline (#874): a peer that opens a connection and never finishes
        // the upgrade would otherwise hold a task and a descriptor for as long as it liked, before
        // the deadline in `serve_upgraded` had even started.
        let evicted = Arc::clone(&pre_auth_permit.evicted);
        let upgraded = tokio::select! {
            result = tokio_tungstenite::accept_hdr_async(stream, check) => result,
            _ = handshake_shutdown.changed() => return,
            () = evicted.notified() => return,
            () = tokio::time::sleep(std::time::Duration::from_millis(AUTH_DEADLINE_MS)) => return,
        };
        if let Some(origin) = refused_origin {
            report(
                options.on_error.as_ref(),
                &ServerError::OriginRefused { origin },
            );
            return;
        }
        match upgraded {
            Ok(ws) => {
                // The peer address is read **from the accepted socket, once, before any frame** —
                // so it describes the connection rather than anything the peer went on to claim.
                let peer = peer.map(|addr| addr.ip().to_string());
                serve_upgraded_holding(
                    host,
                    options,
                    ws,
                    peer,
                    local_port,
                    shutdown,
                    Some(pre_auth_permit),
                )
                .await;
            }
            Err(err) => report(options.on_error.as_ref(), &ServerError::Handshake(err)),
        }
    });
}

/// The `accept_hdr_async` callback that applies [`OriginPolicy`] to the upgrade request.
///
/// A struct rather than a closure so it can hand the refused origin back out: the callback's error
/// becomes a generic handshake failure, and the log line should say which page was turned away.
struct OriginCheck<'a> {
    policy: &'a OriginPolicy,
    refused: &'a mut Option<String>,
}

impl tokio_tungstenite::tungstenite::handshake::server::Callback for OriginCheck<'_> {
    fn on_request(
        self,
        request: &tokio_tungstenite::tungstenite::handshake::server::Request,
        response: tokio_tungstenite::tungstenite::handshake::server::Response,
    ) -> Result<
        tokio_tungstenite::tungstenite::handshake::server::Response,
        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
    > {
        use tokio_tungstenite::tungstenite::http;
        let mut origins = request.headers().get_all(http::header::ORIGIN).iter();
        let first = origins.next();
        // Two `Origin` headers is not something a browser sends; refuse rather than pick one.
        let verdict = match (first, origins.next()) {
            (None, _) => Ok(()),
            (Some(value), None) => match value.to_str() {
                Ok(origin) if self.policy.allows(Some(origin)) => Ok(()),
                Ok(origin) => Err(origin.to_owned()),
                Err(_) => Err("(not visible ASCII)".to_owned()),
            },
            (Some(_), Some(_)) => Err("(more than one Origin header)".to_owned()),
        };
        match verdict {
            Ok(()) => Ok(response),
            Err(origin) => {
                *self.refused = Some(truncate_utf8(&origin, 200));
                let mut refusal = http::Response::new(Some("origin not allowed".to_owned()));
                *refusal.status_mut() = http::StatusCode::FORBIDDEN;
                Err(refusal)
            }
        }
    }
}

/// Drive one already-upgraded connection to completion.
///
/// Public because it is the **injection seam**, and it is a seam for a measurable reason: while
/// this server binds `127.0.0.1`, no real socket can ever hand it a non-loopback peer — which is
/// exactly why "we measure locality anyway" needs evidence. Without a way to drive a connection
/// with an arbitrary peer address, changing the bind address would turn a local-only capability
/// into an open one and every test would stay green. (The TypeScript's own test reaches into the
/// private `onConnection` for the same reason; this is that hole, made a documented door.)
pub async fn serve_upgraded<S>(
    host: Arc<dyn SessionHost>,
    options: Arc<TransportServerOptions>,
    ws: WebSocketStream<S>,
    peer: Option<String>,
    shutdown: watch::Receiver<bool>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
{
    let local_port = options.port;
    serve_upgraded_holding(host, options, ws, peer, local_port, shutdown, None).await;
}

/// [`serve_upgraded`], holding one of the server's unauthenticated-connection slots until the
/// connection authenticates (or ends). See [`DEFAULT_MAX_UNAUTHENTICATED_CONNECTIONS`].
async fn serve_upgraded_holding<S>(
    host: Arc<dyn SessionHost>,
    options: Arc<TransportServerOptions>,
    ws: WebSocketStream<S>,
    peer: Option<String>,
    local_port: u16,
    mut shutdown: watch::Receiver<bool>,
    mut pre_auth_permit: Option<PreAuthSlot>,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
{
    let connection_id = uuid::Uuid::new_v4().to_string();
    let daemon_version = options
        .protocol_version
        .clone()
        .unwrap_or_else(|| PROTOCOL_VERSION.to_owned());

    let (mut write, mut read) = ws.split();
    let (outbox_tx, mut outbox) = mpsc::unbounded_channel::<Outgoing>();
    let channel = Arc::new(SocketReplyChannel {
        outbox: outbox_tx,
        buffered: AtomicU64::new(0),
        limit: options.max_outbox_bytes.unwrap_or(DEFAULT_MAX_OUTBOX_BYTES),
        overflowed: AtomicBool::new(false),
        overflow: Notify::new(),
    });
    let ctx = Arc::new(ReplyContext::new(
        connection_id.clone(),
        is_loopback_address(peer.as_deref()),
        Arc::clone(&channel) as Arc<dyn ReplyChannel>,
    ));

    let required = options.require_token.clone();
    let identity_key = options
        .identity_key
        .clone()
        .or_else(|| options.require_token.clone());
    // The pre-auth `daemon.info` goes out through this, which blanks the nonce and the paths
    // (#995 §1). An authenticated one uses `ctx` and is whole.
    let pre_auth_ctx = Arc::new(ReplyContext::new(
        connection_id.clone(),
        is_loopback_address(peer.as_deref()),
        Arc::new(RedactingChannel {
            inner: Arc::clone(&channel) as Arc<dyn ReplyChannel>,
        }) as Arc<dyn ReplyChannel>,
    ));
    // `require_protocol_version` also makes the hello mandatory. Without this, turning the flag on
    // would refuse a client that declares the wrong version while letting through one that
    // declares none by never saying hello at all — a gate you can walk around is not a gate. It has
    // no effect while the flag is off, which is the default and the compatibility promise.
    let mut authenticated = required.is_none() && !options.require_protocol_version;
    // Fires if a newer unauthenticated connection takes this one's slot. Only ever awaited while
    // unauthenticated; once the slot is given back nothing can signal it.
    let evicted = pre_auth_permit
        .as_ref()
        .map(|slot| Arc::clone(&slot.evicted));
    if authenticated {
        // Nothing to wait for, so the slot is not this connection's to hold.
        drop(pre_auth_permit.take());
    }
    // Set once the version gate has refused: everything after is ignored while the close lands.
    let mut refused = false;
    // Distinct from `authenticated`, which starts true when nothing is required — this one answers
    // "has this connection introduced itself yet", which is what tells a handshake from a rename.
    let mut hello_seen = false;
    // Whether the host has already been told about this connection. With no token required,
    // `authenticated` starts true and commands flow before any hello — so a connection can attach
    // (the host caching `anon-…` as its identity) and only introduce itself afterwards. That hello
    // is the first, but it is not a handshake as far as the host is concerned: there is a stale
    // cached identity to correct, and skipping it would leave the wrong name in everybody else's
    // roster.
    let mut dispatched_any = false;

    let auth_deadline = tokio::time::sleep(std::time::Duration::from_millis(AUTH_DEADLINE_MS));
    tokio::pin!(auth_deadline);
    // No disarm flag is needed: the arm below only fires while unauthenticated, and firing ends
    // the connection, so an elapsed `Sleep` is never polled twice.

    // The host's broadcast — live transcripts, permission prompts, presence — reaches this socket
    // only once it has authenticated (#868). Subscribing at the upgrade, as this used to, let a
    // caller without the token *read* everything it could not *drive*. With nothing required
    // (`CADRE_REQUIRE_TOKEN=0`) `authenticated` starts true and the subscription is taken at once,
    // which is that escape hatch's documented behaviour. Dropped — and therefore unsubscribed — on
    // every exit path below, including a panic unwinding out of the loop.
    let mut subscription: Option<Subscription> =
        authenticated.then(|| subscribe(host.as_ref(), &ctx));
    // The one pre-auth command is answerable once. A peer that pipelines `daemon.info` and never
    // reads would otherwise make the daemon queue answers for as long as it cared to (#874).
    let mut pre_auth_info_answered = false;
    // The identity challenge is answered once per connection, like the pre-auth `daemon.info`.
    let mut challenge_answered = false;

    loop {
        tokio::select! {
            // No `biased`: the three arms are independent, and forcing an order would only
            // decide which of a simultaneous shutdown and inbound frame wins a race the caller
            // cannot observe.
            outgoing = outbox.recv() => {
                let Some(outgoing) = outgoing else { break };
                let queued = outgoing.byte_len();
                let message = outgoing.into_message();
                let closing = matches!(message, Message::Close(_));
                let sent = tokio::select! {
                    result = write.send(message) => result,
                    // A peer that has stopped reading must not be able to postpone shutdown, the
                    // auth deadline, or its own eviction indefinitely by never draining.
                    // Cancelling mid-send leaves the sink in a partial state, which is acceptable
                    // only because the next thing that happens is the socket being dropped.
                    _ = shutdown.changed() => break,
                    () = &mut auth_deadline, if !authenticated => break,
                    () = until_evicted(evicted.as_deref()), if !authenticated => break,
                    () = channel.overflow.notified() => {
                        report_slow_consumer(&options, &channel);
                        break;
                    }
                };
                channel.buffered.fetch_sub(queued, Ordering::Relaxed);
                if let Err(err) = sent {
                    report(options.on_error.as_ref(), &ServerError::Write(err));
                    break;
                }
                if closing {
                    // The close frame is out. Keep reading so the peer's echo completes the
                    // handshake and the stream ends on its own; the loop exits at `None`.
                    continue;
                }
            }
            incoming = read.next() => {
                let Some(incoming) = incoming else { break };
                let message = match incoming {
                    Ok(message) => message,
                    Err(err) => {
                        report(options.on_error.as_ref(), &ServerError::Read(err));
                        break;
                    }
                };
                if refused { continue; }
                match message {
                    Message::Binary(data) => {
                        // Bulk payloads are for an established connection; an unauthenticated one
                        // is dropped in silence, exactly as its text commands are.
                        if authenticated {
                            on_binary_message(host.as_ref(), data, &ctx);
                        }
                    }
                    Message::Text(text) => {
                        let Some(command) = decode_client_frame(text.as_str()) else { continue };
                        // Answered by the transport itself, before or after authentication, and
                        // never handed to the host: it proves this process holds the token without
                        // the client having to send it (#995 §1). Answering authenticates nothing.
                        if let ClientCommand::DaemonChallengeCmd(challenge) = &command {
                            // The schema's bound (`DaemonChallengeCmd.nonce`, 16..=128), enforced
                            // here because the generated decoder checks only the type: an
                            // unauthenticated peer must not have a megabyte nonce MACed and echoed.
                            let sized = (crate::identity::CHALLENGE_NONCE_MIN
                                ..=crate::identity::CHALLENGE_NONCE_MAX)
                                .contains(&challenge.nonce.len());
                            if sized && !challenge_answered {
                                challenge_answered = true;
                                if let Some(key) = identity_key.as_deref() {
                                    channel.reply(&DaemonEvent::DaemonChallengeResult(
                                        DaemonChallengeResult {
                                            r#type: DaemonChallengeResult::TYPE.to_owned(),
                                            nonce: challenge.nonce.clone(),
                                            proof: crate::identity::identity_proof(
                                                key,
                                                local_port,
                                                &challenge.nonce,
                                            ),
                                        },
                                    ));
                                }
                            }
                            continue;
                        }
                        if let ClientCommand::ClientHello(hello) = &command {
                            if let Some(required) = required.as_deref() {
                                if !token_matches(hello.token.as_deref(), required) {
                                    // Say nothing about why: a caller guessing tokens learns only
                                    // that it was dropped.
                                    //
                                    // Terminal: one wrong token per connection, and everything the
                                    // peer sends after it is ignored while the close lands (#883).
                                    // A caller guessing tokens pays a whole connection per guess;
                                    // no shipped client sends a second hello to recover from a
                                    // first. If the peer never echoes the close, the auth deadline
                                    // (still armed, since this did not authenticate) drops it.
                                    //
                                    // A wrong token on a connection that had authenticated (a
                                    // re-hello) loses its subscription and falls back under the
                                    // deadline, which has long since elapsed, so it is dropped on
                                    // the next turn of the loop whether or not the peer echoes.
                                    channel.close(None);
                                    refused = true;
                                    authenticated = false;
                                    subscription = None;
                                    continue;
                                }
                            }
                            // The version gate runs after the token check so a caller without the
                            // capability learns nothing at all, not even which versions we speak.
                            match hello.protocol_version.as_deref() {
                                // Grandfathered: pre-gate clients send no version.
                                None if options.require_protocol_version => {
                                    refuse(&channel, &daemon_version, "(none declared)");
                                    refused = true;
                                    authenticated = false;
                                    subscription = None;
                                    continue;
                                }
                                None => {}
                                Some(client_version)
                                    if !is_protocol_compatible(&daemon_version, client_version) =>
                                {
                                    refuse(&channel, &daemon_version, client_version);
                                    refused = true;
                                    authenticated = false;
                                    subscription = None;
                                    continue;
                                }
                                Some(_) => {}
                            }
                            let is_handshake = !hello_seen;
                            hello_seen = true;
                            authenticated = true;
                            // Authenticated: the slot goes back for the next connection.
                            drop(pre_auth_permit.take());
                            if subscription.is_none() {
                                subscription = Some(subscribe(host.as_ref(), &ctx));
                            }
                            // Transport owns socket->identity; the daemon reads it off the context.
                            ctx.set_identity(CallerIdentity {
                                user_id: hello.user_id.clone(),
                                name: hello.name.clone(),
                            });
                            if hello.supported_contribution_kinds.is_some() || is_handshake {
                                ctx.set_supported_contribution_kinds(
                                    hello.supported_contribution_kinds.clone(),
                                );
                            }
                            // Handed on unless it is a pure handshake — the opening hello of a
                            // connection the host has never heard of. There is no cached identity
                            // to correct in that case, and every host treats it as a no-op.
                            // Anything else is a *rename*: either a repeat hello, or a first hello
                            // from a connection whose earlier commands already made the host cache
                            // an identity for it. Both need to reach the host, or the rest of the
                            // room keeps seeing the stale name until the next attach.
                            if !is_handshake || dispatched_any {
                                host.handle(command, &ctx);
                            }
                            continue;
                        }
                        if !authenticated {
                            if pre_auth_info_answered || !is_pre_auth_command(&command) { continue; }
                            pre_auth_info_answered = true;
                            host.handle(command, &pre_auth_ctx);
                            continue;
                        }
                        dispatched_any = true;
                        host.handle(command, &ctx);
                    }
                    // Ping/Pong are answered by tungstenite itself; a Close ends the stream on the
                    // next poll, and a continuation frame never surfaces (the reader reassembles).
                    _ => {}
                }
            }
            // Only armed while the connection has not introduced itself. `authenticated` is
            // checked in the guard rather than after firing so that a connection which
            // authenticates and then idles for hours is not re-examined every two seconds.
            //
            // Firing drops the connection outright rather than queuing a close and waiting for the
            // echo: a peer that does not read would never see the close, and would stay connected
            // for as long as it liked (#874). The close frame is a courtesy, bounded in time.
            () = &mut auth_deadline, if !authenticated => {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(DEADLINE_CLOSE_GRACE_MS),
                    write.send(Message::Close(None)),
                )
                .await;
                break;
            }
            () = until_evicted(evicted.as_deref()), if !authenticated => break,
            () = channel.overflow.notified() => {
                report_slow_consumer(&options, &channel);
                break;
            }
            _ = shutdown.changed() => break,
        }
    }

    // Every exit path lands here: `None` from either channel, a write error, a read error, the
    // auth deadline, a slow consumer, or shutdown. The subscription is dropped first so nothing more
    // is queued, and the host is told the connection is gone so it can release attachments and
    // presence.
    drop(subscription);
    host.on_disconnect(&connection_id);
}

/// Resolves when `evicted` is signalled; never, for a connection that holds no slot.
async fn until_evicted(evicted: Option<&Notify>) {
    match evicted {
        Some(evicted) => evicted.notified().await,
        None => std::future::pending().await,
    }
}

/// Forward every host event to this connection.
fn subscribe(host: &dyn SessionHost, ctx: &Arc<ReplyContext>) -> Subscription {
    let ctx = Arc::clone(ctx);
    host.on_event(Arc::new(move |event: &DaemonEvent| {
        ctx.reply(event);
    }))
}

/// The channel a pre-auth `daemon.info` is answered through: the nonce, `stateDir` and `logFile`
/// become [`cadre_protocol::DAEMON_INFO_REDACTED`] (#995 §1). Before this, the nonce was the one
/// thing a client could check a listener against, and anyone could read it; now only the token
/// proves identity, and the nonce is kept for an authenticated caller. Every other event passes
/// through unchanged, though nothing else is answered before authentication.
struct RedactingChannel {
    inner: Arc<dyn ReplyChannel>,
}

impl ReplyChannel for RedactingChannel {
    fn reply(&self, event: &DaemonEvent) {
        if let DaemonEvent::DaemonInfoResult(info) = event {
            let mut info = info.clone();
            let redacted = cadre_protocol::DAEMON_INFO_REDACTED.to_owned();
            info.nonce.clone_from(&redacted);
            info.state_dir.clone_from(&redacted);
            info.log_file = redacted;
            self.inner.reply(&DaemonEvent::DaemonInfoResult(info));
            return;
        }
        self.inner.reply(event);
    }

    fn buffered_bytes(&self) -> Option<u64> {
        self.inner.buffered_bytes()
    }
}

/// Compare a presented token with the required one in time independent of where they differ
/// (#883). The length is not hidden, and need not be: every daemon mints the same length.
fn token_matches(presented: Option<&str>, required: &str) -> bool {
    presented.is_some_and(|presented| bool::from(presented.as_bytes().ct_eq(required.as_bytes())))
}

fn report_slow_consumer(options: &TransportServerOptions, channel: &SocketReplyChannel) {
    report(
        options.on_error.as_ref(),
        &ServerError::SlowConsumer {
            buffered: channel.buffered.load(Ordering::Relaxed),
            limit: channel.limit,
        },
    );
}

/// Say both versions and the remedy, then close with a code no network failure produces.
fn refuse(channel: &SocketReplyChannel, daemon_version: &str, client_version: &str) {
    let reason = describe_protocol_mismatch(daemon_version, client_version);
    channel.reply(&DaemonEvent::DaemonProtocolMismatch(
        DaemonProtocolMismatch {
            r#type: DaemonProtocolMismatch::TYPE.to_owned(),
            daemon_version: daemon_version.to_owned(),
            client_version: client_version.to_owned(),
            reason: reason.clone(),
            hint: PROTOCOL_MISMATCH_HINT.to_owned(),
        },
    ));
    // RFC 6455 caps the close reason at 123 *bytes*, and `client_version` is peer-supplied — a
    // multibyte version string would sail past the limit under a character-count truncation and
    // make the close frame illegal. The event above carries the full text regardless, so
    // truncating hard here costs nothing.
    channel.close(Some((
        PROTOCOL_MISMATCH_CLOSE_CODE,
        truncate_utf8(&reason, 123),
    )));
}

fn on_binary_message(host: &dyn SessionHost, data: Bytes, ctx: &Arc<ReplyContext>) {
    // Checked before decoding, exactly as `if (!host.handleBinary) return;` is: a host with no
    // binary path pays nothing for a peer that sends bytes at it.
    if !host.handles_binary() {
        return;
    }
    let Some(frame) = decode_binary_frame(data) else {
        return;
    };
    host.handle_binary(frame, ctx);
}

/// One queued outbound frame.
enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
    Close(Option<(u16, String)>),
}

impl Outgoing {
    fn byte_len(&self) -> u64 {
        match self {
            Self::Text(text) => text.len() as u64,
            Self::Binary(bytes) => bytes.len() as u64,
            Self::Close(_) => 0,
        }
    }

    fn into_message(self) -> Message {
        match self {
            Self::Text(text) => Message::Text(text.into()),
            Self::Binary(bytes) => Message::Binary(Bytes::from(bytes)),
            Self::Close(None) => Message::Close(None),
            Self::Close(Some((code, reason))) => Message::Close(Some(CloseFrame {
                code: CloseCode::from(code),
                reason: reason.into(),
            })),
        }
    }
}

/// The direct WebSocket's reply channel.
///
/// The channel itself is unbounded in *count*, but what it holds is bounded in *bytes* by
/// `limit`: the frame that would take `buffered` past it is dropped instead, the connection task is
/// woken through `overflow` to drop the socket, and nothing is queued after that (#874).
struct SocketReplyChannel {
    outbox: mpsc::UnboundedSender<Outgoing>,
    buffered: AtomicU64,
    limit: u64,
    overflowed: AtomicBool,
    overflow: Notify,
}

impl SocketReplyChannel {
    fn queue(&self, outgoing: Outgoing) {
        if self.overflowed.load(Ordering::Relaxed) {
            return;
        }
        let len = outgoing.byte_len();
        let before = self.buffered.fetch_add(len, Ordering::Relaxed);
        // Re-checked after the add: another producer may have tripped the bound between the check
        // above and here, and a frame queued behind a dropped one would arrive out of sequence.
        if (len > 0 && before.saturating_add(len) > self.limit)
            || self.overflowed.load(Ordering::Relaxed)
        {
            self.buffered.fetch_sub(len, Ordering::Relaxed);
            // `notify_one` stores a permit when the task is not waiting yet, so the wake-up cannot
            // be lost; the swap makes it happen once.
            if !self.overflowed.swap(true, Ordering::Relaxed) {
                self.overflow.notify_one();
            }
            return;
        }
        if self.outbox.send(outgoing).is_err() {
            // The connection task is gone. Undo the accounting so a host polling
            // `buffered_bytes()` on a dead context does not see a number that only grows.
            self.buffered.store(0, Ordering::Relaxed);
        }
    }

    fn close(&self, frame: Option<(u16, String)>) {
        self.queue(Outgoing::Close(frame));
    }
}

impl ReplyChannel for SocketReplyChannel {
    fn reply(&self, event: &DaemonEvent) {
        // Serialized here, on the caller's thread, as `socket.send(encodeFrame(event))` is: a host
        // fanning one event out to fifty sockets should pay fifty serializations where it can see
        // them, not fifty wakeups of a task that then does the same work.
        self.queue(Outgoing::Text(encode_daemon_event(event)));
    }

    fn supports_binary(&self) -> bool {
        true
    }

    fn reply_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
        // An over-cap header is a bug in the caller, not in the peer; the TypeScript throws it out
        // of `socket.send` and into `onError`. Dropping is the closest equivalent that does not
        // take down the connection over a frame the host built wrong.
        if let Ok(frame) = encode_binary_frame(header, payload) {
            self.queue(Outgoing::Binary(frame));
        }
    }

    /// This is the one path where a binary frame is genuinely bytes on the wire — the relay's
    /// re-encodes to base64 inside the sealed envelope.
    fn raw_binary(&self) -> bool {
        true
    }

    fn buffered_bytes(&self) -> Option<u64> {
        Some(self.buffered.load(Ordering::Relaxed))
    }
}

fn report(hook: Option<&ErrorHook>, error: &ServerError) {
    if let Some(hook) = hook {
        hook(error);
    }
}

/// Is this peer address on this machine?
///
/// IPv4 loopback is the whole `127.0.0.0/8` block, not just `127.0.0.1` — `127.0.0.2` is equally
/// local and a check for the one literal would misreport it. IPv6 loopback is `::1`, which a v6
/// socket accepting a v4 connection also reports v4-mapped as `::ffff:127.0.0.1`.
///
/// An **absent** address is not local. Answering "local" to "I do not know" would make the unknown
/// case the permissive one, which is the wrong direction for a check whose only job is to withhold
/// a capability.
///
/// Deliberately string-shaped rather than taking an `IpAddr`, and this is not laziness: the
/// TypeScript's rules are about the *spelling* — `"127.0.0"` has three octets and is refused,
/// `"1127.0.0.1"` is refused because the first octet is not the string `"127"`, and
/// `"127.0.0.999"` is refused on the range check. An `IpAddr` parse would refuse all three too,
/// but for a different reason and with a different set of edge cases, and the port's job is to
/// answer the same way on the same inputs.
#[must_use]
pub fn is_loopback_address(address: Option<&str>) -> bool {
    let Some(address) = address else { return false };
    if address.is_empty() {
        return false;
    }
    if address == "::1" {
        return true;
    }
    let v4 = address.strip_prefix("::ffff:").unwrap_or(address);
    let octets: Vec<&str> = v4.split('.').collect();
    if octets.len() != 4 {
        return false;
    }
    if octets[0] != "127" {
        return false;
    }
    octets.iter().all(|octet| {
        (1..=3).contains(&octet.len())
            && octet.bytes().all(|b| b.is_ascii_digit())
            && octet.parse::<u16>().is_ok_and(|n| n <= 255)
    })
}

/// Cut a string to at most `max_bytes` of UTF-8, never splitting a code point.
fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let mut end = max_bytes;
    // `is_char_boundary` walks back at most three bytes, which is the length of the longest
    // partial code point a cut can leave behind.
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

#[cfg(test)]
mod tests {
    use super::{token_matches, truncate_utf8};

    /// The constant-time comparison is still a comparison: equal only for the same bytes, and
    /// never for an absent token.
    #[test]
    fn token_matches_only_the_exact_token() {
        assert!(token_matches(Some("sekrit"), "sekrit"));
        assert!(!token_matches(Some("sekriT"), "sekrit"));
        assert!(!token_matches(Some("sekri"), "sekrit"));
        assert!(!token_matches(Some("sekrit2"), "sekrit"));
        assert!(!token_matches(Some(""), "sekrit"));
        assert!(!token_matches(None, "sekrit"));
    }

    /// RFC 6455 caps a close reason at 123 **bytes**, and a cut that split a code point would make
    /// the frame illegal rather than merely long.
    #[test]
    fn truncate_utf8_cuts_on_a_character_boundary() {
        assert_eq!(truncate_utf8("short", 123), "short");
        assert_eq!(truncate_utf8("abcdef", 3), "abc");
        // Three-byte characters against a limit that falls inside one: the result is 3 bytes, not
        // 4, because the fourth would have been half of a `→`.
        let arrows = "→".repeat(10);
        let cut = truncate_utf8(&arrows, 4);
        assert_eq!(cut, "→");
        assert_eq!(cut.len(), 3);
        // The boundary walk has to handle a limit that lands on the first byte of a character.
        assert_eq!(truncate_utf8("é", 1), "");
        // A 4-byte code point is the longest thing a cut can leave a fragment of.
        assert_eq!(truncate_utf8("🙂🙂", 7), "🙂");
        // And the real string: it is entirely ASCII up to the em dash, so a 123-byte cut of a long
        // one is still valid UTF-8.
        let reason = crate::version::describe_protocol_mismatch("0.1.0", &"→".repeat(80));
        let cut = truncate_utf8(&reason, 123);
        assert!(cut.len() <= 123 && reason.starts_with(&cut));
    }

    /// #893: a slot given back — by authenticating or by leaving — is free for the next
    /// connection, so only a genuinely full table evicts anyone.
    #[test]
    fn a_released_slot_is_reused_without_evicting_anyone() {
        let slots = super::PreAuthSlots::new(2);
        let (first, evicted) = slots.admit();
        assert!(!evicted);
        let (_second, evicted) = slots.admit();
        assert!(!evicted);
        drop(first);
        let (_third, evicted) = slots.admit();
        assert!(!evicted, "a returned slot was not reused");
        let (_fourth, evicted) = slots.admit();
        assert!(evicted, "a full table admits by evicting the oldest");
    }
}
