//! `RelayForwarder` — the daemon's uplink.
//!
//! # What is ported from `forwarder.ts`, and what `cadre-relay-client` already owns
//!
//! | `forwarder.ts` | here |
//! |---|---|
//! | `io(relayUrl, { auth })` + `socket.on("connect")` | [`cadre_relay_client::RelayClient::connect`] + [`RelayEvent::Ready`] |
//! | `socket.on("frame" \| "signal" \| "presence" \| "share" \| …)` | one [`RelayEvent`] stream, matched by name |
//! | socket.io's reconnect and emit buffer | `ReconnectPolicy` + the client's command queue |
//! | `getToken()` per connection attempt | [`crate::rest::RelayRest`] as the client's `TokenSource` |
//! | `secretboxSeal`/`secretboxOpen` around every frame | [`RelayForwarder::send_event`], [`RelayForwarder::dispatch_frame`] |
//! | `convertPublicKey` → `boxSeal` per grantee | [`crate::grants`] |
//! | relay-stamped `senderUserId` → `relay:<machine>:<user>` | [`RelayForwarder::caller_for`] |
//! | `WebRTCDataPath` | **not ported** — see this crate's `lib.rs` |
//!
//! # Two orderings that look arbitrary and are not
//!
//! **On every connect: republish existing keys first, then build the snapshot.** `to_registry_session`
//! *creates* a session key that does not exist yet and publishes its grant as a side effect, so
//! walking the key store first and the summaries second publishes each grant exactly once per
//! connect. Reversing it publishes the new ones twice.
//!
//! **The writer lease rides `hello`, and only `hello`.** That connection authenticated with the
//! machine keypair, which is the one channel on which the relay may raise the fencing high-water
//! mark (`internal/relay/registry.go`: "raising the high-water mark is only ever allowed here").
//!
//! # The fence is terminal, and asymmetric on purpose
//!
//! A `fenced` event means another uplink for this machine id presented a higher lease — this state
//! directory is running on a second host. The forwarder does **not** reconnect: redialling would
//! only be fenced again, and the point of last-writer-wins is that the survivor keeps archiving
//! without an outage. But a fence for an epoch this daemon has already superseded is *ignored*,
//! because with two relay nodes the broadcast is asynchronous and a notice aimed at our predecessor
//! can arrive after we took the lease — honouring it would stop the actual winner.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use cadre_archive::{ClaimOptions, HttpTransport, SessionKeyStore};
use cadre_crypto::{generate_symmetric_key, secretbox_open, secretbox_seal, Sealed};
use cadre_protocol::generated::{
    BinaryEnvelope, BinaryFrameHeader, ClientCommand, DaemonEvent, DaemonProtocolMismatch,
    FrameScope, MachineFencedEvent, MachineShareInfo, Presence, RegistrySession,
    RegistrySessionStatus, RelayFrame, RelayViewerLeft, SessionForkEvent, SessionRotateKeyEvent,
    SessionStatus, SessionSummary, SignalMessage, UplinkHello, UplinkKeyGrant, UplinkPresence,
    UplinkSessionUpsert, Viewer, WriterLease,
};
use cadre_relay_client::{
    event, Envelope, ReconnectPolicy, RelayClient, RelayClientOptions, RelayEvent, RelayEvents,
    MAX_FRAME_BYTES,
};
use cadre_transport::{
    describe_protocol_mismatch, from_binary_envelope, is_protocol_compatible, to_binary_envelope,
    PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION,
};
use cadre_webrtc::chunking::{
    chunk_binary_frame, exceeds_message_limit, frame_may_exceed, is_transport_chunk,
    BinaryChunkReassembler, ChunkOptions, ChunkReassemblerLimits, SealedFrameShape,
    MAX_DATACHANNEL_MESSAGE_BYTES,
};

use crate::grants::{build_grant, GrantScope, Grantees};
use crate::host::ForwarderHost;
use crate::rest::{RelayRest, RelayRestError};

/// The connection-id prefix for a relay caller whose identity the relay did **not** stamp.
///
/// Kept because a relay that predates 3R forwards frames with no `senderUserId`, and the daemon
/// still has to answer them — over a single shared slot, which is the honest model of "one uplink,
/// one anonymous peer". A stamped caller is `relay:<machineId>:<userId>`, and the two spellings must
/// never collide, which is why the unstamped one has no third segment.
pub const MACHINE_SCOPE_CONNECTION_PREFIX: &str = "relay";

/// What starting an uplink can fail with.
#[derive(Debug, thiserror::Error)]
pub enum ForwarderError {
    /// A REST call failed. Fatal to `start` only for the owner lookup — see [`crate::rest`].
    #[error(transparent)]
    Rest(#[from] RelayRestError),
    /// The relay refused the WebSocket connection.
    #[error("the relay refused the uplink: {0}")]
    Connect(String),
    /// This identity has already been fenced in this process; it must not re-announce itself.
    #[error("this machine identity is fenced: another writer holds it")]
    Fenced,
}

/// How to mint the archive writer lease. Injected so a test never bumps the real `~/.cadre`
/// counter — the same reason the TypeScript takes `claimWriterLease?`.
pub type ClaimLease = Arc<
    dyn Fn() -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<WriterLease, String>> + Send>,
        > + Send
        + Sync,
>;

/// Where a structured telemetry line goes.
pub type LogSink = Arc<dyn Fn(&str) + Send + Sync>;

/// The bulk-payload half of a [`Caller`]'s reply channel.
pub type BinaryReplier = Arc<dyn Fn(&BinaryFrameHeader, &[u8]) + Send + Sync>;

/// This machine's relay identity: the id the relay assigned it, and the ed25519 keypair it
/// authenticates and **seals grants** with.
///
/// One struct rather than three arguments because they are one fact: a public key that does not
/// match the secret key produces grants no grantee can open, and a machine id that does not match
/// either has the relay drop every frame. Passing them together is the cheapest way to make a
/// mismatched trio hard to assemble by accident.
#[derive(Clone)]
pub struct MachineIdentity {
    /// The relay-assigned machine id (from `cadre login --key`).
    pub machine_id: String,
    /// base64 ed25519 public key.
    pub public_key: String,
    /// base64 ed25519 secret key.
    pub secret_key: String,
}

impl std::fmt::Debug for MachineIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // No `secret_key`: an identity printed into a log must not carry the machine's private key.
        f.debug_struct("MachineIdentity")
            .field("machine_id", &self.machine_id)
            .field("public_key", &self.public_key)
            .finish_non_exhaustive()
    }
}

/// Everything an uplink needs.
pub struct RelayForwarderOptions {
    /// The relay's `http(s)://` origin. The WebSocket URL is derived from it.
    pub relay_url: String,
    /// The relay-assigned machine id (from `cadre login --key`).
    pub machine_id: String,
    /// Which binding's sessions this uplink advertises. Stamped on every forwarded command so the
    /// manager tags an inbound spawn with the binding that carried it.
    pub binding_id: String,
    /// base64 ed25519 machine identity public key.
    pub public_key: String,
    /// base64 ed25519 machine identity secret key.
    pub secret_key: String,
    /// The daemon this uplink drives.
    pub host: Arc<dyn ForwarderHost>,
    /// The REST transport. See [`crate::rest`] for why it is required rather than defaulted.
    pub http: Arc<dyn HttpTransport>,
    /// K_s per session, shared with the archiver — which is the point: the grant this crate
    /// publishes and the wrap the archiver posts must name the same key at the same epoch.
    pub session_key_store: Arc<SessionKeyStore>,
    /// The protocol version this daemon speaks. Defaults to [`PROTOCOL_VERSION`].
    pub protocol_version: Option<String>,
    /// Hold back a session's grants until its archive key epoch is known.
    ///
    /// Set when archiving is configured. A resumed archive claims a fresh epoch, so publishing at
    /// the default `0` would tell grantees the new key belongs to an epoch the *old* key sealed.
    /// [`RelayForwarder::republish_session_key`] publishes once the epoch is known.
    pub defer_session_grants: bool,
    /// F1: mint this process's writer lease. Defaults to bumping the state-dir counter.
    pub claim_writer_lease: Option<ClaimLease>,
    /// Where the F1 fencing counter lives.
    ///
    /// Injected, and **not only for the default claim**: `record_observed_epoch` writes to the same
    /// file when the relay fences this uplink, so a test that overrode only `claim_writer_lease`
    /// would still raise the real `~/.cadre` counter the moment it exercised the fence — silently
    /// ordering this user's next real daemon start behind a number a test invented.
    pub fence: Option<ClaimOptions>,
    /// F1: the relay closed this uplink because another writer holds the machine identity.
    pub on_fenced: Option<Arc<dyn Fn(MachineFencedEvent) + Send + Sync>>,
    /// Structured telemetry sink. Defaults to `eprintln!`.
    pub log: Option<LogSink>,
    /// Relay client tuning. Defaults are the client's own, except that `retry_unauthorized` is
    /// turned **on**: this token source mints a fresh credential per attempt, which is the
    /// condition the client's own docs name for making that safe.
    pub relay_client: Option<RelayClientOptions>,
}

impl std::fmt::Debug for RelayForwarderOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // `secret_key` is deliberately absent: an options struct printed into a log must not carry
        // this machine's identity with it.
        f.debug_struct("RelayForwarderOptions")
            .field("relay_url", &self.relay_url)
            .field("machine_id", &self.machine_id)
            .field("binding_id", &self.binding_id)
            .field("defer_session_grants", &self.defer_session_grants)
            .finish_non_exhaustive()
    }
}

impl RelayForwarderOptions {
    /// The required fields, with every optional one defaulted.
    #[must_use]
    pub fn new(
        relay_url: impl Into<String>,
        binding_id: impl Into<String>,
        identity: MachineIdentity,
        host: Arc<dyn ForwarderHost>,
        http: Arc<dyn HttpTransport>,
        session_key_store: Arc<SessionKeyStore>,
    ) -> Self {
        Self {
            relay_url: relay_url.into(),
            machine_id: identity.machine_id,
            binding_id: binding_id.into(),
            public_key: identity.public_key,
            secret_key: identity.secret_key,
            host,
            http,
            session_key_store,
            protocol_version: None,
            defer_session_grants: false,
            claim_writer_lease: None,
            fence: None,
            on_fenced: None,
            log: None,
            relay_client: None,
        }
    }
}

/// One relay caller, as the daemon sees them.
///
/// Two reply directions, because the daemon has two: `cadre_daemon::ReplyContext` carries the event
/// path the session manager uses, and [`Caller::reply_binary`] carries the bulk path `fs.*` and
/// `pty.*` use. They are one object rather than two so a host cannot answer a request on a channel
/// belonging to a different caller — which is what a pair of independently-passed closures would
/// permit.
pub struct Caller {
    ctx: cadre_daemon::ReplyContext,
    binary: BinaryReplier,
}

impl std::fmt::Debug for Caller {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Caller")
            .field("connection_id", &self.ctx.connection_id)
            .field("identity", &self.ctx.identity)
            .finish_non_exhaustive()
    }
}

impl Caller {
    /// What `SessionManager::handle` takes.
    #[must_use]
    pub fn ctx(&self) -> &cadre_daemon::ReplyContext {
        &self.ctx
    }

    /// The manager's handle for this caller: `relay:<machineId>:<userId>`, or `relay:<machineId>`
    /// for an unstamped one.
    #[must_use]
    pub fn connection_id(&self) -> &str {
        &self.ctx.connection_id
    }

    /// Who the relay says this is.
    #[must_use]
    pub fn identity(&self) -> Option<&Viewer> {
        self.ctx.identity.as_ref()
    }

    /// Answer this caller alone.
    pub fn reply(&self, event: DaemonEvent) {
        (self.ctx.reply)(event);
    }

    /// Answer this caller with a bulk payload.
    pub fn reply_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) {
        (self.binary)(header, payload);
    }
}

/// The daemon's relay uplink. Cheap to clone; every clone names the same connection.
#[derive(Clone)]
pub struct RelayForwarder {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for RelayForwarder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayForwarder")
            .field("machine_id", &self.inner.machine_id)
            .field("binding_id", &self.inner.binding_id)
            .field("fenced", &self.inner.fenced.load(Ordering::SeqCst))
            .finish_non_exhaustive()
    }
}

struct Inner {
    machine_id: String,
    binding_id: String,
    public_key: String,
    secret_key: String,
    protocol_version: String,
    defer_session_grants: bool,
    host: Arc<dyn ForwarderHost>,
    keys: Arc<SessionKeyStore>,
    rest: RelayRest,
    claim_lease: Option<ClaimLease>,
    fence: ClaimOptions,
    on_fenced: Option<Arc<dyn Fn(MachineFencedEvent) + Send + Sync>>,
    log: LogSink,
    relay_client_options: RelayClientOptions,

    /// The machine key. Minted once per `start`, so every reconnect keeps the key the grants
    /// already published name — a fresh one per connect would silently orphan every in-flight
    /// reply.
    machine_key: Mutex<String>,
    /// The bearer token for REST, refreshed by the token source on every connection attempt.
    token: Mutex<String>,
    grantees: Mutex<Grantees>,
    /// Per-sender identities, keyed by relay-stamped `senderUserId`. Never evicted: bounded by the
    /// grantee set, and the relay does not tell a daemon when a client's socket goes away.
    identities: Mutex<HashMap<String, Viewer>>,
    /// The unstamped legacy caller's single identity slot.
    legacy_identity: Mutex<Option<Viewer>>,
    /// Senders refused for protocol skew. Over the relay there is no socket to close — the daemon
    /// has one uplink shared by every client — so a refusal is a `daemon.protocol.mismatch` reply
    /// plus a standing refusal to dispatch anything else from that sender.
    refused: Mutex<HashSet<String>>,
    /// §7.11: one reassembler per sender, because a chunk group id is only unique within the peer
    /// that minted it.
    reassemblers: Mutex<HashMap<String, BinaryChunkReassembler>>,
    owned_sessions: Mutex<HashSet<String>>,
    lease: Mutex<Option<WriterLease>>,
    fenced: AtomicBool,
    client: Mutex<Option<RelayClient>>,
}

impl RelayForwarder {
    /// Build an uplink. Nothing happens until [`Self::start`].
    #[must_use]
    pub fn new(options: RelayForwarderOptions) -> Self {
        let rest = RelayRest::new(
            options.relay_url.clone(),
            options.machine_id.clone(),
            options.public_key.clone(),
            options.secret_key.clone(),
            Arc::clone(&options.http),
        );
        let mut relay_client_options = options
            .relay_client
            .unwrap_or_else(|| RelayClientOptions::new(rest.websocket_url()));
        // The client's own default is `false`, and its docs say why: a 4401 is one verdict for a
        // bad signature, a wrong audience, an expired token *and* a principal that may not be here,
        // so retrying it blindly is a hot loop. The condition it names for turning this on is a
        // `TokenSource` that genuinely mints a new credential per call — which this one does, by
        // re-running challenge/verify — so the expiry case becomes self-healing and the refusal
        // case is bounded by the backoff ceiling.
        relay_client_options.reconnect =
            ReconnectPolicy { retry_unauthorized: true, ..relay_client_options.reconnect };

        Self {
            inner: Arc::new(Inner {
                machine_id: options.machine_id,
                binding_id: options.binding_id,
                public_key: options.public_key,
                secret_key: options.secret_key,
                protocol_version: options
                    .protocol_version
                    .unwrap_or_else(|| PROTOCOL_VERSION.to_owned()),
                defer_session_grants: options.defer_session_grants,
                host: options.host,
                keys: options.session_key_store,
                rest,
                claim_lease: options.claim_writer_lease,
                fence: options.fence.unwrap_or_default(),
                on_fenced: options.on_fenced,
                log: options.log.unwrap_or_else(|| Arc::new(|line: &str| eprintln!("{line}"))),
                relay_client_options,
                machine_key: Mutex::new(String::new()),
                token: Mutex::new(String::new()),
                grantees: Mutex::new(Grantees::new()),
                identities: Mutex::new(HashMap::new()),
                legacy_identity: Mutex::new(None),
                refused: Mutex::new(HashSet::new()),
                reassemblers: Mutex::new(HashMap::new()),
                owned_sessions: Mutex::new(HashSet::new()),
                lease: Mutex::new(None),
                fenced: AtomicBool::new(false),
                client: Mutex::new(None),
            }),
        }
    }

    /// Claim the lease, authenticate, learn the owner, connect, and publish.
    ///
    /// # Errors
    ///
    /// [`ForwarderError`]. A failed *share* lookup is not one of them (see [`crate::rest`]); a
    /// failed owner lookup is, because a machine that does not know its owner would publish a
    /// registry snapshot nobody can decrypt.
    pub async fn start(&self) -> Result<(), ForwarderError> {
        if self.inner.fenced.load(Ordering::SeqCst) {
            return Err(ForwarderError::Fenced);
        }
        self.claim_lease().await;

        let token = self.inner.rest.authenticate().await?;
        *self.inner.token.lock().expect("token mutex poisoned") = token.clone();

        let owner = self.inner.rest.owner(&token).await?;
        self.inner.grantees.lock().expect("grantees mutex poisoned").set_owner(&owner);

        *self.inner.machine_key.lock().expect("machine key mutex poisoned") =
            generate_symmetric_key();
        self.refresh_grantees().await;

        let tokens = RestTokens {
            rest: self.inner.rest.clone(),
            cached: Arc::clone(&self.inner),
        };
        let (client, _principal, events) =
            RelayClient::connect(self.inner.relay_client_options.clone(), tokens)
                .await
                .map_err(|err| ForwarderError::Connect(format!("{err:?}")))?;
        *self.inner.client.lock().expect("client mutex poisoned") = Some(client);

        // The first connection emits no `Ready` (its principal is `connect`'s return value), so the
        // announcement is made here and again on every later `Ready`. One code path would have been
        // tidier and is not available: the two differ in *when* they can run, and a first connect
        // that announced from the event loop would race `start` returning.
        self.announce();

        let forwarder = self.clone();
        tokio::spawn(async move { forwarder.serve(events).await });
        Ok(())
    }

    /// Stop the uplink. Half-assembled transfers do not outlive it.
    pub async fn stop(&self) {
        let client = self.inner.client.lock().expect("client mutex poisoned").take();
        self.inner.reassemblers.lock().expect("reassembler mutex poisoned").clear();
        if let Some(client) = client {
            client.close().await;
        }
    }

    /// Republish a session's key to the machine's *current* grantees.
    ///
    /// Re-reads the share list first, which is what makes a **withdrawn** share stop receiving
    /// rotated keys: the live `share` push only ever adds, so a republish that trusted the cached
    /// set would keep handing new session keys to a user whose access was revoked.
    pub async fn republish_session_key(&self, session_id: &str, key: Option<&str>) {
        self.refresh_grantees().await;
        if !self.owns_session(session_id) {
            return;
        }
        let key = match key {
            Some(key) => key.to_owned(),
            None => match self.inner.keys.get(session_id) {
                Some(key) => key,
                None => return,
            },
        };
        self.publish_grant(
            &GrantScope::Session {
                session_id: session_id.to_owned(),
                key_id: self.inner.keys.key_id_of(session_id),
            },
            &key,
        );
    }

    /// Ship one WebRTC signal. See [`crate::host::ForwarderHost::handle_signal`] for the other
    /// direction and for why the peer itself is not in this crate.
    pub fn send_signal(&self, signal: &SignalMessage) {
        if let Some(client) = self.client() {
            let _ = client.send_signal(signal);
        }
    }

    /// The daemon's broadcast, forwarded upstream.
    ///
    /// **Synchronous, and it must stay that way.** This runs on the manager's own delivery path and
    /// calls [`ForwarderHost::list_sessions`] — a re-entrant call the manager supports because its
    /// lock is dropped before delivery. Nothing here awaits: sealing is pure CPU and the relay
    /// client's send is a queue push.
    pub fn on_daemon_event(&self, event: &DaemonEvent) {
        let value = match serde_json::to_value(event) {
            Ok(value) => value,
            Err(_) => return,
        };
        let session_id = event_session_id(&value);
        // A session this uplink does not own belongs to another binding's forwarder. A machine-wide
        // event with no session is forwarded only when it is a `session.list.result` — everything
        // else machine-scoped is a *reply*, and a reply is sent through the caller's own channel.
        match &session_id {
            Some(id) if !self.owns_session(id) => return,
            None if !matches!(event, DaemonEvent::SessionListResult(_)) => return,
            _ => {}
        }

        if let DaemonEvent::SessionLifecycle(lifecycle) = event {
            let session = self.to_registry_session(&lifecycle.summary);
            self.uplink(&serde_json::json!(UplinkSessionUpsert {
                session,
                r#type: UplinkSessionUpsert::TYPE.to_owned(),
            }));
        }
        if let DaemonEvent::Presence(presence) = event {
            // Loop guard: only daemon-local viewers flow up. A relay-merged list carries `verified`,
            // and uplinking one would have the relay merge its own output back into itself.
            if presence.viewers.iter().all(|viewer| viewer.verified.is_none()) {
                self.uplink(&serde_json::json!(UplinkPresence {
                    session_id: presence.session_id.clone(),
                    r#type: UplinkPresence::TYPE.to_owned(),
                    viewers: presence.viewers.clone(),
                }));
            }
            // Presence is *not* forwarded as a sealed frame any more: the relay merges local and
            // relay viewers and pushes the union back down.
            return;
        }
        self.send_event(&value, None);
    }

    // ---------------------------------------------------------------- connection lifecycle

    async fn serve(self, mut events: RelayEvents) {
        while let Some(event) = events.recv().await {
            match event {
                RelayEvent::Ready(_) => {
                    if self.inner.fenced.load(Ordering::SeqCst) {
                        // A fenced identity must not re-announce itself: the surviving host holds
                        // the lease and every archive write here is refused anyway.
                        self.stop().await;
                        return;
                    }
                    // Re-read the share list before republishing anything. Neither direction of a
                    // share change is pushed retroactively: a share created while this uplink was
                    // down never arrives, and a share *revoked* while it was up is never announced
                    // at all — the relay has no `unshare` event.
                    self.refresh_grantees().await;
                    self.announce();
                }
                RelayEvent::Frame(frame) => {
                    // Trustworthy only because the relay stamps `senderUserId` over anything the
                    // client set (`internal/relay/server.go`: "senderUserId is relay-verified and
                    // always overwritten").
                    let sender = frame.sender_user_id.clone();
                    self.dispatch_frame(&frame, sender.as_deref()).await;
                }
                RelayEvent::Signal(signal) => {
                    if signal.machine_id != self.inner.machine_id {
                        continue;
                    }
                    // An unstamped signal is untrusted: without a relay-verified sender there is
                    // nothing to bind the resulting channel's identity to.
                    if signal.sender_user_id.is_none() {
                        continue;
                    }
                    self.inner.host.handle_signal(*signal);
                }
                RelayEvent::Event { name, data } => self.on_named_event(&name, data),
                RelayEvent::Terminal { name, data } => {
                    if name == event::FENCED {
                        self.on_fenced(data).await;
                    }
                }
                RelayEvent::Closed(_) => return,
                // `Reconnected` says the (empty) room replay finished; `Disconnected` is reported
                // by the client and retried by it; `Malformed` is a payload the relay sent that did
                // not decode, which is the relay's bug and is logged rather than acted on.
                RelayEvent::Malformed { name } => {
                    self.log(&format!("[cadred:relay] dropped a malformed `{name}` from the relay"));
                }
                RelayEvent::Reconnected { .. } | RelayEvent::Disconnected { .. } => {}
            }
        }
    }

    fn on_named_event(&self, name: &str, data: Option<serde_json::Value>) {
        let Some(data) = data else { return };
        match name {
            "presence" => {
                if let Ok(presence) = serde_json::from_value::<Presence>(data) {
                    self.inner.host.emit_external_presence(presence);
                }
            }
            "share" => {
                if let Ok(share) = serde_json::from_value::<MachineShareInfo>(data) {
                    if share.machine_id == self.inner.machine_id {
                        self.admit_sharee(&share);
                    }
                }
            }
            "session.fork" => {
                if let Ok(fork) = serde_json::from_value::<SessionForkEvent>(data) {
                    self.inner.host.handle_session_fork(fork);
                }
            }
            "session.rotate-key" => {
                if let Ok(rotate) = serde_json::from_value::<SessionRotateKeyEvent>(data) {
                    self.inner.host.handle_session_rotate_key(rotate);
                }
            }
            "viewer.left" => {
                let Ok(left) = serde_json::from_value::<RelayViewerLeft>(data) else { return };
                if left.machine_id != self.inner.machine_id || !self.owns_session(&left.session_id) {
                    return;
                }
                // Only the session attachment goes. The cached identity deliberately stays: it is
                // per-user, not per-session, so dropping it here would strip the display name from
                // this user's *other* attached sessions — and a departure that raced a reconnect
                // would delete an identity the new connection had just established.
                self.inner
                    .host
                    .release_relay_viewer(&self.connection_id_for(&left.user_id), &left.session_id);
            }
            _ => {}
        }
    }

    /// Everything a connect publishes, in the order it must be published in. See the module docs.
    fn announce(&self) {
        self.publish_grant(&GrantScope::Machine, &self.machine_key());

        let summaries = self.inner.host.list_sessions();
        {
            let mut owned = self.inner.owned_sessions.lock().expect("owned mutex poisoned");
            for summary in &summaries {
                owned.insert(summary.session_id.clone());
            }
        }
        // Existing keys first: `to_registry_session` below creates-and-publishes any key that does
        // not exist yet, so each grant goes out exactly once per connect.
        for (session_id, key) in self.inner.keys.entries() {
            if self.owns_session(&session_id) {
                self.publish_grant(
                    &GrantScope::Session {
                        session_id: session_id.clone(),
                        key_id: self.inner.keys.key_id_of(&session_id),
                    },
                    &key,
                );
            }
        }

        let sessions: Vec<RegistrySession> =
            summaries.iter().map(|summary| self.to_registry_session(summary)).collect();
        // One probe pass, so the vendor list and the mode list in this hello describe the same
        // moment.
        let advertised = self.inner.host.advertisement();
        let lease = self.inner.lease.lock().expect("lease mutex poisoned").clone();
        self.uplink(&serde_json::json!(UplinkHello {
            // Omitted entirely when empty, and that is the compatibility contract rather than
            // tidiness: `adapters` absent means "this daemon does not advertise modes", so sending
            // `[]` would tell the relay and every client that the machine can execute no mode at
            // all.
            adapters: if advertised.adapters.is_empty() { None } else { Some(advertised.adapters) },
            capabilities: advertised.capabilities,
            fence_epoch: lease.as_ref().map(|lease| lease.fence_epoch),
            sessions,
            r#type: UplinkHello::TYPE.to_owned(),
            writer_id: lease.as_ref().map(|lease| lease.writer_id.clone()),
        }));

        for presence in self.inner.host.list_local_presence() {
            if !self.owns_session(&presence.session_id) {
                continue;
            }
            self.uplink(&serde_json::json!(UplinkPresence {
                session_id: presence.session_id,
                r#type: UplinkPresence::TYPE.to_owned(),
                viewers: presence.viewers,
            }));
        }
    }

    // ---------------------------------------------------------------- the writer lease (F1)

    async fn claim_lease(&self) {
        let claimed = match &self.inner.claim_lease {
            Some(claim) => claim().await,
            None => cadre_archive::claim_writer_lease(&self.inner.fence)
                .await
                .map_err(|err| err.to_string()),
        };
        match claimed {
            Ok(lease) => {
                *self.inner.lease.lock().expect("lease mutex poisoned") = Some(lease.clone());
                cadre_archive::publish_writer_lease(&self.inner.machine_id, lease);
            }
            // A counter that cannot be persisted leaves this daemon **unfenced** rather than unable
            // to start — pre-F1 behaviour — but it is logged, because the relay refuses unfenced
            // chunk writes once any daemon has claimed this identity, and the symptom otherwise is
            // an archive that silently stops growing.
            Err(detail) => self.log(&format!(
                "[cadred:relay] could not claim an archive writer lease: {detail} - archiving may \
                 be refused if another writer holds this machine identity"
            )),
        }
    }

    async fn on_fenced(&self, data: Option<serde_json::Value>) {
        let Some(fenced) = data.and_then(|d| serde_json::from_value::<MachineFencedEvent>(d).ok())
        else {
            return;
        };
        if fenced.machine_id != self.inner.machine_id {
            return;
        }
        // A stale notice: a fence broadcast for an epoch this daemon has already superseded. With
        // two relay nodes the broadcast is asynchronous, so a notice aimed at our predecessor can
        // arrive after we took the lease — honouring it would stop the actual winner.
        let held = self
            .inner
            .lease
            .lock()
            .expect("lease mutex poisoned")
            .as_ref()
            .map_or(0, |lease| lease.fence_epoch);
        if fenced.fence_epoch < held {
            return;
        }
        self.inner.fenced.store(true, Ordering::SeqCst);
        // Remember how far ahead the winner is, so the next start is ordered past it instead of
        // being fenced again. Without this a restored backup would fence its own only host out
        // permanently — its counter rolled back below the relay's mark.
        let _ = cadre_archive::record_observed_epoch(fenced.fence_epoch, &self.inner.fence).await;
        cadre_archive::revoke_writer_lease(&self.inner.machine_id);
        *self.inner.lease.lock().expect("lease mutex poisoned") = None;
        self.log(&format!(
            "[cadred:relay] identity-fenced: machine={} lost its archive writer lease to epoch {} \
             - this machine's state dir is in use on another host. Not reconnecting; delete \
             bindings/ and re-enroll on one of the hosts.",
            fenced.machine_id, fenced.fence_epoch
        ));
        if let Some(on_fenced) = &self.inner.on_fenced {
            on_fenced(fenced);
        }
        self.stop().await;
    }

    // ---------------------------------------------------------------- grants

    /// Replace the grantee set with the relay's current answer, and push every role.
    ///
    /// **A divergence from `forwarder.ts`, fixing a defect rather than transcribing it.** The
    /// TypeScript calls `syncShares()` here, which walks the list through `admitSharee` — and
    /// `admitSharee` only ever *grows* `grantees`. `refreshGranteesFromRelay`, the one function that
    /// prunes, is reachable only from `republishSessionKey`. So a share revoked at the relay stays in
    /// the daemon's cached grantee map indefinitely, and every key minted afterwards — including the
    /// key for a **session created after the revocation** — is sealed to the revoked user and posted
    /// to the relay, which stores it and pushes it to their room. Nothing errors and nothing logs.
    ///
    /// Replacing here closes the window at every reconnect. It cannot close the window *within* one
    /// connection: the relay pushes `share` when access is granted and has no event for access
    /// withdrawn, so a daemon that stays connected cannot learn about a revocation at all. That
    /// residual gap is the relay's to close, and is recorded here rather than papered over.
    async fn refresh_grantees(&self) {
        let token = self.token();
        let Ok(Some(shares)) = self.inner.rest.shares(&token).await else { return };
        for share in &shares {
            self.inner.host.set_default_role(&share.user_id, share.role);
        }
        self.inner.grantees.lock().expect("grantees mutex poisoned").replace_shares(&shares);
    }

    /// Register a sharee, push their role to the manager, and publish every current key to them.
    fn admit_sharee(&self, share: &MachineShareInfo) {
        self.inner.host.set_default_role(&share.user_id, share.role);
        let is_new =
            self.inner.grantees.lock().expect("grantees mutex poisoned").admit(share);
        if !is_new {
            return;
        }
        self.publish_grant_to(
            &share.user_id,
            &share.public_key,
            &GrantScope::Machine,
            &self.machine_key(),
        );
        for (session_id, key) in self.inner.keys.entries() {
            if !self.owns_session(&session_id) {
                continue;
            }
            self.publish_grant_to(
                &share.user_id,
                &share.public_key,
                &GrantScope::Session {
                    session_id: session_id.clone(),
                    key_id: self.inner.keys.key_id_of(&session_id),
                },
                &key,
            );
        }
    }

    fn publish_grant(&self, scope: &GrantScope, key: &str) {
        // Held back until the archiver has established which epoch this key belongs to, otherwise a
        // resumed session publishes its fresh key as epoch 0 — over the wrap that opens everything
        // written before the restart. `republish_session_key` runs once the epoch is known.
        if self.inner.defer_session_grants {
            if let GrantScope::Session { session_id, .. } = scope {
                if !self.inner.keys.has_key_id(session_id) {
                    return;
                }
            }
        }
        let grantees: Vec<(String, String)> = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .iter()
            .map(|(user, key)| (user.to_owned(), key.to_owned()))
            .collect();
        for (user_id, public_key) in grantees {
            self.publish_grant_to(&user_id, &public_key, scope, key);
        }
    }

    fn publish_grant_to(
        &self,
        grantee_user_id: &str,
        grantee_public_key: &str,
        scope: &GrantScope,
        key: &str,
    ) {
        // `None` is the low-order-key guard. See `grants.rs`: no grant is published, and no error
        // is raised, exactly as `forwarder.ts:446` returns.
        let Some(grant) = build_grant(
            &self.inner.machine_id,
            &self.inner.public_key,
            &self.inner.secret_key,
            grantee_user_id,
            grantee_public_key,
            scope,
            key,
        ) else {
            self.log(&format!(
                "[cadred:relay] refused to seal a key to {grantee_user_id}: their public key \
                 cannot carry a secret (malformed, or a low-order point). No grant was published."
            ));
            return;
        };
        self.uplink(&serde_json::json!(UplinkKeyGrant {
            grant,
            r#type: UplinkKeyGrant::TYPE.to_owned(),
        }));
    }

    // ---------------------------------------------------------------- outbound

    /// Seal one event and put it on the wire, addressed to `target_user_id` when there is one.
    ///
    /// `value` is the event already serialised, because the caller has usually had to read
    /// `sessionId` out of it anyway and serialising twice is the whole cost of a transcript line.
    fn send_event(&self, value: &serde_json::Value, target_user_id: Option<&str>) {
        let Some(client) = self.client() else { return };
        let session_id = event_session_id(value);
        let key = match &session_id {
            // Everything with no session id — `session.list.result`, `daemon.protocol.mismatch`,
            // `request.cancelled`, every `fs.*` and `project.*` reply — is machine-scoped.
            // Scoping on the *presence* of a session id rather than on a hard-coded type list is
            // what stopped those replies sealing themselves under a key stored at `undefined` and
            // producing a frame the relay's own schema rejects.
            None => self.machine_key(),
            Some(id) => self.ensure_session_key(id),
        };
        let Ok(sealed) = secretbox_seal(&value.to_string(), &key) else { return };
        let frame = RelayFrame {
            ciphertext: sealed.ciphertext,
            machine_id: self.inner.machine_id.clone(),
            nonce: sealed.nonce,
            scope: if session_id.is_some() { FrameScope::Session } else { FrameScope::Machine },
            sender_user_id: None,
            session_id: session_id.clone(),
            target_user_id: target_user_id.map(str::to_owned),
            r#type: RelayFrame::TYPE.to_owned(),
        };

        // §7.13. Measured *before* anything is sent, because the floor has a ceiling too and an
        // unsplit frame over it does not get dropped — the relay closes this uplink, which is the
        // *machine's* one socket. One oversized reply to one user would end every session on this
        // daemon.
        let shape = SealedFrameShape {
            ciphertext: frame.ciphertext.clone(),
            nonce: frame.nonce.clone(),
            machine_id: frame.machine_id.clone(),
            session_id: frame.session_id.clone(),
            target_user_id: frame.target_user_id.clone(),
        };
        if frame_may_exceed(&shape, MAX_DATACHANNEL_MESSAGE_BYTES) {
            let wire = serde_json::to_string(&frame).unwrap_or_default();
            if exceeds_message_limit(&wire, MAX_DATACHANNEL_MESSAGE_BYTES) {
                if self.send_chunked(value, target_user_id) {
                    return;
                }
                // Against the *frame* budget, not the socket ceiling: the envelope around a frame
                // costs bytes too, so a frame measured against the ceiling itself would still be
                // refused by the relay.
                if exceeds_message_limit(&wire, MAX_FRAME_BYTES) {
                    self.log(&format!(
                        "[cadred:relay] refused to send a {}-byte frame: over the {}-byte relay \
                         frame budget and not splittable. Dropped rather than sent, because the \
                         relay answers an oversized packet by closing this uplink and every \
                         session on it.",
                        wire.len(),
                        MAX_FRAME_BYTES
                    ));
                    return;
                }
            }
        }
        let _ = client.send_frame(&frame);
    }

    /// §7.11: a reply too large for one message, split into `transport.chunk` frames.
    ///
    /// Only a binary frame splits, and only once: a chunk is a `binary.frame` too, so re-entering
    /// here would recurse. Each piece goes back through [`Self::send_event`], which keeps the
    /// per-chunk budget check.
    ///
    /// **Broadcasts split too**, and the reason is worth stating because it looks unsafe and is
    /// not: a group id names one *sender's* transfer, this daemon is a single process minting them
    /// from one counter, and every member of the room receives the whole group. Each of them
    /// reassembles the same frame independently, exactly as they would a targeted one.
    fn send_chunked(&self, value: &serde_json::Value, target_user_id: Option<&str>) -> bool {
        let Ok(envelope) = serde_json::from_value::<BinaryEnvelope>(value.clone()) else {
            return false;
        };
        if is_transport_chunk(&envelope.header) {
            return false;
        }
        let Some(frame) = from_binary_envelope(envelope) else { return false };
        let Some(chunks) =
            chunk_binary_frame(&frame.header, &frame.payload, &ChunkOptions::default())
        else {
            return false;
        };
        for chunk in chunks {
            let Ok(chunk_value) = serde_json::to_value(&chunk) else { continue };
            self.send_event(&chunk_value, target_user_id);
        }
        true
    }

    fn uplink(&self, payload: &serde_json::Value) {
        if let Some(client) = self.client() {
            let _ = client.fire(Envelope::new(event::UPLINK, payload.clone()));
        }
    }

    // ---------------------------------------------------------------- inbound

    async fn dispatch_frame(&self, frame: &RelayFrame, sender: Option<&str>) {
        if frame.machine_id != self.inner.machine_id {
            return;
        }
        let key = match frame.scope {
            FrameScope::Machine => self.machine_key(),
            FrameScope::Session => {
                let Some(session_id) = frame.session_id.as_deref() else { return };
                // `get`, never `ensure`: a frame for a session this daemon holds no key for is not
                // an invitation to mint one — the sender could not have sealed it under a key that
                // does not exist, so this is either a stale frame or a probe.
                let Some(key) = self.inner.keys.get(session_id) else { return };
                key
            }
        };
        let sealed =
            Sealed { nonce: frame.nonce.clone(), ciphertext: frame.ciphertext.clone() };
        let Some(plain) = secretbox_open(&sealed, &key) else { return };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&plain) else { return };
        // Zero-trust boundary: a payload that is not a command is dropped, never raised.
        let Ok(command) = serde_json::from_value::<ClientCommand>(json) else { return };

        if let ClientCommand::ClientHello(hello) = &command {
            self.on_client_hello(hello, sender);
            return;
        }
        if let Some(sender) = sender {
            if self.inner.refused.lock().expect("refused mutex poisoned").contains(sender) {
                return;
            }
        }
        let caller = self.caller_for(sender);
        if let ClientCommand::BinaryEnvelope(envelope) = command {
            self.dispatch_binary(envelope, sender, &caller).await;
            return;
        }
        self.inner.host.handle(command, &caller).await;
    }

    fn on_client_hello(
        &self,
        hello: &cadre_protocol::generated::ClientHello,
        sender: Option<&str>,
    ) {
        let daemon_version = self.inner.protocol_version.clone();
        // Absent means "accept": every client built before the field existed omits it, and locking
        // them out would be a breaking change made to enforce an additive one.
        if let Some(client_version) = hello.protocol_version.as_deref() {
            if !is_protocol_compatible(&daemon_version, client_version) {
                if let Some(sender) = sender {
                    self.inner
                        .refused
                        .lock()
                        .expect("refused mutex poisoned")
                        .insert(sender.to_owned());
                }
                let mismatch = DaemonEvent::DaemonProtocolMismatch(DaemonProtocolMismatch {
                    client_version: client_version.to_owned(),
                    daemon_version: daemon_version.clone(),
                    hint: PROTOCOL_MISMATCH_HINT.to_owned(),
                    reason: describe_protocol_mismatch(&daemon_version, client_version),
                    r#type: DaemonProtocolMismatch::TYPE.to_owned(),
                });
                if let Ok(value) = serde_json::to_value(&mismatch) {
                    self.send_event(&value, sender);
                }
                return;
            }
        }
        match sender {
            Some(sender) => {
                self.inner.refused.lock().expect("refused mutex poisoned").remove(sender);
                // The **relay-verified** id wins over the one inside the hello. A client that
                // claims someone else's userId here is answered as itself.
                self.inner.identities.lock().expect("identities mutex poisoned").insert(
                    sender.to_owned(),
                    Viewer { name: hello.name.clone(), user_id: sender.to_owned() },
                );
            }
            None => {
                *self.inner.legacy_identity.lock().expect("identity mutex poisoned") =
                    Some(Viewer { name: hello.name.clone(), user_id: hello.user_id.clone() });
            }
        }
    }

    async fn dispatch_binary(
        &self,
        envelope: BinaryEnvelope,
        sender: Option<&str>,
        caller: &Caller,
    ) {
        if !self.inner.host.handles_binary() {
            return;
        }
        let Some(frame) = from_binary_envelope(envelope) else { return };
        let id = sender.unwrap_or("").to_owned();
        // §7.11: a chunk is held, under a memory cap, until its group is whole and then dispatched
        // as the frame the client sent. An unsplit frame passes straight through and mints no
        // reassembler when this sender has never chunked — but is still fed to one that exists, so
        // ordinary traffic keeps sweeping a group its sender abandoned.
        let complete = {
            let mut reassemblers =
                self.inner.reassemblers.lock().expect("reassembler mutex poisoned");
            match reassemblers.get_mut(&id) {
                Some(existing) => existing.accept(frame),
                None if !is_transport_chunk(&frame.header) => Some(frame),
                None => {
                    let log = Arc::clone(&self.inner.log);
                    let who = if id.is_empty() { "unstamped sender".to_owned() } else { id.clone() };
                    let reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default())
                        .with_drop_reporter(move |reason| {
                            log(&format!("[cadred:relay] chunk dropped from {who}: {reason}"));
                        });
                    reassemblers.entry(id).or_insert(reassembler).accept(frame)
                }
            }
        };
        if let Some(complete) = complete {
            self.inner.host.handle_binary(complete, caller).await;
        }
    }

    /// The manager's handle for one relay sender. Must match [`Self::caller_for`] exactly, or a
    /// departure retires nothing.
    fn connection_id_for(&self, sender: &str) -> String {
        format!("{MACHINE_SCOPE_CONNECTION_PREFIX}:{}:{sender}", self.inner.machine_id)
    }

    /// The reply channel for one relay sender, or the legacy unstamped single slot.
    ///
    /// This is Phase 3R in one function: the connection id, the identity a role check reads, and
    /// the `targetUserId` a reply is addressed with all come from the id the **relay** stamped.
    fn caller_for(&self, sender: Option<&str>) -> Caller {
        let forwarder = Arc::downgrade(&self.inner);
        let target = sender.map(str::to_owned);
        let (connection_id, identity) = match sender {
            Some(sender) => (
                self.connection_id_for(sender),
                Some(
                    self.inner
                        .identities
                        .lock()
                        .expect("identities mutex poisoned")
                        .get(sender)
                        .cloned()
                        // A caller who has not said hello is still answerable, under the id the
                        // relay vouched for. Falling back to the id as the display name is what the
                        // TypeScript does, and it is better than an empty roster entry.
                        .unwrap_or_else(|| Viewer {
                            name: sender.to_owned(),
                            user_id: sender.to_owned(),
                        }),
                ),
            ),
            None => (
                format!("{MACHINE_SCOPE_CONNECTION_PREFIX}:{}", self.inner.machine_id),
                self.inner.legacy_identity.lock().expect("identity mutex poisoned").clone(),
            ),
        };

        // `Weak`, because the daemon **keeps** this replier: a connection entry in the manager holds
        // it for the life of the attachment. An `Arc` here would make forwarder → manager → replier
        // → forwarder a cycle that no `stop()` can break.
        let event_target = target.clone();
        let event_forwarder = forwarder.clone();
        let reply = Arc::new(move |event: DaemonEvent| {
            let Some(inner) = event_forwarder.upgrade() else { return };
            let Ok(value) = serde_json::to_value(&event) else { return };
            RelayForwarder { inner }.send_event(&value, event_target.as_deref());
        });
        let binary = Arc::new(move |header: &BinaryFrameHeader, payload: &[u8]| {
            let Some(inner) = forwarder.upgrade() else { return };
            let envelope = to_binary_envelope(header.clone(), payload);
            let Ok(value) = serde_json::to_value(&envelope) else { return };
            RelayForwarder { inner }.send_event(&value, target.as_deref());
        });

        Caller {
            ctx: cadre_daemon::ReplyContext {
                connection_id,
                identity,
                binding_id: Some(self.inner.binding_id.clone()),
                reply,
            },
            binary,
        }
    }

    // ---------------------------------------------------------------- small helpers

    /// Real E2E meta (replacing the 0a placeholder): `secretbox` under the session key.
    fn to_registry_session(&self, summary: &SessionSummary) -> RegistrySession {
        let key = self.ensure_session_key(&summary.session_id);
        let meta = serde_json::json!({ "vendor": summary.vendor, "cwd": summary.cwd });
        let encrypted_meta = secretbox_seal(&meta.to_string(), &key)
            .map(|sealed| {
                serde_json::json!({ "nonce": sealed.nonce, "ciphertext": sealed.ciphertext })
                    .to_string()
            })
            .unwrap_or_default();
        RegistrySession {
            encrypted_meta,
            machine_id: self.inner.machine_id.clone(),
            session_id: summary.session_id.clone(),
            // The relay carries the *state*, not the origin (§7): a viewer on another machine needs
            // to know whether it may write, and origin never answered that.
            state: summary.state,
            status: match summary.status {
                SessionStatus::Running => RegistrySessionStatus::Running,
                SessionStatus::Error => RegistrySessionStatus::Error,
                _ => RegistrySessionStatus::Ended,
            },
            updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        }
    }

    fn ensure_session_key(&self, session_id: &str) -> String {
        if let Some(existing) = self.inner.keys.get(session_id) {
            return existing;
        }
        let key = self.inner.keys.ensure(session_id);
        self.publish_grant(
            &GrantScope::Session {
                session_id: session_id.to_owned(),
                key_id: self.inner.keys.key_id_of(session_id),
            },
            &key,
        );
        key
    }

    fn owns_session(&self, session_id: &str) -> bool {
        if self
            .inner
            .owned_sessions
            .lock()
            .expect("owned mutex poisoned")
            .contains(session_id)
        {
            return true;
        }
        // The re-entrant call. `cadre-daemon` supports it — see this crate's `lib.rs` — and the
        // result is cached so a session is asked about once rather than per event.
        let owns = self
            .inner
            .host
            .list_sessions()
            .iter()
            .any(|summary| summary.session_id == session_id);
        if owns {
            self.inner
                .owned_sessions
                .lock()
                .expect("owned mutex poisoned")
                .insert(session_id.to_owned());
        }
        owns
    }

    fn client(&self) -> Option<RelayClient> {
        self.inner.client.lock().expect("client mutex poisoned").clone()
    }

    fn machine_key(&self) -> String {
        self.inner.machine_key.lock().expect("machine key mutex poisoned").clone()
    }

    fn token(&self) -> String {
        self.inner.token.lock().expect("token mutex poisoned").clone()
    }

    fn log(&self, line: &str) {
        (self.inner.log)(line);
    }
}

/// `sessionId` off an already-serialised event.
///
/// Read from the JSON rather than matched per variant, which is what the TypeScript's
/// `"sessionId" in event` does, and deliberately: the event union has thirty-odd members and grows,
/// and a match that forgot a new one would seal it under the machine key — deliverable, and
/// unopenable by the session's viewers, with nothing to say so. A `binary.frame` carries its id one
/// level in, in the header.
fn event_session_id(value: &serde_json::Value) -> Option<String> {
    let holder = if value.get("type").and_then(serde_json::Value::as_str)
        == Some(BinaryEnvelope::TYPE)
    {
        value.get("header")?
    } else {
        value
    };
    holder.get("sessionId")?.as_str().map(str::to_owned)
}

/// The relay client's `TokenSource`, backed by challenge/verify — and caching the result where the
/// REST calls can read it, because `/machines/:id/shares` on a reconnect needs the *current*
/// bearer, not the one `start` obtained.
struct RestTokens {
    rest: RelayRest,
    cached: Arc<Inner>,
}

impl std::fmt::Debug for RestTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RestTokens").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl cadre_relay_client::TokenSource for RestTokens {
    async fn token(&self) -> Result<String, String> {
        let token = self.rest.authenticate().await.map_err(|err| err.to_string())?;
        *self.cached.token.lock().expect("token mutex poisoned") = token.clone();
        Ok(token)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The three shapes `sendEvent` has to tell apart, and the one that used to be got wrong: a
    /// reply with no session id at all.
    #[test]
    fn a_session_id_is_read_from_the_event_or_from_a_binary_header() {
        assert_eq!(
            event_session_id(&serde_json::json!({"type":"session.event","sessionId":"s-1"})),
            Some("s-1".to_owned())
        );
        assert_eq!(
            event_session_id(&serde_json::json!({
                "type":"binary.frame",
                "header":{"type":"fs.readFile.chunk","requestId":"r","sessionId":"s-2"},
                "payloadB64":""
            })),
            Some("s-2".to_owned())
        );
        // `fs.roots.result` and friends: machine-scoped, which is what makes them deliverable.
        assert_eq!(
            event_session_id(&serde_json::json!({"type":"fs.roots.result","requestId":"r"})),
            None
        );
        // A binary frame with no session in its header is machine-scoped too, not session-scoped
        // with a `null` id — which is the frame shape the relay's own schema rejects.
        assert_eq!(
            event_session_id(&serde_json::json!({
                "type":"binary.frame",
                "header":{"type":"fs.readFile.chunk","requestId":"r"},
                "payloadB64":""
            })),
            None
        );
    }
}
