//! The connection: handshake, acked room requests, forwarding, and reconnection.
//!
//! # What is ported from `relay-client.ts`, and what is not
//!
//! `packages/transport/src/relay-client.ts` is a **socket.io** client. Its transport is the thing
//! this seam is replacing, so what is ported is its list of responsibilities:
//!
//! | `relay-client.ts` | here |
//! |---|---|
//! | `auth: { token }` in the socket.io handshake | the `hello` envelope (§3) |
//! | `socket.emit("room", …, ack)` | a correlated `room` envelope + `ack` (§5) |
//! | `joinedSessions` re-emitted on every `connect` | [`Driver::rejoin`] |
//! | `socket.emit("frame" \| "signal", …)` fire-and-forget | [`RelayClient::send_frame`] / [`RelayClient::send_signal`] |
//! | refusing an oversized frame rather than sending it | [`RelayClient::send_frame`] |
//! | socket.io's own reconnect + emit buffering | [`ReconnectPolicy`] + the command queue |
//! | `secretboxSeal` / `KeyGrant` / `/machines/:id/keys` | **not ported** — see the crate docs |
//! | `WebRTCDataPath`, chunking, reassembly | **not ported** — see the crate docs |
//!
//! # Reconnection is the whole point of this module
//!
//! Room membership is **per connection**. The relay keeps it in the hub keyed by the live
//! `*Conn`, and a relay restart — or any dropped socket — takes it with it. A client that
//! reconnects and does not re-join is authenticated, looks healthy, and receives nothing: no
//! frames, no presence, no registry events for the rooms it thought it held. Every unit test
//! still passes, because nothing in a single connection's life is wrong.
//!
//! So the membership set lives in the [`Driver`], not in the connection, and every connection —
//! including the first — begins by replaying it. `tests/live_relay.rs`'s
//! `room_membership_survives_a_relay_restart` proves it the only way it can be proved: by
//! killing the relay process, starting another on the same port, and asserting that a frame the
//! new relay routes to `session:<id>` still arrives.
//!
//! # Two behaviours a reader will want the reasoning for
//!
//! **A denied re-join does not forget the room.** §4.1's denials are uniform: a machine that does
//! not exist, a machine you may not see, and a database the relay could not read all answer
//! `{"ok":false}`. So "you have lost access" and "the relay's Postgres blinked" are the same
//! message, and a client that dropped the room on the first `false` would silently stop
//! receiving a session's traffic because of a transient outage — with no event anywhere saying
//! so. The room is kept and retried on the next connection, and the denial is reported in
//! [`RelayEvent::Reconnected`]'s `denied` so a caller that *does* know the difference can act.
//!
//! **Commands issued while disconnected are queued, not dropped.** socket.io buffers emits while
//! it is down, and `relay-client.ts` depends on that: its own comment says reporting a blip as a
//! closed connection "would tear this client down, discard that buffer and replace a self-healing
//! outage with a redial". The command channel here is that buffer. The cost is stated where it
//! bites: a [`RelayClient::join_session`] that times out may still take effect later, because the
//! request was queued rather than cancelled.
//!
//! **The connection lives as long as a [`RelayClient`] handle does.** Dropping the last one tears
//! it down, which is `cadre-transport`'s rule for the local seam and is kept here for one
//! consistency: a caller that holds the event receiver and forgets the handle would otherwise
//! keep a socket, a task and a reconnect schedule alive with nothing able to stop them.
//!
//! # Delivery guarantee: at most once, and no retransmit
//!
//! A `frame` or `signal` is fire-and-forget on both ingresses (§5), and this client does not
//! improve on that. [`RelayClient::send_frame`] returning `Ok` means *queued*, not *delivered*:
//! one that was dequeued and then failed to reach a dying socket is lost, and is not replayed on
//! the next connection. Replaying it would be worse — the reconnect boundary is exactly where a
//! duplicate would be indistinguishable from a retry at the layer above, and that layer is the
//! one holding the sequence numbers. A caller that needs delivery confirmation gets it from the
//! reply the far side sends, not from this method.
//!
//! # Two known limitations, stated rather than discovered later
//!
//! **A write and a read share one task.** [`Driver::serve`] `await`s the socket's `send` inside
//! its select, so a relay that stops reading stalls this client's *reads* as well — including the
//! acks it is waiting for. The fix is a separate writer task with its own queue, which is what
//! the Go relay does (`internal/relay/conn.go`, and its comment on why the first version
//! deadlocked). It is not done here for two reasons: `cadre-transport`'s `pump` has exactly the
//! same shape on the local seam, so this is the house pattern rather than a novel risk; and the
//! relay bounds its own inbound message at 1 MiB and reads continuously, so the window in which
//! a healthy relay stops reading is a relay that is already failing. Revisit when this client
//! carries bulk transfers.
//!
//! **`close()` can wait out an in-flight re-join.** The membership replay in [`Driver::serve`]
//! does not select on the shutdown channel, so a `close()` issued during one is answered when the
//! replay finishes or when [`RelayClientOptions::ack_timeout`] fires — bounded, but not instant.
//! Selecting on shutdown mid-replay would mean deciding what a half-replayed membership set means
//! to a client that is going away anyway, which is complexity bought for nothing.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use cadre_protocol::generated::{RelayFrame, RoomRequest, SignalMessage};
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::envelope::{
    close_code, decode_envelope, decode_inbound, encode_envelope, encode_fire_direct, event,
    Envelope, InboundEnvelope, MAX_FRAME_BYTES, PATH,
};
use crate::messages::{Ack, Challenge, Hello, Principal, Proof, Ready};

/// Where a token comes from.
///
/// Async and re-invoked on **every** connection attempt, because the credential is minted rather
/// than stored: `relayAuthenticate` performs a challenge/verify round trip against the relay's
/// REST surface, and a reconnect after a long outage is exactly the case where the token held
/// from the first connect has expired. A `&str` field instead of this trait would work until the
/// first outage longer than the token TTL, and then fail as an unexplained 4401 loop.
#[async_trait::async_trait]
pub trait TokenSource: Send + Sync + 'static {
    /// Produce a bearer token, or say why not.
    ///
    /// # Errors
    ///
    /// Any failure to mint. Treated as a **retryable** connection failure: the authenticator
    /// being unreachable is an outage, not a refusal.
    async fn token(&self) -> Result<String, String>;

    /// Sign the relay's proof-of-possession challenge (§3, issue #153).
    ///
    /// # Why this lives on the token source rather than in the options
    ///
    /// A machine token now carries `cnf.jkt`, the thumbprint of the machine's enrolment key, and
    /// the relay makes the connecting peer sign a fresh nonce with that key before admitting it.
    /// The thing that already holds the key is *this* — a token source for a machine is the
    /// challenge/verify client, which signs `POST /auth/challenge`'s nonce with the same key to
    /// get the token in the first place. Putting the key anywhere else would mean two places to
    /// configure one credential, and a `RelayClientOptions` carrying a secret would put it inside
    /// a `Debug` derive.
    ///
    /// Only the nonce is passed, and the omission is deliberate: the transcript
    /// ([`possession_transcript`](crate::messages::possession_transcript)) also binds the machine
    /// id, which the implementer must take from **its own configuration**. This crate could not
    /// supply it honestly — it learns the principal from `ready`, which has not arrived yet — and
    /// the relay does not send it, so that nothing a peer chose ends up in what this key signs.
    ///
    /// # The default is a refusal, and that is the correct default
    ///
    /// A user principal is never challenged, so most implementations never need this — but a
    /// source that *is* asked and has no key must fail loudly rather than send something. The
    /// error ends the handshake as [`CloseCause::ProofUnavailable`], which is **terminal**: unlike
    /// a token that could not be minted, this is not an outage at some other service. It is this
    /// process being unable to prove what it claims to be, and every later attempt reaches the same
    /// missing key.
    ///
    /// # Errors
    ///
    /// Any failure to sign, including "this source holds no machine key".
    async fn prove_possession(&self, nonce: &str) -> Result<Proof, String> {
        let _ = nonce;
        Err(
            "this token source holds no machine key, so it cannot answer a possession challenge"
                .to_owned(),
        )
    }
}

/// A token that never changes. For tests, and for a caller holding a long-lived credential.
#[derive(Clone)]
pub struct StaticToken(pub String);

impl std::fmt::Debug for StaticToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("StaticToken").field(&"<redacted>").finish()
    }
}

#[async_trait::async_trait]
impl TokenSource for StaticToken {
    async fn token(&self) -> Result<String, String> {
        Ok(self.0.clone())
    }
}

/// When to redial, and how fast.
#[derive(Clone, Copy, Debug)]
pub struct ReconnectPolicy {
    /// Off means one connection: the first loss is reported as [`RelayEvent::Closed`] and the
    /// driver exits.
    pub enabled: bool,
    /// The first delay. Doubles per attempt up to [`Self::max`].
    pub base: Duration,
    /// The ceiling on the delay.
    pub max: Duration,
    /// Whether a `4401` is worth redialling.
    ///
    /// **Default `false`, and the reason is §3's uniform refusal.** One code covers a bad
    /// signature, a wrong issuer, a wrong audience, an expired token and the revocation floor —
    /// so the client cannot tell "mint a fresh token and this works" from "this principal is not
    /// allowed here", and retrying the second is a hot loop against an endpoint that will never
    /// say yes. Set it when the [`TokenSource`] genuinely mints a *new* credential each call, in
    /// which case the expiry case becomes self-healing and the refusal case is bounded by
    /// [`Self::max`].
    pub retry_unauthorized: bool,
}

impl Default for ReconnectPolicy {
    fn default() -> Self {
        // 1s/30s are `relay-client.ts`'s own data-path retry defaults, reused so the two
        // reconnecting things in a client back off on the same schedule.
        Self {
            enabled: true,
            base: Duration::from_secs(1),
            max: Duration::from_secs(30),
            retry_unauthorized: false,
        }
    }
}

/// How to reach a relay, and how to behave once there.
#[derive(Clone, Debug)]
pub struct RelayClientOptions {
    /// `ws://host:port` or `wss://host`. [`PATH`] is appended unless the URL already ends with it.
    ///
    /// A production relay is `wss://`. There is no automatic upgrade and no automatic downgrade:
    /// the scheme written here is the scheme dialled, and anything else is refused by name.
    pub url: String,
    /// How a `wss://` relay's certificate is verified. Defaults to the machine's trust store; see
    /// [`cadre_transport::tls`] for the backend, the fallback and the one escape hatch.
    ///
    /// Ignored for a `ws://` URL, which is what the live fence in `tests/live_relay.rs` uses.
    pub tls: cadre_transport::TlsPolicy,
    /// Redial policy.
    pub reconnect: ReconnectPolicy,
    /// How long to wait for `ready` after sending `hello`. Defaults to the relay's own
    /// [`crate::envelope::HANDSHAKE_TIMEOUT`], so a client gives up at the moment the relay would.
    pub handshake_timeout: Duration,
    /// How long a caller waits for an `ack`. Bounds a room request against a relay that answers
    /// nothing; see the module docs for what a timeout does *not* mean.
    pub ack_timeout: Duration,
}

impl RelayClientOptions {
    /// Options for `url` with every default.
    #[must_use]
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            tls: cadre_transport::TlsPolicy::default(),
            reconnect: ReconnectPolicy::default(),
            handshake_timeout: crate::envelope::HANDSHAKE_TIMEOUT,
            ack_timeout: Duration::from_secs(10),
        }
    }

    /// Replace the TLS trust policy.
    ///
    /// The reason to reach for this is a development relay with a self-signed certificate, and the
    /// way to do it is [`cadre_transport::TlsPolicy::trusting_additional_root_pem`] — which adds
    /// an anchor and leaves verification on. There is no way to turn verification off; read that
    /// method's documentation for what trusting an extra root costs.
    #[must_use]
    pub fn with_tls(mut self, tls: cadre_transport::TlsPolicy) -> Self {
        self.tls = tls;
        self
    }
}

/// Why a connection ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CloseCause {
    /// [`RelayClient::close`] was called.
    Requested,
    /// Close `4401`: no usable token, or the token was refused. One verdict for every rule.
    Unauthorized,
    /// Close `4400`: a framing rule was broken. Carries the relay's reason, which for this client
    /// means a bug in it — the two ways to earn a 4400 are a first message that is not a
    /// well-formed `hello` and *any* binary message.
    Protocol(String),
    /// Close `4403`: the token was accepted and the proof of possession was not (issue #153).
    ///
    /// **Terminal**, and distinctly so. This means the machine key this process signed with is not
    /// the one its own token is bound to — a wrong key file, a machine re-enrolled under a new
    /// key, or a stolen token being replayed from a host that does not hold the key. None of those
    /// is fixed by redialling, and unlike [`Self::Unauthorized`] no `retry_unauthorized` escape
    /// applies, because minting a *fresh* token would produce a token bound to the same key.
    ProofFailed,
    /// The [`TokenSource`] could not produce a possession proof at all: no machine key, or a key it
    /// cannot sign with. Carries the reason.
    ///
    /// **Terminal, and deliberately not [`Self::TokenUnavailable`].** They look alike and are
    /// opposite: a token that cannot be minted is an *authenticator* that is unreachable, which the
    /// next attempt may find up, whereas this is local configuration and the next attempt reaches
    /// the same missing key. Folding it into the retryable case would give a daemon wired up wrong
    /// an endless 30-second backoff whose only symptom is that nothing ever connects.
    ProofUnavailable(String),
    /// Close `4408`, or no `ready` within [`RelayClientOptions::handshake_timeout`].
    HandshakeTimeout,
    /// Close `1009`: a message exceeded [`MAX_SOCKET_MESSAGE_BYTES`]. Emitted by the WebSocket
    /// layer, so it arrives without the relay having decided anything.
    TooLarge,
    /// A `revoked` event arrived (§4.3). Terminal by the **event**, never by the close code: the
    /// relay closes 1000 here, which is indistinguishable from an ordinary hang-up.
    Revoked,
    /// A `fenced` event arrived (§4.3): this uplink was superseded under the writer lease.
    Fenced,
    /// Close `4426`. **No relay sends this today** — see [`RelayClient::connect`]'s notes on
    /// architecture §8.3 — and it is classified anyway so that if capability negotiation ever
    /// lands on this seam, a client built now reports it as a version refusal rather than as an
    /// unexplained disconnect.
    ProtocolMismatch,
    /// The socket failed, or the peer hung up without a code this client knows.
    Transport(String),
    /// The [`TokenSource`] could not produce a credential.
    TokenUnavailable(String),
    /// TLS could not be established: the relay's certificate was refused, the URL is one this
    /// build cannot reach (a non-WebSocket scheme, a configured proxy it cannot use), or no trust
    /// anchors could be assembled. Carries the reason.
    ///
    /// **Terminal**, unlike [`Self::Transport`], and that distinction is the whole reason it is a
    /// separate variant. A certificate this client will not accept gives the same answer on every
    /// redial, so a client that folded it into `Transport` would back off to 30 seconds and
    /// re-refuse forever — presenting a misconfiguration as an outage, with the cause buried in a
    /// string nobody classified. `cadre_transport::tls::certificate_refusal` is what recognises
    /// it, by downcasting to `rustls::Error` rather than by matching message text.
    TlsRefused(String),
}

impl CloseCause {
    /// Whether redialling could ever help.
    #[must_use]
    fn is_terminal(&self, policy: &ReconnectPolicy) -> bool {
        match self {
            Self::Requested
            | Self::Protocol(_)
            | Self::ProofFailed
            | Self::ProofUnavailable(_)
            | Self::Revoked
            | Self::Fenced
            | Self::ProtocolMismatch
            | Self::TlsRefused(_) => true,
            Self::Unauthorized => !policy.retry_unauthorized,
            // A 1009 is the *peer's* verdict on a message this client sent, so redialling is
            // right: the connection is unusable, the client is not. `send_frame` refuses
            // oversized frames precisely so this stays unreachable.
            Self::HandshakeTimeout
            | Self::TooLarge
            | Self::Transport(_)
            | Self::TokenUnavailable(_) => false,
        }
    }
}

/// What the driver tells a caller.
#[derive(Clone, Debug, PartialEq)]
pub enum RelayEvent {
    /// A connection authenticated. Emitted for every connection *after* the first — the first
    /// one's principal is [`RelayClient::connect`]'s return value.
    Ready(Principal),
    /// A reconnect finished re-establishing membership. `rejoined` is the rooms the relay
    /// confirmed; `denied` is the rooms it refused, which are **kept** and retried next time.
    ///
    /// It means "the replay finished", **not** "traffic starts here". The relay begins delivering
    /// to a room the instant that room's join is acked, so a client holding several rooms can see
    /// `Frame`s from the first one before this event arrives. Making it come first would mean
    /// withholding delivered messages to tidy up an ordering, which is the wrong trade on a seam
    /// whose whole failure mode is messages that never arrive.
    Reconnected {
        /// Which redial this was for the current outage, counting from 1.
        attempt: u32,
        /// Rooms the relay confirmed, in the order they were requested.
        rejoined: Vec<String>,
        /// Rooms the relay refused. See the module docs for why they are not forgotten.
        denied: Vec<String>,
    },
    /// A `frame` (§4.3). The relay cannot read it and neither can this crate: `ciphertext` is
    /// opened a layer above.
    Frame(Box<RelayFrame>),
    /// A `signal` (§4.3), addressed to this user.
    Signal(Box<SignalMessage>),
    /// Any other relay -> client event: `registry`, `presence`, `key.grant`, `viewer.left`,
    /// `share`, `org`, `session.fork`, `session.rotate-key`, and anything a newer relay adds.
    ///
    /// Delivered raw rather than decoded, deliberately. §2 grows additively, and a client that
    /// parsed each of these into a struct would **drop** an event whose payload gained a member —
    /// silently, and only against a newer relay. The caller decodes with `cadre-protocol`, which
    /// is where validating against the artifact belongs.
    Event {
        /// The envelope's `type`.
        name: String,
        /// Its `data`, if any.
        data: Option<Value>,
    },
    /// `fenced` or `revoked` (§4.3). The relay closes next; the close follows as
    /// [`RelayEvent::Closed`].
    Terminal {
        /// `fenced` or `revoked`.
        name: String,
        /// Its `data`, if any. Not required to decode — see [`crate::messages::RevokedEvent`].
        data: Option<Value>,
    },
    /// A `frame` or `signal` whose payload did not decode.
    ///
    /// The relay drops these in silence (§2) and so does this client — but it says so. A silent
    /// drop on the receiving end is indistinguishable from a message that was never sent, which
    /// is the hardest class of bug on a seam with two implementations.
    Malformed {
        /// The envelope's `type`.
        name: String,
    },
    /// The connection went away. `retrying` says whether a redial is scheduled.
    Disconnected {
        /// The close code, when the peer sent one.
        code: Option<u16>,
        /// Why, as far as this client can tell.
        cause: CloseCause,
        /// Whether the driver will redial.
        retrying: bool,
    },
    /// The driver has stopped. No further events follow.
    Closed(CloseCause),
}

/// What a caller's request can fail with.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum RelayError {
    /// The driver has stopped: [`RelayClient::close`] was called, or a terminal close ended it.
    #[error("the relay client is closed")]
    Closed,
    /// The connection carrying this request died before its `ack` arrived. The request may or may
    /// not have been applied — the relay acks after acting, so a lost ack is genuinely ambiguous.
    #[error("the connection was lost before the relay answered")]
    Disconnected,
    /// No `ack` within [`RelayClientOptions::ack_timeout`]. See the module docs: the request stays
    /// queued, so this is "no answer yet", not "did not happen".
    #[error("the relay did not answer within the ack timeout")]
    Timeout,
    /// A frame over [`MAX_FRAME_BYTES`], refused rather than sent.
    #[error("refused a {bytes}-byte frame: over the {MAX_FRAME_BYTES}-byte relay frame budget")]
    Oversized {
        /// The serialized size that was refused.
        bytes: usize,
    },
}

/// Why a connection could not be established.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ConnectError {
    /// The relay refused or the socket failed. Carries the same classification a later
    /// disconnect would.
    #[error("relay connect failed: {0:?}")]
    Refused(CloseCause),
    /// The URL cannot be reached by this build at all, or its TLS configuration cannot be
    /// satisfied, and nothing was dialled.
    ///
    /// This variant replaces the old `TlsNotSupported`, which existed because no TLS backend was
    /// linked and refusing `wss://` outright beat downgrading it in silence. TLS is linked now;
    /// the *property* that variant protected is kept — a URL this client cannot honour fails with
    /// a message naming the cause, rather than being quietly connected some other way.
    #[error("{0}")]
    Unreachable(#[from] cadre_transport::TlsError),
}

/// A relay connection.
///
/// `Clone` is a handle clone: every clone drives the same connection and the same membership set.
/// The driver task lives until [`Self::close`] or a terminal close — **not** until the last
/// handle drops, because a client that is only listening for events legitimately holds no handle.
#[derive(Clone, Debug)]
pub struct RelayClient {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    commands: mpsc::UnboundedSender<Command>,
    shutdown: mpsc::Sender<oneshot::Sender<()>>,
    ack_timeout: Duration,
}

#[derive(Debug)]
enum Command {
    Room {
        request: RoomRequest,
        reply: oneshot::Sender<Result<bool, RelayError>>,
    },
    Fire(Envelope),
    RawText(String),
    RawBinary(Vec<u8>),
}

/// The stream of everything the relay says. Returned by [`RelayClient::connect`].
pub type RelayEvents = mpsc::UnboundedReceiver<RelayEvent>;

impl RelayClient {
    /// Connect, authenticate, and start the driver.
    ///
    /// The first handshake is performed **before** this returns, so a refused credential is an
    /// error here rather than a silent redial loop: `connect` answers the question "may I talk to
    /// this relay at all", which no amount of retrying changes.
    ///
    /// # A note on `4426` and architecture §8.3
    ///
    /// §8.3 says capability negotiation at connect is provided by "the existing
    /// `ClientHello.protocolVersion` mechanism and the `4426` mismatch close code". Neither is on
    /// this seam. `ClientHello` is a *local daemon* command (`packages/protocol/src/commands.ts`),
    /// `hello` here carries a token and nothing else, and the relay's close-code table is
    /// 4400/4401/4408/1009. This client therefore sends no version and negotiates no capability;
    /// it classifies 4426 ([`CloseCause::ProtocolMismatch`]) so that the day the seam grows one,
    /// a client built today reports it correctly instead of as an unexplained drop.
    ///
    /// # `wss://`, and what is still refused
    ///
    /// `wss://` is dialled with the connector [`RelayClientOptions::tls`] resolves to, and the
    /// relay's certificate is verified against the machine's trust store. Nothing downgrades: a
    /// `wss://` URL whose certificate does not verify fails, it does not retry as plaintext.
    ///
    /// Refused before anything is dialled, each with a message naming the cause:
    ///
    /// - a scheme that is not `ws://` or `wss://` — `https://relay.example` is the mistake people
    ///   make, and it now says "did you mean wss://" instead of `UnsupportedUrlScheme`;
    /// - a host that must be reached through an `HTTPS_PROXY`/`ALL_PROXY`. `tokio-tungstenite`
    ///   has no proxy support and dials the origin directly, so honouring the variable is not an
    ///   option and ignoring it is the same silent-downgrade shape this method used to refuse
    ///   `wss://` to avoid. Loopback and `NO_PROXY` are exempt;
    /// - a trust configuration that produces no anchors.
    ///
    /// # Errors
    ///
    /// [`ConnectError::Unreachable`] for the refusals above, and [`ConnectError::Refused`] for
    /// everything that got as far as a socket, carrying the same [`CloseCause`] a later
    /// disconnect would — including [`CloseCause::TlsRefused`] for a certificate.
    pub async fn connect<T: TokenSource>(
        options: RelayClientOptions,
        tokens: T,
    ) -> Result<(Self, Principal, RelayEvents), ConnectError> {
        cadre_transport::refuse_unreachable_url(&options.url)?;
        // Resolved once, here, rather than per dial. The redial loop below can run for hours, and
        // re-reading the platform trust store on every attempt would put a pile of syscalls on the
        // reconnect path to reach the same answer. Resolving eagerly also means a policy that
        // cannot produce anchors is reported by `connect` — the call that asks "may I talk to this
        // relay at all" — instead of surfacing as an unexplained failure on the third retry.
        let (connector, tls_note) = if options.url.to_ascii_lowercase().starts_with("wss://") {
            let decision = options.tls.resolve()?;
            // The note travels with the connector so that a later "UnknownIssuer" can say *which*
            // trust store answered. Without it that message is equally consistent with "this
            // relay's CA is private" and "this process never managed to read your corporate root",
            // and those need opposite fixes.
            (Some(decision.connector()), decision.refusal_note())
        } else {
            (None, None)
        };
        let (commands_tx, commands_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = mpsc::channel(1);
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let ack_timeout = options.ack_timeout;

        let mut driver = Driver {
            endpoint: endpoint(&options.url),
            connector,
            tls_note,
            options,
            tokens: Arc::new(tokens),
            commands: commands_rx,
            shutdown: shutdown_rx,
            events: events_tx,
            machines: BTreeSet::new(),
            sessions: BTreeSet::new(),
            next_correlation: 0,
        };
        let connection = driver.establish().await.map_err(ConnectError::Refused)?;
        let principal = connection.principal.clone();
        tokio::spawn(driver.run(connection));

        Ok((
            Self {
                inner: Arc::new(Inner {
                    commands: commands_tx,
                    shutdown: shutdown_tx,
                    ack_timeout,
                }),
            },
            principal,
            events_rx,
        ))
    }

    /// Join `machine:<machine_id>` (§4.1) and remember it for every later connection.
    ///
    /// Many machines may be joined on one connection. That is not an extension: §8.2 says the
    /// wire migration multiplexes machines onto one socket, and "the protocol already permits
    /// it — frames carry `machineId`, and one socket can join many `machine:*` rooms". It is a
    /// divergence from `relay-client.ts`, which is one client per machine.
    ///
    /// # Errors
    ///
    /// See [`RelayError`]. `Ok(false)` is a **denial**, not an error.
    pub async fn join_machine(&self, machine_id: impl Into<String>) -> Result<bool, RelayError> {
        self.room(crate::messages::machine_join(machine_id)).await
    }

    /// Join `session:<session_id>` (§4.1) and remember it for every later connection.
    ///
    /// Join **before** sending frames for that session: replayed events broadcast to the room, so
    /// membership must precede the frame — the same ordering `relay-client.ts` documents on its
    /// `session.attach` path.
    ///
    /// # Errors
    ///
    /// See [`RelayError`].
    pub async fn join_session(&self, session_id: impl Into<String>) -> Result<bool, RelayError> {
        self.room(crate::messages::session_join(session_id)).await
    }

    /// Leave `session:<session_id>` and stop re-joining it. Always `Ok(true)` from the relay.
    ///
    /// # Errors
    ///
    /// See [`RelayError`].
    pub async fn leave_session(&self, session_id: impl Into<String>) -> Result<bool, RelayError> {
        self.room(crate::messages::session_leave(session_id)).await
    }

    async fn room(&self, request: RoomRequest) -> Result<bool, RelayError> {
        let (reply, answer) = oneshot::channel();
        self.inner
            .commands
            .send(Command::Room { request, reply })
            .map_err(|_| RelayError::Closed)?;
        match tokio::time::timeout(self.inner.ack_timeout, answer).await {
            Ok(Ok(verdict)) => verdict,
            Ok(Err(_dropped)) => Err(RelayError::Closed),
            Err(_elapsed) => Err(RelayError::Timeout),
        }
    }

    /// Send a `frame` (§4.1). Fire and forget: the relay never acks one.
    ///
    /// A frame over [`MAX_FRAME_BYTES`] is **refused rather than sent**, which is
    /// `relay-client.ts`'s rule and its reasoning: the relay answers an oversized message by
    /// closing the socket, so sending it would turn a per-frame problem into a per-connection
    /// failure that discards every other session's traffic in flight. Splitting it into
    /// `transport.chunk` carriers is the sender's job one layer up and is not in this crate.
    ///
    /// # Errors
    ///
    /// [`RelayError::Oversized`] or [`RelayError::Closed`].
    pub fn send_frame(&self, frame: &RelayFrame) -> Result<(), RelayError> {
        let hint = frame.ciphertext.len() + frame.nonce.len() + frame.machine_id.len() + 128;
        let (wire, bytes) = encode_fire_direct(event::FRAME, frame, hint);
        if bytes > MAX_FRAME_BYTES {
            return Err(RelayError::Oversized { bytes });
        }
        self.send_raw_text(wire)
    }

    /// Send a `signal` (§4.1). Fire and forget.
    ///
    /// # Errors
    ///
    /// [`RelayError::Closed`].
    pub fn send_signal(&self, signal: &SignalMessage) -> Result<(), RelayError> {
        let (wire, _) = encode_fire_direct(event::SIGNAL, signal, 512);
        self.send_raw_text(wire)
    }

    /// Send an arbitrary envelope with no correlation id.
    ///
    /// # Errors
    ///
    /// [`RelayError::Closed`].
    pub fn fire(&self, envelope: Envelope) -> Result<(), RelayError> {
        self.inner
            .commands
            .send(Command::Fire(envelope))
            .map_err(|_| RelayError::Closed)
    }

    /// Put an exact text message on the wire, bypassing every check above.
    ///
    /// For conformance probes: "an unknown `type` is ignored", "a malformed envelope does not
    /// close the connection". A caller reaching for this in production is reimplementing
    /// [`Self::send_frame`] without its size refusal.
    ///
    /// # Errors
    ///
    /// [`RelayError::Closed`].
    pub fn send_raw_text(&self, text: impl Into<String>) -> Result<(), RelayError> {
        self.inner
            .commands
            .send(Command::RawText(text.into()))
            .map_err(|_| RelayError::Closed)
    }

    /// Put a **binary** message on the wire, which §7 says never happens.
    ///
    /// Exists so a test can prove the refusal: the relay answers with close
    /// [`close_code::PROTOCOL`]. There is no legitimate use.
    ///
    /// # Errors
    ///
    /// [`RelayError::Closed`].
    pub fn send_raw_binary(&self, bytes: Vec<u8>) -> Result<(), RelayError> {
        self.inner
            .commands
            .send(Command::RawBinary(bytes))
            .map_err(|_| RelayError::Closed)
    }

    /// Close the connection and stop the driver. Idempotent; returns once the driver has stopped.
    pub async fn close(&self) {
        let (done, stopped) = oneshot::channel();
        if self.inner.shutdown.send(done).await.is_err() {
            return; // the driver is already gone
        }
        let _ = stopped.await;
    }
}

/// `ws://host:port` -> `ws://host:port/relay/v1`, and an explicit path left alone.
///
/// Left alone rather than overwritten because a relay behind a reverse proxy is legitimately
/// mounted under a prefix, and a client that rewrote the operator's path would be unroutable
/// there with no way to say so.
fn endpoint(url: &str) -> String {
    let trimmed = url.trim_end_matches('/');
    if trimmed.ends_with(PATH) {
        return trimmed.to_owned();
    }
    // Only a bare origin gets the path appended: `ws://host`, `ws://host:port`. Anything with a
    // path segment already is the operator's.
    let after_scheme = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
    if after_scheme.contains('/') {
        return trimmed.to_owned();
    }
    format!("{trimmed}{PATH}")
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Connection {
    write: SplitSink<Socket, Message>,
    read: SplitStream<Socket>,
    principal: Principal,
}

enum SessionEnd {
    Shutdown(oneshot::Sender<()>),
    /// Every [`RelayClient`] handle was dropped. Indistinguishable from a `close()` to the relay,
    /// and distinct here only because there is nobody to answer.
    Abandoned,
    Lost {
        code: Option<u16>,
        cause: CloseCause,
    },
}

/// A `room` request whose ack has not arrived. The request is kept beside the reply channel
/// because the *membership set* is updated from the ack, not from the send: a join the relay
/// denied must not be replayed on the next connection as if it had succeeded.
struct PendingRoom {
    request: RoomRequest,
    reply: oneshot::Sender<Result<bool, RelayError>>,
}

struct Driver<T: TokenSource> {
    endpoint: String,
    /// The TLS connector for a `wss://` endpoint, resolved once in [`RelayClient::connect`].
    /// `None` for `ws://`, where `tokio-tungstenite` needs none.
    connector: Option<tokio_tungstenite::Connector>,
    /// Where the anchors came from, when that is worth saying in a refusal. See
    /// `cadre_transport::tls::TrustDecision::refusal_note`.
    tls_note: Option<String>,
    options: RelayClientOptions,
    tokens: Arc<T>,
    commands: mpsc::UnboundedReceiver<Command>,
    shutdown: mpsc::Receiver<oneshot::Sender<()>>,
    events: mpsc::UnboundedSender<RelayEvent>,
    /// The machine rooms this client holds. Re-joined on every connection.
    machines: BTreeSet<String>,
    /// The session rooms this client holds. Re-joined on every connection.
    sessions: BTreeSet<String>,
    next_correlation: u64,
}

impl<T: TokenSource> Driver<T> {
    /// The connection lifecycle: serve, lose, redial, serve again.
    async fn run(mut self, first: Connection) {
        let mut connection = first;
        let mut attempt: u32 = 0;
        loop {
            match self.serve(&mut connection, &mut attempt).await {
                SessionEnd::Shutdown(done) => {
                    // A courtesy close frame, then the driver is finished. The relay's read loop
                    // answers a peer close by tearing its side down, so a client that just
                    // dropped the socket would leave it to a TCP timeout instead.
                    let _ = connection.write.send(Message::Close(None)).await;
                    self.emit(RelayEvent::Closed(CloseCause::Requested));
                    let _ = done.send(());
                    return;
                }
                SessionEnd::Abandoned => {
                    let _ = connection.write.send(Message::Close(None)).await;
                    self.emit(RelayEvent::Closed(CloseCause::Requested));
                    return;
                }
                SessionEnd::Lost { code, cause } => {
                    let retrying = self.options.reconnect.enabled
                        && !cause.is_terminal(&self.options.reconnect);
                    self.emit(RelayEvent::Disconnected {
                        code,
                        cause: cause.clone(),
                        retrying,
                    });
                    if !retrying {
                        self.emit(RelayEvent::Closed(cause));
                        return;
                    }
                    match self.redial(&mut attempt).await {
                        Some(next) => connection = next,
                        None => return,
                    }
                }
            }
        }
    }

    /// Redial until something answers, a terminal refusal arrives, or the caller closes.
    ///
    /// `None` means the driver is finished and has already emitted its [`RelayEvent::Closed`].
    async fn redial(&mut self, attempt: &mut u32) -> Option<Connection> {
        loop {
            *attempt = attempt.saturating_add(1);
            if !self.sleep_backoff(*attempt).await {
                self.emit(RelayEvent::Closed(CloseCause::Requested));
                return None;
            }
            match self.establish().await {
                Ok(connection) => {
                    self.emit(RelayEvent::Ready(connection.principal.clone()));
                    return Some(connection);
                }
                Err(cause) => {
                    let retrying = !cause.is_terminal(&self.options.reconnect);
                    self.emit(RelayEvent::Disconnected {
                        code: None,
                        cause: cause.clone(),
                        retrying,
                    });
                    if !retrying {
                        self.emit(RelayEvent::Closed(cause));
                        return None;
                    }
                }
            }
        }
    }

    /// Wait out the backoff. `false` means a close was requested during it — which is answered
    /// immediately rather than after a 30-second sleep, because a caller shutting down should not
    /// be held by a redial schedule.
    async fn sleep_backoff(&mut self, attempt: u32) -> bool {
        let policy = self.options.reconnect;
        let doubled = policy
            .base
            .saturating_mul(1u32 << attempt.saturating_sub(1).min(16));
        // Floored, because a zero `base` is almost always a `Duration::default()` nobody meant,
        // and `sleep(0)` against a relay that refuses instantly is a redial loop at whatever rate
        // the machine can dial — an accidental denial of service against one's own relay. 1ms is
        // invisible to a test that set a small base on purpose and enough to make the loop a loop
        // rather than a spin.
        let delay = doubled.min(policy.max).max(Duration::from_millis(1));
        tokio::select! {
            () = tokio::time::sleep(delay) => true,
            incoming = self.shutdown.recv() => {
                if let Some(done) = incoming {
                    let _ = done.send(());
                }
                false
            }
        }
    }

    /// Dial, `hello`, and wait for `ready` (§3).
    async fn establish(&mut self) -> Result<Connection, CloseCause> {
        // Both halves are bounded by the handshake budget, and both need to be. A `TokenSource`
        // that never answers, or a host that accepts the TCP connection and never completes the
        // upgrade — a firewall DROP, or something squatting the port — would otherwise leave this
        // pending forever, and `close()` cannot interrupt it: the shutdown channel is only read
        // between attempts. `cadre-transport`'s client draws the same distinction between "no
        // answer" and "refused" and for the same reason.
        let budget = self.options.handshake_timeout;
        let token = match tokio::time::timeout(budget, self.tokens.token()).await {
            Ok(Ok(token)) => token,
            Ok(Err(reason)) => return Err(CloseCause::TokenUnavailable(reason)),
            Err(_elapsed) => {
                return Err(CloseCause::TokenUnavailable(format!(
                    "the token source did not answer within {budget:?}"
                )))
            }
        };
        let socket =
            match tokio::time::timeout(
                budget,
                tokio_tungstenite::connect_async_tls_with_config(
                    &self.endpoint,
                    None,
                    false,
                    self.connector.clone(),
                ),
            )
            .await
            {
                Ok(Ok((socket, _response))) => socket,
                // A refused certificate is classified as itself, and therefore as **terminal**. Left
                // as `Transport` it would be retried on the reconnect schedule forever: the same
                // certificate, the same verdict, once every 30 seconds, reported to the caller as a
                // flapping network rather than as a relay this client will not talk to.
                Ok(Err(err)) => {
                    return Err(cadre_transport::certificate_refusal(&err).map_or_else(
                        || CloseCause::Transport(err.to_string()),
                        |refusal| {
                            CloseCause::TlsRefused(self.tls_note.as_ref().map_or_else(
                                || refusal.clone(),
                                |note| format!("{refusal} - {note}"),
                            ))
                        },
                    ))
                }
                Err(_elapsed) => {
                    return Err(CloseCause::Transport(format!(
                        "the relay did not complete the upgrade within {budget:?}"
                    )))
                }
            };
        let (mut write, mut read) = socket.split();

        let id = self.correlate();
        let hello = Envelope::correlated(
            event::HELLO,
            &id,
            serde_json::to_value(Hello { token: &token }).expect("a hello always serializes"),
        );
        if let Err(err) = write
            .send(Message::Text(encode_envelope(&hello).into()))
            .await
        {
            return Err(CloseCause::Transport(err.to_string()));
        }

        // Everything before `ready` is forwarded rather than dropped, and a **terminal** event
        // before `ready` ends the handshake with the relay's own verdict.
        //
        // This used to say nothing should arrive, on the grounds that the relay wrote `ready`
        // before it joined any room. That is no longer true and was never something to rely on:
        // since the Go relay made `ready` mean attached (protocol §3, issue #216), a connection is
        // in `user:<id>` / `uplink:<id>` *before* the response is written, so a revocation sweep or
        // the writer-lease fence can reach it inside its own handshake. Both close with 1000, which
        // says nothing on its own — so a `fenced`/`revoked` read here and then classified by the
        // close code alone would come out `Transport`, which is retryable, and the daemon would
        // reconnect forever against a credential the relay has already refused. Recognised by the
        // event, exactly as `serve` does.
        //
        // Anything non-terminal is still dispatched and the loop keeps waiting: §3's promise is
        // about `ready` arriving, not about it arriving first, and a client that silently discarded
        // a message it did not expect would hide the ordering bugs worth knowing about.
        let deadline = tokio::time::sleep(self.options.handshake_timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                () = &mut deadline => return Err(CloseCause::HandshakeTimeout),
                incoming = read.next() => {
                    let Some(message) = incoming else {
                        return Err(CloseCause::Transport("the relay hung up during the handshake".into()));
                    };
                    match message {
                        Ok(Message::Text(text)) => {
                            let Ok(envelope) = decode_envelope(&text) else { continue };
                            // A `ready` carrying *someone else's* correlation id is not the answer
                            // to this handshake. Only a mismatch is refused — an absent id is
                            // accepted, because §3 makes the echo conditional on the client having
                            // sent one and a conforming relay that echoed nothing must still be
                            // usable.
                            let mine = envelope.id.as_deref().is_none_or(|echoed| echoed == id);
                            if envelope.name == event::READY && mine {
                                let ready: Ready = envelope
                                    .data
                                    .clone()
                                    .and_then(|data| serde_json::from_value(data).ok())
                                    // Fatal, where §2 would merely drop a payload that fails its
                                    // schema. The divergence is deliberate: dropping it means
                                    // waiting out the handshake deadline and then reporting
                                    // "handshake timeout" about a relay that answered instantly
                                    // with nonsense, which sends an operator looking at the
                                    // network. Retrying it cannot help either — a relay that
                                    // cannot name the principal it authenticated will not name it
                                    // next time.
                                    .ok_or_else(|| {
                                        CloseCause::Protocol("ready carried no usable principal".into())
                                    })?;
                                return Ok(Connection { write, read, principal: ready.principal });
                            }
                            // The proof-of-possession challenge (§3, issue #153). Answered inline
                            // rather than dispatched, because it is part of *this* handshake: the
                            // relay reads exactly one message after the challenge and closes 4403
                            // on anything else, so there is nowhere for the answer to be produced
                            // asynchronously.
                            //
                            // Only a machine principal is ever challenged. A user connection never
                            // takes this branch, which is why the default `prove_possession` can
                            // be a refusal.
                            if envelope.name == event::CHALLENGE && mine {
                                let challenge: Challenge = envelope
                                    .data
                                    .clone()
                                    .and_then(|data| serde_json::from_value(data).ok())
                                    // Fatal for the same reason a malformed `ready` is: waiting
                                    // out the deadline would report "handshake timeout" about a
                                    // relay that answered instantly with nonsense.
                                    .ok_or_else(|| {
                                        CloseCause::Protocol("challenge carried no usable nonce".into())
                                    })?;
                                let proof = self
                                    .tokens
                                    .prove_possession(&challenge.nonce)
                                    .await
                                    .map_err(CloseCause::ProofUnavailable)?;
                                let answer = Envelope::correlated(
                                    event::PROOF,
                                    &id,
                                    serde_json::to_value(&proof).expect("a proof always serializes"),
                                );
                                if let Err(err) =
                                    write.send(Message::Text(encode_envelope(&answer).into())).await
                                {
                                    return Err(CloseCause::Transport(err.to_string()));
                                }
                                continue;
                            }
                            let terminal = matches!(
                                envelope.name.as_str(),
                                event::FENCED | event::REVOKED
                            );
                            let name = envelope.name.clone();
                            self.dispatch(envelope);
                            if terminal {
                                return Err(classify(None, "", Some(&name)));
                            }
                        }
                        Ok(Message::Close(frame)) => {
                            let (code, reason) = close_parts(frame.as_ref());
                            return Err(classify(code, &reason, None));
                        }
                        Ok(_) => {}
                        Err(err) => return Err(CloseCause::Transport(err.to_string())),
                    }
                }
            }
        }
    }

    /// Re-establish room membership, then serve until the connection ends.
    async fn serve(&mut self, connection: &mut Connection, attempt: &mut u32) -> SessionEnd {
        let end = self.serve_until_end(connection, attempt).await;
        self.refine(connection, end).await
    }

    async fn serve_until_end(
        &mut self,
        connection: &mut Connection,
        attempt: &mut u32,
    ) -> SessionEnd {
        let mut pending: HashMap<String, PendingRoom> = HashMap::new();

        // The membership replay. Empty on the first connection, which is why this is one code
        // path and not two: a bug in it cannot hide until the first reconnect.
        let rooms: Vec<RoomRequest> = self
            .machines
            .iter()
            .map(|id| crate::messages::machine_join(id.clone()))
            .chain(
                self.sessions
                    .iter()
                    .map(|id| crate::messages::session_join(id.clone())),
            )
            .collect();
        let mut rejoined = Vec::new();
        let mut denied = Vec::new();
        if !rooms.is_empty() {
            match self.replay_rooms(connection, &rooms).await {
                Ok((ok_rooms, denied_rooms)) => {
                    rejoined = ok_rooms;
                    denied = denied_rooms;
                }
                Err(end) => return end,
            }
        }
        // A reconnect is complete when room replay finishes. A retryable loss during replay
        // still belongs to the same outage.
        let completed_attempt = std::mem::take(attempt);
        if completed_attempt > 0 {
            self.emit(RelayEvent::Reconnected {
                attempt: completed_attempt,
                rejoined,
                denied,
            });
        }

        let end = loop {
            // Deliberately **not** `biased`. A biased select polls the arms in order, so putting
            // the socket ahead of the command queue would let a client that is receiving
            // continuously never get a chance to *send* — and putting the queue first would do the
            // reverse. `tokio::select!`'s random choice is the fair one, and it still resolves a
            // `close()` promptly: every poll gives the shutdown arm a share.
            tokio::select! {
                incoming = self.shutdown.recv() => {
                    match incoming {
                        Some(done) => break SessionEnd::Shutdown(done),
                        // Every handle is gone. Not "keep serving": a `recv` on a closed channel
                        // returns immediately and forever, so this arm would spin at full speed.
                        None => break SessionEnd::Abandoned,
                    }
                }
                incoming = connection.read.next() => {
                    match incoming {
                        None => break SessionEnd::Lost {
                            code: None,
                            cause: CloseCause::Transport("the relay hung up".into()),
                        },
                        Some(Ok(Message::Text(text))) => {
                            let Ok(inbound) = decode_inbound(&text) else { continue };
                            match inbound {
                                InboundEnvelope::Frame(frame) => match frame {
                                    Some(frame) => self.emit(RelayEvent::Frame(frame)),
                                    None => self.emit(RelayEvent::Malformed {
                                        name: event::FRAME.to_owned(),
                                    }),
                                },
                                InboundEnvelope::Generic(envelope) => {
                                    if envelope.name == event::ACK {
                                        self.settle_ack(&mut pending, &envelope);
                                        continue;
                                    }
                                    let terminal = matches!(
                                        envelope.name.as_str(),
                                        event::FENCED | event::REVOKED
                                    );
                                    let name = envelope.name.clone();
                                    self.dispatch(envelope);
                                    if terminal {
                                        // §4.3: the relay writes the event and closes next. Recognised by
                                        // the event, because the close code it follows with (1000) says
                                        // nothing.
                                        break SessionEnd::Lost {
                                            code: None,
                                            cause: classify(None, "", Some(&name)),
                                        };
                                    }
                                }
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let (code, reason) = close_parts(frame.as_ref());
                            break SessionEnd::Lost { code, cause: classify(code, &reason, None) };
                        }
                        Some(Ok(_)) => {}
                        Some(Err(err)) => break SessionEnd::Lost {
                            code: None,
                            cause: CloseCause::Transport(err.to_string()),
                        },
                    }
                }
                command = self.commands.recv() => {
                    let Some(command) = command else { break SessionEnd::Abandoned };
                    if let Some(end) = self.write_command(connection, command, &mut pending).await {
                        break end;
                    }
                }
            }
        };

        // Every request that was on the wire when the connection died. The relay acks *after*
        // acting, so a lost ack is genuinely ambiguous and must not be reported as a denial.
        for (_, room) in pending.drain() {
            let _ = room.reply.send(Err(RelayError::Disconnected));
        }
        end
    }

    /// Read out what the relay already said before calling a lost connection a transport fault.
    ///
    /// A **write** failure is the case this exists for. §4.3's terminal events are written by the
    /// relay and *then* the socket closes, so a client whose write fails at that instant has the
    /// `fenced` or `revoked` sitting unread in its own receive buffer. Reporting the failed write
    /// instead would classify it as `Transport` — which is retryable — and a fenced uplink that
    /// redials is fenced again, forever. Raised in review as a race; the loop it produces is why
    /// it is worth 200ms of draining rather than a comment.
    ///
    /// Only a `Transport` cause is refined. Everything else is already the relay's own verdict.
    async fn refine(&self, connection: &mut Connection, end: SessionEnd) -> SessionEnd {
        let SessionEnd::Lost {
            code,
            cause: CloseCause::Transport(detail),
        } = end
        else {
            return end;
        };
        let drained = tokio::time::timeout(Duration::from_millis(200), async {
            while let Some(Ok(message)) = connection.read.next().await {
                match message {
                    Message::Text(text) => {
                        let Ok(envelope) = decode_envelope(&text) else {
                            continue;
                        };
                        let name = envelope.name.clone();
                        if matches!(name.as_str(), event::FENCED | event::REVOKED) {
                            self.dispatch(envelope);
                            return Some(SessionEnd::Lost {
                                code,
                                cause: classify(None, "", Some(&name)),
                            });
                        }
                        self.dispatch(envelope);
                    }
                    Message::Close(frame) => {
                        let (closed_with, reason) = close_parts(frame.as_ref());
                        return Some(SessionEnd::Lost {
                            code: closed_with,
                            cause: classify(closed_with, &reason, None),
                        });
                    }
                    _ => {}
                }
            }
            None
        })
        .await;
        match drained {
            Ok(Some(refined)) => refined,
            // Nothing further to read, or nothing within the window: the write failure is the
            // whole story after all.
            _ => SessionEnd::Lost {
                code,
                cause: CloseCause::Transport(detail),
            },
        }
    }

    /// Write one caller command. `Some(end)` means the socket died writing it.
    async fn write_command(
        &mut self,
        connection: &mut Connection,
        command: Command,
        pending: &mut HashMap<String, PendingRoom>,
    ) -> Option<SessionEnd> {
        let message = match command {
            Command::Room { request, reply } => {
                let id = self.correlate();
                let payload = serde_json::to_value(&request).expect("a RoomRequest serializes");
                // A *leave* is forgotten when the request goes out rather than when it is acked.
                // The relay's answer is unconditionally `true` (leaving a room you are not in is a
                // no-op), so waiting for it would only create a window in which a lost connection
                // resurrects a room the caller has left. Joins are the other way round — see
                // `settle_ack`.
                if let RoomRequest::SessionLeave(leave) = &request {
                    self.sessions.remove(&leave.session_id);
                    // ...and a join for the same session may still be **in flight**, in which case
                    // removing from the set achieves nothing: the join's ack would arrive after
                    // this line and put it back, so the next reconnect would re-join a room the
                    // caller left. Found by an independent review, not by a test — the window is
                    // invisible through the async API, which awaits each ack, and only opens when
                    // two requests are issued concurrently.
                    //
                    // The in-flight join is rewritten to the leave: its caller still gets the
                    // relay's honest verdict (the join really did succeed, for a moment), and its
                    // ack no longer re-inserts.
                    for room in pending.values_mut() {
                        let races = matches!(
                            &room.request,
                            RoomRequest::SessionJoin(join) if join.session_id == leave.session_id
                        );
                        if races {
                            room.request = request.clone();
                        }
                    }
                }
                // A caller that gave up (its `ack_timeout` fired) has dropped the receiver. Its
                // entry is dead and would otherwise sit here until the connection ends, so a relay
                // that acks nothing would grow this map for the life of the socket.
                pending.retain(|_, room| !room.reply.is_closed());
                pending.insert(id.clone(), PendingRoom { request, reply });
                Message::Text(
                    encode_envelope(&Envelope::correlated(event::ROOM, id, payload)).into(),
                )
            }
            Command::Fire(envelope) => Message::Text(encode_envelope(&envelope).into()),
            Command::RawText(text) => Message::Text(text.into()),
            Command::RawBinary(bytes) => Message::Binary(bytes.into()),
        };
        match connection.write.send(message).await {
            Ok(()) => None,
            Err(err) => Some(SessionEnd::Lost {
                code: None,
                cause: CloseCause::Transport(err.to_string()),
            }),
        }
    }

    /// Pipeline room re-join requests in bounded batches (up to 32 in flight at once) and collect
    /// every ack before serving frames, avoiding both N sequential WAN RTTs and unbounded
    /// bidirectional backpressure stalls while preserving deterministic room order.
    async fn replay_rooms(
        &mut self,
        connection: &mut Connection,
        requests: &[RoomRequest],
    ) -> Result<(Vec<String>, Vec<String>), SessionEnd> {
        const REPLAY_BATCH_SIZE: usize = 32;
        let mut results: Vec<Option<bool>> = vec![None; requests.len()];
        for (chunk_idx, chunk) in requests.chunks(REPLAY_BATCH_SIZE).enumerate() {
            let base = chunk_idx * REPLAY_BATCH_SIZE;
            let mut inflight: HashMap<String, usize> = HashMap::with_capacity(chunk.len());
            for (offset, request) in chunk.iter().enumerate() {
                let id = self.correlate();
                let payload = serde_json::to_value(request).expect("a RoomRequest serializes");
                let envelope = Envelope::correlated(event::ROOM, &id, payload);
                if let Err(err) = connection
                    .write
                    .feed(Message::Text(encode_envelope(&envelope).into()))
                    .await
                {
                    return Err(SessionEnd::Lost {
                        code: None,
                        cause: CloseCause::Transport(err.to_string()),
                    });
                }
                inflight.insert(id, base + offset);
            }
            if let Err(err) = connection.write.flush().await {
                return Err(SessionEnd::Lost {
                    code: None,
                    cause: CloseCause::Transport(err.to_string()),
                });
            }

            let deadline = tokio::time::sleep(self.options.ack_timeout);
            tokio::pin!(deadline);
            while !inflight.is_empty() {
                tokio::select! {
                    () = &mut deadline => {
                        return Err(SessionEnd::Lost {
                            code: None,
                            cause: CloseCause::Transport("the relay did not ack a re-join".into()),
                        });
                    }
                    incoming = connection.read.next() => {
                        match incoming {
                            None => return Err(SessionEnd::Lost {
                                code: None,
                                cause: CloseCause::Transport("the relay hung up".into()),
                            }),
                            Some(Ok(Message::Text(text))) => {
                                let Ok(inbound) = decode_inbound(&text) else { continue };
                                match inbound {
                                    InboundEnvelope::Frame(frame) => match frame {
                                        Some(frame) => self.emit(RelayEvent::Frame(frame)),
                                        None => self.emit(RelayEvent::Malformed {
                                            name: event::FRAME.to_owned(),
                                        }),
                                    },
                                    InboundEnvelope::Generic(envelope) => {
                                        if envelope.name == event::ACK {
                                            if let Some(idx) = envelope
                                                .id
                                                .as_deref()
                                                .and_then(|id| inflight.remove(id))
                                            {
                                                let ok = envelope
                                                    .data
                                                    .and_then(|data| serde_json::from_value::<Ack>(data).ok())
                                                    .is_some_and(|ack| ack.ok);
                                                results[idx] = Some(ok);
                                            }
                                            continue;
                                        }
                                        let terminal = matches!(
                                            envelope.name.as_str(),
                                            event::FENCED | event::REVOKED
                                        );
                                        let name = envelope.name.clone();
                                        self.dispatch(envelope);
                                        if terminal {
                                            return Err(SessionEnd::Lost {
                                                code: None,
                                                cause: classify(None, "", Some(&name)),
                                            });
                                        }
                                    }
                                }
                            }
                            Some(Ok(Message::Close(frame))) => {
                                let (code, reason) = close_parts(frame.as_ref());
                                return Err(SessionEnd::Lost { code, cause: classify(code, &reason, None) });
                            }
                            Some(Ok(_)) => {}
                            Some(Err(err)) => return Err(SessionEnd::Lost {
                                code: None,
                                cause: CloseCause::Transport(err.to_string()),
                            }),
                        }
                    }
                }
            }
        }

        let mut rejoined = Vec::with_capacity(requests.len());
        let mut denied = Vec::new();
        for (request, ok) in requests.iter().zip(results) {
            let room = room_name(request);
            if ok == Some(true) {
                rejoined.push(room);
            } else {
                denied.push(room);
            }
        }
        Ok((rejoined, denied))
    }

    /// Answer the caller and update the membership set (§5).
    ///
    /// An `ack` for an id nobody is waiting on is dropped: §5 says ids need not be unique and the
    /// relay keeps no state for them, so an unmatched one is not evidence of anything.
    fn settle_ack(&mut self, pending: &mut HashMap<String, PendingRoom>, envelope: &Envelope) {
        let Some(id) = envelope.id.as_ref() else {
            return;
        };
        let Some(PendingRoom { request, reply }) = pending.remove(id) else {
            return;
        };
        // A payload that is not `{"ok":…}` is `false`. Reading it as success would make an
        // unparsable ack look like a granted room, which is the one direction this must not fail.
        let ok = envelope
            .data
            .clone()
            .and_then(|data| serde_json::from_value::<Ack>(data).ok())
            .is_some_and(|ack| ack.ok);
        if ok {
            match request {
                RoomRequest::MachineJoin(join) => {
                    self.machines.insert(join.machine_id);
                }
                RoomRequest::SessionJoin(join) => {
                    self.sessions.insert(join.session_id);
                }
                // Already forgotten when the request went out; the relay's `true` is
                // unconditional.
                RoomRequest::SessionLeave(_) => {}
            }
        }
        let _ = reply.send(Ok(ok));
    }

    /// Turn one relay -> client envelope into a caller-visible event.
    fn dispatch(&self, envelope: Envelope) {
        let Envelope { name, data, .. } = envelope;
        match name.as_str() {
            event::FRAME => match data.and_then(|d| serde_json::from_value::<RelayFrame>(d).ok()) {
                Some(frame) => self.emit(RelayEvent::Frame(Box::new(frame))),
                None => self.emit(RelayEvent::Malformed { name }),
            },
            event::SIGNAL => {
                match data.and_then(|d| serde_json::from_value::<SignalMessage>(d).ok()) {
                    Some(signal) => self.emit(RelayEvent::Signal(Box::new(signal))),
                    None => self.emit(RelayEvent::Malformed { name }),
                }
            }
            event::FENCED | event::REVOKED => self.emit(RelayEvent::Terminal { name, data }),
            _ => self.emit(RelayEvent::Event { name, data }),
        }
    }

    fn emit(&self, event: RelayEvent) {
        // A dropped receiver is a caller that stopped listening, not a reason to tear the
        // connection down: the handle may still be sending frames.
        let _ = self.events.send(event);
    }

    /// The next correlation id: a decimal counter, which §5 explicitly permits ("a counter is
    /// fine"). Ids need not be unique across connections — the relay keeps no state for them —
    /// but they must be unique *within* one, which a monotonic counter gives for free.
    fn correlate(&mut self) -> String {
        self.next_correlation = self.next_correlation.wrapping_add(1);
        self.next_correlation.to_string()
    }
}

/// The room a request names, for reporting. Not sent to the relay — the relay derives its own
/// room names — so this is display only, and deliberately spelled the way the relay spells them
/// (`machine:<id>`, `session:<id>`) so a log line here matches one there.
fn room_name(request: &RoomRequest) -> String {
    match request {
        RoomRequest::MachineJoin(join) => format!("machine:{}", join.machine_id),
        RoomRequest::SessionJoin(join) => format!("session:{}", join.session_id),
        RoomRequest::SessionLeave(leave) => format!("session:{}", leave.session_id),
    }
}

fn close_parts(
    frame: Option<&tokio_tungstenite::tungstenite::protocol::CloseFrame>,
) -> (Option<u16>, String) {
    match frame {
        Some(frame) => (Some(u16::from(frame.code)), frame.reason.to_string()),
        // A close with no status at all is 1005 on the wire and `None` here. The TypeScript
        // relay's terminal close produces exactly this, so it is a shape a client meets.
        None => (None, String::new()),
    }
}

/// Read a close code as a cause. `saw_terminal` is the `fenced`/`revoked` event, when one
/// arrived, because §4.3's close code (1000) cannot carry that fact.
fn classify(code: Option<u16>, reason: &str, saw_terminal: Option<&str>) -> CloseCause {
    if let Some(name) = saw_terminal {
        return if name == event::FENCED {
            CloseCause::Fenced
        } else {
            CloseCause::Revoked
        };
    }
    match code {
        Some(close_code::PROTOCOL) => CloseCause::Protocol(reason.to_owned()),
        Some(close_code::UNAUTHORIZED) => CloseCause::Unauthorized,
        Some(close_code::PROOF_FAILED) => CloseCause::ProofFailed,
        Some(close_code::HANDSHAKE_TIMEOUT) => CloseCause::HandshakeTimeout,
        Some(close_code::TOO_LARGE) => CloseCause::TooLarge,
        Some(code) if code == cadre_transport::PROTOCOL_MISMATCH_CLOSE_CODE => {
            CloseCause::ProtocolMismatch
        }
        Some(code) => CloseCause::Transport(format!("the relay closed with {code}: {reason}")),
        None => CloseCause::Transport("the relay closed without a status".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::MAX_SOCKET_MESSAGE_BYTES;

    /// A bare origin gets the versioned path; an operator's own path is left alone.
    #[test]
    fn the_endpoint_appends_the_versioned_path_once() {
        assert_eq!(
            endpoint("ws://127.0.0.1:8790"),
            "ws://127.0.0.1:8790/relay/v1"
        );
        assert_eq!(
            endpoint("ws://127.0.0.1:8790/"),
            "ws://127.0.0.1:8790/relay/v1"
        );
        assert_eq!(
            endpoint("ws://127.0.0.1:8790/relay/v1"),
            "ws://127.0.0.1:8790/relay/v1"
        );
        assert_eq!(endpoint("ws://host/relay/v1/"), "ws://host/relay/v1");
        // A proxy prefix is the operator's, not this client's, to rewrite.
        assert_eq!(
            endpoint("ws://host/edge/relay/v1"),
            "ws://host/edge/relay/v1"
        );
        assert_eq!(endpoint("ws://host/somewhere"), "ws://host/somewhere");
    }

    /// The close-code table of §3, plus the two codes the document does not settle.
    #[test]
    fn close_codes_map_to_causes() {
        assert_eq!(
            classify(Some(4400), "expected hello", None),
            CloseCause::Protocol("expected hello".into())
        );
        assert_eq!(
            classify(Some(4401), "unauthorized", None),
            CloseCause::Unauthorized
        );
        // #153: its own code, so a client can tell "mint a new token" from "you do not hold the
        // key". Read from the close alone -- unlike the terminal events, which 1000 cannot carry.
        assert_eq!(
            classify(Some(4403), "proof of possession failed", None),
            CloseCause::ProofFailed
        );
        // 1011 is a *relay* fault posing the challenge, and stays retryable: a server failure
        // reported as a client's permanent misconfiguration would take the fleet offline.
        assert!(matches!(
            classify(Some(1011), "cannot pose a challenge", None),
            CloseCause::Transport(_)
        ));
        assert_eq!(
            classify(Some(4408), "handshake timeout", None),
            CloseCause::HandshakeTimeout
        );
        assert_eq!(classify(Some(1009), "", None), CloseCause::TooLarge);
        assert_eq!(classify(Some(4426), "", None), CloseCause::ProtocolMismatch);
        // 1000 is *not* read as a revocation: it is what an ordinary hang-up looks like too.
        assert!(matches!(
            classify(Some(1000), "", None),
            CloseCause::Transport(_)
        ));
        assert_eq!(
            classify(Some(1000), "", Some(event::REVOKED)),
            CloseCause::Revoked
        );
        assert_eq!(classify(None, "", Some(event::FENCED)), CloseCause::Fenced);
    }

    /// Which causes are worth redialling. The two that matter: a 4400 is a bug in this client and
    /// retrying it is a hot loop, and a 4401 is one verdict for five different rules.
    #[test]
    fn only_recoverable_causes_are_retried() {
        let default = ReconnectPolicy::default();
        assert!(!CloseCause::Transport("x".into()).is_terminal(&default));
        assert!(!CloseCause::HandshakeTimeout.is_terminal(&default));
        assert!(!CloseCause::TooLarge.is_terminal(&default));
        assert!(!CloseCause::TokenUnavailable("x".into()).is_terminal(&default));
        assert!(CloseCause::Protocol("x".into()).is_terminal(&default));
        // Both halves of #153 are terminal, and the second is the one that is easy to get wrong:
        // "I could not produce a proof" is local configuration, not an authenticator outage, so it
        // must not inherit TokenUnavailable's retry.
        assert!(CloseCause::ProofFailed.is_terminal(&default));
        assert!(CloseCause::ProofUnavailable("no machine key".into()).is_terminal(&default));
        // And not even with the escape hatch that makes a 4401 worth redialling: a freshly minted
        // token is bound to the same key that just failed.
        let retrying = ReconnectPolicy {
            retry_unauthorized: true,
            ..default
        };
        assert!(CloseCause::ProofFailed.is_terminal(&retrying));
        assert!(!CloseCause::Unauthorized.is_terminal(&retrying));
        assert!(CloseCause::Revoked.is_terminal(&default));
        assert!(CloseCause::Fenced.is_terminal(&default));
        assert!(CloseCause::ProtocolMismatch.is_terminal(&default));
        assert!(CloseCause::Unauthorized.is_terminal(&default));
        // The one added with TLS. A certificate this client refuses gives the same verdict on
        // every redial, so retrying it is a 30-second loop that reports a misconfiguration as an
        // outage — which is exactly what would happen if it were classified as `Transport`, one
        // line above.
        assert!(CloseCause::TlsRefused("UnknownIssuer".into()).is_terminal(&default));
        assert!(!CloseCause::Transport("UnknownIssuer".into()).is_terminal(&default));

        let minting = ReconnectPolicy {
            retry_unauthorized: true,
            ..default
        };
        assert!(!CloseCause::Unauthorized.is_terminal(&minting));
        // ...and nothing else changes.
        assert!(CloseCause::Protocol("x".into()).is_terminal(&minting));
    }

    /// The room names this client reports are the ones the relay uses in its hub, so a client log
    /// line and a relay log line about the same room read the same.
    #[test]
    fn room_names_match_the_relays_spelling() {
        assert_eq!(
            room_name(&crate::messages::machine_join("m-1")),
            "machine:m-1"
        );
        assert_eq!(
            room_name(&crate::messages::session_join("s-1")),
            "session:s-1"
        );
        assert_eq!(
            room_name(&crate::messages::session_leave("s-1")),
            "session:s-1"
        );
    }

    /// A frame at the budget is sent and one byte over is refused. The refusal is the ported
    /// behaviour: sending it would make the relay close the socket, taking every other session on
    /// it down for a per-frame problem.
    #[tokio::test]
    async fn an_oversized_frame_is_refused_rather_than_sent() {
        let (commands, mut queued) = mpsc::unbounded_channel();
        let (shutdown, _rx) = mpsc::channel(1);
        let client = RelayClient {
            inner: Arc::new(Inner {
                commands,
                shutdown,
                ack_timeout: Duration::from_secs(1),
            }),
        };

        let frame = |ciphertext: String| RelayFrame {
            ciphertext,
            machine_id: "m-1".to_owned(),
            nonce: "n".to_owned(),
            scope: cadre_protocol::generated::FrameScope::Machine,
            sender_user_id: None,
            session_id: None,
            target_user_id: None,
            r#type: RelayFrame::TYPE.to_owned(),
        };
        // The envelope around an empty ciphertext, measured rather than assumed, so the two
        // cases below sit exactly on either side of the budget.
        let overhead = serde_json::to_value(frame(String::new()))
            .expect("serialize")
            .to_string()
            .len();

        let at_budget = frame("x".repeat(MAX_FRAME_BYTES - overhead));
        client
            .send_frame(&at_budget)
            .expect("a frame at the budget is sent");
        assert!(matches!(queued.try_recv(), Ok(Command::RawText(_))));

        let over = frame("x".repeat(MAX_FRAME_BYTES - overhead + 1));
        assert_eq!(
            client.send_frame(&over),
            Err(RelayError::Oversized {
                bytes: MAX_FRAME_BYTES + 1
            })
        );
        assert!(
            queued.try_recv().is_err(),
            "nothing was queued for the refused frame"
        );
        const { assert!(MAX_FRAME_BYTES < MAX_SOCKET_MESSAGE_BYTES) };
    }
}
