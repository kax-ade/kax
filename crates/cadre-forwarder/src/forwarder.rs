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
//! | `onSignal` → `new WebRTCDataPath(…)` per user | [`RelayForwarder::on_signal`] |
//! | `sendEvent`'s "if that user has an open channel the reply rides it" | [`crate::channel`] |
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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use cadre_archive::{ClaimOptions, HttpTransport, SessionKeyStore};
use cadre_crypto::{generate_symmetric_key, secretbox_open, secretbox_seal, Sealed};
use cadre_protocol::generated::{
    BinaryEnvelope, BinaryFrameHeader, ClientCommand, DaemonEvent, DaemonProtocolMismatch,
    EventKind, FrameScope, MachineFencedEvent, MachineOwnerResponse, MachineShareInfo,
    MachineShareRevoked, Presence, RegistryMentionState, RegistrySession, RegistrySessionStatus,
    RelayFrame, RelayViewerLeft, SessionForkEvent, SessionLifecycleChange, SessionRotateKeyEvent,
    SessionStatus, SessionSummary, SignalMessage, SignedShareManifest, UplinkHello, UplinkKeyGrant,
    UplinkMachineName, UplinkMentionState, UplinkPresence, UplinkSessionUpsert, Viewer,
    WorkspaceTrustMode, WriterLease,
};
use cadre_relay_client::{
    event, Envelope, ReconnectPolicy, RelayClient, RelayClientOptions, RelayEvent, RelayEvents,
    MAX_FRAME_BYTES,
};
use cadre_transport::host::Subscription;
use cadre_transport::{
    describe_protocol_mismatch, from_binary_envelope, is_protocol_compatible, to_binary_envelope,
    PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION,
};
use cadre_webrtc::chunking::{
    chunk_binary_frame, chunk_text_frame, exceeds_message_limit, frame_may_exceed_parts,
    is_transport_chunk, BinaryChunkReassembler, ChunkOptions, ChunkReassemblerLimits,
    MAX_DATACHANNEL_MESSAGE_BYTES,
};
use cadre_webrtc::data_path::{WebRtcDataPath, WebRtcDataPathOptions};
use cadre_webrtc::types::{PeerFactory, PeerRole, SignalingChannel};
use time::{macros::format_description, UtcDateTime};

use crate::channel::{
    Enqueued, Floor, OutboundChannel, PeerChannel, WebRtcChannel, DEFAULT_CHANNEL_MESSAGE_LIMIT,
};
use crate::device_cert::PinnedRoot;
use crate::grants::{
    build_grant, owner_devices, share_devices, GrantScope, GranteeDevice, Grantees,
};
use crate::host::ForwarderHost;
use crate::rest::{RelayRest, RelayRestError};
use crate::root_pins::{MemoryRootPins, RootPinStore};
use crate::share_manifest::{
    cap_share_role, verify_share_manifest, AcceptedManifestMark, MemoryManifestVersions,
    ShareManifestVersionStore, VerifiedShareManifest,
};

/// The [`RootPinStore`] key the owner's first-use pin is kept under. Not a user id -- a cuid never
/// starts with `@` -- so no sharee can collide with it. See `admit_owner_devices` for why the owner
/// is not keyed by id.
pub const OWNER_PIN_KEY: &str = "@owner";

/// The connection-id prefix for a relay caller whose identity the relay did **not** stamp.
///
/// Kept because a relay that predates 3R forwards frames with no `senderUserId`, and the daemon
/// still has to answer them — over a single shared slot, which is the honest model of "one uplink,
/// one anonymous peer". A stamped caller is `relay:<machineId>:<userId>`, and the two spellings must
/// never collide, which is why the unstamped one has no third segment.
pub const MACHINE_SCOPE_CONNECTION_PREFIX: &str = "relay";

/// What the owner is told when this uplink's relay forwards a frame without stamping its sender
/// (#1005). Logged once per uplink and reported on `daemon.info`.
pub const UNSTAMPED_SENDER_WARNING: &str = "this relay does not identify senders; remote commands \
     are refused — upgrade the relay";

/// How many inbound-drop marks are remembered before the set is emptied and starts again.
///
/// A mark carries a session id taken from the frame, so the set's size is chosen by whoever is
/// sending — see [`RelayForwarder::first_inbound_drop`] for why it empties rather than freezes.
const MAX_REPORTED_DROPS: usize = 512;

/// How many un-answered `session.spawn` correlations are remembered at once (issue #181).
///
/// One entry per spawn that has not yet produced its `session.lifecycle` or its refusal, and the
/// window is one adapter start. A daemon that never answers — killed mid-spawn — would otherwise
/// leave an entry per attempt forever, so the oldest are dropped once this many are outstanding.
const MAX_PENDING_SPAWNS: usize = 256;

/// How long a spawn correlation is kept before it is treated as abandoned.
///
/// **Deliberately longer than the client's own deadline** (`session_client`'s 60s), not shorter.
/// The two failures are not symmetric: an entry swept too early loses the answer to a spawn that
/// is still starting, which is the bug this whole mechanism exists to end, while an entry that
/// outlives its client costs one targeted frame delivered to a `user:` room whose socket has gone.
/// It is also what keeps a poisoned entry poisoned long enough to outlive the answers it is
/// refusing — see [`RelayForwarder::remember_spawn`].
const PENDING_SPAWN_TTL: std::time::Duration = std::time::Duration::from_secs(300);

/// How often the grantee directory is re-read while this uplink is otherwise idle.
///
/// One minute is chosen against the cost of being wrong in each direction: the poll is two cheap
/// REST reads that publish nothing when nothing has changed, while the failure it closes is a
/// device that lists a machine and can open none of it — which is indistinguishable from the
/// machine being offline (see `relay_transport.rs`'s `report_unopenable`) and lasts until the
/// uplink happens to reconnect. A person who has just signed in on a second machine is watching
/// when it does.
const GRANTEE_REFRESH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

/// How long a scope key retired by a revocation still opens **inbound** frames (issue #870).
///
/// A revocation rotates the machine key and every owned session key, and the remaining grantees
/// learn the new keys from grants that are in flight while their own commands are still sealed
/// under the old ones. Refusing those would turn "someone else was removed" into "my last command
/// vanished". Two minutes covers a grant's trip through the relay many times over.
///
/// Only inbound, and only for this long. Nothing is ever *sealed* under a retired key, so the
/// revoked user -- who holds exactly these keys -- can read nothing this machine says after the
/// rotation. What the grace leaves open is a frame *to* this machine under the old key, and that
/// was never the confidentiality question: the relay stops routing a revoked user's frames, their
/// data channel is closed, and their role is retracted, so such a frame is refused on identity
/// whichever key sealed it.
pub const RETIRED_KEY_GRACE: std::time::Duration = std::time::Duration::from_secs(120);

/// A scope key a revocation replaced, kept only to open inbound frames. See [`RETIRED_KEY_GRACE`].
struct RetiredKey {
    /// `None` for the machine key.
    session_id: Option<String>,
    key: String,
    until: std::time::Instant,
}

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
    /// How often to re-read the grantee directory. Defaults to [`GRANTEE_REFRESH_INTERVAL`].
    ///
    /// Injected so a test can watch the poll do its work without waiting a minute for it. Nothing
    /// in production sets it.
    pub grantee_refresh_interval: Option<std::time::Duration>,
    /// The owner's root public key as this machine recorded it at enrolment, from
    /// `Binding::owner_recovery_public_key`.
    ///
    /// `None` means nothing was pinned — a binding written before the field, or an account with no
    /// root — and the audit then reports what the relay claims without being able to contradict it.
    /// It is **not** an empty pin: treating one as a pin would refuse every certificate on earth.
    pub pinned_owner_root: Option<String>,
    /// The workspace this machine's binding was enrolled into, from `Binding::workspace_id`.
    ///
    /// The relay offers itself as a grantee (`MachineOwnerResponse.relayGrantee`) only for a machine
    /// in a trusted workspace, and names that workspace; this uplink seals to it only when the
    /// names agree (issue #980). `None` — a binding written before the field — never seals to the
    /// relay, so a relay cannot volunteer for a machine it was not enrolled under.
    pub workspace_id: Option<String>,
    /// Where this uplink keeps the account roots it pins on first use (issue #924): every sharee's,
    /// and the owner's when [`Self::pinned_owner_root`] is `None`. Defaults to memory, which holds for
    /// the life of the process; `cadred` passes a file per binding so a pin survives a restart.
    pub root_pins: Option<Arc<dyn RootPinStore>>,
    /// Pinned workspace trust mode recorded at enrolment (issue #981).
    ///
    /// When [`WorkspaceTrustMode::Private`], this binding **never** seals live or archive keys to
    /// the relay regardless of what the relay claims later (downgrade protection), and only admits
    /// sharees present in a valid owner-root-signed share manifest (#941).
    pub trust_mode: WorkspaceTrustMode,
    /// Persisted monotonic high-water mark for accepted owner-signed share manifests (issues #941,
    /// #981). Defaults to process memory; `cadred` passes a per-binding file so rollback protection
    /// survives daemon restarts.
    pub manifest_versions: Option<Arc<dyn ShareManifestVersionStore>>,
    /// Structured telemetry sink. Defaults to `eprintln!`.
    pub log: Option<LogSink>,
    /// Relay client tuning. Defaults are the client's own, except that `retry_unauthorized` is
    /// turned **on**: this token source mints a fresh credential per attempt, which is the
    /// condition the client's own docs name for making that safe.
    pub relay_client: Option<RelayClientOptions>,
    /// 4b: how to build a WebRTC peer when a client offers one.
    ///
    /// **`None` is a supported production configuration, not a stub**: it means every reply takes
    /// the relay socket, which is §7.13's reliability floor and carries everything a channel would.
    /// Setting it makes the forwarder answer offers itself, which is `forwarder.ts`'s `onSignal`;
    /// leaving it unset routes offers to [`ForwarderHost::handle_signal`] so an embedder can own
    /// the exchange instead. The two are exclusive on purpose — two answerers for one `peerId`
    /// would send two answers for one offer.
    pub peer_factory: Option<Arc<dyn PeerFactory>>,
    /// 4c IP privacy: gather TURN candidates only, so this machine's addresses never reach a peer.
    /// A client that asks for it on its own offer gets it regardless.
    pub relay_only: bool,
    /// The per-message ceiling a data channel will carry. Defaults to
    /// [`crate::channel::DEFAULT_CHANNEL_MESSAGE_LIMIT`].
    ///
    /// Injected rather than read from the peer because `webrtc-rs` has no public accessor for the
    /// negotiated value (`RTCSctpTransport::get_capabilities` is a stub returning 0) and
    /// `WebRtcDataPath` does not expose the peer it holds. The default is the measured one.
    pub channel_message_limit: Option<usize>,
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
            grantee_refresh_interval: None,
            // Nothing pinned by default: a caller that has a binding passes its recorded root, and
            // one that does not gets an audit against the relay's claim rather than an empty pin.
            pinned_owner_root: None,
            workspace_id: None,
            root_pins: None,
            trust_mode: WorkspaceTrustMode::Trusted,
            manifest_versions: None,
            log: None,
            relay_client: None,
            peer_factory: None,
            relay_only: false,
            channel_message_limit: None,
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
///
/// # `Clone`, and why it is a capability rather than a convenience
///
/// [`crate::host::ForwarderHost::handle`] lends a `&Caller` for the length of
/// one dispatch. That is enough for every command whose answer is produced inside it, and it is not
/// enough for `fs.*`: `cadre_fs::FsManager::handle` takes an **owned** `Arc<dyn ReplyContext>`, and
/// `fs.writeFile` needs one for a stronger reason than a signature — its bytes arrive as binary
/// frames *after* the command, so the reply context is parked in a pending table and answered from
/// there. With only a borrow, a filesystem routed over a relay binding would have had to declare
/// itself binary-less and refuse **every read** (the terminal `no-binary-channel` in
/// `FsManager::read_file`), because the bulk half of this object was reachable only through the
/// borrow: [`BinaryReplier`] is a private field and there was no other route to it.
///
/// Cloning is two `String`s, an `Option<Viewer>` and two `Arc` bumps — measured against the
/// alternative, which was widening `ForwarderHost::handle` to take an `Arc<Caller>` and changing
/// every implementor to pay an allocation per dispatch for a capability one of them needs.
///
/// A clone answers **the same caller**: both halves carry the same `targetUserId`, so an owned copy
/// cannot become a broadcast by being kept.
#[derive(Clone)]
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
    /// Pair a manager context with the bulk channel that belongs to the *same* caller.
    ///
    /// Public because an embedder writing a [`ForwarderHost`] has no other way to construct one, and
    /// a host whose `fs.*` routing cannot be unit-tested without a live relay is a host whose `fs.*`
    /// routing will not be unit-tested.
    ///
    /// Nothing built here reaches the wire — the relay path mints its own through
    /// [`RelayForwarder::caller_for`], from the id the **relay** stamped.
    ///
    /// # The obligation this hands to the caller
    ///
    /// The struct docs say a host cannot answer a request on a channel belonging to a different
    /// caller. That remains true of every host, because a host is *given* a `Caller` and cannot
    /// take it apart. It is not true of this constructor, which was raised in review and is worth
    /// stating rather than implying: `ctx` and `binary` are supplied separately, so a caller that
    /// pairs one user's event channel with another's bulk channel produces a `Caller` whose text
    /// replies and whose file bytes go to two different people — and cloning preserves the
    /// mismatch faithfully. [`RelayForwarder::caller_for`] derives both from one relay-stamped
    /// sender and is the only production path; anyone calling this takes that derivation on.
    ///
    /// It was left constructible rather than hidden behind a feature because the alternative it
    /// buys is worse: an untestable composition root is how a filesystem gets shared over a relay
    /// with nobody having watched it refuse anything.
    #[must_use]
    pub fn new(ctx: cadre_daemon::ReplyContext, binary: BinaryReplier) -> Self {
        Self { ctx, binary }
    }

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
    grantee_refresh_interval: std::time::Duration,
    /// See [`RelayForwarderOptions::pinned_owner_root`].
    pinned_owner_root: Option<String>,
    /// See [`RelayForwarderOptions::workspace_id`].
    workspace_id: Option<String>,
    /// Pinned trust mode recorded at enrolment (issue #981). Immutable for the life of the binding.
    trust_mode: WorkspaceTrustMode,
    /// Persisted high-water mark for accepted share manifest versions (issues #941, #981).
    manifest_versions: Arc<dyn ShareManifestVersionStore>,
    /// Currently active verified owner-signed share manifest (used in `private` workspaces).
    verified_manifest: Mutex<Option<VerifiedShareManifest>>,
    /// Last manifest rejection reason logged, so an unchanged error is not repeated every poll.
    last_manifest_error: Mutex<Option<String>>,
    /// The last owner audit this uplink emitted, so an unchanged one is not repeated every minute.
    /// See [`RelayForwarder::audit_owner_devices`].
    last_owner_audit: Mutex<Vec<String>>,
    /// See [`RelayForwarderOptions::root_pins`].
    root_pins: Arc<dyn RootPinStore>,
    /// The last audit emitted per sharee, for `last_owner_audit`'s reason.
    last_share_audits: Mutex<HashMap<String, Vec<String>>>,
    /// What the owner should be told, per account, from the most recent admission of that account.
    /// See [`RelayForwarder::trust_alerts`].
    trust_alerts: Mutex<BTreeMap<String, Vec<String>>>,
    /// This uplink is over: `stop` was called, or the event driver returned. See `serve`.
    uplink_finished: AtomicBool,
    log: LogSink,
    relay_client_options: RelayClientOptions,

    /// The machine key. Minted once per `start`, so every reconnect keeps the key the grants
    /// already published name — a fresh one per connect would silently orphan every in-flight
    /// reply.
    machine_key: Mutex<String>,
    /// Whether the grantee refresh is currently failing, for the rate-limited warning and
    /// `daemon.info`. See [`RelayForwarder::relay_refresh_error`].
    refresh_health: Mutex<RefreshHealth>,
    grantees: Mutex<Grantees>,
    /// Scope keys a revocation replaced, still accepted inbound until they expire. See
    /// [`RETIRED_KEY_GRACE`] and [`RelayForwarder::rotate_scope_keys`].
    retired_keys: Mutex<Vec<RetiredKey>>,
    /// Held across every step that decides who is sealed to and installs what they are sealed
    /// (issue #870): a rotation, and publishing every key to one grantee. Without it a rotation
    /// racing another could install a key it had already sealed to a user the other revoked, and
    /// a republish could seal the fresh keys to a user revoked between its decision and its send.
    /// Never held across an await.
    sealing: Mutex<()>,
    /// Serialises [`RelayForwarder::refresh_grantees`]. Each reads an unversioned snapshot over
    /// HTTP and then commits it, so two overlapping refreshes could commit out of order and the
    /// older one re-admit a user the newer one had just dropped -- undoing a revocation.
    refreshing: tokio::sync::Mutex<()>,
    /// Sharees whose live push was refused and deferred to a list re-read (issue #924), and whether
    /// a task to do that is already queued. One task at a time however many pushes arrive, so a
    /// relay repeating refused pushes cannot pile up work.
    deferred_sharees: Mutex<(BTreeSet<String>, bool)>,
    /// Users this uplink has revoked and not re-admitted since (issue #870). A WebRTC offer from
    /// one of them is refused: the relay already stops forwarding their signals, and this is the
    /// line that holds for an offer that was in flight when the revocation landed.
    revoked_users: Mutex<HashSet<String>>,
    /// The users a live `share`/`share.revoked` named **while a reconciliation was in flight**, one
    /// set per in-flight [`RelayForwarder::refresh_grantees`].
    ///
    /// Reconciliation reads an *unversioned* snapshot over HTTP, and once it became subtractive
    /// (issue #103) it could act on a stale one in both directions: re-admitting a user revoked
    /// mid-fetch, or revoking a user granted mid-fetch. There is no revision on the wire to compare,
    /// but there is an ordering fact that needs none — a live event delivered *after* the request
    /// was issued is strictly newer than the snapshot that request returns. So for the users it
    /// names, the event wins and the snapshot is ignored.
    ///
    /// A note goes to **every** watcher rather than the innermost, which is what `forwarder.ts`'s
    /// save/restore of one field achieves by propagating on the way out: two overlapping
    /// reconciliations must not blind each other.
    live_share_changes: Mutex<Vec<(u64, BTreeSet<String>)>>,
    next_share_watch: AtomicU64,
    /// Per-sender identities, keyed by relay-stamped `senderUserId`. Never evicted: bounded by the
    /// grantee set, and the relay does not tell a daemon when a client's socket goes away.
    identities: Mutex<HashMap<String, Viewer>>,
    /// Per-sender plugin contribution kinds advertised in `client.hello` (#1122), keyed by
    /// relay-stamped `senderUserId`. Absent means the peer did not declare a list (legacy /
    /// unrestricted).
    peer_contribution_kinds: Mutex<HashMap<String, Vec<String>>>,
    /// Whether this uplink has received a frame the relay did **not** stamp with a sender.
    ///
    /// There is deliberately no identity slot for such a caller any more (#1005). An unstamped
    /// frame carries only what the client says about itself, so it is dropped unserved (and, were
    /// one to reach [`RelayForwarder::caller_for`], it would resolve to *no* identity and so to no
    /// role). This flag exists only so the condition is logged once and reported on `daemon.info`
    /// rather than looking like a machine that silently ignores its remote clients. See
    /// [`RelayForwarder::unstamped_sender_warning`].
    unstamped_seen: AtomicBool,
    /// Senders refused for protocol skew. Over the relay there is no socket to close — the daemon
    /// has one uplink shared by every client — so a refusal is a `daemon.protocol.mismatch` reply
    /// plus a standing refusal to dispatch anything else from that sender.
    refused: Mutex<HashSet<String>>,
    /// §7.11: one reassembler per sender, because a chunk group id is only unique within the peer
    /// that minted it.
    reassemblers: Mutex<HashMap<String, BinaryChunkReassembler>>,
    /// Which (scope, reason) pairs on the **inbound** path have already been reported, so a client
    /// that cannot be understood at all logs once per scope per reason rather than once per frame.
    /// Cleared for a session by [`RelayForwarder::ensure_session_key`]. See
    /// [`RelayForwarder::report_inbound_drop`].
    reported_drops: Mutex<HashSet<String>>,
    /// **Issue #181.** `requestId` → the relay-stamped sender that spawned under it, kept only
    /// until that spawn is answered. See [`RelayForwarder::remember_spawn`].
    pending_spawns: Mutex<HashMap<String, PendingSpawn>>,
    owned_sessions: Mutex<HashSet<String>>,
    lease: Mutex<Option<WriterLease>>,
    fenced: AtomicBool,
    client: Mutex<Option<RelayClient>>,
    /// The daemon-broadcast subscription taken in [`RelayForwarder::start`] and dropped in
    /// [`RelayForwarder::stop`]. See [`crate::host::ForwarderHost::subscribe_events`] for what its
    /// absence cost (issue #177).
    events: Mutex<Option<Subscription>>,

    // ---- 4b: the P2P data path -------------------------------------------------------------
    /// 4b: one outbound channel per relay-verified user. A `std::sync::Mutex` and not a `tokio`
    /// one, because [`RelayForwarder::send_event`] reads this map from inside the daemon's own
    /// broadcast where nothing may await — the same reason every other lock here is a `std` one.
    channels: Mutex<HashMap<String, OutboundChannel>>,
    loopback_offers: Arc<tokio::sync::Semaphore>,
    relay_up: AtomicBool,
    loopback_epoch: tokio::sync::watch::Sender<u64>,
    peer_sessions: Mutex<HashMap<String, HashMap<String, bool>>>,
    relay_audiences: Mutex<HashMap<String, RelayAudience>>,
    /// 4b: the signal bus per user, so an `ice`/`answer` arriving after the offer reaches the path
    /// that is answering it. `forwarder.ts`'s `signalBuses`.
    signal_buses: Mutex<HashMap<String, Arc<RelaySignaling>>>,
    peer_factory: Option<Arc<dyn PeerFactory>>,
    relay_only: bool,
    channel_limit: usize,
}

/// One `session.spawn` that has been dispatched and not yet answered (issue #181).
#[derive(Clone, Debug)]
struct PendingSpawn {
    /// The **relay-stamped** sender, or `None` for a **poisoned** entry — a `requestId` two
    /// different senders claimed. Never the id inside the command: a client that named someone else
    /// would otherwise have this daemon post that person's new session id to them.
    ///
    /// Poisoning rather than deleting, and that is the difference between refusing a collision and
    /// merely postponing it: a deleted entry lets the *next* spawn under that id claim the slot,
    /// and the first answer from either of the two already-running spawns would then be posted to
    /// whoever claimed it. The entry stays, refusing every answer, until [`PENDING_SPAWN_TTL`]
    /// outlives them all. (Raised by an independent review.)
    sender: Option<String>,
    /// When it was recorded, for the sweep. `Instant` rather than a wall clock because the only
    /// question asked of it is "how long ago", which a clock change must not answer differently.
    at: std::time::Instant,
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
        relay_client_options.reconnect = ReconnectPolicy {
            retry_unauthorized: true,
            ..relay_client_options.reconnect
        };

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
                grantee_refresh_interval: options
                    .grantee_refresh_interval
                    .unwrap_or(GRANTEE_REFRESH_INTERVAL),
                pinned_owner_root: options.pinned_owner_root,
                workspace_id: options.workspace_id.filter(|id| !id.is_empty()),
                trust_mode: options.trust_mode,
                manifest_versions: options
                    .manifest_versions
                    .unwrap_or_else(|| Arc::new(MemoryManifestVersions::new())),
                verified_manifest: Mutex::new(None),
                last_manifest_error: Mutex::new(None),
                last_owner_audit: Mutex::new(Vec::new()),
                root_pins: options
                    .root_pins
                    .unwrap_or_else(|| Arc::new(MemoryRootPins::new())),
                last_share_audits: Mutex::new(HashMap::new()),
                trust_alerts: Mutex::new(BTreeMap::new()),
                log: options
                    .log
                    .unwrap_or_else(|| Arc::new(|line: &str| eprintln!("{line}"))),
                relay_client_options,
                machine_key: Mutex::new(String::new()),
                refresh_health: Mutex::new(RefreshHealth::default()),
                grantees: Mutex::new(Grantees::new()),
                retired_keys: Mutex::new(Vec::new()),
                sealing: Mutex::new(()),
                refreshing: tokio::sync::Mutex::new(()),
                deferred_sharees: Mutex::new((BTreeSet::new(), false)),
                revoked_users: Mutex::new(HashSet::new()),
                live_share_changes: Mutex::new(Vec::new()),
                next_share_watch: AtomicU64::new(0),
                identities: Mutex::new(HashMap::new()),
                peer_contribution_kinds: Mutex::new(HashMap::new()),
                unstamped_seen: AtomicBool::new(false),
                refused: Mutex::new(HashSet::new()),
                reassemblers: Mutex::new(HashMap::new()),
                reported_drops: Mutex::new(HashSet::new()),
                pending_spawns: Mutex::new(HashMap::new()),
                owned_sessions: Mutex::new(HashSet::new()),
                lease: Mutex::new(None),
                fenced: AtomicBool::new(false),
                uplink_finished: AtomicBool::new(false),
                client: Mutex::new(None),
                events: Mutex::new(None),
                channels: Mutex::new(HashMap::new()),
                loopback_offers: Arc::new(tokio::sync::Semaphore::new(8)),
                relay_up: AtomicBool::new(false),
                loopback_epoch: tokio::sync::watch::channel(0).0,
                peer_sessions: Mutex::new(HashMap::new()),
                relay_audiences: Mutex::new(HashMap::new()),
                signal_buses: Mutex::new(HashMap::new()),
                peer_factory: options.peer_factory,
                relay_only: options.relay_only,
                channel_limit: options
                    .channel_message_limit
                    .unwrap_or(DEFAULT_CHANNEL_MESSAGE_LIMIT),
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

        // A fresh credential per `start`, which every REST call below then shares with the socket's
        // token source through `RelayRest`'s one cache.
        self.inner.rest.authenticate().await?;

        let owner = self.inner.rest.owner().await?;
        // Filtered here too, not only in `refresh_grantees`. This is the set `announce` publishes
        // the initial grants to, so a refused key admitted here would be sealed to once per connect
        // before the first refresh had a chance to drop it.
        let owner = self.admit_owner_devices(&owner);
        // The return value is deliberately dropped: this is the *first* answer, so it is always
        // "new information", and `announce` below is what publishes the initial grants. Acting on it
        // here would publish every grant twice per connect.
        let _ = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .set_owner(&owner);
        // Silently as far as live keys go, for the owner's reason just above: `announce` publishes
        // the initial grants to every grantee, the relay included, and acting on the change here
        // would seal twice. Archive keys are another matter: `announce` never reaches them, so a
        // relay grantee that appeared, changed or went away while this uplink was down is handed
        // to the host exactly as a refresh would hand it (#980, design note addendum E).
        let relay_change = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .set_relay(self.relay_grantee_of(&owner));
        match relay_change {
            crate::grants::RelayChange::Unchanged => {}
            crate::grants::RelayChange::Sealed(_) => {
                self.inner.host.refresh_archive_relay_wraps(false);
            }
            crate::grants::RelayChange::Removed | crate::grants::RelayChange::Replaced => {
                self.inner.host.refresh_archive_relay_wraps(true);
            }
        }
        // `Grantees` is about *keys*: it decides who a registry snapshot is sealed to. The host
        // needs the same fact as a *role*, because the relay never shares a machine with its own
        // owner and so nothing else would ever tell the daemon that this user may read its disk.
        self.inner.host.set_machine_owner(&owner.user_id);

        *self
            .inner
            .machine_key
            .lock()
            .expect("machine key mutex poisoned") = generate_symmetric_key();
        self.refresh_grantees().await;

        let tokens = RestTokens {
            rest: self.inner.rest.clone(),
        };
        let (client, _principal, events) =
            RelayClient::connect(self.inner.relay_client_options.clone(), tokens)
                .await
                .map_err(|err| ForwarderError::Connect(format!("{err:?}")))?;
        *self.inner.client.lock().expect("client mutex poisoned") = Some(client);
        self.inner
            .relay_up
            .store(self.relay_refresh_error().is_none(), Ordering::Release);

        // **Before the announcement, and this is the line issue #177 was the absence of.** From here
        // every broadcast the daemon makes — the `status: spawned` a cross-machine `cadre spawn` is
        // waiting for, and the `session.lifecycle` that becomes the relay's registry upsert —
        // reaches the wire. Taken here rather than left to the composition root because
        // `forwarder.ts` takes it here; see [`crate::host::ForwarderHost::subscribe_events`] for
        // what leaving it to the composition root cost.
        //
        // Before `announce`, so a session that starts while the snapshot is being built is upserted
        // rather than missed. The cost is a possible duplicate upsert for a session in both, which
        // the relay's registry answers idempotently.
        self.subscribe_to_daemon();
        // The first connection emits no `Ready` (its principal is `connect`'s return value), so the
        // announcement is made here and again on every later `Ready`. One code path would have been
        // tidier and is not available: the two differ in *when* they can run, and a first connect
        // that announced from the event loop would race `start` returning.
        self.announce();

        // After `announce`, and after the client is stored: the poll's own guard reads
        // `inner.client` to decide the uplink is finished, so a tick that landed before that line
        // would end the loop for good and the daemon would never notice a new device again.
        self.spawn_grantee_refresh();

        let forwarder = self.clone();
        tokio::spawn(async move { forwarder.serve(events).await });
        Ok(())
    }

    /// Tell the relay this machine's advertised name changed, without re-announcing anything else.
    ///
    /// # Why this is not a second [`Self::announce`]
    ///
    /// A hello re-claims the machine's writer lease. The relay's fence answers a claim it considers
    /// superseded by dropping the hello **and closing the socket** — so a re-announce turns "the
    /// operator renamed this box" into a live uplink disconnecting, which is a spectacular way to
    /// lose a machine over a display string. A hello also re-seeds the session list and the mention
    /// counters, none of which a rename has anything to say about.
    ///
    /// `None` is "the operator cleared the setting", which stops the steering rather than blanking
    /// the name: the relay keeps the last default it was told, so an inheriting workspace still has
    /// something to call this machine.
    ///
    /// Silent when this forwarder has no live client, which is correct and not a lost write: the
    /// value lives in `config.json`, and the next connect carries it on the hello.
    pub fn announce_machine_name(&self, name: Option<String>) {
        self.uplink(&serde_json::json!(UplinkMachineName {
            name,
            r#type: UplinkMachineName::TYPE.to_owned(),
        }));
    }

    /// Stop the uplink. Half-assembled transfers do not outlive it, and neither do data channels.
    ///
    /// Frames still sitting in a per-user outbound queue are lost here, and that is the same
    /// guarantee the socket itself gives: `stop` closes the relay client too, so there is no path
    /// left to deliver them on. `forwarder.ts` does exactly this (`for (const path of
    /// this.dataPaths.values()) path.close()`, then `socket.disconnect()`).
    pub async fn stop(&self) {
        self.inner.relay_up.store(false, Ordering::Release);
        self.inner.loopback_epoch.send_modify(|epoch| *epoch += 1);
        // Before anything is torn down, so a grantee poll in flight sees it on its next tick.
        self.inner.uplink_finished.store(true, Ordering::SeqCst);
        // First, so the daemon stops broadcasting into a forwarder whose client is about to be
        // gone. `send_event` would drop those frames anyway, but a stopped uplink that is still
        // subscribed keeps this object alive inside the manager's handler list.
        drop(
            self.inner
                .events
                .lock()
                .expect("event subscription mutex poisoned")
                .take(),
        );
        let client = self
            .inner
            .client
            .lock()
            .expect("client mutex poisoned")
            .take();
        self.inner
            .reassemblers
            .lock()
            .expect("reassembler mutex poisoned")
            .clear();
        let channels: Vec<OutboundChannel> = {
            let mut channels = self.inner.channels.lock().expect("channels mutex poisoned");
            channels.drain().map(|(_, channel)| channel).collect()
        };
        self.inner
            .signal_buses
            .lock()
            .expect("signal bus mutex poisoned")
            .clear();
        for channel in channels {
            channel.channel().close().await;
        }
        if let Some(client) = client {
            client.close().await;
        }
    }

    /// 4b: route this user's targeted replies over `channel` while it reports itself open.
    ///
    /// The other half of [`ForwarderHost::handle_signal`]: an embedder that owns its own peer
    /// connections tells the uplink about them here, and from this point every reply addressed to
    /// `user_id` — including the bulk path's — prefers the channel and falls back to the relay
    /// socket per frame. An existing entry for the same user is **replaced and closed**, which is
    /// what a fresh offer means (4b spec §4).
    ///
    /// Must be called from within a tokio runtime: it spawns the pump that drains the queue.
    /// A replacement **swaps the channel inside the user's existing queue** rather than starting a
    /// new one. Two queues for one user is two pumps draining concurrently, and a frame queued
    /// before the swap can then arrive after one queued afterwards — the ordering this design
    /// exists to give. Found by review, and fenced by
    /// `tests/channel.rs::a_channel_swap_keeps_a_users_frames_in_one_queue`.
    pub fn attach_channel(&self, user_id: &str, channel: Arc<dyn PeerChannel>) {
        let mut fresh_pump = None;
        let previous = {
            let mut channels = self.inner.channels.lock().expect("channels mutex poisoned");
            match channels.get(user_id) {
                Some(existing) => Some(existing.swap(channel)),
                None => {
                    let floor: Arc<dyn Floor> = Arc::new(RelayFloor {
                        inner: Arc::downgrade(&self.inner),
                    });
                    let (handle, pump) = crate::channel::attach(
                        channel,
                        floor,
                        Arc::clone(&self.inner.log),
                        user_id.to_owned(),
                    );
                    channels.insert(user_id.to_owned(), handle);
                    fresh_pump = Some(pump);
                    None
                }
            }
        };
        // Outside the lock, both of them: `tokio::spawn` while holding a `std::sync::Mutex` that
        // the synchronous send path also takes is how a scheduler hiccup becomes a stall.
        if let Some(pump) = fresh_pump {
            tokio::spawn(pump);
        }
        if let Some(previous) = previous {
            // Closing is async, so it is a task rather than a wait: this is called from the signal
            // path, where blocking would stall the exchange that is replacing it.
            tokio::spawn(async move { previous.close().await });
        }
    }

    /// 4b: stop preferring this user's channel; their replies go back to the relay socket.
    ///
    /// **The user's queue survives**, with a closed stand-in in place of the channel, and that is
    /// deliberate: removing the entry would send every later frame straight to the floor while the
    /// pump was still draining the ones before it, which is the reordering the queue exists to
    /// prevent. The cost is one idle task per user who ever had a channel — bounded by the grantee
    /// set, the same bound this crate already accepts for `identities` and `reassemblers`, and
    /// cleared by [`Self::stop`].
    pub async fn detach_channel(&self, user_id: &str) {
        self.close_channel(user_id).await;
        self.inner
            .signal_buses
            .lock()
            .expect("signal bus mutex poisoned")
            .remove(user_id);
    }

    /// Close this user's channel and leave a closed stand-in — **without** touching their signal
    /// bus.
    ///
    /// Separate from [`Self::detach_channel`] because a re-offer needs exactly this half: dropping
    /// the bus there would discard the exchange being set up. That conflation was a real defect — a
    /// candidate arriving while the old bus was gone and the new one not yet installed had nowhere
    /// to go — which is why these are two functions and not one with a flag.
    async fn close_channel(&self, user_id: &str) {
        let previous = self
            .inner
            .channels
            .lock()
            .expect("channels mutex poisoned")
            .get(user_id)
            .map(|channel| channel.swap(Arc::new(crate::channel::NoChannel)));
        if let Some(previous) = previous {
            previous.close().await;
        }
    }

    /// 4b: dispatch one frame that arrived on `user_id`'s data channel.
    ///
    /// **The sender is the channel-bound user, and any `senderUserId` inside the frame is
    /// ignored.** That binding was made at signaling time against a relay-stamped identity, which
    /// is the only unforgeable one on this seam; trusting the frame's own field instead would let
    /// anyone who reaches the channel speak as anyone else, with none of the relay's stamping in
    /// the way.
    /// A frame for another machine is dropped, by [`Self::dispatch_frame`]'s own check rather than
    /// by one here. `onChannelFrame` in the TypeScript filters on `machineId` itself because
    /// `dispatchFrame` does not; this port's does, so a second copy would be a line no test can
    /// kill — mutation-checked by deleting it and watching
    /// `a_channel_frame_for_another_machine_is_dropped` stay green.
    pub async fn dispatch_channel_frame(&self, user_id: &str, wire: &str) {
        let Ok(frame) = serde_json::from_str::<RelayFrame>(wire) else {
            return;
        };
        self.dispatch_frame(&frame, Some(user_id), false, false)
            .await;
    }

    pub(crate) async fn dispatch_loopback_frame(&self, user: &str, wire: &str) {
        if let Ok(frame) = serde_json::from_str::<RelayFrame>(wire) {
            self.dispatch_frame(&frame, Some(user), false, true).await;
        }
    }

    pub(crate) fn loopback_admitted(&self, user: &str) -> bool {
        self.inner.relay_up.load(Ordering::Acquire)
            && self.client().is_some()
            && self
                .inner
                .grantees
                .lock()
                .expect("grantees mutex poisoned")
                .holds(user)
            && !self.is_revoked(user)
    }

    pub(crate) fn attach_loopback_channel(
        &self,
        user: &str,
        channel: Arc<dyn PeerChannel>,
    ) -> bool {
        if !self.loopback_admitted(user) {
            return false;
        }
        self.attach_channel(user, channel);
        true
    }

    fn offer_loopback<'a>(
        &'a self,
        user: &'a str,
        header: &'a BinaryFrameHeader,
    ) -> crate::host::BoxFuture<'a, ()> {
        Box::pin(async move {
            if !self.loopback_admitted(user) || header.request_id.len() != 36 {
                return;
            }
            let Ok(permit) = Arc::clone(&self.inner.loopback_offers).try_acquire_owned() else {
                return;
            };
            let Ok(listener) = crate::loopback_peer::listen().await else {
                return;
            };
            let Ok(address) = listener.local_addr() else {
                return;
            };
            let secret = cadre_crypto::generate_symmetric_key();
            let Ok(payload) = serde_json::to_vec(&serde_json::json!({
                "port": address.port(), "secret": secret,
            })) else {
                return;
            };
            let reply = to_binary_envelope(
                BinaryFrameHeader {
                    r#type: crate::loopback_peer::RESULT.into(),
                    machine_id: Some(self.inner.machine_id.clone()),
                    ..header.clone()
                },
                &payload,
            );
            let Ok(body) = serde_json::to_string(&reply) else {
                return;
            };
            let Ok(sealed) = secretbox_seal(&body, &self.machine_key()) else {
                return;
            };
            // Admission stays on the relay socket that proved the identity. It must not race onto
            // another device's existing data channel for this same account.
            self.send_on_floor(&RelayFrame {
                r#type: RelayFrame::TYPE.into(),
                ciphertext: sealed.ciphertext,
                nonce: sealed.nonce,
                scope: FrameScope::Machine,
                machine_id: self.inner.machine_id.clone(),
                session_id: None,
                sender_user_id: None,
                target_user_id: Some(user.to_owned()),
            });
            let forwarder = self.clone();
            let user = user.to_owned();
            let epoch = self.inner.loopback_epoch.subscribe();
            tokio::spawn(async move {
                crate::loopback_peer::serve(listener, forwarder, user, secret, permit, epoch).await;
            });
        })
    }

    /// Republish a session's key to the machine's *current* grantees.
    ///
    /// Re-reads the share list first, which is what makes a **withdrawn** share stop receiving
    /// rotated keys: the live `share` push only ever adds, so a republish that trusted the cached
    /// set would keep handing new session keys to a user whose access was revoked.
    ///
    /// When that re-read drops a grantee, the drop rotates every owned session key and publishes
    /// the new ones itself (issue #870), and the key handed in here is then the *previous* one:
    /// publishing it would stamp the old key over the grant that was just written. So a rotation
    /// ends the call, and otherwise the key store's current key is preferred over the argument.
    pub async fn republish_session_key(&self, session_id: &str, key: Option<&str>) {
        // Deferred-grant mode rotates only the machine key (see `rotate_scope_keys`), so this
        // session's grant is still this call's to publish there.
        if self.refresh_grantees().await && !self.inner.defer_session_grants {
            return;
        }
        if !self.owns_session(session_id) {
            return;
        }
        // The key is read and published under the sealing lock, for `announce`'s reason.
        let _sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        let Some(key) = self
            .inner
            .keys
            .get(session_id)
            .or_else(|| key.map(str::to_owned))
        else {
            return;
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
        let mut value = match serde_json::to_value(event) {
            Ok(value) => value,
            Err(_) => return,
        };
        // Before anything reads it, including both `mirror_spawn_answer` calls: whatever the daemon
        // stamped, what leaves *this* uplink names *this* uplink's machine. See
        // [`Self::restamp_summaries`].
        self.restamp_summaries(event, &mut value);
        let session_id = event_session_id(&value);
        // **Only what the gate below would drop, and that is the point.** A spawn that was
        // *refused* names a session id this daemon minted and never started, so `owns_session` says
        // no and the refusal — the one thing that could tell the caller what went wrong — dies
        // here. Everything the gate lets through is mirrored at the *end* of this function instead,
        // where the ordering it needs has already happened. See [`Self::mirror_spawn_answer`].
        if !session_id
            .as_deref()
            .is_some_and(|id| self.owns_session(id))
        {
            self.mirror_spawn_answer(event, &value);
        }
        // A session this uplink does not own belongs to another binding's forwarder. A machine-wide
        // event with no session is forwarded only when it is one of the handful that are a
        // *broadcast* — everything else machine-scoped is a **reply**, and a reply is sent through
        // the caller's own channel. See [`is_machine_broadcast`].
        match &session_id {
            Some(id) if !self.owns_session(id) => return,
            None if !is_machine_broadcast(event) => return,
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
            if presence
                .viewers
                .iter()
                .all(|viewer| viewer.verified.is_none())
            {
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
        if let DaemonEvent::MentionState(state) = event {
            // Up to the relay, so the badge survives this daemon and reaches somebody watching a
            // different machine -- or no machine at all. `pending` is complete for the session, and
            // an **empty** map is exactly how every badge in it is told to clear, so this is sent
            // unconditionally rather than gated on the map having entries.
            self.uplink(&serde_json::json!(UplinkMentionState {
                session_id: state.session_id.clone(),
                r#type: UplinkMentionState::TYPE.to_owned(),
                pending: state.pending.clone(),
                // Not stated today. The relay stores it for a future inbox line, and an absent one
                // reads there as "the daemon did not say" rather than as "nobody sent it".
                from: None,
            }));
            // Falls through deliberately, unlike presence: the relay does not merge these, so the
            // sealed frame below is still what carries the count to a client already in the session.
        }
        if let DaemonEvent::MachinePluginsResult(roster) = event {
            let peer_kinds = self
                .inner
                .peer_contribution_kinds
                .lock()
                .expect("peer contribution kinds mutex poisoned")
                .clone();
            let any_restricted = peer_kinds
                .values()
                .any(|kinds| cadre_protocol::plugin_roster::roster_needs_filtering(roster, kinds));
            if any_restricted {
                let mut recipients: BTreeSet<String> = self
                    .inner
                    .identities
                    .lock()
                    .expect("identities mutex poisoned")
                    .keys()
                    .cloned()
                    .collect();
                recipients.extend(peer_kinds.keys().cloned());
                // Include every authorized machine grantee so an active viewer who has not sent
                // `client.hello` yet still receives the roster broadcast (#1122 review triage).
                recipients.extend(
                    self.inner
                        .grantees
                        .lock()
                        .expect("grantees mutex poisoned")
                        .iter()
                        .map(|(user_id, _)| user_id.to_owned()),
                );
                let refused = self
                    .inner
                    .refused
                    .lock()
                    .expect("refused mutex poisoned")
                    .clone();
                for user in recipients {
                    if self.is_revoked(&user) || refused.contains(&user) {
                        continue;
                    }
                    let per_user_value = match peer_kinds.get(&user) {
                        Some(kinds)
                            if cadre_protocol::plugin_roster::roster_needs_filtering(
                                roster, kinds,
                            ) =>
                        {
                            let mut filtered = roster.clone();
                            cadre_protocol::plugin_roster::filter_roster_for_peer(
                                &mut filtered,
                                kinds,
                            );
                            let filtered_event = DaemonEvent::MachinePluginsResult(filtered);
                            match serde_json::to_value(&filtered_event) {
                                Ok(mut v) => {
                                    self.restamp_summaries(&filtered_event, &mut v);
                                    v
                                }
                                Err(_) => continue,
                            }
                        }
                        _ => value.clone(),
                    };
                    self.send_event(&per_user_value, Some(&user));
                }
                return;
            }
        }
        let mut needs_room = true;
        if let DaemonEvent::SessionEvent(event) = event {
            let mut users = self
                .inner
                .peer_sessions
                .lock()
                .expect("peer sessions mutex poisoned")
                .get(&event.session_id)
                .map(|watchers| {
                    watchers
                        .iter()
                        .filter(|(_, direct)| **direct)
                        .map(|(user, _)| user.clone())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            users.retain(|user| {
                !self.is_revoked(user) && self.channel_for(user).is_some_and(|ch| ch.is_open())
            });
            // A per-user channel can replace another device's peer. Never suppress the room
            // unless the relay confirms exactly one connection per opted-in account. A newer
            // viewer's attach carries a replay, including events sent while its join was in flight.
            needs_room = !self
                .inner
                .relay_audiences
                .lock()
                .expect("relay audience mutex poisoned")
                .get(&event.session_id)
                .is_some_and(|audience| {
                    !users.is_empty()
                        && audience.viewers.len() == users.len()
                        && users
                            .iter()
                            .all(|user| audience.viewers.get(user) == Some(&1))
                });
            for user in users {
                self.send_event(&value, Some(&user));
            }
        }
        // Legacy and disconnected peers still use the room. Session events carry a sequence
        // number, so the same event arriving on both paths is safe to deduplicate at the client.
        if needs_room {
            self.send_event(&value, None);
        }
        // **Last, and the order is load-bearing.** Everything above it is what the client that
        // adopts this session needs to have *already* received, and the uplink socket is a queue
        // the relay drains in order:
        //
        // 1. the `uplink.session.upsert`, or the relay refuses the `session.join` that follows —
        //    it authorizes a join by looking the session up in its registry, and a session created
        //    a millisecond ago is not there until this row is;
        // 2. `send_event`'s `ensure_session_key`, which mints the session key and publishes the
        //    grant. The client seals its `session.attach` and its first `session.input` under that
        //    key and drops them if it has not arrived, which would be issue #181 again one layer
        //    down.
        //
        // Only then is the client told which session it got. (Issue #181.)
        //
        // **Stated as reasoning, because no test discriminates it.** The client's `session.attach`
        // waits on a relay round trip (`join_session`) before its frame leaves, and on loopback
        // that round trip is long enough for the grant to land whichever order these go out in —
        // `live_relay.rs::what_the_spawning_terminal_types_reaches_the_daemon` passes with this
        // call moved back above the gate. The ordering is kept because it is free and because the
        // barrier that masks it is an accident of the attach's implementation, not a guarantee.
        self.mirror_spawn_answer(event, &value);
    }

    // ---------------------------------------------------------------- connection lifecycle

    async fn serve(self, events: RelayEvents) {
        self.clone().serve_events(events).await;
        // The driver has returned, and that is terminal. `RelayEvent::Closed` returns from the loop
        // *without* going through `stop`, so `inner.client` stays `Some` and cannot tell a live
        // uplink from a dead one. The grantee poll needs that distinction: without it, it would run
        // for the life of the daemon against a client whose every `fire` fails — and, worse, would
        // record each newly enrolled device in `Grantees` as published-to while the grants it sealed
        // went nowhere, so the device stays dark even if the uplink is later revived.
        self.inner.uplink_finished.store(true, Ordering::SeqCst);
    }

    async fn serve_events(self, mut events: RelayEvents) {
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
                    self.inner
                        .relay_up
                        .store(self.relay_refresh_error().is_none(), Ordering::Release);
                    self.announce();
                }
                RelayEvent::Frame(frame) => {
                    // Trustworthy only because the relay stamps `senderUserId` over anything the
                    // client set (`internal/relay/server.go`: "senderUserId is relay-verified and
                    // always overwritten").
                    //
                    // **An unstamped frame is not served at all** (#1005). Nobody vouched for its
                    // sender, so the only identity it could carry is the one its client declares,
                    // and every permission check on this path is keyed on identity. Dropping it
                    // here, before it is even opened, refuses reads (`session.attach`,
                    // `pty.attach`, `session.list`) as well as writes, in one place. The owner is
                    // told once, in the log and on `daemon.info`. `caller_for` still answers an
                    // unstamped caller with no identity, and `cadre_daemon`'s `identity_of` still
                    // ignores a command's own `userId` over a relay: the second and third lines,
                    // for any path that reaches the daemon without passing through here.
                    let Some(sender) = frame.sender_user_id.clone() else {
                        self.note_unstamped_frame();
                        continue;
                    };
                    let sender = Some(sender);
                    // **Awaited, so every relay command for this machine is strictly serialised** —
                    // the next frame is not even decoded until this one has been answered. That is
                    // deliberate for ordering (a `session.input` after an `attach` must not overtake
                    // it), but it also silently *bounds concurrency to one* for everything downstream,
                    // and adapters have had latent concurrency defects that only this made
                    // unreachable (issue #223, `pty::MAX_QUEUED_SENDS`). Two consequences worth
                    // knowing before changing the shape of this arm:
                    //
                    // - Spawning instead of awaiting removes the ordering guarantee **and** turns on
                    //   every per-session concurrency path that has never run in production.
                    // - Wrapping this in a timeout or a cancellation token starts *dropping*
                    //   in-flight command futures routinely, which nothing here does today. Anything
                    //   holding state across an await inside `dispatch_frame` has to be RAII-released
                    //   rather than released by a trailing statement, because a cancelled future runs
                    //   none of them.
                    //
                    // "Nothing does" is checked rather than assumed, because there is one thing that
                    // *looks* like it should: `RelayForwarder::stop` does not cancel this task. It
                    // closes the relay client, which ends `events`, which ends this loop **between**
                    // frames — a command already inside `dispatch_frame` runs to completion. The only
                    // thing that drops one mid-await is the runtime going away at process exit, which
                    // nothing downstream has to survive. A deadline or a per-command token would make
                    // cancellation the ordinary path instead of the shutdown path.
                    //
                    // Neither is forbidden; both are a bigger change than they look, so they get a
                    // note rather than an assertion — there is nothing here to assert, which is
                    // exactly the problem this comment exists to fix.
                    self.dispatch_frame(&frame, sender.as_deref(), true, false)
                        .await;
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
                    if self.inner.peer_factory.is_none() {
                        // No factory: the embedder owns the exchange. See
                        // `RelayForwarderOptions::peer_factory` for why both cannot be true.
                        self.inner.host.handle_signal(*signal);
                        continue;
                    }
                    // Spawned rather than awaited, because answering an offer fetches ICE servers
                    // over HTTP and this loop also carries every inbound *frame*. Awaiting a TURN
                    // credential round trip here would stall command dispatch for every user on
                    // the machine. `forwarder.ts` does the same (`void this.onSignal(raw)`), and
                    // the supersede check inside covers the races that buys.
                    let forwarder = self.clone();
                    tokio::spawn(async move { forwarder.on_signal(*signal).await });
                }
                RelayEvent::Event { name, data } => self.on_named_event(&name, data),
                RelayEvent::Terminal { name, data } => {
                    if name == event::FENCED {
                        self.on_fenced(data).await;
                    }
                }
                RelayEvent::Closed(_) => {
                    self.inner.relay_up.store(false, Ordering::Release);
                    self.inner.loopback_epoch.send_modify(|epoch| *epoch += 1);
                    return;
                }
                // `Reconnected` says the (empty) room replay finished; `Disconnected` is reported
                // by the client and retried by it; `Malformed` is a payload the relay sent that did
                // not decode, which is the relay's bug and is logged rather than acted on.
                RelayEvent::Malformed { name } => {
                    self.log(&format!(
                        "[cadred:relay] dropped a malformed `{name}` from the relay"
                    ));
                }
                RelayEvent::Reconnected { .. } => {}
                RelayEvent::Disconnected { .. } => {
                    self.inner.relay_up.store(false, Ordering::Release);
                    self.inner.loopback_epoch.send_modify(|epoch| *epoch += 1);
                    self.inner
                        .peer_sessions
                        .lock()
                        .expect("peer sessions mutex poisoned")
                        .clear();
                    self.inner
                        .relay_audiences
                        .lock()
                        .expect("relay audience mutex poisoned")
                        .clear();
                }
            }
        }
    }

    fn on_named_event(&self, name: &str, data: Option<serde_json::Value>) {
        let Some(data) = data else { return };
        match name {
            "presence" => {
                let audience = data
                    .get("relayAudience")
                    .cloned()
                    .and_then(|raw| serde_json::from_value::<RelayAudience>(raw).ok());
                if let Ok(presence) = serde_json::from_value::<Presence>(data) {
                    let mut audiences = self
                        .inner
                        .relay_audiences
                        .lock()
                        .expect("relay audience mutex poisoned");
                    if let Some(audience) = audience {
                        // Out-of-order presence emitted by concurrent sockets must not replace a
                        // newer snapshot. Control disconnect drops all snapshots and admissions.
                        if audiences
                            .get(&presence.session_id)
                            .is_none_or(|held| held.revision < audience.revision)
                        {
                            if audiences.len() >= 1024
                                && !audiences.contains_key(&presence.session_id)
                            {
                                audiences.clear();
                            }
                            audiences.insert(presence.session_id.clone(), audience);
                        }
                    } else {
                        audiences.remove(&presence.session_id);
                    }
                    drop(audiences);
                    self.inner.host.emit_external_presence(presence);
                }
            }
            "share" => {
                if let Ok(share) = serde_json::from_value::<MachineShareInfo>(data) {
                    if share.machine_id == self.inner.machine_id {
                        if self.names_the_owner(&share) {
                            return;
                        }
                        let (admitted, refused) = self.admit_share(&share);
                        let Some(share) = admitted else {
                            // Private-mode share not authorized by the currently held owner-signed
                            // manifest: trigger a background refresh in case the new manifest raced
                            // this push, without admitting anything until it verifies.
                            let mut empty = share.clone();
                            empty.devices = Some(Vec::new());
                            self.defer_sharee(&empty);
                            return;
                        };
                        /*
                         * A push the pins refused any part of is **not applied**; the share list
                         * is re-read instead (issue #924).
                         *
                         * Two reasons, and the second is why this is not simply "apply what was
                         * admitted". A hostile push then achieves nothing at all. And an honest
                         * push can look exactly like one: the relay's org fan-out (a workspace
                         * membership change) carries no certificates, so under a strict pin its
                         * every device is refused -- applying that would replace the sharee's
                         * genuine devices with nothing until the next poll. `GET /shares` carries
                         * the certificates, so the refresh lands the right answer either way.
                         * Deliberately before `note_live_share_change`, which would otherwise make
                         * the refresh skip this very user as "changed live".
                         */
                        if refused {
                            self.defer_sharee(&share);
                            return;
                        }
                        self.note_live_share_change(&share.user_id);
                        self.admit_sharee(&share);
                    }
                }
            }
            // Issues #941, #981: owner-root-signed share-list manifest pushed live by the relay.
            // In a private workspace, omitting a previously held sharee from a newer version
            // immediately cuts them off and rotates every scope key; newly authorized sharees are
            // picked up via an immediate refresh.
            "share.manifest" => {
                if let Ok(signed) = serde_json::from_value::<SignedShareManifest>(data) {
                    if signed.manifest.machine_id == self.inner.machine_id
                        && self.inner.trust_mode == WorkspaceTrustMode::Private
                        && self.apply_share_manifest(signed)
                    {
                        self.enforce_manifest_revocations();
                        let forwarder = self.clone();
                        tokio::spawn(async move {
                            forwarder.refresh_grantees().await;
                        });
                    }
                }
            }
            // Issue #103, and the residual gap S1 recorded as "relay-side change needed": the relay
            // now *has* a revocation event (`internal/relay/orgbus.go`, `machines.go`'s
            // `announceDerivedRole`), and until this arm existed nothing on this side consumed it —
            // so a share withdrawn while the uplink stayed up was enforced by nobody until the next
            // reconnect, which for a long-lived connection is never. A distinct event rather than a
            // flag on `share` precisely so a daemon that predates it drops the message instead of
            // applying a revocation as a grant; see `MachineShareRevoked` in the protocol package.
            "share.revoked" => {
                if let Ok(revoked) = serde_json::from_value::<MachineShareRevoked>(data) {
                    if revoked.machine_id == self.inner.machine_id {
                        self.note_live_share_change(&revoked.user_id);
                        self.revoke_sharee(&revoked.user_id);
                    }
                }
            }
            // The relay handing back what it holds, on hello. **A correctness requirement, not a
            // convenience.** This daemon's mention counters are rebuilt from an in-memory replay
            // ring, so a restart leaves them empty -- and because the uplink write is a *replace*
            // over a map that is meant to be complete, the first mention after a restart would
            // otherwise wipe every other badge the relay had durably stored.
            //
            // Scoped to this machine, like every other arm here: a seed naming somebody else's
            // machine is not ours to apply.
            "mention.state" => {
                if let Ok(state) = serde_json::from_value::<RegistryMentionState>(data) {
                    if state.machine_id == self.inner.machine_id {
                        self.inner
                            .host
                            .seed_mentions(&state.session_id, state.pending);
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
                let Ok(left) = serde_json::from_value::<RelayViewerLeft>(data) else {
                    return;
                };
                if left.machine_id != self.inner.machine_id || !self.owns_session(&left.session_id)
                {
                    return;
                }
                self.retire_peer_session(&left.session_id, &left.user_id);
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

    fn retire_peer_session(&self, session: &str, user: &str) {
        let mut sessions = self
            .inner
            .peer_sessions
            .lock()
            .expect("peer sessions mutex poisoned");
        if let Some(watchers) = sessions.get_mut(session) {
            watchers.remove(user);
            if watchers.is_empty() {
                sessions.remove(session);
            }
        }
    }

    // ---------------------------------------------------------------- 4b: the data path

    /// One inbound `relay.signal`, already filtered to this machine and to a relay-stamped sender.
    ///
    /// Port of `forwarder.ts`'s `onSignal`. An `answer` or an `ice` is routed to the bus of the
    /// exchange it belongs to; an **offer** starts a new one, replacing whatever that user had.
    async fn on_signal(&self, signal: SignalMessage) {
        let Some(sender) = signal.sender_user_id.clone() else {
            return;
        };
        let Some(factory) = self.inner.peer_factory.clone() else {
            return;
        };
        // Issue #870: a user this uplink has revoked gets no new channel. The relay stops
        // forwarding their signals once their room is re-checked; this holds for the one that was
        // already in flight. Checked again at the attach below, which is after an await.
        if self.is_revoked(&sender) {
            return;
        }

        if !matches!(
            signal.body,
            cadre_protocol::generated::SignalBody::SignalOffer(_)
        ) {
            let bus = self
                .inner
                .signal_buses
                .lock()
                .expect("signal bus mutex poisoned")
                .get(&sender)
                .map(Arc::clone);
            if let Some(bus) = bus {
                bus.push(signal);
            }
            // No bus means no exchange in progress for this user: an `ice` for a path that was
            // replaced, or trailing candidates for one that was torn down. Dropped, as the
            // TypeScript's `this.signalBuses.get(sender)?.push(msg)` drops it.
            return;
        }

        // A fresh peer per attempt (4b §4). Whatever that user's old channel was half way through
        // is unfinishable — a new channel renumbers chunk groups from zero — so the reassembler
        // goes with it, exactly as `this.reassemblers.delete(sender)` does.
        self.inner
            .reassemblers
            .lock()
            .expect("reassembler mutex poisoned")
            .remove(&sender);
        // ...and the old *channel* stops carrying frames now, not when the replacement is ready. A
        // re-offer means the client has already torn its side down, so every frame handed to that
        // path for the length of the ICE fetch below would be handed to nothing. Closing here also
        // means the old path is gone before the new one exists rather than the two overlapping,
        // which matters when a client re-offers with the same `peerId` and the far end cannot tell
        // the generations apart. The user's queue and its ordering survive: only the channel inside
        // it is replaced, by a closed stand-in.
        self.close_channel(&sender).await;

        // **The new bus is installed before anything is torn down, and there is no `.await`
        // between installing it and buffering the offer.** The first version tore the old exchange
        // down first (`detach_channel(..).await`), which left a window with *no* bus for this user
        // — and because each signal is handled in its own task, a candidate for the offer being
        // answered could land in that window and be dropped as "no exchange in progress". Found by
        // review. Replacing the map entry here also drops the old bus, which is the teardown that
        // window was for; the old *channel* is closed by `attach_channel`'s swap below.
        let bus = Arc::new(RelaySignaling::new(Arc::downgrade(&self.inner)));
        self.inner
            .signal_buses
            .lock()
            .expect("signal bus mutex poisoned")
            .insert(sender.clone(), Arc::clone(&bus));
        let peer_id = signal.peer_id.clone();
        let relay_only = signal.relay_only.unwrap_or(false) || self.inner.relay_only;
        // The offer itself is buffered here and delivered the moment the path subscribes, which is
        // what makes the ICE fetch below safe to await: a candidate that arrives during it queues
        // behind the offer rather than being applied to a peer that does not exist yet.
        bus.push(signal);

        let ice_servers = self.inner.rest.ice_servers().await;
        let path = WebRtcDataPath::new(WebRtcDataPathOptions {
            role: PeerRole::Answerer,
            machine_id: self.inner.machine_id.clone(),
            peer_id,
            ice_servers,
            relay_only,
            peer_factory: factory,
            signaling: Arc::clone(&bus) as Arc<dyn SignalingChannel>,
            // The relay-verified offerer. Stamped onto every outbound signal as `targetUserId`,
            // and bound to every frame that arrives on the resulting channel.
            user_id: Some(sender.clone()),
        });

        // Subscribed **before** `start()`, and that ordering is load-bearing: `start` spawns the
        // driver that delivers the buffered offer, so a subscription made afterwards could miss the
        // `open` that follows it and leave the mirror permanently low.
        let open = Arc::new(AtomicBool::new(false));
        let states = path.subscribe_states();
        let frames = path.subscribe_frames();
        tokio::spawn(crate::channel::mirror_openness(states, Arc::clone(&open)));
        tokio::spawn(self.clone().serve_channel_frames(sender.clone(), frames));
        self.log_channel_states(&sender, &path);

        // **Superseded-while-fetching, checked *with* the attach rather than before it.** A second
        // offer from this user during the ICE fetch replaces the bus, and finishing this exchange
        // then would leave two paths answering one user. Checking and attaching under one lock is
        // what makes that decision atomic: an earlier version checked first and attached
        // afterwards, so a second offer that completed in between had its channel overwritten by
        // the older exchange's. Found by review.
        //
        // Lock order is **`signal_buses` → `channels`** (`attach_channel` takes the latter). No
        // path takes them the other way round: `stop` and `detach_channel` take them one after the
        // other, never nested.
        {
            let buses = self
                .inner
                .signal_buses
                .lock()
                .expect("signal bus mutex poisoned");
            match buses.get(&sender) {
                Some(current) if Arc::ptr_eq(current, &bus) && !self.is_revoked(&sender) => {}
                // Superseded. The tasks spawned just above end with the path, which is dropped
                // here along with the last reference to it.
                _ => return,
            }
            self.attach_channel(
                &sender,
                Arc::new(WebRtcChannel::new(
                    Arc::clone(&path),
                    open,
                    self.inner.channel_limit,
                )) as Arc<dyn PeerChannel>,
            );
        }

        if let Err(err) = path.start().await {
            self.log(&format!(
                "[cadred:webrtc] could not start a data path for {sender}: {err} - replies stay on \
                 the relay socket"
            ));
            // Unwind rather than log and walk away: leaving a path that never started in
            // `channels` would leave the mirror low forever (no state stream to raise it) while
            // every frame for this user paid a queue hop to reach the floor, and would leave the
            // bus taking signals for an exchange nobody is answering. Unreachable for an answerer
            // today — `WebRtcDataPath::start` only creates a peer for the *offerer* — but that is
            // a fact about the other crate, not a guarantee this one may rest on.
            self.detach_channel(&sender).await;
        }
    }

    /// Inbound frames from one user's channel, dispatched in arrival order.
    ///
    /// Sequential rather than a task per frame, for the reason the relay path is sequential: a
    /// `session.input` that overtook the `turn.acquire` authorising it would be a role check
    /// answered against the wrong state.
    async fn serve_channel_frames(
        self,
        sender: String,
        mut frames: tokio::sync::broadcast::Receiver<String>,
    ) {
        loop {
            match frames.recv().await {
                Ok(wire) => self.dispatch_channel_frame(&sender, &wire).await,
                // The path's frame fan-out drops the **oldest** for a lagging receiver, so these
                // are commands this daemon will never see. Logged rather than swallowed: the
                // client's retry is the only recovery, and an operator looking at a hung request
                // needs to know the frame reached the machine and was discarded inside it.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(missed)) => {
                    self.log(&format!(
                        "[cadred:webrtc] dropped {missed} inbound data-channel frames from \
                         {sender}: this daemon could not consume them fast enough"
                    ))
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
            }
        }
    }

    /// 4c telemetry, matching `forwarder.ts`'s `path.onStateChange` logging.
    fn log_channel_states(&self, sender: &str, path: &Arc<WebRtcDataPath>) {
        let mut states = path.subscribe_states();
        let log = Arc::clone(&self.inner.log);
        // **`Weak`, and it has to be.** This task waits on a broadcast receiver whose *sender* is a
        // field of the path; holding an `Arc` here would keep the path alive so that the stream
        // never closes, so the task never ends, so the path is never dropped — a peer connection
        // and a task leaked per exchange, for a log line.
        let path = Arc::downgrade(path);
        let sender = sender.to_owned();
        tokio::spawn(async move {
            while let Ok(state) = states.recv().await {
                match state.as_str() {
                    "open" => {
                        let Some(path) = path.upgrade() else { return };
                        let active = path.active_path().await;
                        let pair = path.selected_candidate_pair().await;
                        log(&format!(
                            "[cadred:webrtc] data path open user={sender} path={active:?}{}",
                            pair.map_or_else(String::new, |pair| format!(
                                " pairLocal={} pairRemote={}",
                                pair.local, pair.remote
                            ))
                        ));
                    }
                    "closed" => log(&format!(
                        "[cadred:webrtc] data path closed user={sender}, replies fall back to the \
                         relay socket"
                    )),
                    _ => {}
                }
            }
        });
    }

    /// Take the daemon's broadcast subscription, replacing any this forwarder already held.
    ///
    /// **`Weak`, and it has to be.** The forwarder owns the host, the host owns the manager, and the
    /// manager would own this handler — so an `Arc` here is a cycle that only `stop()` can break,
    /// and a daemon torn down without one would leak every uplink it ever started. `caller_for`
    /// holds a `Weak` for the same reason.
    ///
    /// A `start` after a `start` replaces rather than adds: two live subscriptions would seal and
    /// send every event twice. The old one is released **before** the new one is taken, and the
    /// order is the whole of the guarantee — subscribing first leaves a window in which both
    /// handlers are registered, and an event landing in it is sent to every client twice. The
    /// opposite window drops an event during a restart the caller asked for, which is the cheaper
    /// of the two failures. (Raised by an independent review.)
    fn subscribe_to_daemon(&self) {
        drop(
            self.inner
                .events
                .lock()
                .expect("event subscription mutex poisoned")
                .take(),
        );
        let inner = Arc::downgrade(&self.inner);
        let subscription =
            self.inner
                .host
                .subscribe_events(Arc::new(move |event: &DaemonEvent| {
                    let Some(inner) = inner.upgrade() else { return };
                    RelayForwarder { inner }.on_daemon_event(event);
                }));
        *self
            .inner
            .events
            .lock()
            .expect("event subscription mutex poisoned") = Some(subscription);
    }

    /// Everything a connect publishes, in the order it must be published in. See the module docs.
    fn announce(&self) {
        // Read and published under the sealing lock, so a rotation cannot install a fresh key
        // between this read and the publish and then have its grant overwritten by the stale one
        // (the relay upserts on one primary key). Released before `to_registry_session` below,
        // which takes the same lock to mint.
        let sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        self.publish_grant(&GrantScope::Machine, &self.machine_key());

        let summaries = self.inner.host.list_sessions();
        {
            let mut owned = self
                .inner
                .owned_sessions
                .lock()
                .expect("owned mutex poisoned");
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
        drop(sealing);

        let sessions: Vec<RegistrySession> = summaries
            .iter()
            .map(|summary| self.to_registry_session(summary))
            .collect();
        // One probe pass, so the vendor list and the mode list in this hello describe the same
        // moment.
        let advertised = self.inner.host.advertisement();
        let lease = self
            .inner
            .lease
            .lock()
            .expect("lease mutex poisoned")
            .clone();
        self.uplink(&serde_json::json!(UplinkHello {
            // Omitted entirely when empty, and that is the compatibility contract rather than
            // tidiness: `adapters` absent means "this daemon does not advertise modes", so sending
            // `[]` would tell the relay and every client that the machine can execute no mode at
            // all.
            adapters: if advertised.adapters.is_empty() {
                None
            } else {
                Some(advertised.adapters)
            },
            capabilities: advertised.capabilities,
            // Omitted when empty for exactly `adapters`' reason, and the case is more common here:
            // a machine's vendor model lists are harvested from sessions rather than probed, so a
            // daemon that has just started genuinely has nothing to say. `[]` would tell the relay
            // and every client "this machine can run no model at all", which would empty the picker
            // on every freshly restarted machine.
            models: if advertised.models.is_empty() {
                None
            } else {
                Some(advertised.models)
            },
            fence_epoch: lease.as_ref().map(|lease| lease.fence_epoch),
            // Stated, never inferred: a client on the far side of the relay cannot read this
            // machine's platform, and guessing from its own is issue #33.
            path_style: Some(cadre_protocol::host_path_style()),
            sessions,
            r#type: UplinkHello::TYPE.to_owned(),
            writer_id: lease.as_ref().map(|lease| lease.writer_id.clone()),
            // Sent only when the operator configured one. `None` here means "not steering", and the
            // relay answers it by leaving this machine's stored name alone -- see
            // `ForwarderHost::default_machine_name` for why that asymmetry is the whole
            // compatibility story.
            //
            // Carried on the hello rather than as a frame after it so that a name changed while
            // this daemon was disconnected reaches the relay *before* it announces the machine
            // online, and every client sees one event rather than the old name and then the new.
            default_name: self.inner.host.default_machine_name(),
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
    /// Replacing here closes the window at every reconnect. The window *within* one connection was
    /// recorded as the relay's to close — and it has closed it: `share.revoked` is emitted into the
    /// machine's uplink room (`internal/relay/orgbus.go`, and `machines.go`'s `announceDerivedRole`,
    /// which re-derives so the frame fires only when the user holds nothing here any more). It is
    /// consumed by `revoke_sharee` below, so a revocation no longer waits for a reconnect that a
    /// long-lived uplink never performs.
    ///
    /// **The owner is re-read too, and that is what makes the #180 fix reach a *running* daemon.**
    /// `GET /machines/{id}/owner` is a pull — the relay has no event for "the owner enrolled a
    /// device" — so a set read once at `start` goes stale in both directions: a machine the owner
    /// signed into afterwards is never sealed to, and a device they revoked keeps being sealed to.
    /// Since one human signing in on a second machine is precisely the case #180 is about, waiting
    /// for the daemon to reconnect would leave the ordinary path broken until a restart. A failed
    /// re-read leaves the cached set in place rather than dropping the owner: unlike `start`, where
    /// not knowing the owner means publishing a snapshot nobody can read, here the previous answer
    /// is still the best information available.
    ///
    /// **Subtractive as well as additive** (issue #103, and the half of S1 the TypeScript closed
    /// before it was deleted). `share.revoked` covers a revocation while connected; it cannot cover
    /// one that fired during a disconnect, nor a relay too old to send it. This list —
    /// `GET /machines/{id}/shares`, which the relay derives from workspace membership *and* explicit
    /// shares — is the authority on both, so anyone absent from it holds nothing here. Their key
    /// entitlement *and* their role go, because dropping a grantee and leaving their role behind is
    /// exactly the half-fix issue #103 was filed about. [`crate::rest::RelayRest::shares`] answers
    /// `None` rather than an empty list when the request fails, so a relay that is down or too old
    /// revokes nobody.
    /// The relay grantee this machine should seal to, from the relay's own offer (issue #980).
    ///
    /// `Some` only when the relay offered one **for the workspace this binding was enrolled into**.
    /// A relay that names another workspace, or offers itself to a binding with no workspace, is
    /// ignored with a line: the relay is trusted only where its workspace is, and the binding's
    /// record of that workspace was written by the operator at enrolment, not by the relay later.
    fn relay_grantee_of(&self, owner: &MachineOwnerResponse) -> Option<GranteeDevice> {
        // Issue #981 downgrade protection: a binding pinned to a `private` workspace NEVER seals
        // live or archive keys to the relay, whatever the relay later offers.
        if self.inner.trust_mode == WorkspaceTrustMode::Private {
            if owner.relay_grantee.is_some() {
                let alert =
                    "Refused relay grant key offer for private workspace (downgrade rejected)"
                        .to_owned();
                self.log(
                    "[cadred:relay] refused the relay's offer to hold this machine's keys: \
                     binding is pinned to a private workspace (downgrade rejected)",
                );
                self.record_alerts("@relay", vec![alert]);
            } else {
                self.record_alerts("@relay", Vec::new());
            }
            return None;
        }
        let offer = owner.relay_grantee.as_ref()?;
        if offer.user_id != crate::grants::RELAY_GRANTEE_USER_ID {
            self.log(&format!(
                "[cadred:relay] ignored a relay grantee named {}: the relay's reserved id is {}",
                describe_payload_id(&offer.user_id),
                crate::grants::RELAY_GRANTEE_USER_ID,
            ));
            return None;
        }
        if self.inner.workspace_id.as_deref() != Some(offer.workspace_id.as_str()) {
            self.log(&format!(
                "[cadred:relay] ignored the relay's offer to hold this machine's keys: it names \
                 workspace {}, and this machine was enrolled into {}",
                describe_payload_id(&offer.workspace_id),
                self.inner
                    .workspace_id
                    .as_deref()
                    .map_or_else(|| "no workspace".to_owned(), describe_payload_id),
            ));
            return None;
        }
        Some(GranteeDevice {
            device_id: Some(offer.device_id.clone()),
            public_key: offer.public_key.clone(),
        })
    }

    /// Record the relay grantee from a fresh owner answer, and act on a change (issue #980).
    ///
    /// A new or re-keyed relay grantee is sealed every current key. A relay grantee that disappears
    /// — the workspace stopped being trusted, the relay's key was withdrawn, or the binding moved —
    /// held every key published so far, so they rotate exactly as for a revoked sharee.
    fn apply_relay_grantee(&self, owner: &MachineOwnerResponse) {
        let wanted = self.relay_grantee_of(owner);
        self.apply_relay_wanted(wanted);
    }

    /// Record the relay grantee this machine should seal to, and act on the change.
    fn apply_relay_wanted(&self, wanted: Option<GranteeDevice>) {
        let change = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .set_relay(wanted);
        match change {
            crate::grants::RelayChange::Unchanged => {}
            crate::grants::RelayChange::Sealed(device) => {
                self.publish_all_to(crate::grants::RELAY_GRANTEE_USER_ID, &[device]);
                // Archive keys are the archiver's, not this crate's: ask for a relay wrap of each
                // active archive's current epoch (design note 2026-10-26, addendum E).
                self.inner.host.refresh_archive_relay_wraps(false);
            }
            crate::grants::RelayChange::Removed => {
                self.log(
                    "[cadred:relay] the relay no longer holds this machine's keys; rotating them",
                );
                self.rotate_scope_keys();
                self.inner.host.refresh_archive_relay_wraps(true);
            }
            crate::grants::RelayChange::Replaced => {
                self.log(
                    "[cadred:relay] the relay's grant key changed; rotating this machine's keys so \
                     the retired key opens nothing sealed from now on",
                );
                self.rotate_scope_keys();
                self.inner.host.refresh_archive_relay_wraps(true);
            }
        }
    }

    fn holds_relay_grantee(&self) -> bool {
        self.inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .relay()
            .is_some()
    }

    /// Drop the owner device keys this machine will not seal to, and log why.
    ///
    /// The judgement lives in [`crate::device_cert::admit_owner_devices`], which is a pure function
    /// so it can be tested without standing up a relay; this only decides where the lines go and
    /// hands the filtered answer back for the caller to use in place of the relay's.
    fn admit_owner_devices(&self, owner: &MachineOwnerResponse) -> MachineOwnerResponse {
        // The enrolment pin wins whenever there is one: it was recorded by an operator standing at
        // the machine, and a first-use pin is the relay's word from some later moment.
        let (pin, first_use) = match self.inner.pinned_owner_root.as_deref() {
            Some(root) => (
                Some(PinnedRoot {
                    root: root.to_owned(),
                    strict: true,
                }),
                false,
            ),
            // Under one per-binding key, never the relay-reported owner id: keyed by user id, a relay
            // that reported a *different* owner -- an account it controls, with a root of its own --
            // would find no pin for that id and be trusted on first use all over again. An enrolment
            // pin is per binding for the same reason. A genuine ownership transfer is therefore
            // refused until the pin is cleared, exactly as it is against an enrolment pin.
            None => (
                self.pin_root(OWNER_PIN_KEY, owner.upk.as_deref(), "owner"),
                true,
            ),
        };
        let admission = crate::device_cert::admit_owner_devices_pinned(
            pin.as_ref(),
            &self.inner.machine_id,
            owner,
        );
        self.pin_owner_by_id(owner, pin.as_ref(), admission.certified_against_pin);
        if first_use {
            self.harden_pin(OWNER_PIN_KEY, pin.as_ref(), admission.certified_against_pin);
        }
        self.record_alerts(&owner.user_id, admission.alerts);
        let lines = admission.lines;
        /*
         * **Only on a change**, and this is the difference between a warning and noise.
         *
         * The grantee directory is re-read on a timer for the life of the process, and the expected
         * state after this ships is a fleet of uncertified devices -- so logging unconditionally
         * would repeat the same lines every minute, forever, for a condition that is currently
         * normal. Raised in review, against a comment in this very file arguing that a chatty audit
         * is one whose real signal gets filtered out.
         *
         * Comparing the whole set rather than counting: a device going from uncertified to
         * *wrongly* certified is the transition most worth hearing about, and it does not change
         * how many lines there are.
         */
        let mut last = self
            .inner
            .last_owner_audit
            .lock()
            .expect("owner audit mutex poisoned");
        if *last != lines {
            for line in &lines {
                self.log(line);
            }
            *last = lines;
        }
        admission.owner
    }

    /// The owner's pinned account root public key, preferring the enrolment pin over first-use.
    fn pinned_owner_root(&self) -> Option<String> {
        self.inner
            .pinned_owner_root
            .clone()
            .or_else(|| self.inner.root_pins.get(OWNER_PIN_KEY).map(|pin| pin.root))
    }

    /// Verify and install an owner-signed share-list manifest for a `private` workspace
    /// (issues #941, #981). Returns `true` when accepted (or identical to the already-held one).
    fn apply_share_manifest(&self, signed: SignedShareManifest) -> bool {
        let Some(owner_upk) = self.pinned_owner_root() else {
            let reason =
                "cannot verify share manifest without a pinned owner account root".to_owned();
            self.record_manifest_error(&reason);
            return false;
        };
        let owner_user_id = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .owner_user_id()
            .map(str::to_owned);
        let persisted = self.inner.manifest_versions.get();
        let mut guard = self
            .inner
            .verified_manifest
            .lock()
            .expect("verified manifest mutex poisoned");
        match verify_share_manifest(
            &signed,
            &self.inner.machine_id,
            owner_user_id.as_deref(),
            &owner_upk,
            persisted.as_ref(),
            guard.as_ref(),
        ) {
            Ok(verified) => {
                let mark = AcceptedManifestMark::from_verified(&verified);
                *guard = Some(verified);
                drop(guard);
                self.inner.manifest_versions.record(mark);
                *self
                    .inner
                    .last_manifest_error
                    .lock()
                    .expect("manifest error mutex poisoned") = None;
                self.record_alerts("@manifest", Vec::new());
                true
            }
            Err(err) => {
                drop(guard);
                let reason = format!("rejected share manifest: {err}");
                self.record_manifest_error(&reason);
                false
            }
        }
    }

    fn record_manifest_error(&self, reason: &str) {
        let mut last = self
            .inner
            .last_manifest_error
            .lock()
            .expect("manifest error mutex poisoned");
        if last.as_deref() != Some(reason) {
            self.log(&format!("[cadred:relay] {reason}"));
            *last = Some(reason.to_owned());
        }
        self.record_alerts("@manifest", vec![reason.to_owned()]);
    }

    /// Immediately cut off any currently held sharee not authorized by the active verified manifest
    /// in a `private` workspace (issues #941, #981).
    fn enforce_manifest_revocations(&self) {
        let now = registry_updated_at(UtcDateTime::now());
        let allowed = {
            let guard = self
                .inner
                .verified_manifest
                .lock()
                .expect("verified manifest mutex poisoned");
            guard
                .as_ref()
                .map(|m| m.active_user_ids(&now))
                .unwrap_or_default()
        };
        let current_sharees = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .sharee_user_ids();
        let dropped: Vec<String> = current_sharees
            .into_iter()
            .filter(|uid| !allowed.contains(uid))
            .collect();
        for user_id in &dropped {
            self.note_live_share_change(user_id);
            self.revoke_sharee(user_id);
        }
    }

    /// Drop the sharee device keys this machine will not seal to, and log why (issues #924, #941, #981).
    ///
    /// Returns `(None, true)` in a `private` workspace when the sharee is not authorized by the
    /// owner-root-signed share manifest (so they receive neither keys nor a role). In a `private`
    /// workspace, an authorized sharee's devices are verified strictly against the **owner-signed**
    /// `entry.upk` and their role is capped to `entry.role`.
    fn admit_share(&self, share: &MachineShareInfo) -> (Option<MachineShareInfo>, bool) {
        if self.inner.trust_mode == WorkspaceTrustMode::Private {
            let now = registry_updated_at(UtcDateTime::now());
            let signed_entry = {
                let guard = self
                    .inner
                    .verified_manifest
                    .lock()
                    .expect("verified manifest mutex poisoned");
                guard
                    .as_ref()
                    .and_then(|m| m.active_entry(&share.user_id, &now))
                    .cloned()
            };
            let Some(entry) = signed_entry else {
                let line = format!(
                    "[cadred:relay] refused share for {} on private machine {}: not in owner-signed share manifest",
                    describe_payload_id(&share.user_id),
                    describe_payload_id(&self.inner.machine_id),
                );
                self.record_alerts(
                    &share.user_id,
                    vec![format!(
                        "Refused unverified share for {}: not in owner-signed share manifest",
                        describe_payload_id(&share.user_id)
                    )],
                );
                let mut audits = self
                    .inner
                    .last_share_audits
                    .lock()
                    .expect("share audit mutex poisoned");
                let last = audits.entry(share.user_id.clone()).or_default();
                let lines = vec![line];
                if *last != lines {
                    for l in &lines {
                        self.log(l);
                    }
                    *last = lines;
                }
                return (None, true);
            };
            let strict_pin = crate::device_cert::PinnedRoot {
                root: entry.upk.clone(),
                strict: true,
            };
            let mut admission = crate::device_cert::admit_share_devices(
                Some(&strict_pin),
                &self.inner.machine_id,
                share,
            );
            admission.share.role = cap_share_role(admission.share.role, entry.role);
            let refused = !admission.alerts.is_empty();
            self.record_alerts(&share.user_id, admission.alerts);
            let mut audits = self
                .inner
                .last_share_audits
                .lock()
                .expect("share audit mutex poisoned");
            let last = audits.entry(share.user_id.clone()).or_default();
            if *last != admission.lines {
                for line in &admission.lines {
                    self.log(line);
                }
                last.clone_from(&admission.lines);
            }
            return (Some(admission.share), refused);
        }

        let pin = self.pin_root(&share.user_id, share.upk.as_deref(), "sharee");
        let admission =
            crate::device_cert::admit_share_devices(pin.as_ref(), &self.inner.machine_id, share);
        self.harden_pin(
            &share.user_id,
            pin.as_ref(),
            admission.certified_against_pin,
        );
        let refused = !admission.alerts.is_empty();
        self.record_alerts(&share.user_id, admission.alerts);
        let mut audits = self
            .inner
            .last_share_audits
            .lock()
            .expect("share audit mutex poisoned");
        let last = audits.entry(share.user_id.clone()).or_default();
        if *last != admission.lines {
            for line in &admission.lines {
                self.log(line);
            }
            last.clone_from(&admission.lines);
        }
        (Some(admission.share), refused)
    }

    /// Handle a live push the pins refused part of: prune what it no longer admits, then re-read the
    /// share list and seal to the sharee from that (issue #924). See the `share` arm for why the
    /// push itself is not applied.
    fn defer_sharee(&self, admitted: &MachineShareInfo) {
        // Pruned now rather than left for the refresh: a device held from before the pin turned
        // strict must not keep receiving new keys if the refresh fails. Nothing is *added* here.
        self.inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .retain_devices(&admitted.user_id, &share_devices(admitted));
        let spawn = {
            let mut deferred = self
                .inner
                .deferred_sharees
                .lock()
                .expect("deferred sharees mutex poisoned");
            deferred.0.insert(admitted.user_id.clone());
            !std::mem::replace(&mut deferred.1, true)
        };
        if !spawn {
            return;
        }
        // One worker, flagged as running until it finds nothing left to do: a push arriving while
        // it refreshes only adds to the set, and the next round picks it up. The flag is cleared
        // under the same lock that finds the set empty, so no push can be left with neither a
        // worker nor a queued round. Raised in review: clearing it at the *start* of each task let
        // a stream of pushes queue a task apiece.
        let forwarder = self.clone();
        tokio::spawn(async move {
            loop {
                let users = {
                    let mut deferred = forwarder
                        .inner
                        .deferred_sharees
                        .lock()
                        .expect("deferred sharees mutex poisoned");
                    if deferred.0.is_empty()
                        || forwarder.inner.uplink_finished.load(Ordering::SeqCst)
                    {
                        deferred.0.clear();
                        deferred.1 = false;
                        return;
                    }
                    std::mem::take(&mut deferred.0)
                };
                forwarder.refresh_grantees().await;
                // What `admit_sharee` would have done for a sharee first seen in a push:
                // `replace_shares` deliberately does not publish to a first sighting, so without
                // this a new sharee whose first push was deferred would hold nothing until the next
                // rotation. A repeat for one already sealed to costs duplicate rows the relay
                // upserts.
                for user_id in users {
                    forwarder.publish_all_to_held(&user_id);
                }
            }
        });
    }

    /// [`Self::publish_all_to`] with the devices read **under the sealing lock**, so a revocation
    /// and re-grant between choosing and sealing cannot leave a stale device set to seal to.
    fn publish_all_to_held(&self, grantee_user_id: &str) {
        let sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        let devices = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .devices_of_user(grantee_user_id);
        if let Some(devices) = devices {
            self.publish_all_sealing(&sealing, grantee_user_id, &devices);
        }
    }

    /// A share naming this machine's **owner** is refused outright (issue #924).
    ///
    /// The relay never shares a machine with its own owner, so one that does is either broken or
    /// hostile -- and applied, it would replace the owner's grantee entry with devices checked
    /// against a *sharee* pin rather than the owner's, which is a way around the owner's pin.
    fn names_the_owner(&self, share: &MachineShareInfo) -> bool {
        let owner = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .owner_user_id()
            .map(str::to_owned);
        if owner.as_deref() != Some(share.user_id.as_str()) {
            return false;
        }
        self.log(&format!(
            "relay: ignoring a share that names this machine's owner (machine={} user={}); an owner \
             is never a sharee, and their keys are checked against the owner's pin alone",
            self.inner.machine_id,
            describe_payload_id(&share.user_id),
        ));
        true
    }

    /// The root pinned for this account, pinning `reported` first if nothing is pinned yet.
    ///
    /// `None` only for an account that has never been reported with a root: nothing to pin, and
    /// nothing to verify against.
    fn pin_root(&self, user_id: &str, reported: Option<&str>, noun: &str) -> Option<PinnedRoot> {
        let reported = reported.filter(|root| !root.is_empty());
        let existing = self.inner.root_pins.get(user_id);
        match (existing, reported) {
            (Some(pin), _) => Some(pin),
            (None, None) => None,
            (None, Some(root)) => {
                let pin = self.inner.root_pins.trust(user_id, root);
                self.log(&format!(
                    "relay: pinned the {noun}'s account root on first use (machine={} user={}); \
                     device keys for that account are checked against it from now on",
                    self.inner.machine_id,
                    describe_payload_id(user_id),
                ));
                Some(pin)
            }
        }
    }

    /// Pin the owner's root under their **user id** too, once a certificate proves the two belong
    /// together.
    ///
    /// Without this, a relay could report a different owner for a while -- which moves who
    /// `names_the_owner` protects -- and then send a share naming the real owner, whose id would
    /// have no pin and be trusted on first use with a root the relay chose. Pinned by id, that
    /// share is checked against the real owner's root and refused.
    ///
    /// **Only on a verified certificate**, never on a reported root that merely matches: the root
    /// is public, so a relay could report any id beside it and permanently tie that id to the
    /// wrong root. A certificate that verified against the pin names this very user id -- the
    /// verifier checks `cert.userId` -- so it is the one thing here that authenticates the pairing.
    /// Raised in review, twice.
    fn pin_owner_by_id(
        &self,
        owner: &MachineOwnerResponse,
        pin: Option<&PinnedRoot>,
        certified: bool,
    ) {
        let Some(pin) = pin.filter(|_| certified) else {
            return;
        };
        let held = self.inner.root_pins.trust(&owner.user_id, &pin.root);
        if held.root == pin.root {
            self.inner.root_pins.make_strict(&owner.user_id, &pin.root);
        }
    }

    /// Make a first-use pin strict once a device has verified against it. See [`PinnedRoot`].
    fn harden_pin(&self, user_id: &str, pin: Option<&PinnedRoot>, certified_against_pin: bool) {
        if let Some(pin) = pin.filter(|pin| !pin.strict && certified_against_pin) {
            self.inner.root_pins.make_strict(user_id, &pin.root);
        }
    }

    fn record_alerts(&self, user_id: &str, alerts: Vec<String>) {
        let mut all = self
            .inner
            .trust_alerts
            .lock()
            .expect("trust alerts mutex poisoned");
        if alerts.is_empty() {
            all.remove(user_id);
        } else {
            all.insert(user_id.to_owned(), alerts);
        }
    }

    /// Drop the alerts of every account that is neither the owner nor in `shares`: a sharee who is
    /// gone is no longer being sealed to, so a refusal about them is no longer news.
    fn forget_alerts_except(&self, shares: &[MachineShareInfo]) {
        let owner = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .owner_user_id()
            .map(str::to_owned);
        self.inner
            .trust_alerts
            .lock()
            .expect("trust alerts mutex poisoned")
            .retain(|user_id, _| {
                user_id.starts_with('@')
                    || owner.as_deref() == Some(user_id.as_str())
                    || shares.iter().any(|share| &share.user_id == user_id)
            });
    }

    /// The relay grantee an archiver on this binding may seal archive keys to (issue #980, design
    /// note 2026-10-26 addendum B), or `None`.
    ///
    /// Exactly the grantee this forwarder accepted — offered on `/owner` for the workspace the
    /// binding was enrolled into (see `relay_grantee_of`) — so the workspace named is the binding's
    /// own. An `ArchiveEnvironment` answers `relay_grantee_for` from this.
    #[must_use]
    pub fn relay_archive_grantee(&self) -> Option<cadre_archive::RelayArchiveGrantee> {
        let workspace_id = self.inner.workspace_id.clone()?;
        let grantees = self.inner.grantees.lock().expect("grantees mutex poisoned");
        let relay = grantees.relay()?;
        Some(cadre_archive::RelayArchiveGrantee {
            public_key: relay.public_key.clone(),
            workspace_id,
        })
    }

    /// What this machine's owner should be told about the keys it refused to seal to (issue #924):
    /// a device the account did not certify, or an account whose root no longer matches its pin.
    ///
    /// The current state rather than a history -- each admission of an account replaces that
    /// account's lines, so a problem that has gone away stops being reported -- and never includes
    /// key material. `cadred` surfaces it on `daemon.info`, which only the local owner is answered.
    #[must_use]
    pub fn trust_alerts(&self) -> Vec<String> {
        self.inner
            .trust_alerts
            .lock()
            .expect("trust alerts mutex poisoned")
            .values()
            .flatten()
            .cloned()
            .collect()
    }

    /// **Test seam, not an API.** Resolve the [`Caller`] a relay frame from `sender` (the relay's
    /// `senderUserId` stamp, `None` when absent) is dispatched as — through the same
    /// [`Self::caller_for`] every inbound frame uses.
    ///
    /// Exposed so a composition root (`cadred`) can assert what its *real* permission gates answer
    /// for the identity this crate resolves, which it otherwise cannot do without a relay: #1005's
    /// regression tests hand this `Caller` to the real provider, probe and prompt-enhancement
    /// gates. The inbound path drops an unstamped frame before resolving any caller, so for
    /// `sender: None` this exercises the second line of defence, not the first. Hidden from docs
    /// because nothing in production should mint a caller this way.
    #[doc(hidden)]
    #[must_use]
    pub fn caller_for_relay_sender(&self, sender: Option<&str>) -> Caller {
        self.caller_for(sender, false)
    }

    /// **Test seam, not an API.** Apply a `client.hello` as if it had arrived from `sender` over
    /// the relay — the companion of [`Self::caller_for_relay_sender`], so a test can make the
    /// declared identity claim first and then observe that it is not believed.
    #[doc(hidden)]
    pub fn observe_client_hello(
        &self,
        hello: &cadre_protocol::generated::ClientHello,
        sender: Option<&str>,
    ) {
        if sender.is_none() {
            self.note_unstamped_frame();
        }
        self.on_client_hello(hello, sender);
    }

    /// Set once this uplink has received a frame its relay did not stamp with a sender (#1005).
    ///
    /// Such a relay predates relay-stamped sender identity, so the daemon cannot tell who sent a
    /// command and drops every frame it forwards unstamped. `cadred` reports this on `daemon.info`, beside
    /// [`Self::relay_refresh_error`], so the owner is told to upgrade the relay rather than left
    /// with remote commands that fail for no visible reason.
    #[must_use]
    pub fn unstamped_sender_warning(&self) -> Option<String> {
        self.inner
            .unstamped_seen
            .load(Ordering::SeqCst)
            .then(|| UNSTAMPED_SENDER_WARNING.to_owned())
    }

    /// Log [`UNSTAMPED_SENDER_WARNING`] the first time an unstamped frame arrives, and remember it
    /// for [`Self::unstamped_sender_warning`].
    fn note_unstamped_frame(&self) {
        if !self.inner.unstamped_seen.swap(true, Ordering::SeqCst) {
            self.log(&format!("[cadred:relay] {UNSTAMPED_SENDER_WARNING}"));
        }
    }

    /// Why the grantee refresh is failing, while it is: the owner lookup or the share list could
    /// not be read on the most recent attempt. `None` once an attempt succeeds.
    ///
    /// Worth surfacing rather than only logging, because a failing refresh is silent in every other
    /// respect: the uplink stays connected and keeps sealing to the last grantee set it read, so a
    /// share revoked meanwhile (#870) keeps its access and a changed account root (#924) goes
    /// unnoticed. `cadred` reports it on `daemon.info`, beside [`Self::trust_alerts`].
    #[must_use]
    pub fn relay_refresh_error(&self) -> Option<String> {
        self.inner
            .refresh_health
            .lock()
            .expect("refresh health mutex poisoned")
            .failing
            .as_ref()
            .map(|failing| failing.error.clone())
    }

    /// Record one refresh attempt's outcome, logging a failure **rate-limited**: the first one at
    /// once, then at most one line per [`REFRESH_FAILURE_LOG_INTERVAL`] while it persists, and one
    /// line when it recovers. The refresh polls every minute and a persistent failure would
    /// otherwise write a line per poll for as long as it lasts.
    fn note_refresh_outcome(&self, error: Option<String>) {
        let line = {
            let mut health = self
                .inner
                .refresh_health
                .lock()
                .expect("refresh health mutex poisoned");
            health.note(error, std::time::Instant::now())
        };
        if let Some(line) = line {
            self.log(&line);
        }
    }

    /// Answers whether the refresh dropped a grantee and therefore rotated every scope key
    /// (issue #870; see [`Self::cut_off`]).
    async fn refresh_grantees(&self) -> bool {
        let _serial = self.inner.refreshing.lock().await;
        let owner = self.inner.rest.owner().await;
        let owner_error = owner.as_ref().err().map(ToString::to_string);
        if let Ok(owner) = owner {
            // Every use below is of the *admitted* answer, never the relay's: a key this machine
            // refuses must not reach the grantee map, or the next rotation would seal to it.
            let owner = self.admit_owner_devices(&owner);
            let changed = self
                .inner
                .grantees
                .lock()
                .expect("grantees mutex poisoned")
                .set_owner(&owner);
            self.inner.host.set_machine_owner(&owner.user_id);
            // Only on a change, so a poll over an unmoved directory publishes nothing. `start`
            // reads the owner once before calling this, so its refresh compares equal and
            // republishes nothing — `announce` is what publishes the initial grants there.
            //
            // The `Ready` arm is the exception and is left alone: an owner who enrolled a device
            // while this uplink was down makes `changed` true, so these grants go out and
            // `announce` then repeats them. The relay upserts on the same primary key, so the cost
            // is duplicate traffic on one reconnect rather than a wrong result — and suppressing it
            // would mean not publishing on the one path that most needs to.
            //
            // Published here rather than deferred to the end: the share fetch below can fail and
            // return early, and the owner's own devices must not be collateral to that. Safe on
            // this line because `publish_all_to` never awaits and takes no lock held here.
            if changed {
                self.publish_all_to(&owner.user_id, &owner_devices(&owner));
            }
            self.apply_relay_grantee(&owner);
        }
        // `/owner` conceals an owner with no live device, so a withdrawal made then would never be
        // seen through it (design §7). Ask the machine-readable route instead, and act only on the
        // relay's explicit "I hold no key here" -- never on an error.
        //
        // A `held` answer for a different key is a **replacement** and rotates, for the reason it
        // does through `/owner`; one for another workspace is not this machine's to seal to.
        if owner_error.is_some() && self.holds_relay_grantee() {
            match self.inner.rest.relay_key_answer().await {
                crate::rest::RelayKeyAnswer::Absent => {
                    self.log(
                        "[cadred:relay] the owner lookup is unavailable and /relay-key says the \
                         relay holds no key for this machine",
                    );
                    self.apply_relay_wanted(None);
                }
                crate::rest::RelayKeyAnswer::Held {
                    public_key,
                    device_id,
                    workspace_id,
                } => {
                    let wanted = (self.inner.workspace_id.as_deref()
                        == Some(workspace_id.as_str()))
                    .then_some(GranteeDevice {
                        device_id: Some(device_id),
                        public_key,
                    });
                    self.apply_relay_wanted(wanted);
                }
                crate::rest::RelayKeyAnswer::NoRoute | crate::rest::RelayKeyAnswer::Unknown => {}
            }
        }
        // Inside the `Ok`, so a failed lookup leaves the last known owner in place rather than
        // clearing it: a relay that is briefly unreachable must not lock the owner out of their own
        // machine, which is the failure this whole path exists to prevent.
        // Issues #941, #981: in a `private` workspace, fetch and verify the owner-signed share
        // manifest BEFORE admitting any sharees from `/shares`.
        if self.inner.trust_mode == WorkspaceTrustMode::Private {
            if let Ok(Some(signed)) = self.inner.rest.share_manifest().await {
                let _ = self.apply_share_manifest(signed);
            }
        }
        // Opened *before* the request goes out, so every live event that could race the answer is
        // seen. See `Inner::live_share_changes`.
        let watch = self.begin_share_watch();
        let shares = self.inner.rest.shares().await;
        // Recorded before anything below can return early, and from both halves: an owner lookup
        // that fails while the share list succeeds is still a refresh that is not happening.
        self.note_refresh_outcome(
            owner_error.or_else(|| shares.as_ref().err().map(ToString::to_string)),
        );
        // **The commit runs with the watch lock held**, and that is not incidental. Reading `live`
        // and *then* applying the snapshot leaves a window an independent review found: a
        // `share.revoked` delivered between the two is in neither set, so the snapshot restores the
        // grantee and the role that revocation had just removed (and the mirror image loses a fresh
        // grant). `forwarder.ts` had the same window — it restores the field in a `finally` and
        // applies afterwards — so this is a divergence rather than a transcription. There is nothing
        // to await from here on, so the section is short; `note_live_share_change` blocks on it,
        // which is exactly the serialization wanted: a live event lands either before the commit and
        // is honoured as `live`, or after it and overwrites it.
        let mut watches = self
            .inner
            .live_share_changes
            .lock()
            .expect("live share watch mutex poisoned");
        let live = take_share_watch(&mut watches, watch);
        // Taken above rather than below, so a failed fetch still closes its watch.
        let Ok(Some(shares)) = shares else {
            return false;
        };
        // Filtered before anything reads it, for the owner's reason above: a device this machine
        // refuses must not reach the grantee map, or the next rotation would seal to it. In a
        // private workspace, sharees omitted from the owner-signed manifest are dropped whole.
        let shares: Vec<MachineShareInfo> = shares
            .iter()
            .filter(|share| !self.names_the_owner(share))
            .filter_map(|share| self.admit_share(share).0)
            .collect();
        self.forget_alerts_except(&shares);
        let live_refs: BTreeSet<&str> = live.iter().map(String::as_str).collect();
        for share in &shares {
            if live_refs.contains(share.user_id.as_str()) {
                continue;
            }
            self.inner.host.set_default_role(&share.user_id, share.role);
        }
        let refreshed = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .replace_shares(&shares, &live_refs);
        // Re-admitted only once the snapshot has made them grantees again, never before: see
        // `cut_off`, which marks only users who hold nothing, so the two cannot interleave into a
        // listed grantee left marked revoked.
        for share in &shares {
            if !live_refs.contains(share.user_id.as_str()) {
                self.readmit(&share.user_id);
            }
        }
        for user_id in &refreshed.dropped {
            self.inner.host.revoke_default_role(user_id);
        }
        drop(watches);
        // A grantee the snapshot dropped held every key this machine has published, exactly as a
        // pushed revocation's does, so it is cut off the same way: its channel closed and the keys
        // it holds rotated. This is the path that catches a revocation made while this uplink was
        // down, or announced by a relay too old to push `share.revoked`.
        let rotated = !refreshed.dropped.is_empty();
        if rotated {
            self.cut_off(&refreshed.dropped, true);
        }
        // After the guard, unlike the owner's above: this is the only republish that depends on the
        // snapshot having been committed, and holding the watch lock across it would widen the
        // critical section the comment above calls short for no benefit.
        for (user_id, devices) in refreshed.republish {
            self.publish_all_to(&user_id, &devices);
        }
        rotated
    }

    /// Re-read the grantee directory on a timer, so a device enrolled while this daemon sits idle
    /// is sealed to without waiting for something else to happen.
    ///
    /// **This is the trigger the design was missing, not a new mechanism.**
    /// [`Self::refresh_grantees`] already re-reads the owner and the share list, and
    /// `tests/grants.rs`'s `a_device_the_owner_enrols_while_running_is_sealed_to_at_the_next_republish`
    /// already proves a late device gets sealed to *once that runs*. The problem was that every
    /// caller rode something else — a connect, or a `republish_session_key` — so a daemon that was
    /// merely **running** never called it. `GET /machines/{id}/owner` is a pull and the relay has no
    /// event for "the owner signed in on another machine", so nothing else was ever going to notice.
    ///
    /// `Weak`, for the reason spelled out on `mirror_openness`'s task: an `Arc` here would keep the
    /// forwarder alive so the loop never ends, leaking a task and two REST reads a minute per
    /// stopped uplink.
    fn spawn_grantee_refresh(&self) {
        let interval = self.inner.grantee_refresh_interval;
        let inner = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let Some(inner) = inner.upgrade() else { return };
                let forwarder = RelayForwarder { inner };
                // A fenced uplink must not publish, and nothing downstream will stop it: the relay's
                // `upsertKeyGrant` authorizes on `grant.machineId` alone, and a fenced loser carries
                // the same machine id, so its grants are accepted and upserted. What actually ends it
                // is the relay closing the socket and `on_fenced` calling `stop`. This check is the
                // reason a tick in between publishes nothing. Terminal, so the loop ends.
                if forwarder.inner.fenced.load(Ordering::SeqCst) {
                    return;
                }
                // Set by `stop` and by `serve` returning, which together are every way this uplink
                // ends. Deliberately **not** `inner.client.is_none()`: a terminal `Closed` leaves
                // the client in place, so that test would keep this loop alive forever on a dead
                // uplink. See the note on `serve`.
                if forwarder.inner.uplink_finished.load(Ordering::SeqCst) {
                    return;
                }
                forwarder.refresh_grantees().await;
            }
        });
    }

    /// Start watching for live share changes, and answer with the handle that closes the watch.
    fn begin_share_watch(&self) -> u64 {
        let id = self.inner.next_share_watch.fetch_add(1, Ordering::SeqCst);
        self.inner
            .live_share_changes
            .lock()
            .expect("live share watch mutex poisoned")
            .push((id, BTreeSet::new()));
        id
    }

    fn note_live_share_change(&self, user_id: &str) {
        for (_, seen) in self
            .inner
            .live_share_changes
            .lock()
            .expect("live share watch mutex poisoned")
            .iter_mut()
        {
            seen.insert(user_id.to_owned());
        }
    }

    /// Issue #103: drop a grantee and retract their machine-level role -- and, since issue #870, cut
    /// them off from what they already hold.
    ///
    /// Removing them from [`Grantees`] is the durable half: every future
    /// [`RelayForwarder::publish_grant`] iterates that set, so no *further* key reaches them.
    /// Without it the key for a session created **after** the revocation is sealed to them, posted
    /// as `uplink.key.grant`, stored by the relay and pushed to their room, with nothing logged.
    ///
    /// That alone left them every key they had **already** been given, which is every key this
    /// machine held, and a data channel that the relay's room re-check does not reach.
    /// [`Self::cut_off`] closes both: the channel is detached, and the machine key and every owned
    /// session key are rotated and re-sealed to the grantees that remain.
    ///
    /// The machine owner is never revocable: see [`Grantees::revoke`].
    fn revoke_sharee(&self, user_id: &str) {
        let held_keys = {
            let mut grantees = self.inner.grantees.lock().expect("grantees mutex poisoned");
            if grantees.owner_user_id() == Some(user_id) {
                return;
            }
            grantees.revoke(user_id)
        };
        self.record_alerts(user_id, Vec::new());
        self.inner
            .last_share_audits
            .lock()
            .expect("share audit mutex poisoned")
            .remove(user_id);
        // Unconditional rather than gated on their having been a grantee. Every path that installs a
        // role also inserts the user into `Grantees` (`admit_sharee` admits after pushing the role,
        // and `refresh_grantees` pushes roles only for shares `replace_shares` then inserts), so the
        // two sets do not actually drift — but making the retraction depend on that invariant would
        // mean a future path that pushed a role without a key entitlement would leave a role nothing
        // retracts. `revoke_default_role` is idempotent, so asking twice costs a map write.
        self.inner.host.revoke_default_role(user_id);
        // Rotation only when they actually held keys. The relay announces `share.revoked` on any
        // change that could only narrow access, including for users who never had a grant here, and
        // a rotation for each of those would churn every grantee's keys for nothing.
        self.cut_off(&[user_id.to_owned()], held_keys);
    }

    /// Issue #870: what a revocation does beyond the key map and the role.
    ///
    /// - The user's data channel is closed and their signal bus dropped. The relay's room
    ///   re-check stops their relay-routed frames, but an open WebRTC channel does not pass through
    ///   the relay at all, so without this a revoked user kept a live path to the daemon for as
    ///   long as the channel stayed up.
    /// - They are remembered as revoked, so an offer still in flight cannot open a new channel.
    /// - When they held keys (`rotate`), the machine key and every owned session key are replaced
    ///   and re-sealed to the grantees that remain ([`Self::rotate_scope_keys`]), so nothing this
    ///   machine says from now on opens under a key they hold.
    ///
    /// Must run inside a tokio runtime (every caller is on the uplink's event loop): closing a
    /// channel is async, so it is a spawned task rather than a wait.
    fn cut_off(&self, users: &[String], rotate: bool) {
        {
            // Marked only while they hold nothing, decided under the grantees lock: a live re-grant
            // that has already put them back is newer than the revocation that got here second,
            // and marking it would leave an entitled user refused and sealed nothing. A re-grant
            // that lands after this clears the mark itself (`admit_sharee` re-admits *after*
            // inserting the grantee, so the two cannot interleave the other way).
            let grantees = self.inner.grantees.lock().expect("grantees mutex poisoned");
            let mut revoked = self
                .inner
                .revoked_users
                .lock()
                .expect("revoked users mutex poisoned");
            for user in users {
                if !grantees.holds(user) {
                    revoked.insert(user.clone());
                }
            }
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            for user in users {
                let forwarder = self.clone();
                let user = user.clone();
                runtime.spawn(async move { forwarder.detach_channel(&user).await });
            }
        }
        if rotate {
            self.rotate_scope_keys();
        }
    }

    /// A user this uplink revoked has been granted access again; their offers are welcome.
    fn readmit(&self, user_id: &str) {
        self.inner
            .revoked_users
            .lock()
            .expect("revoked users mutex poisoned")
            .remove(user_id);
    }

    /// Whether this uplink revoked `user_id` and has not re-admitted them.
    fn is_revoked(&self, user_id: &str) -> bool {
        self.inner
            .revoked_users
            .lock()
            .expect("revoked users mutex poisoned")
            .contains(user_id)
    }

    /// Replace the machine key and every owned session key, and re-seal them to the current
    /// grantees (issue #870).
    ///
    /// # The choice, against DESIGN.md's Phase 3R
    ///
    /// The Phase 3R design made shares irrevocable because "without key rotation, removing a share
    /// stops *future* keys but cannot un-leak already-granted ones", and deferred revocation to
    /// per-user scope keys. Revocation shipped anyway, so the rotation is done here, with the keys
    /// the protocol already has: one shared key per scope, rotated on revocation and re-sealed to
    /// every remaining grantee device. That gives the revoked user no key to anything sealed after
    /// this point, which is the property revocation needs. Per-user keys would buy something else
    /// -- no re-seal fan-out, and a revocation that costs nobody else a key change -- and remain
    /// the Phase 6 shape. What no scheme can do is un-leak what was sealed *before* the revocation;
    /// the revoked user keeps whatever they already decrypted.
    ///
    /// # Order: grants first, keys second
    ///
    /// The new grants are queued on the uplink *before* the new keys are installed, so the grant
    /// leaves this machine ahead of every frame sealed under its key, and the relay pushes a grant
    /// before it reads the next uplink message -- so on the relay path the grant arrives first. A
    /// reply on a data channel does not go through the relay and can overtake it; a client holding
    /// a key that does not open a frame re-fetches its grants once and loses that frame, and the
    /// next one opens. The reverse race -- a frame sealed under the old key that lands after
    /// the new grant, most often one already queued on a data channel -- is covered by clients
    /// keeping the key a grant replaced as an inbound fallback. The old keys are kept here too, for
    /// [`RETIRED_KEY_GRACE`], for commands that grantees sealed before their new grant arrived.
    ///
    /// # Session keys under the archiver (#870 / #169 §A)
    ///
    /// With `defer_session_grants`, each session key belongs to an archive epoch, so we cannot
    /// overwrite `session_key_store` in place without desyncing it from the archiver. Instead we
    /// retire the old keys for inbound grace and ask the host to claim a fresh archive epoch and
    /// rotate each owned session (`rotate_archive_session_key`), which republishes grants for the
    /// remaining grantees once the new epoch's wraps have landed.
    fn rotate_scope_keys(&self) {
        let _sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        let until = std::time::Instant::now() + RETIRED_KEY_GRACE;
        let machine_key = generate_symmetric_key();
        let mut sessions: Vec<(String, String, String)> = Vec::new();
        let mut deferred_sessions: Vec<(String, String)> = Vec::new();
        if self.inner.defer_session_grants {
            for (session_id, old) in self.inner.keys.entries() {
                if self.owns_session(&session_id) {
                    deferred_sessions.push((session_id, old));
                }
            }
        } else {
            for (session_id, old) in self.inner.keys.entries() {
                if self.owns_session(&session_id) {
                    sessions.push((session_id, old, generate_symmetric_key()));
                }
            }
        }

        self.publish_grant(&GrantScope::Machine, &machine_key);
        for (session_id, _, fresh) in &sessions {
            self.publish_grant(
                &GrantScope::Session {
                    session_id: session_id.clone(),
                    key_id: self.inner.keys.key_id_of(session_id),
                },
                fresh,
            );
        }

        let mut retired = Vec::with_capacity(sessions.len() + deferred_sessions.len() + 1);
        let old_machine_key = std::mem::replace(
            &mut *self
                .inner
                .machine_key
                .lock()
                .expect("machine key mutex poisoned"),
            machine_key,
        );
        if !old_machine_key.is_empty() {
            retired.push(RetiredKey {
                session_id: None,
                key: old_machine_key,
                until,
            });
        }
        for (session_id, old, fresh) in sessions {
            self.inner.keys.rotate(&session_id, &fresh, None);
            retired.push(RetiredKey {
                session_id: Some(session_id),
                key: old,
                until,
            });
        }
        for (session_id, old) in &deferred_sessions {
            retired.push(RetiredKey {
                session_id: Some(session_id.clone()),
                key: old.clone(),
                until,
            });
        }
        let rotated = retired.len();
        {
            let now = std::time::Instant::now();
            let mut held = self
                .inner
                .retired_keys
                .lock()
                .expect("retired keys mutex poisoned");
            held.retain(|key| key.until > now);
            held.extend(retired);
        }
        for (session_id, _) in deferred_sessions {
            self.inner.host.rotate_archive_session_key(&session_id);
        }
        self.log(&format!(
            "[cadred:relay] a revocation rotated {rotated} scope key(s) and re-sealed them to the \
             remaining grantees"
        ));
    }

    /// The retired keys that may still open an inbound frame of this scope. See
    /// [`RETIRED_KEY_GRACE`].
    fn retired_keys_for(&self, session_id: Option<&str>) -> Vec<String> {
        let now = std::time::Instant::now();
        self.inner
            .retired_keys
            .lock()
            .expect("retired keys mutex poisoned")
            .iter()
            .filter(|key| key.until > now && key.session_id.as_deref() == session_id)
            .map(|key| key.key.clone())
            .collect()
    }

    /// Register a sharee, push their role to the manager, and publish every current key to them.
    ///
    /// One box **per live device** of the sharee. A sharee signed in on two machines holds two
    /// unrelated private keys, so a single box addressed to `share.public_key` reaches whichever
    /// machine they signed into first and nothing else — issue #180.
    fn admit_sharee(&self, share: &MachineShareInfo) {
        self.inner.host.set_default_role(&share.user_id, share.role);
        let is_new = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .admit(share);
        // After the insert, never before: see `cut_off`, which marks only users who hold nothing.
        self.readmit(&share.user_id);
        if !is_new {
            return;
        }
        self.publish_all_to(&share.user_id, &share_devices(share));
    }

    /// Seal every key this machine currently holds to one grantee's devices.
    ///
    /// The machine scope and every *owned* session, which together are what "this grantee can see
    /// the roster and read what is in it" requires. A device given only the machine key lists
    /// sessions and opens none of them — the exact shape of the bug this was extracted for.
    ///
    /// Extracted from `admit_sharee` so the owner path can share it rather than grow a second copy.
    /// Two copies is how the session half gets fixed in one and not the other.
    fn publish_all_to(&self, grantee_user_id: &str, devices: &[GranteeDevice]) {
        // Decided and sent under the sealing lock (issue #870): a caller that chose this grantee
        // before a revocation must not seal the keys that revocation just rotated to them.
        let sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        self.publish_all_sealing(&sealing, grantee_user_id, devices);
    }

    /// The body of [`Self::publish_all_to`], for a caller already holding the sealing lock -- the
    /// guard is taken as a witness so this cannot be called without it.
    fn publish_all_sealing(
        &self,
        _sealing: &std::sync::MutexGuard<'_, ()>,
        grantee_user_id: &str,
        devices: &[GranteeDevice],
    ) {
        if self.is_revoked(grantee_user_id)
            || !self
                .inner
                .grantees
                .lock()
                .expect("grantees mutex poisoned")
                .holds(grantee_user_id)
        {
            return;
        }
        for device in devices {
            self.publish_grant_to(
                grantee_user_id,
                device,
                &GrantScope::Machine,
                &self.machine_key(),
            );
        }
        for (session_id, key) in self.inner.keys.entries() {
            if !self.owns_session(&session_id) {
                continue;
            }
            // The same hold-back `publish_grant` applies, because this reaches `publish_grant_to`
            // directly and would otherwise skip it. `key_id_of` answers 0 for a session whose epoch
            // is not yet claimed, and the relay's grant table is keyed on `keyId` — so publishing
            // here would write a `keyId: 0` row carrying the *new* key over the one that opens
            // everything the old key sealed. `republish_session_key` publishes once the epoch lands.
            //
            // This bypass predates the extraction (it was `admit_sharee`'s), but the extraction
            // turned one caller into three, which is the divergence this function exists to prevent.
            if self.inner.defer_session_grants && !self.inner.keys.has_key_id(&session_id) {
                continue;
            }
            for device in devices {
                self.publish_grant_to(
                    grantee_user_id,
                    device,
                    &GrantScope::Session {
                        session_id: session_id.clone(),
                        key_id: self.inner.keys.key_id_of(&session_id),
                    },
                    &key,
                );
            }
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
        // One entry per grantee **device**, not per grantee: see `Grantees` and issue #180.
        let grantees: Vec<(String, GranteeDevice)> = self
            .inner
            .grantees
            .lock()
            .expect("grantees mutex poisoned")
            .iter()
            .map(|(user, device)| (user.to_owned(), device.clone()))
            .collect();
        for (user_id, device) in grantees {
            self.publish_grant_to(&user_id, &device, scope, key);
        }
    }

    fn publish_grant_to(
        &self,
        grantee_user_id: &str,
        grantee_device: &GranteeDevice,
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
            grantee_device,
            scope,
            key,
        ) else {
            self.log(&format!(
                "[cadred:relay] refused to seal a key to {user}{device}: their public \
                 key cannot carry a secret (malformed, or a low-order point). No grant was \
                 published.",
                // Both ids are relay-supplied, so neither reaches the log unneutralised.
                user = describe_payload_id(grantee_user_id),
                device =
                    grantee_device
                        .device_id
                        .as_deref()
                        .map_or_else(String::new, |id| format!(
                            " device={}",
                            describe_payload_id(id)
                        )),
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
    ///
    /// # This is the function that must never await
    ///
    /// It is reached from [`Self::on_daemon_event`], which runs inside the daemon's own event
    /// broadcast. Everything it does is either pure CPU (the seal, the size arithmetic) or a
    /// non-blocking queue push — [`RelayClient::send_frame`] for the floor,
    /// [`OutboundChannel::try_enqueue`] for a user's channel. See [`crate::channel`] for how the
    /// data path's two `async` operations were moved off this path, and `tests/channel.rs` for the
    /// test that drives it on a thread with no tokio runtime at all, where an `.await` or a
    /// `tokio::spawn` would panic rather than merely be slow.
    fn send_event(&self, value: &serde_json::Value, target_user_id: Option<&str>) {
        self.send_event_scoped(value, target_user_id, false, false);
    }

    /// [`Self::send_event`], with the option of forcing **machine** scope on an event that names a
    /// session.
    ///
    /// One caller sets it: [`Self::mirror_spawn_answer`]. See there for why the answer to a spawn
    /// cannot travel under the session's own key.
    fn send_event_scoped(
        &self,
        value: &serde_json::Value,
        target_user_id: Option<&str>,
        machine_scope: bool,
        allow_text_chunks: bool,
    ) {
        // Not "is the connection up" — the client owns its own reconnect and its send is a queue
        // push that survives an outage. This is "has this uplink been started, and not stopped":
        // sealing an event for a forwarder that no longer has a client would spend the CPU and
        // then hand the frame to nothing.
        if self.client().is_none() {
            return;
        }
        let session_id = if machine_scope {
            None
        } else {
            event_session_id(value)
        };
        let key = match &session_id {
            // Everything with no session id — `session.list.result`, `daemon.protocol.mismatch`,
            // `request.cancelled`, every `fs.*` and `project.*` reply — is machine-scoped.
            // Scoping on the *presence* of a session id rather than on a hard-coded type list is
            // what stopped those replies sealing themselves under a key stored at `undefined` and
            // producing a frame the relay's own schema rejects.
            None => self.machine_key(),
            Some(id) => self.ensure_session_key(id),
        };
        let body = value.to_string();
        let Ok(sealed) = secretbox_seal(&body, &key) else {
            return;
        };
        let frame = RelayFrame {
            ciphertext: sealed.ciphertext,
            machine_id: self.inner.machine_id.clone(),
            nonce: sealed.nonce,
            scope: if session_id.is_some() {
                FrameScope::Session
            } else {
                FrameScope::Machine
            },
            sender_user_id: None,
            session_id: session_id.clone(),
            target_user_id: target_user_id.map(str::to_owned),
            r#type: RelayFrame::TYPE.to_owned(),
        };

        // 4b: this user's channel, if they have one. Read synchronously — an `AtomicBool` mirror
        // and a `HashMap` lookup — because this path may not await. See [`crate::channel`].
        let channel = target_user_id.and_then(|user| self.channel_for(user));
        let channel_open = channel.as_ref().is_some_and(OutboundChannel::is_open);

        // The split budget, and the one place the P2P backend's measured incompatibility bites.
        // `MAX_DATACHANNEL_MESSAGE_BYTES` is 262144 — what libdatachannel and Chrome negotiate —
        // while a `webrtc-rs` peer ends up at 65536, so a 100 KB reply is "not oversized" by the
        // §7.13 test and still four times too large for the channel it was about to ride.
        //
        // `min` rather than "the channel's limit when open": every chunk produced here must be
        // carryable by **either** path, because the fallback is per frame and a chunk that fell to
        // the floor after being sized for a larger channel would be refused there instead.
        let limit = if channel_open {
            channel
                .as_ref()
                .map_or(MAX_DATACHANNEL_MESSAGE_BYTES, |channel| {
                    channel.message_limit().min(MAX_DATACHANNEL_MESSAGE_BYTES)
                })
        } else {
            MAX_DATACHANNEL_MESSAGE_BYTES
        };
        // Cleared when the frame turns out to be too big for the channel but small enough for the
        // relay: it still goes through this user's queue, so that it cannot overtake a frame
        // already waiting there, but it may only leave on the floor.
        let mut allow_channel = channel_open;

        // §7.13. Measured *before* anything is sent, because the floor has a ceiling too and an
        // unsplit frame over it does not get dropped — the relay closes this uplink, which is the
        // *machine's* one socket. One oversized reply to one user would end every session on this
        // daemon.
        if frame_may_exceed_parts(
            &frame.ciphertext,
            &frame.nonce,
            &frame.machine_id,
            frame.session_id.as_deref(),
            frame.target_user_id.as_deref(),
            limit,
        ) {
            let wire = serde_json::to_string(&frame).unwrap_or_default();
            if exceeds_message_limit(&wire, limit) {
                if self.send_chunked(value, target_user_id, limit) {
                    return;
                }
                if allow_text_chunks
                    && (channel_open || exceeds_message_limit(&wire, MAX_FRAME_BYTES))
                {
                    // The requester opted in. Keep its JSON response on the data channel where
                    // possible; each carrier can still fall back to the relay if the peer closes.
                    if let Some(chunks) = chunk_text_frame(
                        &body,
                        Some(&self.inner.machine_id),
                        session_id.as_deref(),
                        &ChunkOptions {
                            message_limit: Some(limit),
                            ..ChunkOptions::default()
                        },
                    ) {
                        self.send_chunks(chunks, target_user_id);
                        return;
                    }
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
                allow_channel = false;
            }
        }

        let Some(channel) = channel else {
            // Through the reporting helper, not `let _ = client.send_frame(..)`: a frame the relay
            // refuses is a frame nobody has, and this is the path most frames take.
            self.send_on_floor(&frame);
            return;
        };
        match channel.try_enqueue(frame, allow_channel) {
            Enqueued::Queued => {}
            Enqueued::Overflowed(frame) => {
                // Back-pressure, and the one case where ordering yields to delivery. See
                // `crate::channel`'s back-pressure decision: a stalled channel costs 256 frames of
                // memory and then this, rather than an unbounded write buffer or a silent drop.
                self.log(&format!(
                    "[cadred:webrtc] {}'s outbound queue is full ({} frames); this frame goes over \
                     the relay socket instead, out of order with what is still queued",
                    target_user_id.unwrap_or_default(),
                    crate::channel::CHANNEL_QUEUE_DEPTH
                ));
                self.send_on_floor(&frame);
            }
        }
    }

    /// The socket floor, with a failure to reach it **reported** rather than dropped.
    ///
    /// `send_frame` refuses anything over the relay's frame budget, so this cannot close the
    /// uplink; what it can do is fail silently, and a fallback that fails silently is the same
    /// invisible loss the fallback exists to prevent.
    fn send_on_floor(&self, frame: &RelayFrame) {
        let Some(client) = self.client() else {
            self.log(
                "[cadred:relay] dropped a frame: the uplink is not connected and there is no other \
                 path for it",
            );
            return;
        };
        if let Err(err) = client.send_frame(frame) {
            self.log(&format!("[cadred:relay] the relay refused a frame: {err}"));
        }
    }

    /// This user's outbound channel, if one is attached.
    fn channel_for(&self, user_id: &str) -> Option<OutboundChannel> {
        self.inner
            .channels
            .lock()
            .expect("channels mutex poisoned")
            .get(user_id)
            .cloned()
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
    ///
    /// `limit` is the ceiling of the *narrowest path this frame might take* — the channel's when
    /// one is open, the 262144 default otherwise. Sizing against the wider number and then falling
    /// back would produce chunks the channel refuses one at a time; sizing against the narrower one
    /// costs a few more chunks and is carryable either way. `ChunkOptions::message_limit` exists in
    /// this workspace and not in the TypeScript for exactly this reason.
    fn send_chunked(
        &self,
        value: &serde_json::Value,
        target_user_id: Option<&str>,
        limit: usize,
    ) -> bool {
        let Ok(envelope) = serde_json::from_value::<BinaryEnvelope>(value.clone()) else {
            return false;
        };
        if is_transport_chunk(&envelope.header) {
            return false;
        }
        let Some(frame) = from_binary_envelope(envelope) else {
            return false;
        };
        let Some(chunks) = chunk_binary_frame(
            &frame.header,
            &frame.payload,
            &ChunkOptions {
                message_limit: Some(limit),
                ..ChunkOptions::default()
            },
        ) else {
            return false;
        };
        self.send_chunks(chunks, target_user_id);
        true
    }

    fn send_chunks(&self, chunks: Vec<BinaryEnvelope>, target_user_id: Option<&str>) {
        for chunk in chunks {
            let Ok(chunk_value) = serde_json::to_value(&chunk) else {
                continue;
            };
            self.send_event(&chunk_value, target_user_id);
        }
    }

    fn uplink(&self, payload: &serde_json::Value) {
        if let Some(client) = self.client() {
            let _ = client.fire(Envelope::new(event::UPLINK, payload.clone()));
        }
    }

    // ---------------------------------------------------------------- inbound

    /// Say out loud that an inbound frame was discarded, at most once per scope per reason.
    ///
    /// **Issue #183 is why this exists.** Every one of the drops it reports was a bare `return`,
    /// and a client whose commands land nowhere is indistinguishable from an agent that is thinking
    /// — the user cannot tell whether their input evaporated. The same class of silence hid #177
    /// and #180 until the equivalent client-side drops in [`crate::relay_transport`] were made
    /// loud, which is where this line's shape and its rate limiting both come from.
    ///
    /// **Rate-limited, because this is the daemon's hot path.** A client sealing under a key this
    /// daemon does not hold sends *every* frame into the same drop, so a line per frame is a log
    /// that grows with the session's traffic — the defect the fix would introduce. The mark is per
    /// (scope, reason): a session whose key is missing and a session whose key does not open are
    /// different faults with different answers, and one must not suppress the other. It is cleared
    /// for a session by [`Self::ensure_session_key`], so a key that arrives and is later lost is
    /// reported again rather than silenced for the life of the process.
    ///
    /// The sender is named because on one uplink it is the only thing separating "this user cannot
    /// reach the machine" from "the machine is down for everyone".
    fn report_inbound_drop(
        &self,
        frame: &RelayFrame,
        sender: Option<&str>,
        reason: InboundDrop,
        detail: &str,
    ) {
        if !self.first_inbound_drop(frame, sender, reason) {
            return;
        }
        self.log(&format!(
            "[cadred:relay] dropped an inbound {scope}-scope frame from {sender}{session}: \
             {detail}. Further {reason} drops on this scope are not repeated.",
            scope = describe_scope(frame.scope),
            // Both bounded: the session id is the sender's own string, and the stamped user id is
            // the relay's but still arrives over a socket.
            sender = sender.map_or_else(|| "an unstamped client".to_owned(), describe_payload_id),
            session = frame
                .session_id
                .as_deref()
                .map_or_else(String::new, |id| format!(
                    " session={}",
                    describe_payload_id(id)
                )),
            reason = reason.as_str(),
        ));
    }

    /// Whether this (scope, reason) pair is newly reported. Records it either way.
    ///
    /// The re-check mirrors [`crate::relay_transport::RelayTransportClient::first_miss_for`] and is
    /// there for the same reason: the key read that decided this was a miss released its lock
    /// before this call, so [`Self::ensure_session_key`] can mint one in between and clear a mark
    /// that does not exist yet — leaving the mark written here to suppress the *next* genuine drop,
    /// which is the silence this logging exists to end.
    ///
    /// **The mark set is capped**, and that is not tidiness: a session id in a mark comes from the
    /// *frame*, so any client the relay lets speak to this machine can mint marks by naming session
    /// ids that do not exist. Unbounded, that is remote-controlled memory growth introduced by a
    /// logging change. Full, the set is emptied rather than frozen — freezing would silence the next
    /// genuine drop forever, which is the failure this whole function exists to end, and the cost of
    /// emptying is that a line already reported may be reported once more. (Raised by an independent
    /// review.)
    fn first_inbound_drop(
        &self,
        frame: &RelayFrame,
        sender: Option<&str>,
        reason: InboundDrop,
    ) -> bool {
        let key = Self::drop_key(frame, sender, reason);
        let first = {
            let mut reported = self
                .inner
                .reported_drops
                .lock()
                .expect("reported drop mutex poisoned");
            if reported.len() >= MAX_REPORTED_DROPS && !reported.contains(&key) {
                reported.clear();
            }
            reported.insert(key)
        };
        if reason == InboundDrop::NoKey {
            if let Some(session_id) = frame.session_id.as_deref() {
                if self.inner.keys.get(session_id).is_some() {
                    self.clear_reported_drops(session_id);
                }
            }
        }
        first
    }

    /// The mark one (scope, reason) pair is remembered under. `machine` cannot collide with a
    /// session id, which is a cuid.
    fn drop_key(frame: &RelayFrame, sender: Option<&str>, reason: InboundDrop) -> String {
        // One mark for the whole reason, not one per session: a frame for another machine says
        // nothing about a session of this one, and keying it per session would let a stream of
        // invented ids turn one fact into a stream of lines.
        if reason == InboundDrop::WrongMachine {
            return "wrong-machine".to_owned();
        }
        // The one reason that is a fact about a *sender* rather than about a scope. Keyed per
        // sender because the line names one: with a scope-wide mark, the first refused user's
        // report would stand for a second refused user who is silently losing every command, and
        // the log would name the wrong person. Bounded by the same cap as the rest. (Raised by an
        // independent review.)
        if reason == InboundDrop::RefusedSender {
            return format!("refused-sender:{}", sender.unwrap_or_default());
        }
        match frame.scope {
            FrameScope::Machine => format!("machine/{}", reason.as_str()),
            FrameScope::Session => {
                format!(
                    "session:{}/{}",
                    frame.session_id.as_deref().unwrap_or_default(),
                    reason.as_str()
                )
            }
        }
    }

    /// Forget every drop reported for one session, so the next one is said out loud again.
    fn clear_reported_drops(&self, session_id: &str) {
        let prefix = format!("session:{session_id}/");
        self.inner
            .reported_drops
            .lock()
            .expect("reported drop mutex poisoned")
            .retain(|key| !key.starts_with(&prefix));
    }

    async fn dispatch_frame(
        &self,
        frame: &RelayFrame,
        sender: Option<&str>,
        via_relay: bool,
        loopback: bool,
    ) {
        // Issue #870: nothing from a user this uplink has revoked is dispatched, whichever path it
        // came by -- a frame the relay routed before its room re-check, one still buffered on a
        // data channel being torn down, or one sealed under a key in its retirement grace.
        if sender.is_some_and(|sender| self.is_revoked(sender)) {
            return;
        }
        if frame.machine_id != self.inner.machine_id {
            // Reported like the rest, and for the same reason: on the relay this cannot happen
            // without a routing defect, and on a WebRTC channel it is a peer addressing somebody
            // else's machine through this one — both of which are worth one line and neither of
            // which has ever produced any. See [`Self::dispatch_channel_frame`], which relies on
            // this check rather than repeating it. (Raised by an independent review.)
            self.report_inbound_drop(
                frame,
                sender,
                InboundDrop::WrongMachine,
                &format!(
                    "it names machine={}, which is not this one",
                    describe_payload_id(&frame.machine_id)
                ),
            );
            return;
        }
        // The keys this frame might be sealed under, in the order they are tried, each paired with
        // whether it is the machine-key **fallback**.
        //
        // A session-scoped frame is normally the session's key alone. The machine key is tried after
        // it because a client holding no session key seals `session.attach` under the machine key
        // rather than discarding it - see `relay_transport.rs`'s `MACHINE_KEY_FALLBACK_COMMAND` for
        // the deadlock that forces this. The command type is *inside* the ciphertext, so which key
        // applies cannot be known before opening; the fallback is therefore tried second and then
        // checked below to be the one command it is allowed to carry. Preferring the session key
        // keeps every ordinary frame on exactly the path it was on.
        let mut candidates: Vec<(String, bool)> = Vec::new();
        let mut held_session_key = false;
        match frame.scope {
            FrameScope::Machine => {
                candidates.push((self.machine_key(), false));
                // Issue #870: a grantee's command sealed before its rotated grant arrived.
                for key in self.retired_keys_for(None) {
                    candidates.push((key, false));
                }
            }
            FrameScope::Session => {
                let Some(session_id) = frame.session_id.as_deref() else {
                    self.report_inbound_drop(
                        frame,
                        sender,
                        InboundDrop::NoSessionId,
                        "it is session-scoped and carries no sessionId, so there is no key to open                          it with",
                    );
                    return;
                };
                // `get`, never `ensure`: a frame for a session this daemon holds no key for is not
                // an invitation to mint one - the sender could not have sealed it under a key that
                // does not exist, so this is either a stale frame or a probe.
                if let Some(key) = self.inner.keys.get(session_id) {
                    held_session_key = true;
                    candidates.push((key, false));
                    // Issue #870, as above. Only beside a key still held: a session that has ended
                    // has no business opening anything under a key it had before.
                    for key in self.retired_keys_for(Some(session_id)) {
                        candidates.push((key, false));
                    }
                }
                candidates.push((self.machine_key(), true));
                for key in self.retired_keys_for(None) {
                    candidates.push((key, true));
                }
            }
        }
        let sealed = Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        };
        let Some((plain, via_machine_fallback)) = candidates.iter().find_map(|(key, fallback)| {
            secretbox_open(&sealed, key).map(|plain| (plain, *fallback))
        }) else {
            if frame.scope == FrameScope::Session && !held_session_key {
                self.report_inbound_drop(
                    frame,
                    sender,
                    InboundDrop::NoKey,
                    "this daemon holds no key for that session, and the machine key does not open                      it either. Either the session ended and its key was dropped, or the frame                      names a session this daemon never ran",
                );
            } else {
                self.report_inbound_drop(
                    frame,
                    sender,
                    InboundDrop::Unopenable,
                    "the scope key this daemon holds does not open it. The sender sealed it under                      a different key - a grant it has not replaced yet, or a key this daemon                      rotated after the grant it holds was published",
                );
            }
            return;
        };
        let json = match serde_json::from_str::<serde_json::Value>(&plain) {
            Ok(json) => json,
            Err(err) => {
                // The plaintext is never logged: it opened under this scope's key, so it is a
                // client's own traffic, and a parse failure is described by where it failed rather
                // than by what it said.
                self.report_inbound_drop(
                    frame,
                    sender,
                    InboundDrop::NotCommand,
                    &format!("it opened but its plaintext is not JSON ({err})"),
                );
                return;
            }
        };
        // Zero-trust boundary: a payload that is not a command is dropped, never raised.
        let peer_live = json.get("peerLive").and_then(serde_json::Value::as_bool) == Some(true);
        if loopback {
            let Some(user) = sender.filter(|user| self.loopback_admitted(user)) else {
                return;
            };
            let session = event_session_id(&json);
            if session.as_ref() != frame.session_id.as_ref()
                || (session.is_some() != (frame.scope == FrameScope::Session))
            {
                return;
            }
            if let Some(session) = session {
                if !self.inner.host.owns_session(&session)
                    || !self
                        .inner
                        .peer_sessions
                        .lock()
                        .expect("peer sessions mutex poisoned")
                        .get(&session)
                        .is_some_and(|watchers| watchers.contains_key(user))
                {
                    return;
                }
            }
        }
        let payload_type = describe_payload_type(&json);
        let Ok(command) = serde_json::from_value::<ClientCommand>(json) else {
            self.report_inbound_drop(
                frame,
                sender,
                InboundDrop::NotCommand,
                &format!(
                    "it opened but {payload_type} is not a command this daemon serves. A client \
                     newer than this daemon, or a payload that is not a client command at all"
                ),
            );
            return;
        };

        // The relay frame scope is authenticated by the key that opened it. Re-check the command
        // identity at this boundary because both values are supplied by the sender before sealing.
        // A session command must use its matching session key, while machine-scoped commands must
        // not smuggle a session id into the machine key namespace.
        let command_session_id = command_session_id(&command);
        match frame.scope {
            FrameScope::Machine if command_session_id.is_some() => {
                self.report_inbound_drop(
                    frame,
                    sender,
                    InboundDrop::ScopeMismatch,
                    "a machine-scoped frame carries a session command",
                );
                return;
            }
            FrameScope::Session if frame.session_id.as_deref() != command_session_id.as_deref() => {
                self.report_inbound_drop(
                    frame,
                    sender,
                    InboundDrop::ScopeMismatch,
                    "the frame sessionId does not match the command sessionId",
                );
                return;
            }
            _ => {}
        }

        // **The fallback is confined here, and this is the check that keeps it narrow.**
        //
        // A session-scoped frame opened under the *machine* key may only be the one command that
        // cannot be sealed any other way. Without this, holding the machine key would be enough to
        // issue any session command against any session on it - which is a widening far past the
        // deadlock the fallback exists to break, and it cannot be enforced at key-selection time
        // because the command is inside the ciphertext.
        if via_machine_fallback && !matches!(command, ClientCommand::SessionAttach(_)) {
            self.report_inbound_drop(
                frame,
                sender,
                InboundDrop::MachineKeyNotAttach,
                &format!(
                    "it is session-scoped and opened under this machine's key rather than the \
                     session's, which only `session.attach` may do; {payload_type} may not"
                ),
            );
            return;
        }
        // Machine-key `session.attach` fallback reaches the daemon host so `ops::attach` enforces
        // binding isolation and returns an `unknown session` refusal instead of dropping silently.
        if !(via_machine_fallback && matches!(command, ClientCommand::SessionAttach(_))) {
            if let Some(session_id) = command_session_id.as_deref() {
                if !self.owns_session(session_id) {
                    self.report_inbound_drop(
                        frame,
                        sender,
                        InboundDrop::ForeignSession,
                        "the command names a session owned by another binding or no session at all",
                    );
                    return;
                }
            }
        }

        if let ClientCommand::ClientHello(hello) = &command {
            self.on_client_hello(hello, sender);
            return;
        }
        if let Some(sender) = sender {
            if self
                .inner
                .refused
                .lock()
                .expect("refused mutex poisoned")
                .contains(sender)
            {
                // **The sixth drop, and the one #186 did not reach.** It is the only one that
                // *latches*: the mark is set by an incompatible `client.hello` and cleared by
                // nothing but a compatible one, so a refused sender's every command disappears for
                // as long as the process lives, across reconnects and re-attaches alike. The
                // mismatch event went out once, at hello, to a client that may have been a
                // different `cadre attach` half an hour ago -- which leaves a session that accepts
                // nothing from one person and everything from another, with an empty log.
                self.report_inbound_drop(
                    frame,
                    Some(sender),
                    InboundDrop::RefusedSender,
                    "this daemon refused that sender's `client.hello` as protocol-incompatible, so                      its commands are not served. It must reconnect with a compatible client",
                );
                return;
            }
        }
        // **Before `handle`, and it has to be.** The daemon answers a spawn from inside `handle` —
        // a refusal is emitted before it returns — so a correlation recorded afterwards would be
        // recorded after the answer it is for had already gone past. (Issue #181.)
        self.remember_spawn(&command, sender);
        let allow_round_text_chunks = matches!(&command, ClientCommand::SessionRoundsCmd(cmd)
        if cmd.cursor.as_deref().is_some_and(|cursor|
            if cmd.round_id.is_none() {
                cursor.starts_with(cadre_protocol::RECENT_ROUND_INDEX_CURSOR)
            } else {
                cursor.starts_with("forward:")
            }));
        let caller = self.caller_for(sender, allow_round_text_chunks);
        if let (ClientCommand::SessionAttach(cmd), Some(user)) = (&command, sender) {
            // Only the relay can establish an admission: it just checked this user's room.
            if via_relay
                && frame.scope == FrameScope::Session
                && frame.session_id.as_deref() == Some(cmd.session_id.as_str())
                && self.inner.host.owns_session(&cmd.session_id)
            {
                self.inner
                    .peer_sessions
                    .lock()
                    .expect("peer sessions mutex poisoned")
                    .entry(cmd.session_id.clone())
                    .or_default()
                    .insert(user.to_owned(), peer_live);
                if peer_live {
                    caller.reply_binary(
                        &BinaryFrameHeader {
                            r#type: "transport.peer.admitted".into(),
                            request_id: uuid::Uuid::new_v4().to_string(),
                            machine_id: Some(self.inner.machine_id.clone()),
                            session_id: Some(cmd.session_id.clone()),
                            seq: None,
                            r#final: None,
                            cols: None,
                            rows: None,
                            content_type: None,
                            error: None,
                            truncated: None,
                        },
                        &[],
                    );
                }
            }
        }
        if let ClientCommand::BinaryEnvelope(envelope) = command {
            if envelope.header.r#type == crate::loopback_peer::OFFER {
                if let Some(sender) = sender.filter(|_| {
                    via_relay
                        && frame.scope == FrameScope::Machine
                        && envelope.header.session_id.is_none()
                        && envelope.payload_b64.is_empty()
                }) {
                    self.offer_loopback(sender, &envelope.header).await;
                }
                return;
            }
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
        // **Nothing is recorded for an unstamped hello** (#1005). Its `userId` is only what the
        // client says about itself, and every relay-side role check reads the identity this uplink
        // resolves, so keeping it would let any client the relay forwards unstamped claim to be
        // anyone, the machine's owner included. `caller_for` answers such a caller with no
        // identity, which every gate reads as "no role".
        let Some(sender) = sender else {
            return;
        };
        self.inner
            .refused
            .lock()
            .expect("refused mutex poisoned")
            .remove(sender);
        // ...and forget that their drops were reported, so a sender who is refused, comes
        // back compatible, and is refused again is named the second time too. The same
        // invariant `ensure_session_key` keeps for the no-key mark: a report is suppressed
        // only while the condition that caused it still holds. (Raised by an independent
        // review.)
        self.inner
            .reported_drops
            .lock()
            .expect("reported drop mutex poisoned")
            .remove(&format!("refused-sender:{sender}"));
        // The **relay-verified** id wins over the one inside the hello. A client that
        // claims someone else's userId here is answered as itself.
        self.inner
            .identities
            .lock()
            .expect("identities mutex poisoned")
            .insert(
                sender.to_owned(),
                Viewer {
                    name: hello.name.clone(),
                    user_id: sender.to_owned(),
                    // The hello carries no picture and could not be trusted with one: the
                    // avatar is a relay-minted token, and the relay stamps it onto the viewer
                    // rows it merges in itself (`AddRelayViewer`). Locally we only know the
                    // name the caller declared.
                    avatar: None,
                },
            );
        let mut peer_kinds = self
            .inner
            .peer_contribution_kinds
            .lock()
            .expect("peer contribution kinds mutex poisoned");
        match &hello.supported_contribution_kinds {
            Some(kinds) => {
                peer_kinds.insert(sender.to_owned(), kinds.clone());
            }
            None => {
                peer_kinds.remove(sender);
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
        let Some(frame) = from_binary_envelope(envelope) else {
            return;
        };
        let id = sender.unwrap_or("").to_owned();
        // §7.11: a chunk is held, under a memory cap, until its group is whole and then dispatched
        // as the frame the client sent. An unsplit frame passes straight through and mints no
        // reassembler when this sender has never chunked — but is still fed to one that exists, so
        // ordinary traffic keeps sweeping a group its sender abandoned.
        let complete = {
            let mut reassemblers = self
                .inner
                .reassemblers
                .lock()
                .expect("reassembler mutex poisoned");
            match reassemblers.get_mut(&id) {
                Some(existing) => existing.accept(frame),
                None if !is_transport_chunk(&frame.header) => Some(frame),
                None => {
                    let log = Arc::clone(&self.inner.log);
                    let who = if id.is_empty() {
                        "unstamped sender".to_owned()
                    } else {
                        id.clone()
                    };
                    let reassembler =
                        BinaryChunkReassembler::new(&ChunkReassemblerLimits::default())
                            .with_drop_reporter(move |reason| {
                                log(&format!(
                                    "[cadred:relay] chunk dropped from {who}: {reason}"
                                ));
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
        format!(
            "{MACHINE_SCOPE_CONNECTION_PREFIX}:{}:{sender}",
            self.inner.machine_id
        )
    }

    /// The reply channel for one relay sender, or the unstamped single slot (which has no identity).
    ///
    /// This is Phase 3R in one function: the connection id, the identity a role check reads, and
    /// the `targetUserId` a reply is addressed with all come from the id the **relay** stamped.
    fn caller_for(&self, sender: Option<&str>, allow_round_text_chunks: bool) -> Caller {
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
                            avatar: None,
                        }),
                ),
            ),
            // **Fail closed** (#1005). No relay stamp means nobody vouched for this caller, so it
            // gets no identity — never the id its `client.hello` declared. Every relay-side gate
            // (`SessionManager::relay_machine_role`, `projects::machine_role_resolver` and the
            // hosts built on it: providers, the probe, prompt enhancement, fs, plugins, search,
            // history, terminals) reads an absent identity on a `relay:` connection as no role,
            // and `cadre_daemon::state::identity_of` will not substitute a command's own `userId`
            // for it over a relay either.
            None => (
                format!(
                    "{MACHINE_SCOPE_CONNECTION_PREFIX}:{}",
                    self.inner.machine_id
                ),
                None,
            ),
        };

        // `Weak`, because the daemon **keeps** this replier: a connection entry in the manager holds
        // it for the life of the attachment. An `Arc` here would make forwarder → manager → replier
        // → forwarder a cycle that no `stop()` can break.
        let event_target = target.clone();
        let event_forwarder = forwarder.clone();
        let reply = Arc::new(move |event: DaemonEvent| {
            let Some(inner) = event_forwarder.upgrade() else {
                return;
            };
            let forwarder = RelayForwarder { inner };
            let event = match (&event, event_target.as_deref()) {
                (DaemonEvent::MachinePluginsResult(roster), Some(sender)) => {
                    let kinds = forwarder
                        .inner
                        .peer_contribution_kinds
                        .lock()
                        .expect("peer contribution kinds mutex poisoned")
                        .get(sender)
                        .cloned();
                    match kinds {
                        Some(kinds)
                            if cadre_protocol::plugin_roster::roster_needs_filtering(
                                roster, &kinds,
                            ) =>
                        {
                            let mut filtered = roster.clone();
                            cadre_protocol::plugin_roster::filter_roster_for_peer(
                                &mut filtered,
                                &kinds,
                            );
                            DaemonEvent::MachinePluginsResult(filtered)
                        }
                        _ => event,
                    }
                }
                _ => event,
            };
            let Ok(mut value) = serde_json::to_value(&event) else {
                return;
            };
            forwarder.restamp_summaries(&event, &mut value);
            let allow_text_chunks =
                allow_round_text_chunks && matches!(event, DaemonEvent::SessionRoundsResult(_));
            forwarder.send_event_scoped(&value, event_target.as_deref(), false, allow_text_chunks);
        });
        let binary = Arc::new(move |header: &BinaryFrameHeader, payload: &[u8]| {
            let Some(inner) = forwarder.upgrade() else {
                return;
            };
            let envelope = to_binary_envelope(header.clone(), payload);
            let Ok(value) = serde_json::to_value(&envelope) else {
                return;
            };
            RelayForwarder { inner }.send_event(&value, target.as_deref());
        });

        Caller {
            ctx: cadre_daemon::ReplyContext {
                connection_id,
                identity,
                binding_id: Some(self.inner.binding_id.clone()),
                // The relay stamped `identity`; nothing here is self-asserted.
                local: false,
                reply,
            },
            binary,
        }
    }

    // ---------------------------------------------------------------- small helpers

    /// Rewrite the `machineId` on every summary leaving this uplink to **this uplink's** machine.
    ///
    /// # Why the daemon's own answer is wrong here
    ///
    /// A daemon resolves one identity at startup — `bindings.first().machine_id`,
    /// `crates/cadred/src/daemon.rs` — and stamps every `SessionSummary` with it, while holding one
    /// binding *per relay*. `crates/cadred/src/paths.rs` sorts the binding files lexicographically by
    /// `bindingId`, so "first" is an arbitrary pick rather than the relay anyone is looking at. On
    /// every uplink but that one, the id it stamped names a machine the relay has never heard of, and
    /// the client — which groups strictly by `machineId` — draws a phantom host row holding that
    /// box's whole history, titled by the raw cuid because no roster can name it.
    ///
    /// Observed on a two-relay box: uplinked as `cmt2dhtsl…`, stamping `cmt9n1b3b…` (its machine on
    /// an unrelated relay), fifty conversations filed under the phantom. Upgrading the daemon does
    /// not help, and nothing on disk can be cleaned to fix it: no session carries a durable
    /// `machine_id` anywhere in the daemon's schema, so the value is recomputed from the binding set
    /// at every boot.
    ///
    /// # Why here, and not by changing what the daemon stamps
    ///
    /// One process genuinely has several identities — one per binding — so there is no single right
    /// answer for it to stamp; the answer only exists per uplink, which is exactly where this sits.
    /// Moving the daemon's own id instead would also relocate every registered project, which is
    /// filed by `(machineId, path)`.
    ///
    /// This makes the two halves agree by construction. [`Self::to_registry_session`] already files
    /// the relay's row under `inner.machine_id`; the event the client renders now says the same
    /// thing, where before the registry was right and the event was wrong.
    ///
    /// Restricted to the two carriers rather than rewriting every `machineId` in sight: a
    /// `project.*` payload names the machine it is filed under, and that id is the daemon's by
    /// definition — rewriting it would corrupt the project list rather than repair it.
    fn restamp_summaries(&self, event: &DaemonEvent, value: &mut serde_json::Value) {
        let stamp = |summary: &mut serde_json::Value, id: &str| {
            if let Some(object) = summary.as_object_mut() {
                object.insert(
                    "machineId".to_owned(),
                    serde_json::Value::String(id.to_owned()),
                );
            }
        };
        let id = &self.inner.machine_id;
        match event {
            DaemonEvent::SessionLifecycle(_) => {
                if let Some(summary) = value.get_mut("summary") {
                    stamp(summary, id);
                }
            }
            DaemonEvent::SessionListResult(_) => {
                if let Some(sessions) = value.get_mut("sessions").and_then(|s| s.as_array_mut()) {
                    for summary in sessions.iter_mut() {
                        stamp(summary, id);
                    }
                }
            }
            // A machine-level broadcast names the machine too, and a daemon on two relays is a
            // different machine id on each: the settings written through one binding must reach
            // the other's viewers under *its* id, or they would file them against a machine they
            // have never heard of (#1001).
            DaemonEvent::MachinePromptEnhancementResult(_)
            | DaemonEvent::MachinePluginsResult(_) => stamp(value, id),
            _ => {}
        }
    }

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
            updated_at: registry_updated_at(UtcDateTime::now()),
        }
    }

    fn ensure_session_key(&self, session_id: &str) -> String {
        if let Some(existing) = self.inner.keys.get(session_id) {
            return existing;
        }
        // Minted and published under the sealing lock (issue #870), so a rotation cannot land
        // between the two: it would replace this key and then have its own grant overwritten by
        // this one's, leaving every grantee holding a key the machine no longer seals with.
        let _sealing = self.inner.sealing.lock().expect("sealing mutex poisoned");
        if let Some(existing) = self.inner.keys.get(session_id) {
            return existing;
        }
        let key = self.inner.keys.ensure(session_id);
        // The condition every drop reported for this session described has just changed. See
        // [`Self::report_inbound_drop`]: a mark left standing would silence the next genuine drop.
        self.clear_reported_drops(session_id);
        self.publish_grant(
            &GrantScope::Session {
                session_id: session_id.to_owned(),
                key_id: self.inner.keys.key_id_of(session_id),
            },
            &key,
        );
        key
    }

    // ---------------------------------------------------------------- issue #181: the spawner

    /// Remember who spawned under this `requestId`, so its answer can be posted back to them.
    ///
    /// **Why anything has to be remembered at all.** The relay forwards a session's events to the
    /// room `session:<id>`, and the only thing that joins that room is a `session.attach`. A client
    /// that sends `session.spawn` therefore has to attach to a session whose id it can only learn
    /// from an event delivered to the room it is not in — and until it does, every session-scoped
    /// command it sends is dropped by `onUserFrame` with no ack and no log. That is issue #181, and
    /// the loop is only breakable from this side.
    ///
    /// `requestId` is the key because it is the one correlation that survives the round trip: the
    /// client mints it, `SessionManager::spawn` stores it against the session id it mints, and
    /// `emit_lifecycle`/`emit_error` stamp it on whichever answer comes back. `sessionId` cannot be
    /// the key — the whole difficulty is that the client does not know it — and "the last client to
    /// spawn" cannot be either, which is the concurrent-spawn case.
    ///
    /// **A collision poisons the id rather than picking a winner.** Two different senders under one
    /// `requestId` is not reachable by accident (`session_client` mints a v4 UUID) but it is
    /// reachable by *choice*, and the wrong resolution posts one user's new session id to another.
    /// Neither is answered, both time out, and the log says why. See [`PendingSpawn::sender`] for
    /// why the entry stays behind rather than being deleted.
    fn remember_spawn(&self, command: &ClientCommand, sender: Option<&str>) {
        // A branch (#1027) is answered exactly as a spawn is — a `created` carrying its `requestId`,
        // or a refusal carrying it — so its requester is remembered the same way.
        let request_id = match command {
            ClientCommand::SessionSpawn(spawn) => spawn.request_id.as_deref(),
            ClientCommand::SessionBranch(branch) => Some(branch.request_id.as_str()),
            _ => return,
        };
        let (Some(request_id), Some(sender)) = (request_id, sender) else {
            // An unstamped spawn keeps today's behaviour exactly: nothing is remembered, nothing is
            // mirrored, and the client is on its own. That is the pre-#181 contract, and a daemon
            // is not entitled to invent a correlation the caller did not ask for.
            return;
        };
        let mut collided = None;
        let mut evicted = None;
        {
            let mut pending = self
                .inner
                .pending_spawns
                .lock()
                .expect("pending spawn mutex poisoned");
            pending.retain(|_, entry| entry.at.elapsed() < PENDING_SPAWN_TTL);
            match pending.get_mut(request_id) {
                // Already poisoned. Refreshed so the refusal outlives every spawn that could still
                // answer under this id, and left that way.
                Some(entry) if entry.sender.is_none() => {
                    entry.at = std::time::Instant::now();
                    return;
                }
                Some(entry) if entry.sender.as_deref() != Some(sender) => {
                    collided = entry.sender.take();
                    entry.at = std::time::Instant::now();
                }
                // The same sender re-sending the same id: idempotent, and the timer restarts.
                Some(entry) => {
                    entry.at = std::time::Instant::now();
                    return;
                }
                None => {
                    if pending.len() >= MAX_PENDING_SPAWNS {
                        // Oldest first: the newest request is the one whose client is still waiting.
                        if let Some(oldest) = pending
                            .iter()
                            .min_by_key(|(_, entry)| entry.at)
                            .map(|(id, _)| id.clone())
                        {
                            pending.remove(&oldest);
                            evicted = Some(oldest);
                        }
                    }
                    pending.insert(
                        request_id.to_owned(),
                        PendingSpawn {
                            sender: Some(sender.to_owned()),
                            at: std::time::Instant::now(),
                        },
                    );
                }
            }
        }
        if let Some(existing) = collided {
            self.log(&format!(
                "[cadred:relay] two clients spawned under one requestId ({existing} and \
                 {sender}); neither is told which session it got, because answering either would \
                 hand one of them the other's session. Both spawns still run, and this id answers \
                 nobody until it expires."
            ));
        }
        if let Some(evicted) = evicted {
            // **Said out loud**, because it is a silent loss otherwise: that spawn is still running
            // and its client will now time out being told the machine never answered. Reaching
            // MAX_PENDING_SPAWNS at all means several hundred spawns went unanswered, which is a
            // daemon problem this line is the first evidence of. (Raised by an independent review.)
            self.log(&format!(
                "[cadred:relay] {MAX_PENDING_SPAWNS} spawns are waiting for an answer, so the \
                 oldest (requestId={evicted}) is forgotten: if that session is still starting, its \
                 client will be told the machine never answered."
            ));
        }
    }

    /// Post a spawn's answer back to the client that asked for it, **targeted**.
    ///
    /// Two events answer a `session.spawn` and both are handled here, because either one ends the
    /// client's wait:
    ///
    /// - `session.lifecycle { change: created, requestId }` — it worked, and this is the only way
    ///   the caller learns the session id.
    /// - `session.event { kind: error, requestId }` — it did not. `SessionManager::emit_error`
    ///   consumes the same correlation for exactly this case, and without the mirror the refusal
    ///   dies at [`Self::on_daemon_event`]'s ownership gate: it names a session that never started,
    ///   so this uplink does not own it. A client would then wait out its whole deadline for an
    ///   answer that existed and was thrown away.
    ///
    /// **Machine scope, not the session's.** The obvious frame is session-scoped, and it would race
    /// its own key: the session key grant is published on the uplink a moment earlier and the client
    /// drops any frame whose key has not landed (`relay_transport.rs::on_frame`) — losing precisely
    /// the one event the whole mechanism exists to deliver. The machine key has no such race,
    /// because the client has provably held it since before it sent the spawn. It widens nothing:
    /// grants for both scopes go to the same grantee set, and the recipient is the spawner.
    ///
    /// Retired on the first answer, so a later lifecycle for the same session (`ended`) is an
    /// ordinary broadcast.
    fn mirror_spawn_answer(&self, event: &DaemonEvent, value: &serde_json::Value) {
        let request_id = match event {
            DaemonEvent::SessionLifecycle(lifecycle)
                if lifecycle.change == SessionLifecycleChange::Created =>
            {
                lifecycle.request_id.as_deref()
            }
            DaemonEvent::SessionEvent(session_event)
                if session_event.event.kind == EventKind::Error =>
            {
                session_event.request_id.as_deref()
            }
            _ => None,
        };
        let Some(request_id) = request_id else { return };
        let target = {
            let mut pending = self
                .inner
                .pending_spawns
                .lock()
                .expect("pending spawn mutex poisoned");
            match pending.get(request_id) {
                // Poisoned by a collision: left in place, because the *other* spawn's answer is
                // still to come and must find the refusal here rather than an empty slot somebody
                // else has since claimed.
                Some(entry) if entry.sender.is_none() => None,
                Some(_) => pending.remove(request_id).and_then(|entry| entry.sender),
                None => None,
            }
        };
        let Some(target) = target else { return };
        self.send_event_scoped(value, Some(&target), true, false);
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
        // The re-entrant call. `cadre-daemon` supports it — see this crate's `lib.rs`. Only a *yes*
        // is cached, so a session another binding owns (or no binding: every mirrored local
        // session) is asked about on every one of its events — twice, from `on_daemon_event`.
        // That is why this must be the host's O(1) question and not `list_sessions()`, which built
        // every summary on the machine per event and held the daemon's delivery loop for seconds
        // on a mirror's first attach.
        let owns = self.inner.host.owns_session(session_id);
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
        self.inner
            .client
            .lock()
            .expect("client mutex poisoned")
            .clone()
    }

    fn machine_key(&self) -> String {
        self.inner
            .machine_key
            .lock()
            .expect("machine key mutex poisoned")
            .clone()
    }

    fn log(&self, line: &str) {
        (self.inner.log)(line);
    }
}

#[derive(serde::Deserialize)]
struct RelayAudience {
    revision: u64,
    viewers: HashMap<String, usize>,
}

/// Why an inbound frame was discarded, and the mark its report is rate-limited under.
///
/// A closed set rather than a free string because the set is what the rate limit is keyed on: two
/// spellings of "no key" would each get their own line, and a typo would double the log on the
/// hottest path in the daemon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InboundDrop {
    /// Addressed to a machine that is not this one.
    WrongMachine,
    /// Session-scoped with no `sessionId` — there is no key to look up.
    NoSessionId,
    /// This daemon holds no key for the session the frame names.
    NoKey,
    /// The key this daemon holds does not open the frame.
    Unopenable,
    /// It opened, and the plaintext is not a `ClientCommand`.
    NotCommand,
    /// It opened into a command, from a sender this daemon refused at `client.hello`.
    RefusedSender,
    /// It opened under the **machine** key but is not the one command that fallback may carry.
    MachineKeyNotAttach,
    /// The authenticated frame scope and the command's session identity disagree.
    ScopeMismatch,
    /// The command names a session this binding does not own.
    ForeignSession,
}

impl InboundDrop {
    fn as_str(self) -> &'static str {
        match self {
            Self::WrongMachine => "wrong-machine",
            Self::NoSessionId => "missing-session-id",
            Self::NoKey => "no-session-key",
            Self::Unopenable => "unopenable",
            Self::NotCommand => "not-a-command",
            Self::RefusedSender => "refused-sender",
            Self::MachineKeyNotAttach => "machine-key-not-attach",
            Self::ScopeMismatch => "scope-mismatch",
            Self::ForeignSession => "foreign-session",
        }
    }
}

/// Close one share watch and answer with what it saw.
///
/// A free function taking the guard rather than a method, so the caller can keep holding the lock
/// across the commit that follows — which is the whole point of the guard. See `refresh_grantees`.
fn take_share_watch(watches: &mut Vec<(u64, BTreeSet<String>)>, id: u64) -> BTreeSet<String> {
    let Some(at) = watches.iter().position(|(watch, _)| *watch == id) else {
        return BTreeSet::new();
    };
    watches.remove(at).1
}

/// One scope, as a log line spells it.
fn describe_scope(scope: FrameScope) -> &'static str {
    match scope {
        FrameScope::Machine => "machine",
        FrameScope::Session => "session",
    }
}

/// Read the session identity from the generated command wire shape. Every session command uses the
/// protocol's `sessionId` field, while machine-scoped commands omit it. Keeping this check against
/// the serialized schema avoids a second exhaustive command match that would drift whenever the
/// protocol adds a session operation.
fn command_session_id(command: &ClientCommand) -> Option<String> {
    let value = serde_json::to_value(command).ok()?;
    let session =
        if value.get("type").and_then(serde_json::Value::as_str) == Some(BinaryEnvelope::TYPE) {
            value.get("header")?.get("sessionId")
        } else {
            value.get("sessionId")
        };
    session
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
}

/// How a log line names a payload that is not a command.
///
/// Only the `type` member, and **truncated**: everything else in there is the client's own traffic
/// — prompt text, file contents — and a diagnostic that pasted it into the daemon log would turn a
/// dropped frame into a disclosure. The cap bounds a `type` a peer chose, which is the one field
/// here an attacker controls; without it a megabyte-long string is a megabyte-long log line.
fn describe_payload_type(value: &serde_json::Value) -> String {
    let Some(kind) = value.get("type").and_then(serde_json::Value::as_str) else {
        return "a payload with no `type`".to_owned();
    };
    format!("`{}`", describe_payload_id(kind))
}

/// One untrusted identifier, bounded, for a log line.
///
/// Every string a drop report quotes comes off the wire, and a log line whose length a peer chooses
/// is a peer that can fill a disk one frame at a time.
fn describe_payload_id(raw: &str) -> String {
    const MAX: usize = 64;
    // Control characters neutralised as well as the length bounded: a newline forges a log line and
    // an escape sequence corrupts whatever reads the output.
    let mut truncated: String = raw
        .chars()
        .take(MAX)
        .map(|c| if c.is_control() { '\u{fffd}' } else { c })
        .collect();
    if truncated.chars().count() < raw.chars().count() {
        truncated.push('…');
    }
    truncated
}

/// `sessionId` off an already-serialised event.
///
/// Read from the JSON rather than matched per variant, which is what the TypeScript's
/// `"sessionId" in event` does, and deliberately: the event union has thirty-odd members and grows,
/// and a match that forgot a new one would seal it under the machine key — deliverable, and
/// unopenable by the session's viewers, with nothing to say so. A `binary.frame` carries its id one
/// level in, in the header.
fn event_session_id(value: &serde_json::Value) -> Option<String> {
    let holder =
        if value.get("type").and_then(serde_json::Value::as_str) == Some(BinaryEnvelope::TYPE) {
            value.get("header")?
        } else {
            value
        };
    holder.get("sessionId")?.as_str().map(str::to_owned)
}

/// The session-less events that are a **broadcast to everyone watching this machine**, rather than
/// one caller's reply.
///
/// The distinction is the whole of the session-less arm of the gate in
/// [`RelayForwarder::on_daemon_event`]. A reply — `fs.roots.result`, `project.list.result`,
/// `request.cancelled` — is addressed: it travels back down the channel of the user who asked, so
/// forwarding it here as well would hand one person's answer to every viewer. These are nobody's
/// answer. They are state the daemon *changed*, and a viewer that does not hear them renders a
/// roster or a project list that is quietly wrong until something else refreshes it.
///
/// `session.list.result` has been allowed since the gate was written. The three `project.*` /
/// `worktree.*` entries are why `project.add` over a relay used to hang: adding a project is
/// answered by a `project.lifecycle{change: "added", requestId}` broadcast **and nothing else**, so
/// a gate that dropped it left the client's own ten-second deadline as the only outcome — reported
/// as `project.add timeout: <path>` from the spawn dialog. The daemon-side half of that fix is
/// `cadred`'s `RelayProjectHost`, which is what puts these events on this subscription at all.
fn is_machine_broadcast(event: &DaemonEvent) -> bool {
    match event {
        DaemonEvent::SessionListResult(_)
        | DaemonEvent::ProjectLifecycle(_)
        | DaemonEvent::WorktreeLifecycle(_)
        | DaemonEvent::WorktreeStatusEvent(_)
        // Prompt enhancement's settings after a write (#1001), uncorrelated: whether a
        // machine offers the composer's Enhance action is state every viewer renders, and the
        // settings are any role's to read.
        | DaemonEvent::MachinePromptEnhancementResult(_) => true,
        // Uncorrelated plugin roster broadcasts after a write/install (#1122): filtered per
        // peer when any connected client declared a narrower `supportedContributionKinds` set.
        DaemonEvent::MachinePluginsResult(roster) => roster.request_id.is_none(),
        _ => false,
    }
}

/// The socket floor, as [`crate::channel`]'s pump sees it.
///
/// `Weak`, for the reason [`RelayForwarder::caller_for`]'s repliers are weak: the pump task
/// outlives nothing, but holding an `Arc` here would make forwarder → channel → pump → forwarder a
/// cycle that `stop()` cannot break.
#[derive(Debug)]
struct RelayFloor {
    inner: std::sync::Weak<Inner>,
}

impl Floor for RelayFloor {
    fn send(&self, frame: &RelayFrame) {
        let Some(inner) = self.inner.upgrade() else {
            // The uplink was dropped entirely. Nothing to report to and nowhere to send.
            return;
        };
        RelayForwarder { inner }.send_on_floor(frame);
    }
}

/// `forwarder.ts`'s `SignalBus`, plus the outbound half.
///
/// Two jobs in one object because they are one exchange: signals for a peer that does not exist yet
/// are buffered until the path subscribes (the answerer's peer is created *by* the offer), and the
/// path's own outbound signals go back over the relay.
///
/// The buffer is the channel itself rather than a `Vec` + a callback: an `mpsc` already holds what
/// was pushed before anyone received, which is precisely the TypeScript's `queue.splice(0)` on
/// subscribe, with no second place for a message to sit.
struct RelaySignaling {
    inner: std::sync::Weak<Inner>,
    tx: tokio::sync::mpsc::UnboundedSender<SignalMessage>,
    rx: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<SignalMessage>>>,
    /// Keeps a second subscriber's sender alive. See [`SignalingChannel::subscribe`] below.
    spare: Mutex<Vec<tokio::sync::mpsc::UnboundedSender<SignalMessage>>>,
}

impl std::fmt::Debug for RelaySignaling {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelaySignaling").finish_non_exhaustive()
    }
}

impl RelaySignaling {
    fn new(inner: std::sync::Weak<Inner>) -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        Self {
            inner,
            tx,
            rx: Mutex::new(Some(rx)),
            spare: Mutex::new(Vec::new()),
        }
    }

    /// Hand one inbound signal to the path, or hold it until the path subscribes.
    fn push(&self, signal: SignalMessage) {
        let _ = self.tx.send(signal);
    }
}

impl SignalingChannel for RelaySignaling {
    fn send_signal(&self, msg: SignalMessage) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        RelayForwarder { inner }.send_signal(&msg);
    }

    fn subscribe(&self) -> tokio::sync::mpsc::UnboundedReceiver<SignalMessage> {
        if let Some(rx) = self
            .rx
            .lock()
            .expect("signal receiver mutex poisoned")
            .take()
        {
            return rx;
        }
        // A second subscribe is a programming error (`WebRtcDataPath::start` calls this once), and
        // the two obvious answers are both worse than this one: panicking takes a daemon down over
        // a signaling bug, and returning a receiver whose sender is dropped immediately makes the
        // path's driver see `None` and **exit**, killing an exchange rather than merely starving
        // it. Parking the sender here leaves the second subscriber silent and harmless.
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        self.spare
            .lock()
            .expect("spare sender mutex poisoned")
            .push(tx);
        rx
    }
}

/// How often a grantee refresh that keeps failing is logged again. See
/// [`RelayForwarder::note_refresh_outcome`].
const REFRESH_FAILURE_LOG_INTERVAL: std::time::Duration = std::time::Duration::from_secs(600);

/// The grantee refresh's failure state. See [`RelayForwarder::relay_refresh_error`].
#[derive(Debug, Default)]
struct RefreshHealth {
    failing: Option<RefreshFailing>,
}

#[derive(Debug)]
struct RefreshFailing {
    error: String,
    since: std::time::Instant,
    last_logged: std::time::Instant,
    /// Failed attempts since the last line, which that line was not written for.
    unlogged: u32,
    attempts: u32,
}

impl RefreshHealth {
    /// Fold in one attempt, answering the line to log, if any.
    fn note(&mut self, error: Option<String>, now: std::time::Instant) -> Option<String> {
        let Some(error) = error else {
            let failing = self.failing.take()?;
            return Some(format!(
                "[cadred:relay] grantee refresh recovered after {} failed attempt(s) over {}s",
                failing.attempts,
                now.duration_since(failing.since).as_secs()
            ));
        };
        let Some(failing) = self.failing.as_mut() else {
            self.failing = Some(RefreshFailing {
                error: error.clone(),
                since: now,
                last_logged: now,
                unlogged: 0,
                attempts: 1,
            });
            return Some(format!(
                "[cadred:relay] warn: could not refresh this machine's owner and share list from \
                 the relay: {error} - share revocations and device changes will not apply until it \
                 succeeds"
            ));
        };
        failing.attempts += 1;
        failing.error = error;
        if now.duration_since(failing.last_logged) < REFRESH_FAILURE_LOG_INTERVAL {
            failing.unlogged += 1;
            return None;
        }
        let line = format!(
            "[cadred:relay] warn: the owner and share list refresh is still failing after {}s \
             ({} attempt(s), {} not logged): {}",
            now.duration_since(failing.since).as_secs(),
            failing.attempts,
            failing.unlogged,
            failing.error
        );
        failing.last_logged = now;
        failing.unlogged = 0;
        Some(line)
    }
}

/// The relay client's `TokenSource`, backed by challenge/verify.
///
/// It mints through the same `RelayRest` the REST calls use, so every token it mints for a
/// connection becomes the one `/owner`, `/shares` and `/ice-servers` present too -- there is no second
/// copy to fall behind. Those calls also refresh the token on their own while the socket stays up;
/// see [`crate::rest`].
struct RestTokens {
    rest: RelayRest,
}

impl std::fmt::Debug for RestTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RestTokens").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl cadre_relay_client::TokenSource for RestTokens {
    async fn token(&self) -> Result<String, String> {
        self.rest
            .authenticate()
            .await
            .map_err(|err| err.to_string())
    }

    /// The possession proof (#153), delegated to the same `RelayRest` that mints the token — which
    /// is where the machine key already lives. A machine uplink is challenged on every connection,
    /// so this runs as often as `token` does.
    async fn prove_possession(&self, nonce: &str) -> Result<cadre_relay_client::Proof, String> {
        self.rest
            .prove_possession(nonce)
            .map_err(|err| err.to_string())
    }
}

fn registry_updated_at(at: UtcDateTime) -> String {
    assert!(
        (0..=9999).contains(&at.year()),
        "a registry timestamp must use a four-digit UTC year"
    );
    // The relay preserves this string, including the millisecond field when it is zero.
    at.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("the registry format uses only UTC date and time components")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_timestamp_preserves_the_legacy_wire_format() {
        use time::macros::utc_datetime;

        assert_eq!(
            registry_updated_at(utc_datetime!(2026-08-15 11:00:00)),
            "2026-08-15T11:00:00.000Z"
        );
        assert_eq!(
            registry_updated_at(utc_datetime!(1969-12-31 23:59:59.999999999)),
            "1969-12-31T23:59:59.999Z"
        );
        assert_eq!(
            registry_updated_at(utc_datetime!(0000-01-01 00:00:00)),
            "0000-01-01T00:00:00.000Z"
        );
        assert_eq!(
            registry_updated_at(utc_datetime!(9999-12-31 23:59:59.999)),
            "9999-12-31T23:59:59.999Z"
        );
    }

    #[test]
    #[should_panic(expected = "a registry timestamp must use a four-digit UTC year")]
    fn registry_timestamp_rejects_expanded_years() {
        registry_updated_at(time::macros::utc_datetime!(+10000-01-01 00:00:00));
    }

    #[test]
    #[should_panic(expected = "a registry timestamp must use a four-digit UTC year")]
    fn registry_timestamp_rejects_negative_years() {
        registry_updated_at(time::macros::utc_datetime!(-0001-01-01 00:00:00));
    }

    /// A refresh that keeps failing is logged once, then at most once per interval, then once on
    /// recovery -- not once per poll.
    #[test]
    fn a_persistent_refresh_failure_is_logged_rate_limited_and_its_recovery_once() {
        let mut health = RefreshHealth::default();
        let start = std::time::Instant::now();
        let at = |secs: u64| start + std::time::Duration::from_secs(secs);
        let err = || Some("relay GET /machines/:id/owner failed: 401".to_owned());

        let first = health
            .note(err(), at(0))
            .expect("the first failure is logged");
        assert!(first.contains("warn") && first.contains("401"), "{first}");
        // Every minute for nine minutes: silent.
        for minute in 1..10 {
            assert_eq!(health.note(err(), at(minute * 60)), None);
        }
        let again = health
            .note(err(), at(600))
            .expect("logged again once the interval has passed");
        assert!(
            again.contains("still failing") && again.contains("9 not logged"),
            "{again}"
        );
        assert_eq!(health.note(err(), at(660)), None);

        let recovered = health.note(None, at(720)).expect("recovery is logged");
        assert!(recovered.contains("recovered after 12"), "{recovered}");
        assert!(health.failing.is_none());
        // And a healthy poll after that says nothing.
        assert_eq!(health.note(None, at(780)), None);
    }

    /// A relay-supplied id cannot forge a log line or smuggle an escape sequence into one.
    #[test]
    fn a_payload_id_is_bounded_and_has_no_control_characters() {
        let described = describe_payload_id("u-1\nrelay: forged\u{1b}[2J");
        assert!(!described.chars().any(char::is_control), "{described:?}");
        assert!(described.starts_with("u-1"));
        assert!(describe_payload_id(&"x".repeat(200)).chars().count() <= 65);
    }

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
