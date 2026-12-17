//! `RelayTransportClient` — the **client-side** relay transport: the counterpart of
//! [`crate::forwarder::RelayForwarder`], and the thing
//! [`crate::multi_machine::MultiMachineTransportOptions::client_factory`] was left required for.
//!
//! Port of `packages/transport/src/relay-client.ts`.
//!
//! # Why this lives in `kax-forwarder` and not in a crate of its own
//!
//! The crate name reads as "the daemon's uplink", so a client transport in it looks misplaced until
//! you read what the crate already is. Its own docs open with "Two files are ported here, and they
//! are the two ends of the same wire" — `packages/daemon/src/forwarder.ts` **and**
//! `packages/transport/src/multi-machine.ts`, which is client-side code. This is the third file of
//! that same set, and it is the one the second needs: `multi_machine.rs`'s module docs record the
//! gap in as many words ("that file is not ported anywhere in this workspace… so `client_factory`
//! is **required** here").
//!
//! What a separate crate would have to declare, it would declare identically: `kax-relay-client`
//! (the raw-WS seam), `kax-crypto` (the seal, `box_open`, the ed25519→curve conversion),
//! `kax-webrtc` (`chunk_binary_frame`, `chunk_text_frame`, the reassembler),
//! `kax-transport` (`SessionTransport`, the binary-frame codec, `decode_daemon_frame`),
//! `kax-protocol`, and `kax-archive` (`HttpTransport`). Every one of those is already an edge
//! of this crate, and this module additionally **reuses** [`crate::rest::RelayRest`] — the same
//! challenge/verify the uplink authenticates with. A new crate would have bought a second copy of
//! that REST client or a dependency back on this one; neither is an improvement over a module.
//!
//! The one thing the split *would* have bought is a client that does not link `kax-daemon`
//! transitively. That is a real cost and it is stated rather than waved off: `kax-cli` will pull
//! the daemon in regardless, because the same binary runs `kax up`.
//!
//! # What this is the mirror of, field by field
//!
//! | `forwarder.rs` (machine side) | here (client side) |
//! |---|---|
//! | mints the machine key, `secretbox_seal`s every reply | `secretbox_open`s every event, `secretbox_seal`s every command |
//! | **publishes** `KeyGrant`s, sealed to each grantee | **unwraps** `KeyGrant`s with `box_open`, and pins the sender |
//! | `POST /machines/:id/key-grants` | `GET /machines/:id/keys` |
//! | relay-stamped `senderUserId` demux | not applicable: one client, one identity |
//! | per-user outbound channel preference | **not ported** — see *Deliberately absent* |
//!
//! `kax-relay-client`'s own docs list `KeyGrant`/secretbox unwrapping and machine-key pinning as
//! "deliberately absent"; this module is where they land.
//!
//! # Differences from the browser transport
//!
//! WebRTC is opt-in. Desktop clients offer a channel after joining the machine room.
//! Short-lived commands keep the socket-only path and need no peer negotiation.
//!
//! **The `org` relay event.** `relay-client.ts` delivers it to `onEvent` through
//! `parsed.data as unknown as DaemonEventMsg` — a cast, because `OrgEvent` is not a member of the
//! `DaemonEvent` union in the schema either. A Rust [`EventHandler`] takes `&DaemonEvent` and there
//! is no variant to put it in, so the cast has no translation. Rather than drop it silently,
//! [`RelayTransportClient::on_relay_event`] delivers every named relay event this transport does not
//! interpret — `org`, `share`, `registry`, `viewer.left`, and anything a newer relay adds — as its
//! name and raw payload. Nothing in `kax-cli` consumes one; a GUI would.
//!
//! # Two behaviours worth the reasoning
//!
//! **A missing key is a race, not a refusal.** A frame that arrives for a session whose grant has
//! not landed is dropped and provokes one grant re-fetch; a command sent before its key exists is
//! reported as *sent* (`true`) and provokes the same re-fetch. Both are `relay-client.ts`'s
//! behaviour and its comment says why — "a key still in flight is a race, not a refusal" — and the
//! re-fetch is one-shot per burst so a stream of frames for an unknown session cannot become a
//! stream of REST calls.
//!
//! **Room membership is not tracked here.** `relay-client.ts` keeps `joinedSessions` and re-emits
//! it on every `connect`, because socket.io hands it a bare socket. `kax-relay-client` already
//! owns that: its `Driver` holds the membership set and replays it on every connection, and it is
//! fenced by killing a relay process and restarting it. Duplicating the set here would be a second
//! copy to disagree with the first. What *does* have to happen on every reconnect is the grant
//! re-fetch, and that is [`RelayEvent::Reconnected`]'s job below.

mod peer;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use kax_archive::HttpTransport;
use kax_crypto::{
    box_open, convert_public_key, convert_secret_key, secretbox_open, secretbox_seal, Sealed,
};
use kax_protocol::generated::{
    BinaryEnvelope, BinaryFrameHeader, ClientCommand, DaemonEvent, FrameScope, KeyGrant, Presence,
    RelayFrame,
};
use kax_relay_client::{
    CloseCause, ReconnectPolicy, RelayClient, RelayClientOptions, RelayEvent, RelayEvents,
    TokenSource, MAX_FRAME_BYTES,
};
use kax_transport::binary_frame::{base64_decode, from_binary_envelope, to_binary_envelope};
use kax_transport::frame::decode_daemon_frame;
use kax_transport::host::{BinaryFrameMessage, EventHandler, Subscription};
use kax_transport::session_transport::{
    BinaryHandler, BoxFuture, CloseHandler, SessionTransport, TransportCloseInfo, TransportInfo,
    TransportMode,
};
use kax_transport::ClientError;
use kax_webrtc::chunking::{
    chunk_binary_frame, chunk_text_frame, exceeds_message_limit, frame_may_exceed,
    is_transport_chunk, is_transport_text, text_from_frame, BinaryChunkReassembler, ChunkOptions,
    ChunkReassemblerLimits, SealedFrameShape, MAX_DATACHANNEL_MESSAGE_BYTES,
};
use serde_json::Value;

use crate::forwarder::LogSink;
use crate::rest::RelayRest;

/// The one session-scoped command that may be sealed under the **machine** key when its session key
/// is missing, and the deadlock that makes it necessary.
///
/// `session.attach` is the request that would *cause* the grant it needs. A client that does not yet
/// hold the session key discards its own attach, the machine therefore never sees it, and nothing is
/// ever sent that would produce the key — so waiting cannot help, and the drop is unrecoverable even
/// if a key does arrive later, because a re-fetch does not resend what was discarded. That is the
/// defect `live_relay.rs`'s `a_refusal_about_a_session_the_machine_lacks_still_reaches_the_asker`
/// records, and it is reachable two ways: a session the machine no longer has (no grant can ever
/// exist), and a plain room-join race (the grant was published before this client joined its room,
/// so the relay dropped it with nothing to retry it).
///
/// **A fallback, not a replacement.** The session key is still preferred whenever it is held, so the
/// ordinary path is byte-for-byte what it was and a daemon that only tries the session key keeps
/// working. Only the case that currently deadlocks changes, which cannot be a regression.
///
/// **Encryption scope only.** The frame stays session-*scoped* and keeps its `sessionId`, so it
/// still routes to the session room and the relay's authorization is untouched — the relay holds
/// neither key and learns nothing either way, the payload being a session id it already knows as the
/// room name, plus `from_seq`. What widens is which clients could open it: holders of that session's
/// key, plus holders of the machine's.
const MACHINE_KEY_FALLBACK_COMMAND: &str = "session.attach";

/// How many session-scoped frames may wait on one room join before the gate stops holding them.
///
/// The window is one relay ack round trip, so this is a ceiling on a burst rather than a queue
/// depth: `kax attach` puts one line in it, a paste puts a handful. It exists so that a join
/// which never settles cannot turn a fixed silent drop into unbounded memory. See
/// [`RelayTransportClient::hold_until_joined`].
const MAX_HELD_FRAMES: usize = 256;

/// How long [`SessionTransport::close`] waits for a room join to settle before tearing the
/// connection down.
///
/// A frame held by the join gate is not on the wire yet, so closing while one waits discards it —
/// and the gate's whole purpose is that such a frame is *not* lost. Measured over a real two-machine
/// relay: `echo prompt | kax spawn --machine other` adopted its session, flushed the prompt into
/// the gate, and closed inside the same millisecond, so the prompt died in the gate and the run
/// still exited 0. A close that discards what a caller was told would be sent is the silent loss
/// issue #183 is about, arriving one layer down.
///
/// Bounded because a join is not guaranteed to settle: the relay may never answer, and `close` must
/// stay an exit rather than becoming a hang. `join_session` is itself bounded by the client's ack
/// timeout, so this is generous by design and is reached only when the connection is already gone,
/// where it costs a close nobody is waiting on.
const JOIN_DRAIN: std::time::Duration = std::time::Duration::from_secs(5);

/// How often [`RelayTransportClient::drain_joins`] re-reads the gate.
///
/// Polled rather than woken by a `Notify`, deliberately. The condition is "nothing is held", which a
/// waiter has to observe *before* it awaits and can therefore miss between the two — the classic
/// lost wakeup, and the failure it produces here is a close that stalls for the whole of
/// [`JOIN_DRAIN`] on a connection that had already drained. A poll cannot miss a state it re-reads,
/// and on the close path ten milliseconds is not a latency anyone can measure.
const JOIN_DRAIN_POLL: std::time::Duration = std::time::Duration::from_millis(10);

/// The user keypair this client authenticates and unwraps grants with.
///
/// From `kax login` / the GUI's relay settings — the *user's* ed25519 identity, not the machine's.
#[derive(Clone)]
pub struct RelayIdentity {
    /// The relay's id for this user.
    pub user_id: String,
    /// base64 ed25519 public key.
    pub public_key: String,
    /// base64 ed25519 secret key.
    pub secret_key: String,
}

impl std::fmt::Debug for RelayIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The secret key is deliberately absent: a `Debug` that printed it would put a user's
        // identity into whatever log line printed the options struct. `RelayRest` does the same.
        f.debug_struct("RelayIdentity")
            .field("user_id", &self.user_id)
            .field("public_key", &self.public_key)
            .finish_non_exhaustive()
    }
}

/// How to reach one machine through one relay.
pub struct RelayTransportClientOptions {
    /// The relay's `http(s)://` origin. The WebSocket URL is derived from it.
    pub relay_url: String,
    /// The machine whose room this client joins and whose frames it opens.
    pub machine_id: String,
    /// Who this client is.
    pub identity: RelayIdentity,
    /// The HTTP client for `/auth/*` and `/machines/:id/keys`.
    ///
    /// Required, where the TypeScript defaults to the ambient `fetch`. Same argument
    /// [`crate::rest`] makes: Rust has no ambient HTTP client, and a second one inside this module
    /// would be a second proxy and TLS configuration for a daemon that already has one.
    pub http: Arc<dyn HttpTransport>,
    /// The machine's ed25519 public key, learned **out of band** — at pair time (it is written into
    /// `relay.json`) or alongside a share code. Set it and every key grant must be sealed by that
    /// key.
    ///
    /// This is what closes the 0b trust boundary. `KeyGrant.senderPublicKey` is asserted by the
    /// relay and nothing else, so a relay that wanted to read the traffic it forwards has only to
    /// substitute its own keypair on the grants it serves: the client would then unbox a key the
    /// relay chose, encrypt everything to it, and never notice. With a pin, a substituted grant is
    /// discarded and the session simply never becomes readable, which is the correct failure.
    ///
    /// Left `None` the client trusts the relay's assertion, i.e. 0b behaviour, because a client with
    /// no out-of-band copy of the key has nothing to check against and refusing to work at all
    /// would be worse than the boundary it documents.
    pub pinned_machine_public_key: Option<String>,
    /// The workspace in which the relay grant key was provisioned out of band.
    ///
    /// A `relay-key` response is relay-controlled metadata. It may only relax the machine
    /// pin when the caller has explicitly trusted both the workspace and the relay key.
    pub trusted_relay_workspace_id: Option<String>,
    /// The relay grant key provisioned out of band for `trusted_relay_workspace_id`.
    pub trusted_relay_public_key: Option<String>,
    /// Whether this client may consult `/relay-key` or accept relay-sealed grants (issue #981).
    ///
    /// Set `false` for a `private` (zero-trust) workspace so this client never fetches `/relay-key`
    /// and never accepts a relay-sealed key grant, whatever the relay later claims.
    pub allow_relay_key: bool,
    /// Trust-on-first-use pins for a machine with no out-of-band key (issue #876): the first grant
    /// that opens pins its sender, and every later grant must come from that key. A machine's key
    /// never changes under the same id -- enrolment refuses a key that is already enrolled, and a
    /// re-enrolled host is a new machine -- so a different sender is a substitution. An explicit
    /// [`Self::pinned_machine_public_key`] wins and is never written here. `relay-client.ts`'s
    /// `machineKeyPins`.
    pub machine_key_pins: Option<Arc<dyn MachineKeyPinStore>>,
    /// Offer a data channel when supplied. Defaults to a socket-only client.
    pub peer_factory: Option<Arc<dyn kax_webrtc::PeerFactory>>,
    /// Whether this client requires TURN-only candidates for IP privacy.
    pub relay_only: bool,
    /// Structured telemetry sink. Defaults to `eprintln!`, as `relay-client.ts` defaults to
    /// `console.error`.
    ///
    /// **It must not re-enter this transport.** One caller of it — the chunk reassembler's drop
    /// reporter — runs with an internal lock held, and a sink that answered a dropped chunk by
    /// calling [`SessionTransport::close`] would deadlock on it, because a `std::sync::Mutex` is not
    /// reentrant. `console.error` cannot do this and so the TypeScript needs no such rule; it is
    /// stated here rather than engineered around because a sink that logs is the only sink there is
    /// a reason to write. (Found by an independent review.)
    pub log: Option<LogSink>,
    /// Relay client tuning. Defaults are the client's own, except that `retry_unauthorized` is
    /// turned **on** — this token source mints a fresh credential per attempt, which is the
    /// condition that client's own docs name for making it safe.
    pub relay_client: Option<RelayClientOptions>,
    /// One fresh channel per fleet. The first permanent verify refusal stops
    /// further mints for that key and wakes the owner to close the whole pool.
    pub credential_refusal: Option<tokio::sync::watch::Sender<Option<crate::rest::RelayRestError>>>,
}

impl std::fmt::Debug for RelayTransportClientOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayTransportClientOptions")
            .field("relay_url", &self.relay_url)
            .field("machine_id", &self.machine_id)
            .field("identity", &self.identity)
            .field("pinned_machine_public_key", &self.pinned_machine_public_key)
            .field(
                "trusted_relay_workspace_id",
                &self.trusted_relay_workspace_id,
            )
            .field("trusted_relay_public_key", &self.trusted_relay_public_key)
            .field("relay_only", &self.relay_only)
            .finish_non_exhaustive()
    }
}

impl RelayTransportClientOptions {
    /// Enable the desktop data path with the native WebRTC backend.
    pub fn enable_webrtc(&mut self) {
        self.peer_factory = Some(Arc::new(kax_webrtc::WebRtcRsPeerFactory));
    }

    /// Use a single connection. A replay consumer can then observe a drop and explicitly attach
    /// from its saved cursor; a transparent relay room rejoin does not replay daemon history.
    #[must_use]
    pub fn without_reconnect(mut self) -> Self {
        let options = self.relay_client.get_or_insert_with(|| {
            RelayClientOptions::new(crate::rest::websocket_origin(&self.relay_url))
        });
        options.reconnect.enabled = false;
        self
    }

    /// The four required fields, with every optional one defaulted.
    #[must_use]
    pub fn new(
        relay_url: impl Into<String>,
        machine_id: impl Into<String>,
        identity: RelayIdentity,
        http: Arc<dyn HttpTransport>,
    ) -> Self {
        Self {
            relay_url: relay_url.into(),
            machine_id: machine_id.into(),
            identity,
            http,
            pinned_machine_public_key: None,
            trusted_relay_workspace_id: None,
            trusted_relay_public_key: None,
            allow_relay_key: true,
            machine_key_pins: None,
            peer_factory: None,
            relay_only: false,
            log: None,
            relay_client: None,
            credential_refusal: None,
        }
    }
}

/// Where [`RelayTransportClientOptions::machine_key_pins`] keeps what it has trusted.
///
/// The relay client calls these methods on a blocking worker so stores can use synchronous I/O.
pub trait MachineKeyPinStore: Send + Sync {
    /// The key first trusted for this machine, if any.
    fn get(&self, machine_id: &str) -> Option<String>;
    /// Trust `public_key` for this machine unless a key is already trusted, and answer the key that
    /// is trusted now -- the one just stored, or the one that was already there. One step, so two
    /// processes establishing a pin at once agree on one winner and the loser is refused rather than
    /// installed. Never replaces an existing pin.
    ///
    /// `None` is "cannot decide right now" -- another process holds the pin file -- and the grant
    /// that asked is refused; the next one asks again.
    fn trust(&self, machine_id: &str, public_key: &str) -> Option<String>;
}

/// A [`MachineKeyPinStore`] in one JSON file, `{ relayUrl: { machineId: publicKey } }` -- the CLI's
/// `known_machines.json`, which is to machines what `known_hosts` is to SSH servers.
///
/// Every read and write tolerates a file that is missing, unreadable or corrupt: pinning is a
/// defence, not a precondition for connecting, and a lost file costs the pins and nothing else --
/// the next connect trusts on first use again, which is where a fresh install starts. A pin set in
/// a session whose write failed is still held in memory for that session.
/// File-backed [`MachineKeyPinStore`] persisted in `known_machines.json`.
#[derive(Debug)]
pub struct FileMachineKeyPins {
    path: std::path::PathBuf,
    relay_url: String,
    memory: Mutex<HashMap<String, String>>,
}

impl FileMachineKeyPins {
    /// Pins for machines behind `relay_url`, kept in `path`.
    #[must_use]
    pub fn new(path: impl Into<std::path::PathBuf>, relay_url: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            relay_url: relay_url.into(),
            memory: Mutex::new(HashMap::new()),
        }
    }

    fn read(&self) -> serde_json::Map<String, Value> {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default()
    }
}

impl MachineKeyPinStore for FileMachineKeyPins {
    fn get(&self, machine_id: &str) -> Option<String> {
        self.read()
            .get(&self.relay_url)
            .and_then(|pins| pins.get(machine_id))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                self.memory
                    .lock()
                    .expect("pin memory mutex poisoned")
                    .get(machine_id)
                    .cloned()
            })
    }

    fn trust(&self, machine_id: &str, public_key: &str) -> Option<String> {
        if let Some(existing) = self.get(machine_id) {
            return Some(existing);
        }
        // Read, decide and write under an OS advisory lock on a sibling file, so two processes
        // pinning at once agree on one winner: the second finds the first's pin on its re-read. The
        // kernel releases the lock when its holder exits, so nothing is ever left stale.
        let lock = match self.open_lock_file() {
            Ok(file) => file,
            // No usable state directory: the pin file lives in the same one, so nothing can be
            // recorded there by anybody, and refusing every grant for it would leave the CLI unable
            // to read any machine at all. This session's memory is the only store there is, first
            // write wins within it, and the downgrade is said.
            Err(err) => {
                eprintln!(
                    "[kax:relay] cannot open {}.lock ({err}); machine key pins hold for this \
                     session only",
                    self.path.display()
                );
                return Some(self.remember_first(machine_id, public_key));
            }
        };
        let deadline = std::time::Instant::now() + PIN_LOCK_BUDGET;
        loop {
            match lock.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                // Somebody else is deciding and has not finished: this grant is refused rather than
                // trusted on a guess, and the next one asks again.
                Err(_) => return None,
            }
        }
        let mut all = self.read();
        let entry = all
            .entry(self.relay_url.clone())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        let trusted = match entry.as_object_mut() {
            None => public_key.to_owned(),
            Some(pins) => {
                if let Some(raced) = pins.get(machine_id).and_then(Value::as_str) {
                    raced.to_owned()
                } else {
                    pins.insert(machine_id.to_owned(), Value::String(public_key.to_owned()));
                    self.write(&Value::Object(all));
                    public_key.to_owned()
                }
            }
        };
        let _ = lock.unlock();
        self.memory
            .lock()
            .expect("pin memory mutex poisoned")
            .insert(machine_id.to_owned(), trusted.clone());
        Some(trusted)
    }
}

/// How long [`FileMachineKeyPins::trust`] waits for another process to finish recording a pin.
const PIN_LOCK_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

impl FileMachineKeyPins {
    fn open_lock_file(&self) -> std::io::Result<std::fs::File> {
        if let Some(parent) = self.path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.path.with_extension("json.lock"))
    }

    /// Insert-if-absent in memory, answering whichever key is held after it.
    fn remember_first(&self, machine_id: &str, public_key: &str) -> String {
        self.memory
            .lock()
            .expect("pin memory mutex poisoned")
            .entry(machine_id.to_owned())
            .or_insert_with(|| public_key.to_owned())
            .clone()
    }

    /// Written to a file of its own and renamed over, so a crash mid-write cannot leave half a file
    /// that would read as "no pins", and no two writes ever share a temporary file.
    fn write(&self, all: &Value) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let Ok(text) = serde_json::to_string_pretty(all) else {
            return;
        };
        let temp = self.path.with_extension(format!(
            "json.{}.{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        if std::fs::write(&temp, text).is_err() || std::fs::rename(&temp, &self.path).is_err() {
            let _ = std::fs::remove_file(&temp);
            eprintln!(
                "[kax:relay] could not record a machine key pin in {}; it holds for this session only",
                self.path.display()
            );
        }
    }
}

/// A named relay event this transport does not interpret. See the module docs.
pub type RelayEventHandler = Arc<dyn Fn(&str, Option<&Value>) + Send + Sync>;

/// `machine` / `session`, for the log lines that name a scope.
fn describe_scope(scope: FrameScope) -> &'static str {
    match scope {
        FrameScope::Machine => "machine",
        FrameScope::Session => "session",
    }
}

/// A session id as a log line may print it: capped, and with nothing in it that could pass for a
/// second record.
///
/// The twin of `forwarder.rs`'s `describe_payload_id`. Ids on this path come off a socket, so an
/// over-long one is an over-long log line and an embedded newline is a forged entry — neither of
/// which a diagnostic should be able to introduce.
fn describe_session_id(raw: &str) -> String {
    const MAX: usize = 64;
    let mut out: String = raw
        .chars()
        .take(MAX)
        .map(|c| if c.is_control() { '\u{fffd}' } else { c })
        .collect();
    if raw.chars().count() > MAX {
        out.push('…');
    }
    out
}

#[derive(Default)]
struct Handlers {
    events: Vec<(u64, EventHandler)>,
    binary: Vec<(u64, BinaryHandler)>,
    close: Vec<(u64, CloseHandler)>,
    relay: Vec<(u64, RelayEventHandler)>,
}

struct Inner {
    machine_id: String,
    identity: RelayIdentity,
    pinned: Option<String>,
    trusted_relay_workspace_id: Option<String>,
    trusted_relay_public_key: Option<String>,
    allow_relay_key: bool,
    /// See [`RelayTransportClientOptions::machine_key_pins`].
    pins: Option<Arc<dyn MachineKeyPinStore>>,
    /// The key relay-held grants are re-sealed with (issue #980), learned beside every grant fetch.
    /// A grant sealed by it is accepted beside the pin, never pinned, never reported as a change.
    relay_key: Mutex<(u64, crate::rest::RelayKeyAnswer)>,
    /// Orders the `/relay-key` answers of overlapping fetches: only the newest is kept.
    relay_key_generation: std::sync::atomic::AtomicU64,
    /// Offered keys whose mismatch has been announced, so a substituted batch warns once per key.
    reported_key_changes: Mutex<std::collections::HashSet<String>>,
    relay_only: bool,
    peer_factory: Option<Arc<dyn kax_webrtc::PeerFactory>>,
    link: Mutex<Option<peer::Link>>,
    generation: AtomicU64,
    log: LogSink,
    rest: RelayRest,
    relay_client_options: RelayClientOptions,
    client: Mutex<Option<RelayClient>>,
    machine_key: Mutex<Option<String>>,
    session_keys: Mutex<HashMap<String, String>>,
    /// The key each scope held before its latest grant replaced it, tried on inbound frames only
    /// (issue #870). A revocation rotates every scope key, and a reply already queued on a data
    /// channel under the old key can arrive after the new grant. Nothing is sealed under these.
    previous_machine_key: Mutex<Option<String>>,
    previous_session_keys: Mutex<HashMap<String, String>>,
    /// Orders pushed grants against REST fetches (issue #870). A fetch already in flight when a
    /// rotated grant was pushed can return the rows as they stood before it, and applying them would
    /// put back the old key -- the one a revoked user holds -- and demote the new one to the inbound
    /// fallback, where it keeps frames opening and so hides the rollback. Each scope records the
    /// tick of its last push, and a fetch that began before it skips that scope. The mutex is held
    /// across the check *and* the install. Keyed by [`Self::miss_key`].
    ///
    /// A fetch overtaken by *another fetch* is handled without any ordering, which client-side
    /// request order could not give anyway: a fetched key equal to the one the scope's current key
    /// replaced is a rollback and is ignored (see `is_rollback`). Keys are random, so a genuinely
    /// newer grant never carries the previous key.
    grant_clock: AtomicU64,
    applied_at: Arc<tokio::sync::Mutex<HashMap<String, u64>>>,
    handlers: Arc<Mutex<Handlers>>,
    next_handler_id: AtomicU64,
    close_announced: AtomicBool,
    refetching: AtomicBool,
    /// Which scopes have already had a missing key reported, so a client that can open no grant at
    /// all logs once per scope rather than once per command. Cleared per scope by `accept_grant`.
    reported_misses: Mutex<std::collections::HashSet<String>>,
    /// Scopes whose frames could not be **opened** with the key this client holds — a rotation it did
    /// not receive, as distinct from a key it never had. Separate from `reported_misses` because
    /// `first_miss_for` clears its mark whenever a key is present, which is exactly the state this
    /// condition is in, so sharing the set would report every frame instead of the first.
    reported_unopenable: Mutex<std::collections::HashSet<String>>,
    /// One reassembler for the whole transport, because a chunk group id is only unique within the
    /// sender that minted it and there is exactly one sender on the far side of this socket.
    reassembler: Mutex<BinaryChunkReassembler>,
    /// Sessions whose room join is in flight, and what is waiting on it. An entry exists only
    /// between [`SessionTransport::send`]'s `SessionAttach` and the join settling. See
    /// [`RelayTransportClient::hold_until_joined`] — issue #183.
    joining: Mutex<HashMap<String, Held>>,
    /// Session-scoped commands sent while this client held no key for their session, waiting on
    /// the grant re-fetch the first of them provoked. See [`RelayTransportClient::hold_for_key`] —
    /// issue #994 §3 (from #798).
    awaiting_key: Mutex<HashMap<String, AwaitingKey>>,
}

/// What is waiting on one session's key.
struct AwaitingKey {
    /// The frames, in the order they were sent.
    frames: Vec<Value>,
    /// [`Inner::grant_clock`] when the newest of them was held. A grant fetch that *started* after
    /// this tick has seen every grant that existed when they were sent, so if it found no key they
    /// are dropped; one that started before it has not, and another fetch is owed.
    held_at: u64,
    /// Whether the overflow above [`MAX_HELD_FRAMES`] has already been reported for this session.
    overflowed: bool,
}

/// What is waiting on one session's room join.
#[derive(Default)]
struct Held {
    /// The session-scoped frames, in the order they were sent.
    frames: Vec<Value>,
    /// Whether the overflow above [`MAX_HELD_FRAMES`] has already been reported for this session.
    overflowed: bool,
    /// A `session.detach` arrived while the join was still in flight, so its `room{session.leave}`
    /// is owed after the flush rather than sent now.
    ///
    /// Sending it now is what the pre-gate code did and it is wrong in both interleavings: a leave
    /// that reaches the relay *before* the join is a no-op against a room this client is not in yet,
    /// and the join that follows then re-adds it as a relay viewer nobody will retire — a ghost in
    /// the session's presence list, which is the exact failure `onRoom`'s idempotence guard was
    /// added for. (Raised by an independent review.)
    leave_after_flush: bool,
}

impl std::fmt::Debug for Inner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Inner")
            .field("machine_id", &self.machine_id)
            .field("identity", &self.identity)
            .finish_non_exhaustive()
    }
}

/// One machine, over one relay, as a [`SessionTransport`].
///
/// `Clone` is a handle clone: every clone drives the same connection, the same key store and the
/// same handler registry.
#[derive(Clone, Debug)]
pub struct RelayTransportClient {
    inner: Arc<Inner>,
}

impl RelayTransportClient {
    /// Build a client. Nothing is dialled until [`SessionTransport::connect`].
    #[must_use]
    pub fn new(options: RelayTransportClientOptions) -> Arc<Self> {
        let mut rest = RelayRest::new(
            options.relay_url.clone(),
            options.machine_id.clone(),
            options.identity.public_key.clone(),
            options.identity.secret_key.clone(),
            Arc::clone(&options.http),
        );
        rest.credential_refusal = options.credential_refusal;
        let relay_client_options = options.relay_client.unwrap_or_else(|| {
            let mut defaults = RelayClientOptions::new(rest.websocket_url());
            // The token source below mints a fresh credential per attempt, which is exactly the
            // condition `ReconnectPolicy::retry_unauthorized`'s documentation names for turning it
            // on: an expired token then heals itself instead of ending the connection.
            defaults.reconnect = ReconnectPolicy {
                retry_unauthorized: true,
                ..ReconnectPolicy::default()
            };
            defaults
        });
        let log: LogSink = options
            .log
            .unwrap_or_else(|| Arc::new(|line: &str| eprintln!("{line}")));
        let drop_log = Arc::clone(&log);
        let initial_has_pin = options.pinned_machine_public_key.is_some();
        Arc::new(Self {
            inner: Arc::new(Inner {
                machine_id: options.machine_id,
                identity: options.identity,
                pinned: options.pinned_machine_public_key,
                trusted_relay_workspace_id: options.trusted_relay_workspace_id,
                trusted_relay_public_key: options.trusted_relay_public_key,
                allow_relay_key: options.allow_relay_key,
                pins: options.machine_key_pins,
                relay_key: Mutex::new((
                    0,
                    if !options.allow_relay_key && initial_has_pin {
                        crate::rest::RelayKeyAnswer::Absent
                    } else {
                        crate::rest::RelayKeyAnswer::Unknown
                    },
                )),
                relay_key_generation: std::sync::atomic::AtomicU64::new(0),
                reported_key_changes: Mutex::new(std::collections::HashSet::new()),
                relay_only: options.relay_only,
                peer_factory: options.peer_factory,
                link: Mutex::new(None),
                generation: AtomicU64::new(0),
                log,
                rest,
                relay_client_options,
                client: Mutex::new(None),
                machine_key: Mutex::new(None),
                session_keys: Mutex::new(HashMap::new()),
                previous_machine_key: Mutex::new(None),
                previous_session_keys: Mutex::new(HashMap::new()),
                grant_clock: AtomicU64::new(0),
                applied_at: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
                handlers: Arc::new(Mutex::new(Handlers::default())),
                next_handler_id: AtomicU64::new(0),
                close_announced: AtomicBool::new(false),
                refetching: AtomicBool::new(false),
                reported_misses: Mutex::new(std::collections::HashSet::new()),
                reported_unopenable: Mutex::new(std::collections::HashSet::new()),
                reassembler: Mutex::new(
                    BinaryChunkReassembler::new(&ChunkReassemblerLimits::default())
                        .with_drop_reporter(move |reason| {
                            drop_log(&format!("[kax:relay] chunk dropped: {reason}"));
                        }),
                ),
                joining: Mutex::new(HashMap::new()),
                awaiting_key: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// Subscribe to relay events this transport does not turn into a [`DaemonEvent`]. See the
    /// module docs on `org`.
    pub fn on_relay_event(self: &Arc<Self>, handler: RelayEventHandler) -> Subscription {
        let id = self.inner.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .relay
            .push((id, handler));
        self.unsubscriber(id, |handlers| &mut handlers.relay)
    }

    /// Whether a machine-scope key has been unwrapped. Diagnostic: a client with none is one whose
    /// grants have not arrived (or were refused by the pin), and it can neither send nor read.
    #[must_use]
    pub fn has_machine_key(&self) -> bool {
        self.inner
            .machine_key
            .lock()
            .expect("machine key mutex poisoned")
            .is_some()
    }

    /// Whether this client holds the key for one session's scope. Diagnostic, like
    /// [`Self::has_machine_key`]: a session-scoped command sent without it is dropped (and a
    /// re-fetch begins), so a test about what happens *after* the key is in hand has to wait for
    /// this rather than for the machine's own key store.
    #[must_use]
    pub fn has_session_key(&self, session_id: &str) -> bool {
        self.inner
            .session_keys
            .lock()
            .expect("session key mutex poisoned")
            .contains_key(session_id)
    }

    // ------------------------------------------------------------------ outbound

    /// Which scope key seals this command, and which room it routes to.
    ///
    /// **A command with no `sessionId` is machine-scoped.** This used to consult a three-name list
    /// copied from `relay-client.ts` (`client.hello`, `session.list`, `session.spawn`) and give
    /// everything else session scope, which for a sessionless command means session scope *with no
    /// session id* — a key lookup that misses, after which the frame is dropped unsent. The comment
    /// here said that applied only to `daemon.info` and `daemon.shutdown`, which no caller sends
    /// over a relay. That was true when it was written and is not now: `fs.*`, `project.*`,
    /// `worktree.*` and `request.cancel` are all sessionless, all machine-addressed by
    /// [`crate::multi_machine`], and all silently unsendable under the old rule. In the TypeScript
    /// client that surfaced as `ETIMEDOUT: fs.roots.result` when the desktop app browsed a machine
    /// over a relay, with no frame on the wire to explain it.
    ///
    /// The relay requires the rule rather than merely permitting it: `RelayFrame.Room`
    /// (`services/api/internal/relay/payloads.go`) refuses a session-scoped frame carrying no
    /// session id as malformed. And the machine side accepts any command under the machine key —
    /// see the inbound candidate list in [`crate::forwarder`], where `FrameScope::Machine` selects
    /// the machine key and nothing narrows what it may carry.
    ///
    /// A `binary.frame` carries its routing in the header rather than at the top level, and a
    /// headerless one is machine-scoped — the same rule, read one field further in.
    fn scope_of(value: &Value) -> (FrameScope, Option<String>) {
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let session_id = if kind == BinaryEnvelope::TYPE {
            value
                .get("header")
                .and_then(|header| header.get("sessionId"))
        } else {
            value.get("sessionId")
        }
        .and_then(Value::as_str)
        .map(str::to_owned);
        match session_id {
            None => (FrameScope::Machine, None),
            other => (FrameScope::Session, other),
        }
    }

    /// The key one scope's misses are remembered under. `machine` cannot collide with a session id,
    /// which is a cuid.
    fn miss_key(scope: FrameScope, session_id: Option<&str>) -> String {
        match scope {
            FrameScope::Machine => "machine".to_owned(),
            FrameScope::Session => format!("session:{}", session_id.unwrap_or_default()),
        }
    }

    /// Whether this scope's missing key has already been reported. Records it either way.
    ///
    /// The re-check is not belt and braces. The key read that decided this was a miss released its
    /// lock before this call, so a grant can land in between: [`Self::accept_grant`] would then
    /// clear a marker that did not exist yet, and the one written here would outlive the condition
    /// it describes — suppressing the *next* genuine miss, which is the failure this logging exists
    /// to end. Asking again afterwards costs one uncontended lock on a path that has already
    /// decided to drop a frame. The remaining interleaving reports a drop that has just become
    /// unnecessary, which is true rather than misleading: that command really was discarded.
    /// (Raised by an independent review.)
    fn first_miss_for(&self, scope: FrameScope, session_id: Option<&str>) -> bool {
        let first = self
            .inner
            .reported_misses
            .lock()
            .expect("reported miss mutex poisoned")
            .insert(Self::miss_key(scope, session_id));
        if self.key_for(scope, session_id).is_some() {
            self.clear_reported_miss(scope, session_id);
        }
        first
    }

    /// Hold a session-scoped frame if that session's room join is still in flight. **True means
    /// held**, and a held frame is emitted by [`Self::flush_joined`] the moment the join settles.
    ///
    /// **Issue #183 is this function.** The relay forwards a session-scoped frame only from a
    /// client that is *in* that session's room — `server.go`'s `onUserFrame` is
    /// `if !s.hub.in(conn, frame.Room(…)) { return }`, a bare drop with no ack and no log — and
    /// `send(SessionAttach)` joins that room from a spawned task. Every session-scoped command sent
    /// between the attach and the completion of that join therefore reached the relay from outside
    /// the room and was discarded, invisibly: the client believed it sent, and the daemon never saw
    /// it. `kax attach`'s first `session.input` is exactly that command, because
    /// `verbs::stdin_lines` starts reading before `connect()` is even called, so a line typed while
    /// the CLI was still connecting is delivered microseconds after the attach.
    ///
    /// Only a session **being attached** is held. A session this client never attached (the spawn
    /// client of #181, or a daemon-local caller) has no gate and keeps today's behaviour, which
    /// keeps this change to the race it is about.
    fn hold_until_joined(&self, value: &Value) -> bool {
        let (scope, session_id) = Self::scope_of(value);
        if scope != FrameScope::Session {
            return false;
        }
        let Some(session_id) = session_id else {
            return false;
        };
        let mut joining = self.inner.joining.lock().expect("joining mutex poisoned");
        let Some(held) = joining.get_mut(&session_id) else {
            return false;
        };
        if held.frames.len() >= MAX_HELD_FRAMES {
            // The gate closes a window bounded by one relay ack timeout, so a caller that produced
            // this many frames inside it is not the case it exists for. Sent rather than discarded:
            // the room may already be joined by the time it arrives, and a frame with a chance is
            // better than one with none. **It also overtakes what is still held**, which is the
            // second thing this line has to say — the alternative to admitting that is an unbounded
            // hold, which trades one silent loss for silent memory growth.
            //
            // Once per session: an overflow is by definition a burst, and a line per frame in a
            // burst is the log spam this whole change is trying not to become. (Raised by an
            // independent review.)
            let first = !std::mem::replace(&mut held.overflowed, true);
            drop(joining);
            if first {
                self.log(&format!(
                    "[kax:relay] session={session_id}'s room join is still in flight and \
                     {MAX_HELD_FRAMES} frames are already waiting on it; this one and any that \
                     follow are sent immediately, ahead of what is held and possibly into a room \
                     this client has not been admitted to. Further overflow on this session is not \
                     repeated."
                ));
            }
            return false;
        }
        held.frames.push(value.clone());
        true
    }

    /// Open the gate for `session_id` and emit everything that waited, in the order it was sent.
    ///
    /// **The lock is held across the drain**, and that is what makes the hand-off atomic. Removing
    /// the entry first and emitting afterwards leaves a window in which a concurrent
    /// [`SessionTransport::send`] finds no gate and puts a *newer* frame on the wire ahead of the
    /// held ones — reordering a user's input, which is the ordering guarantee this whole gate
    /// exists to keep. Nothing under the lock awaits: [`Self::emit_frame_now`] is a seal plus a
    /// queue push. (Raised by an independent review.)
    ///
    /// A frame that does not leave is **reported**. `emit_frame_now` answers `false` when the
    /// uplink is gone — a disconnect between the join and this flush — and a fix for a silent drop
    /// that discarded held frames in silence would be no fix at all.
    fn flush_joined(&self, session_id: &str) {
        let mut joining = self.inner.joining.lock().expect("joining mutex poisoned");
        let Some(held) = joining.remove(session_id) else {
            return;
        };
        let mut lost = 0usize;
        for value in &held.frames {
            if !self.emit_frame_now(value) {
                lost += 1;
            }
        }
        drop(joining);
        if lost > 0 {
            self.log(&format!(
                "[kax:relay] {lost} of {total} commands held for session={session_id}'s room \
                 join did not leave: the relay connection went away while the join was in flight. \
                 They are lost, and whatever was typed has to be sent again.",
                total = held.frames.len(),
            ));
        }
        if held.leave_after_flush {
            self.forget_admission(session_id);
            // The detach that arrived mid-join. Its frame has just gone out; the room membership it
            // ends goes with it, and only now — a leave sent earlier would have been a no-op against
            // a room the join below it had not yet entered.
            let Some(client) = self.client() else { return };
            let session_id = session_id.to_owned();
            tokio::spawn(async move {
                let _ = client.leave_session(session_id).await;
            });
        }
    }

    /// How many frames are waiting on a room join, across every session.
    ///
    /// Exists for the live test that closes a transport while the join gate is holding a prompt: the
    /// property it asserts is only worth anything if the prompt really was held at that moment, and
    /// timing cannot be asserted from outside. `has_machine_key` is public for the same kind of
    /// reason.
    #[must_use]
    pub fn held_frame_count(&self) -> usize {
        self.inner
            .joining
            .lock()
            .expect("joining mutex poisoned")
            .values()
            .map(|held| held.frames.len())
            .sum()
    }

    /// Wait, bounded, until no session's room join is still holding frames.
    ///
    /// Called only from [`SessionTransport::close`]. Every gate is opened by an attach and removed
    /// by [`Self::flush_joined`], which the join task runs on **every** outcome — admitted, denied
    /// or errored — so an empty map means every held frame has had its turn at the wire, not that a
    /// join succeeded. That distinction is the point: this method owes the caller an attempt, and
    /// `flush_joined` already says out loud when the attempt failed.
    ///
    /// A timeout is reported rather than swallowed, on the same principle as the flush's own log: a
    /// frame the caller was told would be sent, that then was not, is worth a line.
    ///
    /// Commands waiting on a session key are waited for too, for the same reason: they were
    /// accepted, and the grant fetch in flight settles every one of them — sent, or dropped and
    /// reported — within one REST round trip.
    async fn drain_joins(&self) {
        // The guards are taken and dropped inside this call, never held across the awaits below.
        let held = || self.held_frame_count() + self.awaiting_key_count();
        if held() == 0 {
            return;
        }
        let deadline = tokio::time::Instant::now() + JOIN_DRAIN;
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(JOIN_DRAIN_POLL).await;
            if held() == 0 {
                return;
            }
        }
        let stranded = held();
        if stranded > 0 {
            self.log(&format!(
                "[kax:relay] closing with {stranded} command(s) still waiting on a room join or \
                 a session key after {}s: neither settled, so they were never sent. Whatever was \
                 typed has to be sent again.",
                JOIN_DRAIN.as_secs(),
            ));
        }
    }

    fn key_for(&self, scope: FrameScope, session_id: Option<&str>) -> Option<String> {
        match scope {
            FrameScope::Machine => self
                .inner
                .machine_key
                .lock()
                .expect("machine key mutex poisoned")
                .clone(),
            FrameScope::Session => self
                .inner
                .session_keys
                .lock()
                .expect("session key mutex poisoned")
                .get(session_id.unwrap_or_default())
                .cloned(),
        }
    }

    /// Seal one command and put it on the relay socket, **or hold it until its room is joined**.
    ///
    /// Synchronous, and that is a requirement rather than a convenience: [`SessionTransport::send`]
    /// and [`SessionTransport::send_binary`] are both synchronous in the TypeScript and in this
    /// workspace's trait, and `send_binary` has to answer *now* whether the frame was refused —
    /// a caller with a text encoding to fall back on cannot use a promise. Everything here is CPU
    /// plus a queue push into `kax-relay-client`; the only asynchronous thing on the path, the
    /// grant re-fetch, is spawned.
    ///
    /// **False means nothing went out**, and a held frame is not that: it goes out when the join
    /// completes. See [`Self::hold_until_joined`].
    fn emit_frame(&self, value: &Value) -> bool {
        if self.hold_until_joined(value) {
            return true;
        }
        if let Some(id) = value.get("sessionId").and_then(Value::as_str) {
            if self
                .inner
                .link
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|link| link.sessions.get(id) == Some(&peer::Admission::Denied))
            {
                self.join_error(id, value);
                return false;
            }
        }
        self.emit_frame_now(value)
    }

    fn join_error(&self, id: &str, value: &Value) {
        use kax_protocol::generated::{EventKind, SessionEvent, SessionEventEvent};
        self.emit_event(&DaemonEvent::SessionEvent(SessionEvent{
            session_id:id.into(),seq:-1,r#type:SessionEvent::TYPE.into(),vendor_timestamp:None,
            ts:time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap_or_default(),
            request_id:value.get("clientMsgId").and_then(Value::as_str).map(str::to_owned),
            event:SessionEventEvent{kind:EventKind::Error,data:Some(serde_json::json!({"message":"Could not join this session. Reopen the chat to try again."}))},
        }));
    }

    fn forget_admission(&self, id: &str) {
        if let Some(link) = self.inner.link.lock().unwrap().as_mut() {
            link.sessions.remove(id);
        }
    }

    /// [`Self::emit_frame`] with the join gate already answered — the path the flush takes.
    fn emit_frame_now(&self, value: &Value) -> bool {
        let Some(client) = self.client() else {
            return false;
        };
        let (scope, session_id) = Self::scope_of(value);
        // Taken before the key is looked up and held until the frame is either queued or known not
        // to need queueing, so a key installed in between cannot let this frame overtake ones
        // already waiting: the flush that follows every install takes this same lock.
        let mut awaiting = (scope == FrameScope::Session)
            .then_some(session_id.as_deref())
            .flatten()
            .map(|id| {
                (
                    id,
                    self.inner
                        .awaiting_key
                        .lock()
                        .expect("awaiting-key mutex poisoned"),
                )
            });
        if let Some((id, waiting)) = awaiting.as_mut() {
            if waiting.contains_key(*id) {
                // Behind what is already waiting, whether or not the key has landed since: order is
                // the user's, and the flush sends them all.
                let overflow = self.hold_for_key(waiting, id, value);
                drop(awaiting);
                if let Some(line) = overflow {
                    self.log(&line);
                }
                self.refetch_once();
                return true;
            }
        }
        // The session key when it is held; the machine key for an attach that would otherwise be
        // discarded forever. See [`MACHINE_KEY_FALLBACK_COMMAND`] - this is the only place the
        // fallback applies, and it changes nothing about how the frame is routed.
        let resolved = self.key_for(scope, session_id.as_deref()).or_else(|| {
            let kind = value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if scope == FrameScope::Session && kind == MACHINE_KEY_FALLBACK_COMMAND {
                self.key_for(FrameScope::Machine, None)
            } else {
                None
            }
        });
        let Some(key) = resolved else {
            if let Some((id, mut waiting)) = awaiting {
                // **Held, not dropped** (issue #994 §3, from #798). The key is usually a race this
                // client is about to win: the machine pushed the grant before this client had joined
                // its user room, the push reached nobody, and the re-fetch below will find it. A
                // drop here lost the user's first input to `kax attach` in exactly that race.
                let first = self.first_miss_for(scope, Some(id));
                let overflow = self.hold_for_key(&mut waiting, id, value);
                drop(waiting);
                if let Some(line) = overflow {
                    self.log(&line);
                }
                if first {
                    self.log(&format!(
                        "[kax:relay] holding a {kind} command for machine={machine} \
                         session={id}: this client holds no session key yet. Re-fetching grants; \
                         it is sent when the key arrives.",
                        kind = value
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown"),
                        machine = self.inner.machine_id,
                    ));
                }
                self.refetch_once();
                return true;
            }
            // **Said out loud, and issue #177 is why.** Keep pre-§7.13 behaviour for callers
            // with fallbacks — a key still in flight is a race, and a caller with a text
            // fallback would only send the fallback into the same missing key. What is *not* kept is
            // the silence: a caller told "sent" about a discarded command has no evidence at all,
            // and `kax spawn --machine` is exactly the case where the discarded command is the
            // only one the run ever sends.
            //
            // Once per scope, not once per command. `refetch_once` bounds the REST calls and not
            // the log, and a client whose identity can open no grant at all never stops dropping —
            // so a line per command is a log that grows with the session's traffic. The mark is
            // cleared by [`Self::accept_grant`], so a key that arrives and later goes missing is
            // reported again. (Raised by an independent review.)
            if self.first_miss_for(scope, session_id.as_deref()) {
                self.log(&format!(
                    "[kax:relay] dropped a {kind} command for machine={machine}{session}: this \
                     client holds no {scope} key yet. Re-fetching grants; if this repeats, the key \
                     grants the machine published cannot be opened by this device's identity. \
                     Further drops on this {scope} scope are not repeated.",
                    kind = value
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown"),
                    machine = self.inner.machine_id,
                    session = session_id
                        .as_deref()
                        .map_or_else(String::new, |id| format!(" session={id}")),
                    scope = describe_scope(scope),
                ));
            }
            self.refetch_once();
            // A machine-scoped spawn is not held for a grant. Its caller
            // needs to keep the draft rather than wait for a reply.
            return value["type"] != "session.spawn";
        };
        drop(awaiting);
        self.emit_sealed(&client, value, &key)
    }

    /// Queue one session-scoped frame behind its session's missing key. The caller holds the lock,
    /// and is handed back the overflow line to log **after** releasing it, because a log sink runs
    /// arbitrary code and must never run under one of this client's locks.
    ///
    /// Bounded like the join gate, and for its reason: the wait is one grant fetch, so a caller that
    /// produced [`MAX_HELD_FRAMES`] commands inside it is not the case this exists for. Unlike the
    /// join gate the overflow is dropped rather than sent — there is no key to seal it with.
    #[must_use]
    fn hold_for_key(
        &self,
        awaiting: &mut HashMap<String, AwaitingKey>,
        session_id: &str,
        value: &Value,
    ) -> Option<String> {
        let held_at = self.inner.grant_clock.load(Ordering::SeqCst);
        let entry = awaiting
            .entry(session_id.to_owned())
            .or_insert_with(|| AwaitingKey {
                frames: Vec::new(),
                held_at,
                overflowed: false,
            });
        if entry.frames.len() < MAX_HELD_FRAMES {
            // Only for a frame actually kept: an overflow that is discarded must not make the
            // entry look younger than the fetch that will settle it, or a steady overflow would keep
            // owing fetches and never settle what is held.
            entry.held_at = held_at;
            entry.frames.push(value.clone());
            return None;
        }
        (!std::mem::replace(&mut entry.overflowed, true)).then(|| {
            format!(
                "[kax:relay] {MAX_HELD_FRAMES} commands for session={session_id} are already \
                 waiting on its key; this one and any that follow before it arrives are dropped. \
                 Further overflow on this session is not repeated."
            )
        })
    }

    /// Send every frame waiting on a key this client now holds, and settle the rest against the grant
    /// fetch that `started` at that tick (`None` for a pushed grant, which settles nothing).
    ///
    /// A session still without a key after a fetch that began **after** its newest frame was held is
    /// a key the relay does not have for this client: those frames are dropped, and said so. One
    /// whose newest frame is younger than the fetch has not been answered yet, and the result is
    /// `true` — another fetch is owed.
    ///
    /// **The lock is held across the sends**, as [`Self::flush_joined`] holds its own: a frame sent
    /// concurrently finds the entry and queues behind it rather than overtaking. Nothing under it
    /// awaits.
    fn release_awaiting(&self, started: Option<u64>) -> bool {
        let mut awaiting = self
            .inner
            .awaiting_key
            .lock()
            .expect("awaiting-key mutex poisoned");
        if awaiting.is_empty() {
            return false;
        }
        let client = self.client();
        let mut owed = false;
        let mut unsent = 0usize;
        let mut unkeyed: Vec<(String, usize)> = Vec::new();
        let sessions: Vec<String> = awaiting.keys().cloned().collect();
        for session_id in sessions {
            if let Some(key) = self.key_for(FrameScope::Session, Some(&session_id)) {
                let Some(entry) = awaiting.remove(&session_id) else {
                    continue;
                };
                for value in &entry.frames {
                    let sent = client
                        .as_ref()
                        .is_some_and(|client| self.emit_sealed(client, value, &key));
                    if !sent {
                        unsent += 1;
                    }
                }
                continue;
            }
            match started {
                Some(started) if awaiting[&session_id].held_at < started => {
                    if let Some(entry) = awaiting.remove(&session_id) {
                        unkeyed.push((session_id, entry.frames.len()));
                    }
                }
                Some(_) => owed = true,
                None => {}
            }
        }
        drop(awaiting);
        if unsent > 0 {
            self.log(&format!(
                "[kax:relay] {unsent} command(s) held for a session key did not leave: the relay \
                 connection went away while the key was being fetched. They are lost, and whatever \
                 was typed has to be sent again."
            ));
        }
        for (session_id, count) in unkeyed {
            self.log(&format!(
                "[kax:relay] dropped {count} command(s) for machine={machine} \
                 session={session_id}: a re-fetch of the key grants found no key for that session. \
                 If this repeats, the grants the machine published cannot be opened by this \
                 device's identity, or the session is not one this user may reach.",
                machine = self.inner.machine_id,
            ));
        }
        owed
    }

    /// How many commands are waiting on a session key, across every session.
    #[must_use]
    pub fn awaiting_key_count(&self) -> usize {
        self.inner
            .awaiting_key
            .lock()
            .expect("awaiting-key mutex poisoned")
            .values()
            .map(|entry| entry.frames.len())
            .sum()
    }

    /// Seal and send one frame under a key the caller has already resolved.
    ///
    /// **The key is a parameter, and that is the fix for a race the TypeScript cannot have.** Every
    /// carrier of a split group is emitted through here, and in JavaScript that loop is
    /// uninterruptible — no grant can land between two `emitFrame` calls, because there is one
    /// thread and no await inside it. In Rust the event loop runs on another task, so
    /// [`Self::accept_grant`] can replace a session key *between* two chunks of the same group. The
    /// group would then be sealed under two keys, the receiver holds only the newer one, and the
    /// transfer never completes — silently, since a group that never completes looks exactly like a
    /// peer that stopped sending. Resolving the key once per group and passing it down closes it.
    ///
    /// (Raised by an independent review, which read it as a general concurrency hazard. The general
    /// form is not one — a key read that loses a race merely seals under the previous key, which is
    /// what the TypeScript does too. What is specific here is the *group*, whose pieces must agree.)
    fn emit_sealed(&self, client: &RelayClient, value: &Value, key: &str) -> bool {
        let (scope, session_id) = Self::scope_of(value);
        // Serialized once and kept, because §7.14's split needs the same bytes: a second render of
        // a multi-MB command would be a second full-size string on a path that is already holding
        // the sealed copy of it.
        let body = value.to_string();
        let Ok(sealed) = secretbox_seal(&body, key) else {
            return false;
        };
        let frame = RelayFrame {
            ciphertext: sealed.ciphertext,
            machine_id: self.inner.machine_id.clone(),
            nonce: sealed.nonce,
            scope,
            sender_user_id: None,
            session_id: session_id.clone(),
            target_user_id: None,
            r#type: RelayFrame::TYPE.to_owned(),
        };

        // §7.13: measured *before* a path is chosen. The floor has a ceiling too, and an unsplit
        // frame over it does not get dropped — the relay answers close 1009, taking every other
        // session on this socket with it. `frame_may_exceed` keeps the ordinary frame off the
        // serialization that only an oversized one needs.
        let shape = SealedFrameShape {
            ciphertext: frame.ciphertext.clone(),
            nonce: frame.nonce.clone(),
            machine_id: frame.machine_id.clone(),
            session_id: frame.session_id.clone(),
            target_user_id: None,
        };
        if frame_may_exceed(&shape, MAX_DATACHANNEL_MESSAGE_BYTES) {
            let wire = serde_json::to_string(&frame).unwrap_or_default();
            if exceeds_message_limit(&wire, MAX_DATACHANNEL_MESSAGE_BYTES) {
                if self.send_chunked(client, value, key) {
                    return true;
                }
                // Against the *frame* budget, not the socket's ceiling: the wire wraps this in an
                // envelope, so a frame measured against the ceiling itself would still be refused.
                if exceeds_message_limit(&wire, MAX_FRAME_BYTES) {
                    // §7.14: only here, where the alternative is the drop below. A text frame
                    // merely over 256 KiB still takes the floor whole, as it does today.
                    if self.send_chunked_text(client, value, &body, session_id.as_deref(), key) {
                        return true;
                    }
                    self.refuse_oversized(
                        value
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown"),
                        wire.len(),
                    );
                    return false;
                }
            }
        }
        // Keep session mutations on the same ordered socket as attach/detach
        // and leave. Read requests can take the channel after admission.
        let frame = if let Some(link) = self.inner.link.lock().unwrap().as_ref() {
            if session_id.as_ref().is_some_and(|id| {
                link.sessions.get(id) != Some(&peer::Admission::Admitted)
                    || !(value["type"] == "session.rounds"
                        || (value["type"] == "session.context" && value["action"] == "read"))
            }) {
                frame
            } else {
                match link.outbound.try_enqueue(frame, link.outbound.is_open()) {
                    crate::channel::Enqueued::Queued => return true,
                    crate::channel::Enqueued::Overflowed(frame) => frame,
                }
            }
        } else {
            frame
        };
        if let Err(err) = client.send_frame(&frame) {
            // `send_frame`'s own size refusal is unreachable from here — the branch above already
            // measured against the same budget — so this is a closed driver, which is the one case
            // the TypeScript answers by having no socket at all.
            self.log(&format!(
                "[kax:relay] the relay client refused a frame: {err}"
            ));
            return false;
        }
        true
    }

    /// A bulk payload too large for one message, split into `transport.chunk` frames (§7.11).
    ///
    /// Only a binary frame can be split — a text command has no reassembly defined for it — and only
    /// once: a chunk is itself a `binary.frame`, so re-entering here would recurse. Each piece goes
    /// back through [`Self::emit_sealed`] — under the *caller's* key, see there — so it keeps the
    /// whole send policy.
    ///
    /// The base64 is decoded with the codec's own lenient decoder and the header is **not**
    /// re-validated against the schema, because `relay-client.ts` does neither: it reads
    /// `base64Decode(command.payloadB64)` and hands `command.header` straight to the chunker. Using
    /// `from_binary_envelope` here — which this workspace's inbound path does use — would refuse to
    /// split a frame this client's own caller built and would send it whole instead.
    fn send_chunked(&self, client: &RelayClient, value: &Value, key: &str) -> bool {
        let Ok(envelope) = serde_json::from_value::<BinaryEnvelope>(value.clone()) else {
            return false;
        };
        if is_transport_chunk(&envelope.header) {
            return false;
        }
        let Some(payload) = base64_decode(&envelope.payload_b64) else {
            return false;
        };
        let Some(chunks) = chunk_binary_frame(&envelope.header, &payload, &ChunkOptions::default())
        else {
            return false;
        };
        self.emit_group(client, &chunks, key)
    }

    /// Emit every carrier of one split group. Always `true` — the group was attempted — and a piece
    /// that did not leave is **logged** rather than folded into the return value.
    ///
    /// `relay-client.ts` ignores `emitFrame`'s result here too, and changing that is not the small
    /// improvement it looks like: a `false` from this would send `emit_sealed` on to the
    /// text-splitting and then the refusal branch, so a group that was 90% sent would additionally
    /// be reported as "refused to send" — a second, wrong story about the same frame. What the
    /// caller genuinely needs is evidence, and evidence is what the log line is. The only way a
    /// carrier fails is a driver that closed mid-group, which is not a size problem and has nothing
    /// the caller could usefully do differently.
    fn emit_group(&self, client: &RelayClient, chunks: &[BinaryEnvelope], key: &str) -> bool {
        for (index, chunk) in chunks.iter().enumerate() {
            let Ok(chunk_value) = serde_json::to_value(chunk) else {
                continue;
            };
            if !self.emit_sealed(client, &chunk_value, key) {
                self.log(&format!(
                    "[kax:relay] chunk {index} of {} did not leave; the group this transfer was \
                     split into is incomplete and the far side will never rebuild it",
                    chunks.len()
                ));
            }
        }
        true
    }

    /// A **text** command over the relay's frame budget, split into the same carriers (§7.14).
    ///
    /// The one command this must refuse to split is a `binary.frame`: [`Self::send_chunked`] has
    /// already declined it — it is a `transport.chunk`, or its base64 is unusable — and wrapping a
    /// chunk in a text carrier would be the nesting the reassembler exists to refuse, by another
    /// route.
    ///
    /// The routing scope goes on the carriers, not just the outer frame, because each chunk is
    /// sealed and routed on its own: [`Self::scope_of`] decides both from the header it finds there.
    fn send_chunked_text(
        &self,
        client: &RelayClient,
        value: &Value,
        body: &str,
        session_id: Option<&str>,
        key: &str,
    ) -> bool {
        if value.get("type").and_then(Value::as_str) == Some(BinaryEnvelope::TYPE) {
            return false;
        }
        let Some(chunks) = chunk_text_frame(
            body,
            Some(&self.inner.machine_id),
            session_id,
            &ChunkOptions::default(),
        ) else {
            return false;
        };
        self.emit_group(client, &chunks, key)
    }

    /// Drop a frame that is over the relay's own ceiling and cannot be split (§7.13).
    ///
    /// Dropping is the *point*. Emitting it would make the relay close this connection with 1009,
    /// which discards every other session's traffic in flight on it and costs a full redial — a
    /// per-frame problem answered by a per-connection failure.
    ///
    /// Loud, because it is not a recoverable race like the other drops in this file: a caller is
    /// waiting for a reply that is never coming, and the only evidence of why is this line.
    fn refuse_oversized(&self, what: &str, bytes: usize) {
        self.log(&format!(
            "[kax:relay] refused to send a {bytes}-byte {what} frame: over the \
             {MAX_FRAME_BYTES}-byte relay frame budget and not splittable. Dropped rather than \
             sent, because the relay answers an oversized packet by closing the socket."
        ));
    }

    // ------------------------------------------------------------------ inbound

    /// One `frame` from the relay: unseal, decode, reassemble, dispatch.
    fn on_frame(&self, frame: &RelayFrame) {
        if frame.machine_id != self.inner.machine_id {
            return;
        }
        let Some(key) = self.key_for(frame.scope, frame.session_id.as_deref()) else {
            // Dropped — the daemon's grant may still be in flight.
            self.refetch_once();
            return;
        };
        let sealed = Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        };
        let previous = match frame.scope {
            FrameScope::Machine => self
                .inner
                .previous_machine_key
                .lock()
                .expect("previous machine key mutex poisoned")
                .clone(),
            FrameScope::Session => self
                .inner
                .previous_session_keys
                .lock()
                .expect("previous session key mutex poisoned")
                .get(frame.session_id.as_deref().unwrap_or_default())
                .cloned(),
        };
        let opened = secretbox_open(&sealed, &key)
            .or_else(|| previous.and_then(|previous| secretbox_open(&sealed, &previous)));
        let Some(plain) = opened else {
            // **A key that does not open the frame is a rotated key, not a missing one**, and the two
            // were treated as though only one existed: the branch above re-fetches grants, while a key
            // that no longer works returned in silence — no log, no re-fetch, deaf for the life of the
            // connection. A machine that restarts mints a new session key and publishes a new grant,
            // so a client that had fetched the pre-restart one sealed its command with it (the send
            // looked fine) and discarded everything that came back. Measured against a real relay:
            // `kax attach` to a session whose machine had restarted printed nothing at all, on
            // either stream, for 25 seconds.
            //
            // The re-fetch is for the *next* frame — grants can be fetched again, a frame cannot be
            // re-requested — so this one is still lost. What changes is that the loss is visible and
            // that the connection recovers instead of staying deaf.
            //
            // Once per scope, like the missing-key report, and cleared by `accept_grant` so a key that
            // arrives and later stops working is reported again.
            // **The re-fetch is inside the guard, not beside it.** `refetch_once` only coalesces
            // fetches that overlap: once one finishes it clears its flag, so a scope sending a stream
            // this client cannot open would start a fresh REST fetch per frame, bounded only by fetch
            // latency. One attempt per scope, retired by `accept_grant` when a *different* key
            // arrives, is the bound that actually holds. (Raised by an independent review.)
            if self.first_unopenable_for(frame.scope, frame.session_id.as_deref()) {
                // Rotation is the likeliest cause and deliberately not stated as the only one:
                // secretbox authentication fails identically for a corrupted or truncated frame, and
                // for a chunk group whose members were sealed under two keys. Naming one cause as
                // *the* cause is how a reader stops looking. (Also raised by that review.)
                self.log(&format!(
                    "[kax:relay] could not open a {scope} frame from machine={machine}{session}: \
                     the key this client holds does not open it. A key rotated since the grant was \
                     fetched is the likeliest cause; a corrupted or truncated frame looks the same. \
                     Re-fetching grants once for this scope; this frame is lost.",
                    scope = describe_scope(frame.scope),
                    machine = self.inner.machine_id,
                    session = frame
                        .session_id
                        .as_deref()
                        .map_or_else(String::new, |id| format!(" session={id}")),
                ));
                self.refetch_once();
            }
            return;
        };
        // A failed decode is a **silent drop**, never an error and never a close: the frame
        // boundary's whole contract (`packages/protocol/src/envelope.ts` is a `safeParse`, and
        // `decodeDaemonFrame` turns a failure into `null`). A newer daemon's event type therefore
        // costs a hung request, not a broken connection.
        let Some(event) = decode_daemon_frame(&plain) else {
            return;
        };
        let DaemonEvent::BinaryEnvelope(envelope) = event else {
            self.emit_event(&event);
            return;
        };
        let Some(binary) = from_binary_envelope(envelope) else {
            return;
        };
        // A frame that was never split passes straight through; a chunk is held until its group is
        // whole, then dispatched as the frame it was before the transport divided it (§7.11).
        let complete = {
            let mut reassembler = self
                .inner
                .reassembler
                .lock()
                .expect("reassembler mutex poisoned");
            reassembler.accept(binary)
        };
        let Some(complete) = complete else { return };
        if complete.header.r#type == "transport.peer.admitted" {
            if let Some(id) = complete
                .header
                .session_id
                .as_ref()
                .filter(|id| Some(*id) == frame.session_id.as_ref())
            {
                if let Some(link) = self.inner.link.lock().unwrap().as_mut() {
                    if link.sessions.get(id) == Some(&peer::Admission::Joined) {
                        link.sessions.insert(id.clone(), peer::Admission::Admitted);
                    }
                }
            }
            return;
        }
        // §7.14: a group that rebuilds into a text wrapper is a message, not a payload. It is
        // re-validated here exactly as an ordinary frame is — the bytes came from the same untrusted
        // place — and a `binary.frame` inside one is refused rather than unwrapped, so a text
        // carrier cannot be used to smuggle a second layer past the never-nested rule.
        if is_transport_text(&complete.header) {
            let Some(text) = text_from_frame(&complete) else {
                return;
            };
            let Some(inner) = decode_daemon_frame(&text) else {
                return;
            };
            if matches!(inner, DaemonEvent::BinaryEnvelope(_)) {
                return;
            }
            self.emit_event(&inner);
            return;
        }
        self.emit_binary(&complete);
    }

    /// Whether a fetched grant carries exactly the key its scope's current key replaced -- a stale
    /// fetch trying to roll a rotation back (issue #870). See `Inner::applied_at`.
    fn is_rollback(&self, grant: &KeyGrant) -> bool {
        let previous = match grant.scope {
            FrameScope::Machine => self
                .inner
                .previous_machine_key
                .lock()
                .expect("previous machine key mutex poisoned")
                .clone(),
            FrameScope::Session => self
                .inner
                .previous_session_keys
                .lock()
                .expect("previous session key mutex poisoned")
                .get(grant.session_id.as_deref().unwrap_or_default())
                .cloned(),
        };
        let Some(previous) = previous else {
            return false;
        };
        let Some(sender_curve) = convert_public_key(&grant.sender_public_key) else {
            return false;
        };
        let Ok(recipient_curve) = convert_secret_key(&self.inner.identity.secret_key) else {
            return false;
        };
        let sealed = Sealed {
            nonce: grant.nonce.clone(),
            ciphertext: grant.boxed_key.clone(),
        };
        box_open(&sealed, &sender_curve, &recipient_curve).is_some_and(|key| key == previous)
    }

    /// Unwrap one key grant, or refuse it.
    ///
    /// The pin comparison is a **string** comparison against the base64 the grant carries, not a
    /// comparison of decoded keys, because that is what `relay-client.ts` does
    /// (`grant.senderPublicKey !== pinned`). A pinned key written with different base64 padding
    /// would therefore be refused by both implementations alike, which is the parity that matters:
    /// a Rust port that normalised first would accept a grant the TypeScript refuses.
    ///
    /// **Returns whether a key came out of it.** The caller needs that because a grant that will
    /// not open is no longer, on its own, a diagnosis: since issue #180 a machine seals one box per
    /// live device of a grantee and `GET /machines/{id}/keys` serves every one of them -- the relay
    /// cannot tell which device is asking -- so a human signed in on two machines receives their
    /// *other* machine's box in every batch, and it will never open. Which box is which is only
    /// decidable over the whole batch: see [`Self::fetch_grants`].
    fn accept_grant(&self, grant: &KeyGrant, relay_key: &crate::rest::RelayKeyAnswer) -> bool {
        self.accept_grant_with_cache(grant, relay_key, None, None, None)
    }

    fn accept_grant_with_cache(
        &self,
        grant: &KeyGrant,
        relay_key: &crate::rest::RelayKeyAnswer,
        recipient_curve_cached: Option<Result<&str, ()>>,
        precomputed_senders: Option<&mut HashMap<String, Option<kax_crypto::PrecomputedBox>>>,
        batch_pinned: Option<&mut Option<String>>,
    ) -> bool {
        // Another machine's grant, or one for somebody else: never this client's to open, pin or
        // install. `key.grant` is pushed to the grantee's user room, which every one of their machine
        // transports shares, so this is the ordinary case for a fan-out rather than a hostile one --
        // and without it one machine's key would be pinned, and its keys filed, under another.
        if grant.machine_id != self.inner.machine_id
            || grant.grantee_user_id != self.inner.identity.user_id
        {
            return false;
        }
        let pinned = if let Some(cached_pin) = batch_pinned.as_deref() {
            cached_pin.clone()
        } else {
            self.inner.pinned.clone().or_else(|| {
                self.inner
                    .pins
                    .as_ref()
                    .and_then(|pins| pins.get(&self.inner.machine_id))
            })
        };
        let sealed = Sealed {
            nonce: grant.nonce.clone(),
            ciphertext: grant.boxed_key.clone(),
        };
        let opened = if let (Some(recipient_res), Some(cache)) =
            (recipient_curve_cached, precomputed_senders)
        {
            if let Some(entry) = cache.get(&grant.sender_public_key) {
                let Some(opener) = entry.as_ref() else {
                    self.log(&format!(
                        "[kax:relay] refused a {} key grant from machine={}: its senderPublicKey is not \
                         a usable ed25519 key.",
                        describe_scope(grant.scope),
                        grant.machine_id,
                    ));
                    return false;
                };
                kax_crypto::box_open_precomputed(opener, &sealed)
            } else {
                let Some(sender_curve) = convert_public_key(&grant.sender_public_key) else {
                    cache.insert(grant.sender_public_key.clone(), None);
                    self.log(&format!(
                        "[kax:relay] refused a {} key grant from machine={}: its senderPublicKey is not \
                         a usable ed25519 key.",
                        describe_scope(grant.scope),
                        grant.machine_id,
                    ));
                    return false;
                };
                let Ok(recipient_curve) = recipient_res else {
                    self.log(
                        "[kax:relay] this client's own secret key will not convert to curve25519; no key \
                         grant can be opened. Re-run `kax login`.",
                    );
                    return false;
                };
                let opener = kax_crypto::box_precompute(&sender_curve, recipient_curve).ok();
                let res = opener
                    .as_ref()
                    .and_then(|box_opener| kax_crypto::box_open_precomputed(box_opener, &sealed));
                if let Some(box_opener) = opener {
                    cache.insert(grant.sender_public_key.clone(), Some(box_opener));
                }
                res
            }
        } else {
            let Some(sender_curve) = convert_public_key(&grant.sender_public_key) else {
                self.log(&format!(
                    "[kax:relay] refused a {} key grant from machine={}: its senderPublicKey is not \
                     a usable ed25519 key.",
                    describe_scope(grant.scope),
                    grant.machine_id,
                ));
                return false;
            };
            let Ok(recipient_curve) = convert_secret_key(&self.inner.identity.secret_key) else {
                self.log(
                    "[kax:relay] this client's own secret key will not convert to curve25519; no key \
                     grant can be opened. Re-run `kax login`.",
                );
                return false;
            };
            box_open(&sealed, &sender_curve, &recipient_curve)
        };
        // A relay-sealed key is accepted only after an explicit out-of-band trust decision. The
        // `/relay-key` response itself is relay-controlled metadata and cannot override a machine
        // pin or TOFU state. When `allow_relay_key` is `false` (private workspace, #981), any grant
        // matching an advertised or configured relay key is unconditionally refused — even before
        // TOFU pinning.
        let relay_sealed = if !self.inner.allow_relay_key {
            let matches_configured = self.inner.trusted_relay_public_key.as_deref()
                == Some(grant.sender_public_key.as_str());
            let matches_advertised = matches!(
                relay_key,
                crate::rest::RelayKeyAnswer::Held { public_key, .. }
                    if *public_key == grant.sender_public_key
            );
            if matches_configured || matches_advertised {
                if let Some(pinned) = pinned.as_ref() {
                    if opened.is_some() && grant.sender_public_key != *pinned {
                        self.report_pin_mismatch(grant, pinned);
                    }
                }
                return false;
            }
            false
        } else {
            match relay_key {
                crate::rest::RelayKeyAnswer::Held {
                    public_key,
                    workspace_id,
                    ..
                } if *public_key == grant.sender_public_key => {
                    if self.inner.trusted_relay_workspace_id.as_deref() != Some(workspace_id)
                        || self.inner.trusted_relay_public_key.as_deref() != Some(public_key)
                    {
                        // A known relay key cannot be enrolled as the machine key on first use.
                        return false;
                    }
                    true
                }
                _ => false,
            }
        };
        if let Some(pinned) = pinned.as_ref().filter(|_| !relay_sealed) {
            if grant.sender_public_key != *pinned {
                // A row that does not open was never addressed to this identity -- a fork's own
                // deposit, sealed *to* the machine, or another device's box (#180) -- and is dropped
                // as quietly as any other. One that opens is a key sealed to us by somebody other
                // than the machine we trust: a substitution, or a wrong pin. Loud, because it is not
                // recoverable by retrying and a session that simply never renders is
                // indistinguishable from a transport bug.
                if opened.is_some() {
                    self.report_pin_mismatch(grant, pinned);
                }
                return false;
            }
        }
        let Some(key) = opened else {
            // Not reported here, and that is the change issue #180 forced. The caller decides:
            // [`Self::fetch_grants`] reports a scope only when *nothing* in the batch opened it,
            // and a live push reports only an unstamped grant, which is the one-box-per-user case
            // where a failure to open really does mean this client's identity is not the one the
            // machine sealed to. Reporting here would make the ordinary two-device setup log an
            // alarm about its own identity on every reconnect, once per foreign box, and train the
            // reader to ignore the line that matters.
            return false;
        };
        // Trust on first use (issue #876): the first sender whose grant opens is the machine's key --
        // unless another process established a different one first, which then wins.
        if pinned.is_none() && !relay_sealed {
            // Never pinned on an indeterminate `/relay-key` answer: the sender might be the relay's
            // own key, and a pin of it as the machine's would outlive every later withdrawal.
            if self.inner.pins.is_some() && *relay_key == crate::rest::RelayKeyAnswer::Unknown {
                return false;
            }
            if let Some(pins) = &self.inner.pins {
                match pins.trust(&self.inner.machine_id, &grant.sender_public_key) {
                    Some(trusted) if trusted == grant.sender_public_key => {
                        if let Some(slot) = batch_pinned {
                            *slot = Some(trusted);
                        }
                    }
                    Some(trusted) => {
                        if let Some(slot) = batch_pinned {
                            *slot = Some(trusted.clone());
                        }
                        self.report_pin_mismatch(grant, &trusted);
                        return false;
                    }
                    // Undecided: another process is recording this machine's pin. Refused for now;
                    // the next grant or re-fetch asks again.
                    None => return false,
                }
            }
        }
        match grant.scope {
            FrameScope::Machine => {
                let mut held = self
                    .inner
                    .machine_key
                    .lock()
                    .expect("machine key mutex poisoned");
                // Only a *different* key retires the report. A refresh that hands back the same stale
                // key has not fixed anything, and clearing on it would let the next unopenable frame
                // log and re-fetch again — the storm the guard above exists to stop, reintroduced from
                // the other end. (Raised by an independent review.)
                let changed = held.as_deref() != Some(key.as_str());
                let replaced = if changed { held.replace(key) } else { None };
                drop(held);
                if let Some(replaced) = replaced {
                    *self
                        .inner
                        .previous_machine_key
                        .lock()
                        .expect("previous machine key mutex poisoned") = Some(replaced);
                }
                self.clear_reported_miss(FrameScope::Machine, None);
                if changed {
                    self.clear_reported_unopenable(FrameScope::Machine, None);
                }
            }
            FrameScope::Session => {
                if let Some(session_id) = grant.session_id.clone() {
                    self.clear_reported_miss(FrameScope::Session, Some(&session_id));
                    let mut keys = self
                        .inner
                        .session_keys
                        .lock()
                        .expect("session key mutex poisoned");
                    // As above: same key, same problem, so the report stands.
                    let changed = keys.get(&session_id).map(String::as_str) != Some(key.as_str());
                    let replaced = if changed {
                        keys.insert(session_id.clone(), key)
                    } else {
                        None
                    };
                    drop(keys);
                    if let Some(replaced) = replaced {
                        self.inner
                            .previous_session_keys
                            .lock()
                            .expect("previous session key mutex poisoned")
                            .insert(session_id.clone(), replaced);
                    }
                    if changed {
                        self.clear_reported_unopenable(FrameScope::Session, Some(&session_id));
                    }
                }
            }
        }
        true
    }

    /// A grant this identity could open, from a key other than the pinned one (issue #876).
    fn report_pin_mismatch(&self, grant: &KeyGrant, pinned: &str) {
        let first = self
            .inner
            .reported_key_changes
            .lock()
            .expect("reported key change mutex poisoned")
            .insert(grant.sender_public_key.clone());
        self.log(&format!(
            "[kax:relay] refused a {scope} key grant for machine={machine}{session}: it is sealed \
             by a key this client has not pinned. Either the pinned machine key is wrong or the \
             relay substituted its own.",
            scope = describe_scope(grant.scope),
            machine = grant.machine_id,
            session = grant
                .session_id
                .as_deref()
                .map_or_else(String::new, |id| format!(" session={id}")),
        ));
        if first {
            self.log(&format!(
                "[kax:relay] WARNING: machine {machine} is using a different key than this client \
                 trusted (pinned {pinned}, offered {offered}). A machine's key never changes, so the \
                 relay may be substituting its own; nothing sealed by the new key was accepted. If \
                 the machine was set up again it appears as a new machine.",
                machine = grant.machine_id,
                offered = grant.sender_public_key,
            ));
        }
    }

    /// The **#177 line**: this grant will not open, and nothing else in its batch did either.
    ///
    /// A grant that will not open is the one failure that looks exactly like a machine that is
    /// offline: no key, so every command is dropped upstream and every reply is dropped downstream,
    /// with nothing anywhere naming the cause. It is not a race either -- retrying opens nothing --
    /// so unlike the pin refusal there is no reason to wait for a second opinion.
    fn report_unopenable(&self, grant: &KeyGrant) {
        self.log(&format!(
            "[kax:relay] could not open a {} key grant for machine={}{}: it is sealed to \
             grantee={} and this client's identity cannot unbox it. That device's public key \
             is not the one the machine sealed to — check that this machine's `kax login` \
             identity is the one the relay serves for this user.",
            describe_scope(grant.scope),
            grant.machine_id,
            grant
                .session_id
                .as_deref()
                .map_or_else(String::new, |id| format!(" session={id}")),
            grant.grantee_user_id,
        ));
    }

    /// The same verdict for a run of **session** scopes, said once.
    ///
    /// **Issue #188 is this function's absence.** [`Self::report_unopenable`] is per scope, and a
    /// session grant's scope is per *session*, so a batch is bounded by the number of sessions the
    /// machine has ever run rather than by anything. The acceptance run's machine had 105 of them
    /// and printed 105 lines on every `kax ps`; the diagnosis in the hundredth line is the same
    /// as in the first, and the only thing the other 104 achieve is burying whatever the command
    /// was actually asked to print.
    ///
    /// A few are named because "which sessions" is occasionally the useful half — a client that
    /// opens one session and not its sibling has a different problem from one that opens none —
    /// and the count carries the rest.
    fn report_unopenable_sessions(&self, sessions: &[&str]) {
        const NAMED: usize = 3;
        // Bounded and escaped, like `forwarder.rs`'s `describe_payload_id` and for the same reason:
        // a session id arrives over a socket, so a megabyte-long one is a megabyte-long log line
        // and an embedded newline is a forged second record. Three ids capped at 64 characters each
        // is the whole of what this line needs. (Raised by an independent review.)
        let named = sessions
            .iter()
            .take(NAMED)
            .map(|id| describe_session_id(id))
            .collect::<Vec<_>>()
            .join(", ");
        let rest = sessions.len().saturating_sub(NAMED);
        self.log(&format!(
            "[kax:relay] could not open a session key grant for machine={machine} on {count} \
             session(s) ({named}{more}): they are sealed to a device whose key this client does \
             not hold. Check that this machine's `kax login` identity is the one the relay \
             serves for this user.",
            machine = self.inner.machine_id,
            count = sessions.len(),
            more = if rest == 0 {
                String::new()
            } else {
                format!(" and {rest} more")
            },
        ));
    }

    /// Forget that this scope's missing key was reported, so a key that arrives and is later lost
    /// (a rotation this client did not receive) is reported again rather than suppressed forever.
    /// Whether this is the first unopenable frame reported for the scope.
    fn first_unopenable_for(&self, scope: FrameScope, session_id: Option<&str>) -> bool {
        self.inner
            .reported_unopenable
            .lock()
            .expect("reported unopenable mutex poisoned")
            .insert(Self::miss_key(scope, session_id))
    }

    /// Forget that a scope's frames were unopenable, so a key that arrives and later stops working is
    /// reported again rather than suppressed for the life of the connection.
    fn clear_reported_unopenable(&self, scope: FrameScope, session_id: Option<&str>) {
        self.inner
            .reported_unopenable
            .lock()
            .expect("reported unopenable mutex poisoned")
            .remove(&Self::miss_key(scope, session_id));
    }

    fn clear_reported_miss(&self, scope: FrameScope, session_id: Option<&str>) {
        self.inner
            .reported_misses
            .lock()
            .expect("reported miss mutex poisoned")
            .remove(&Self::miss_key(scope, session_id));
    }

    /// `GET /machines/:id/keys`, and accept everything that unwraps.
    ///
    /// Settles the commands waiting on a session key against what it found, and answers whether
    /// one of them was held after this fetch began — in which case another fetch is owed. See
    /// [`Self::release_awaiting`].
    async fn fetch_grants(&self) -> bool {
        let started = self.inner.grant_clock.fetch_add(1, Ordering::SeqCst) + 1;
        // No token here: `RelayRest` presents its shared one, replaced before it expires and once on
        // a `401`. A re-fetch on a key miss can run long after the connect that minted the last one.
        let generation = self
            .inner
            .relay_key_generation
            .fetch_add(1, Ordering::SeqCst)
            + 1;
        let grants = match self.inner.rest.key_grants().await {
            Ok(grants) => grants,
            Err(err) => {
                // `key_grants` turns every other status refusal into an empty list, so reaching here
                // means the request did not happen, no token could be minted, or the relay kept
                // refusing this principal after a fresh one — each worth a line, because the
                // connection it was made beside is up.
                self.log(&format!("[kax:relay] could not fetch key grants: {err}"));
                // Settled as a fetch that found nothing. Treating a failure as "not answered yet"
                // would re-fetch at once, and against a relay that keeps failing that is a loop.
                return self.release_awaiting(Some(started));
            }
        };
        // **Per scope, over the whole batch.** A user signed in on two machines is served both
        // machines' boxes here, so one failure per scope is the normal shape of a *working*
        // two-device setup and says nothing on its own. What does say something is a scope for
        // which every box failed: this client's identity opens nothing the machine sealed, which is
        // #177's silent failure exactly. Reported once per scope, naming the first box that failed.
        //
        // This is also the reason nothing is lost by a live push staying quiet about a stamped
        // grant. Every route into "no key" leads back here: `connect` fetches, a reconnect
        // re-fetches, and both `emit_frame` and `on_frame` call `refetch_once` on a miss.
        // Read *after* the batch, so the answer that judges it is at least as fresh as it, and the
        // batch is judged against this answer rather than whatever a concurrent fetch stored. The
        // shared field (for live pushes) takes it only if no newer fetch already stored one.
        let has_pin = self.inner.pinned.is_some()
            || self
                .inner
                .pins
                .as_ref()
                .and_then(|pins| pins.get(&self.inner.machine_id))
                .is_some();
        let relay_key = if self.inner.allow_relay_key || !has_pin {
            self.inner.rest.relay_key_answer().await
        } else {
            crate::rest::RelayKeyAnswer::Absent
        };
        {
            let mut held = self
                .inner
                .relay_key
                .lock()
                .expect("relay key mutex poisoned");
            if generation > held.0 {
                *held = (generation, relay_key.clone());
            }
        }
        self.with_grant_worker(move |client, applied| {
            client.apply_grant_batch(&grants, &relay_key, started, applied);
        })
        .await;
        self.release_awaiting(Some(started))
    }

    /// Share grant ordering with the application code and let close wait for any started file I/O.
    async fn with_grant_worker<T: Send + 'static>(
        &self,
        apply: impl FnOnce(&Self, &mut HashMap<String, u64>) -> T + Send + 'static,
    ) -> Option<T> {
        let mut applied = Arc::clone(&self.inner.applied_at).lock_owned().await;
        let client = self.clone();
        match tokio::task::spawn_blocking(move || {
            client.client()?;
            Some(apply(&client, &mut applied))
        })
        .await
        {
            Ok(result) => result,
            Err(error) => {
                if error.is_panic() {
                    self.log("[kax:relay] a key grant worker panicked");
                }
                None
            }
        }
    }

    fn apply_grant_batch(
        &self,
        grants: &[KeyGrant],
        relay_key: &crate::rest::RelayKeyAnswer,
        started: u64,
        applied: &HashMap<String, u64>,
    ) {
        let mut opened: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut failed: Vec<&KeyGrant> = Vec::new();
        let recipient_curve = convert_secret_key(&self.inner.identity.secret_key).ok();
        let recipient_ref = recipient_curve.as_deref().ok_or(());
        let mut precomputed_senders: HashMap<String, Option<kax_crypto::PrecomputedBox>> =
            HashMap::new();
        // Read the machine pin once per batch directly from the trust store (and update it if
        // TOFU records a pin mid-batch) so opening 200 grants does 1 trust-store read instead of
        // 200, without caching pin state across calls.
        let mut batch_pinned = self.inner.pinned.clone().or_else(|| {
            self.inner
                .pins
                .as_ref()
                .and_then(|pins| pins.get(&self.inner.machine_id))
        });
        for grant in grants {
            let scope_key = Self::miss_key(grant.scope, grant.session_id.as_deref());
            if applied.get(&scope_key).is_some_and(|at| *at > started) || self.is_rollback(grant) {
                opened.insert(scope_key);
                continue;
            }
            let accepted = self.accept_grant_with_cache(
                grant,
                relay_key,
                Some(recipient_ref),
                Some(&mut precomputed_senders),
                Some(&mut batch_pinned),
            );
            if accepted {
                opened.insert(scope_key);
            } else {
                failed.push(grant);
            }
        }
        self.report_batch_verdict(grants, &opened, &failed);
    }

    /// What one fetch is worth saying: **at most one line per scope kind**, and nothing at all
    /// about a row that is history rather than a fault.
    ///
    /// Issue #188 is the two ways the per-scope rule above fails to bound anything.
    ///
    /// 1. *Per scope* means per **session** for a session grant, so a machine that has run a
    ///    hundred sessions produces a hundred verdicts. Collapsed here into one line
    ///    ([`Self::report_unopenable_sessions`]); the machine scope, which is the fatal one, keeps
    ///    its own.
    ///
    /// 2. A grant written before issue #180 carries no `granteeDeviceId` and was sealed to
    ///    whichever device enrolled first. **No amount of re-publishing repairs it** — the relay
    ///    cannot open a box to re-seal it, and the machine no longer holds an ended session's key
    ///    — so on a second device it is permanently unopenable *by construction*, for every
    ///    session that machine has ever run. Those rows are not swept either, and deliberately:
    ///    `KeyGrant` is what `grantUnwrapsFor` (`services/api/internal/relay/archive.go`) hands a
    ///    grantee to unwrap the chunk keys of a **finished** session's transcript, so deleting the
    ///    grants of dead sessions would trade a noisy log for archives the device that *can* read
    ///    them can no longer open. Ignore, not prune: they are suppressed here instead.
    ///
    /// The suppression in (2) needs evidence rather than a guess, because an unstamped grant that
    /// will not open is also the genuine one-box-per-user failure #177 was about. Two facts in the
    /// same batch supply it: something in this batch **did** open (so this client's identity is not
    /// the problem), and something in it is **stamped** (so this machine does write per-device
    /// grants now, and an unstamped row is one it wrote before it learnt to). Without both, every
    /// failure is reported exactly as before.
    fn report_batch_verdict(
        &self,
        grants: &[KeyGrant],
        opened: &std::collections::HashSet<String>,
        failed: &[&KeyGrant],
    ) {
        // The floor under the suppression: a batch that opened *nothing* is #177 whatever the rows
        // look like, and is always reported. Without it, a client whose identity opens none of a
        // machine's grants could be silenced by the machine happening to have one stamped row.
        let opened_something = !opened.is_empty();
        let publisher_stamps = grants.iter().any(|grant| grant.grantee_device_id.is_some());
        let mut reported: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut sessions: Vec<&str> = Vec::new();
        for grant in failed {
            let scope_key = Self::miss_key(grant.scope, grant.session_id.as_deref());
            if opened.contains(&scope_key) {
                continue;
            }
            // **Never for the machine scope**, and that is not symmetry for its own sake: a machine
            // key that will not open is the total failure — no machine-scope command goes out and
            // no session-less reply comes back — and there is exactly *one* machine scope, so
            // saying so costs one line however long this machine's history is. The noise this
            // suppression exists for is per-session and only per-session. (Raised by an independent
            // review, which found the batch shape that hid it: a stamped session grant that opens
            // beside a legacy machine grant that does not.)
            let legacy_session =
                grant.scope == FrameScope::Session && grant.grantee_device_id.is_none();
            if opened_something && publisher_stamps && legacy_session {
                continue;
            }
            if !reported.insert(scope_key) {
                continue;
            }
            match grant.scope {
                FrameScope::Machine => self.report_unopenable(grant),
                FrameScope::Session => {
                    sessions.push(grant.session_id.as_deref().unwrap_or("(unnamed)"));
                }
            }
        }
        if !sessions.is_empty() {
            self.report_unopenable_sessions(&sessions);
        }
    }

    /// One grant re-fetch per miss burst, spawned because the miss is discovered on a synchronous
    /// path.
    ///
    /// Without the one-shot flag a stream of frames for a session this client holds no key for is a
    /// stream of REST calls — and that is the *normal* shape of the miss, since the frames keep
    /// arriving while the fetch is in flight.
    fn refetch_once(self: &RelayTransportClient) {
        if self.inner.refetching.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            // Again while a command waiting on a key was held after the last fetch began: that fetch
            // cannot have seen a grant published after it, and its "no key" is not an answer.
            while me.fetch_grants().await {}
            // Allow another re-fetch once this one settles.
            me.inner.refetching.store(false, Ordering::SeqCst);
            // A command held between the last fetch settling and the flag clearing found a fetch
            // "in flight" and started none; without this it would wait for an unrelated one.
            if me.awaiting_key_count() > 0 {
                me.refetch_once();
            }
        });
    }

    // ------------------------------------------------------------------ the event loop

    async fn stop_link(&self) {
        let link = self.inner.link.lock().unwrap().take();
        if let Some(link) = link {
            link.stop().await;
        }
    }

    async fn serve(self: RelayTransportClient, mut events: RelayEvents, generation: u64) {
        while let Some(event) = events.recv().await {
            if generation != self.inner.generation.load(Ordering::SeqCst) {
                return;
            }
            match event {
                RelayEvent::Frame(frame) => self.on_frame(&frame),
                RelayEvent::Event { name, data } => self.on_named_event(&name, data).await,
                // The room replay for a *later* connection has finished. Room membership is the
                // relay client's to restore; the grants are this layer's, and a machine that
                // rotated a session key while this client was away has published a new one.
                RelayEvent::Reconnected { rejoined, .. } => {
                    if let Some(link) = self.inner.link.lock().unwrap().as_ref() {
                        link.set_online(
                            rejoined.contains(&format!("machine:{}", self.inner.machine_id)),
                        );
                    }
                    if self.fetch_grants().await {
                        self.refetch_once();
                    }
                }
                RelayEvent::Closed(cause) => {
                    self.stop_link().await;
                    if generation != self.inner.generation.load(Ordering::SeqCst) {
                        return;
                    }
                    self.on_closed(&cause);
                    return;
                }
                RelayEvent::Ready(_) => {}
                RelayEvent::Disconnected { .. } | RelayEvent::Terminal { .. } => {
                    if let Some(link) = self.inner.link.lock().unwrap().as_mut() {
                        link.sessions.retain(|_, v| *v == peer::Admission::Denied);
                        link.set_online(false);
                    }
                }
                RelayEvent::Signal(signal) => {
                    if let Some(link) = self.inner.link.lock().unwrap().as_ref() {
                        link.signal(*signal);
                    }
                }
                RelayEvent::Malformed { name } => {
                    self.log(&format!(
                        "[kax:relay] dropped a malformed `{name}` from the relay"
                    ));
                }
            }
        }
        if generation != self.inner.generation.load(Ordering::SeqCst) {
            return;
        }
        self.stop_link().await;
        if generation != self.inner.generation.load(Ordering::SeqCst) {
            return;
        }
        // The driver's channel closed without a `Closed` event — it was dropped rather than shut
        // down. Nothing further can arrive, so a caller waiting on `on_close` has to hear it here
        // or never.
        self.announce_close(TransportCloseInfo {
            code: None,
            reason: Some("the relay connection ended".to_owned()),
        });
    }

    async fn on_named_event(&self, name: &str, data: Option<Value>) {
        match name {
            "presence" => {
                // Plaintext: presence is relay state, not machine state, so it is not sealed. A
                // payload that fails its schema is dropped in silence, as `Presence.safeParse` does.
                if let Some(presence) =
                    data.and_then(|data| serde_json::from_value::<Presence>(data).ok())
                {
                    self.emit_event(&DaemonEvent::Presence(presence));
                }
            }
            "key.grant" => {
                // `relay-client.ts` reads `(raw as { grant?: unknown })?.grant` and validates
                // **only** the grant — never the envelope around it. Deserializing `KeyGrantEvent`
                // here would additionally require its `type` member, so a relay that pushed
                // `{grant: …}` alone would have every grant refused. Kept loose deliberately.
                let Some(grant) = data
                    .as_ref()
                    .and_then(|data| data.get("grant"))
                    .and_then(|grant| serde_json::from_value::<KeyGrant>(grant.clone()).ok())
                else {
                    return;
                };
                // An **unstamped** grant is the one-box-per-user case, where a failure to open
                // is this client's identity being wrong and there is no batch to weigh it
                // against. A stamped one is one of a set, and the set does not arrive together --
                // the relay pushes each grant as the machine publishes it -- so it is left to the
                // batch fetch, which the miss on the next frame or command provokes.
                let scope = grant.scope;
                let accepted = self
                    .with_grant_worker(move |client, applied| {
                        let current = client
                            .inner
                            .relay_key
                            .lock()
                            .expect("relay key mutex poisoned")
                            .1
                            .clone();
                        let accepted = client.accept_grant(&grant, &current);
                        if accepted {
                            let at = client.inner.grant_clock.fetch_add(1, Ordering::SeqCst) + 1;
                            applied.insert(
                                Self::miss_key(grant.scope, grant.session_id.as_deref()),
                                at,
                            );
                        }
                        if !accepted && grant.grantee_device_id.is_none() {
                            client.report_unopenable(&grant);
                        }
                        accepted
                    })
                    .await;
                if accepted == Some(true) && scope == FrameScope::Session {
                    // What was typed before this key arrived goes out now, in order.
                    self.release_awaiting(None);
                }
            }
            _ => {
                let handlers: Vec<RelayEventHandler> = self
                    .inner
                    .handlers
                    .lock()
                    .expect("handler mutex poisoned")
                    .relay
                    .iter()
                    .map(|(_, handler)| Arc::clone(handler))
                    .collect();
                for handler in handlers {
                    handler(name, data.as_ref());
                }
            }
        }
    }

    /// The connection is finished. Which endings are *news* is the whole of this decision.
    ///
    /// Deliberately narrow, and for `relay-client.ts`'s reason: the relay client reconnects by
    /// itself and **queues commands while it is down**, so a transport blip loses nothing. Reporting
    /// one as a closed connection would tear this client down, discard that queue and replace a
    /// self-healing outage with a redial. So only a *terminal* ending is announced — and a
    /// [`CloseCause::Requested`] is [`SessionTransport::close`], which is not news either.
    fn on_closed(&self, cause: &CloseCause) {
        if matches!(cause, CloseCause::Requested) {
            return;
        }
        let relay_said_no = matches!(
            cause,
            CloseCause::Protocol(_)
                | CloseCause::Unauthorized
                | CloseCause::Revoked
                | CloseCause::Fenced
                | CloseCause::ProtocolMismatch
        );
        self.announce_close(TransportCloseInfo {
            code: None,
            reason: Some(if relay_said_no {
                // The TypeScript's exact string for a server-initiated disconnect.
                "the relay closed this connection".to_owned()
            } else {
                // Everything reconnection could not save: a refused certificate, an unmintable
                // token, a transport fault with redialling turned off. `relay-client.ts` has no
                // equivalent — socket.io retries these forever — so there is no string to match,
                // and naming the cause beats reporting them all as the relay's doing.
                format!("the relay connection ended: {cause:?}")
            }),
        });
    }

    fn announce_close(&self, info: TransportCloseInfo) {
        if self.inner.close_announced.swap(true, Ordering::SeqCst) {
            return;
        }
        let handlers: Vec<CloseHandler> = self
            .inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .close
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(&info);
        }
    }

    // ------------------------------------------------------------------ plumbing

    fn emit_event(&self, event: &DaemonEvent) {
        let handlers: Vec<EventHandler> = self
            .inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .events
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(event);
        }
    }

    fn emit_binary(&self, frame: &BinaryFrameMessage) {
        let handlers: Vec<BinaryHandler> = self
            .inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .binary
            .iter()
            .map(|(_, handler)| Arc::clone(handler))
            .collect();
        for handler in handlers {
            handler(frame);
        }
    }

    fn client(&self) -> Option<RelayClient> {
        self.inner
            .client
            .lock()
            .expect("client mutex poisoned")
            .clone()
    }

    fn log(&self, line: &str) {
        (self.inner.log)(line);
    }

    /// `Weak`, because a caller may drop the transport before it drops the subscription.
    fn unsubscriber(
        &self,
        id: u64,
        pick: fn(&mut Handlers) -> &mut dyn HandlerList,
    ) -> Subscription {
        let handlers = Arc::downgrade(&self.inner.handlers);
        Subscription::new(move || {
            if let Some(handlers) = handlers.upgrade() {
                let mut handlers = handlers.lock().expect("handler mutex poisoned");
                pick(&mut handlers).remove(id);
            }
        })
    }
}

/// Erases the element type of the four handler vectors so one unsubscribe closure serves all of
/// them, as [`crate::multi_machine`] does for the same reason.
trait HandlerList {
    fn remove(&mut self, id: u64);
}

impl<T> HandlerList for Vec<(u64, T)> {
    fn remove(&mut self, id: u64) {
        self.retain(|(held, _)| *held != id);
    }
}

impl SessionTransport for RelayTransportClient {
    /// Authenticate, dial, join the machine room, and unwrap whatever grants are already published.
    ///
    /// Every step is a way to fail a connection that TCP and TLS both completed, which is what
    /// [`ClientError::Refused`] exists for.
    fn connect(&self) -> BoxFuture<'_, Result<(), ClientError>> {
        Box::pin(async move {
            let refused = |detail: String| ClientError::Refused {
                url: self.inner.rest.relay_url().to_owned(),
                detail,
            };
            // One authentication per connect. Minting through `RelayRest` also makes it the token
            // the REST call beside this socket (`/machines/:id/keys`) presents, until it is due for
            // replacement.
            let token = self
                .inner
                .rest
                .authenticate()
                .await
                .map_err(|err| refused(err.to_string()))?;

            let tokens = MintedOnce {
                minted: Mutex::new(Some(token)),
                rest: self.inner.rest.clone(),
            };
            let (client, _principal, events) =
                RelayClient::connect(self.inner.relay_client_options.clone(), tokens)
                    .await
                    .map_err(|err| refused(format!("{err:?}")))?;
            *self.inner.client.lock().expect("client mutex poisoned") = Some(client.clone());
            // A reconnect through this same handle is a fresh connection whose ending is news
            // again.
            self.inner.close_announced.store(false, Ordering::SeqCst);

            let joined = match client.join_machine(self.inner.machine_id.clone()).await {
                Ok(joined) => joined,
                Err(err) => {
                    client.close().await;
                    *self.inner.client.lock().expect("client mutex poisoned") = None;
                    return Err(refused(err.to_string()));
                }
            };
            if !joined {
                client.close().await;
                *self.inner.client.lock().expect("client mutex poisoned") = None;
                return Err(refused("machine.join denied".to_owned()));
            }

            if self.fetch_grants().await {
                self.refetch_once();
            }
            if !self.has_machine_key() {
                // The connection is up, the room was joined, and this client still cannot seal a
                // single machine-scoped command — which is every command a fresh `spawn` sends.
                // Not an error: the machine may simply not have published yet, and the grant push
                // heals that within a round trip. But it is the *only* moment at which the
                // difference between "not yet" and "never" is cheap to look for, so it is named
                // here rather than discovered later as a session that never starts (issue #177).
                self.log(&format!(
                    "[kax:relay] connected to machine={} with no machine key: no usable \
                     machine-scope grant was published for this client. Commands sent before one \
                     arrives are dropped.",
                    self.inner.machine_id,
                ));
            }
            let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
            self.stop_link().await;
            if self.inner.peer_factory.is_some() {
                *self.inner.link.lock().unwrap() = Some(peer::Link::start(&self.inner, client));
            }
            tokio::spawn(self.clone().serve(events, generation));
            Ok(())
        })
    }

    fn try_send_spawn(&self, command: &ClientCommand) -> bool {
        matches!(command, ClientCommand::SessionSpawn(s) if s.machine_id == self.inner.machine_id)
            && serde_json::to_value(command).is_ok_and(|value| self.emit_frame(&value))
    }

    fn send(&self, command: &ClientCommand) {
        let Ok(mut value) = serde_json::to_value(command) else {
            return;
        };
        if let ClientCommand::SessionAttach(attach) = command {
            if self.inner.peer_factory.is_some() {
                value["peerLive"] = Value::Bool(true);
            }
            let Some(client) = self.client() else { return };
            let me = self.clone();
            let session_id = attach.session_id.clone();
            // The gate opens **here**, synchronously, before the join is spawned: a `session.input`
            // sent on this same task microseconds later must find it. See
            // [`Self::hold_until_joined`] — issue #183.
            //
            // `or_default`, not `insert`: a second attach for a session already joining must not
            // discard what the first one is holding.
            self.inner
                .joining
                .lock()
                .expect("joining mutex poisoned")
                .entry(session_id.clone())
                .or_default();
            // Join the room **first**: replayed events broadcast to the room, so membership must
            // precede the frame. `relay-client.ts` gets this ordering from an ack callback; here it
            // is an awaited join in a spawned task, which is the same ordering.
            tokio::spawn(async move {
                // Socket-only clients retain the legacy behavior: the relay answers `false` for
                // "no such machine", "not yours" and "the database blinked" alike, and the frame is
                // this client's only way to find out which. `relay-client.ts` ignores the ack's
                // value for the same reason — it uses the callback only for its timing.
                //
                // It is also not a reason to withhold what is held: `join_session` is bounded by the
                // client's ack timeout and answers `Err` rather than hanging, so the gate opens on
                // every outcome. A fix that stranded a user's input on a denied join would be a
                // worse failure than the one it replaced.
                //
                // **But it is said out loud**, and that is the half a first draft of this fix left
                // out: everything released after a refused join goes to a room the relay will not
                // forward it from, so without this line the release is the same silent loss #183 is
                // about, merely moved. (Raised by an independent review.)
                let joined = client.join_session(session_id.clone()).await;
                if let Some(link) = me.inner.link.lock().unwrap().as_mut() {
                    link.sessions.insert(
                        session_id.clone(),
                        if matches!(joined, Ok(true)) {
                            peer::Admission::Joined
                        } else {
                            peer::Admission::Denied
                        },
                    );
                }
                if !matches!(joined, Ok(true)) {
                    if me.inner.peer_factory.is_some() {
                        let held = me.inner.joining.lock().unwrap().remove(&session_id);
                        if held.as_ref().is_some_and(|h| h.leave_after_flush) {
                            me.forget_admission(&session_id);
                        }
                        me.join_error(&session_id, &value);
                        if let Some(held) = held {
                            for frame in held.frames {
                                if frame.get("clientMsgId").is_some() {
                                    me.join_error(&session_id, &frame);
                                }
                            }
                        }
                        me.log(&format!("[kax:relay] session={session_id} join failed; dropping attach and pending commands"));
                        return;
                    }
                    me.log(&format!(
                        "[kax:relay] the relay did not admit this client to session={session_id}'s \
                         room ({outcome}). The attach and anything typed before it settled are sent \
                         anyway and will be discarded by the relay: it forwards a session-scoped \
                         frame only from a member of that room. Check that the session still exists \
                         and that this account may read it.",
                        outcome = match &joined {
                            Ok(_) => "denied".to_owned(),
                            Err(err) => format!("{err}"),
                        },
                    ));
                }
                me.emit_frame_now(&value);
                me.flush_joined(&session_id);
            });
            return;
        }
        if let ClientCommand::SessionDetach(detach) = command {
            let session_id = detach.session_id.clone();
            // Owed rather than sent when a join for this session is still in flight — see
            // [`Held::leave_after_flush`]. Recorded **before** the frame is emitted, because
            // `emit_frame` may hold that frame under the same lock and the two decisions have to
            // agree about whether a gate exists.
            let deferred = {
                let mut joining = self.inner.joining.lock().expect("joining mutex poisoned");
                match joining.get_mut(&session_id) {
                    Some(held) => {
                        held.leave_after_flush = true;
                        true
                    }
                    None => false,
                }
            };
            if !deferred {
                self.forget_admission(&session_id);
            }
            self.emit_frame(&value);
            if deferred {
                return;
            }
            let Some(client) = self.client() else { return };
            tokio::spawn(async move {
                let _ = client.leave_session(session_id).await;
            });
            return;
        }
        self.emit_frame(&value);
    }

    fn on_event(&self, handler: EventHandler) -> Subscription {
        let id = self.inner.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .events
            .push((id, handler));
        self.unsubscriber(id, |handlers| &mut handlers.events)
    }

    fn on_close(&self, handler: CloseHandler) -> Subscription {
        let id = self.inner.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .close
            .push((id, handler));
        self.unsubscriber(id, |handlers| &mut handlers.close)
    }

    fn on_binary(&self, handler: BinaryHandler) -> Option<Subscription> {
        let id = self.inner.next_handler_id.fetch_add(1, Ordering::Relaxed);
        self.inner
            .handlers
            .lock()
            .expect("handler mutex poisoned")
            .binary
            .push((id, handler));
        Some(self.unsubscriber(id, |handlers| &mut handlers.binary))
    }

    fn send_binary(&self, header: &BinaryFrameHeader, payload: &[u8]) -> bool {
        if self.client().is_none() {
            return false;
        }
        let envelope = to_binary_envelope(header.clone(), payload);
        let Ok(value) = serde_json::to_value(&envelope) else {
            return false;
        };
        self.emit_frame(&value)
    }

    fn transport_info(&self) -> TransportInfo {
        TransportInfo {
            mode: if self
                .inner
                .link
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|link| link.outbound.is_open())
            {
                TransportMode::P2p
            } else {
                TransportMode::Relay
            },
            relay_only: self.inner.relay_only,
        }
    }

    /// **True, and issue #181 is this line.** A session's events are broadcast to `session:<id>`
    /// and the only thing that joins that room is the `SessionAttach` branch of [`Self::send`]. A
    /// client that spawned the session is not in it, hears nothing, and has every session-scoped
    /// command it sends dropped by the relay without an ack or a log.
    fn session_events_require_attach(&self) -> bool {
        true
    }

    /// A session key, unwrapped from a grant the machine published for that session.
    ///
    /// Read rather than minted: this client cannot create one, and a machine publishes a grant only
    /// for a session it serves. `false` for a session that has ended is therefore permanent, which is
    /// the whole reason a caller is asking.
    fn session_scope_ready(&self, session_id: &str) -> bool {
        self.inner
            .session_keys
            .lock()
            .expect("session key mutex poisoned")
            .contains_key(session_id)
    }

    fn close(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            // **Before anything is torn down**, and before the disconnect above stops being news: a
            // frame waiting on its room join has been accepted from the caller but is not yet on the
            // wire, and the join task needs both the client and the gate to still be here to put it
            // there. See [`JOIN_DRAIN`].
            self.drain_joins().await;
            // From here on a disconnect is the answer to this call, not news.
            self.inner.close_announced.store(true, Ordering::SeqCst);
            self.inner.generation.fetch_add(1, Ordering::SeqCst);
            self.stop_link().await;
            // Half-assembled transfers must not outlive the transport: a group id is unique only
            // within one sender, and the next connection's sender numbers from zero.
            self.inner
                .reassembler
                .lock()
                .expect("reassembler mutex poisoned")
                .reset();
            let client = self
                .inner
                .client
                .lock()
                .expect("client mutex poisoned")
                .take();
            // A worker that saw the client may still be persisting a pin. Later workers see
            // that the client has been taken and skip application.
            drop(self.inner.applied_at.lock().await);
            if let Some(client) = client {
                client.close().await;
            }
        })
    }
}

/// The relay client's [`TokenSource`]: spend the token `connect` already minted on the first
/// attempt, then mint a fresh one per attempt after that.
///
/// The first-attempt reuse is `relay-client.ts`'s, and its comment says why: authenticating twice in
/// a row to open one connection is two extra round trips on every client start. Every later mint
/// goes through the same `RelayRest` the REST calls use, so it becomes their token too.
struct MintedOnce {
    minted: Mutex<Option<String>>,
    rest: RelayRest,
}

impl std::fmt::Debug for MintedOnce {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MintedOnce").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl TokenSource for MintedOnce {
    async fn token(&self) -> Result<String, String> {
        if let Some(token) = self
            .minted
            .lock()
            .expect("minted token mutex poisoned")
            .take()
        {
            return Ok(token);
        }
        self.rest
            .authenticate()
            .await
            .map_err(|err| err.to_string())
    }

    /// The possession proof (#153), delegated to the same `RelayRest` that mints the token — which
    /// is where the machine key already lives. A machine uplink is challenged on every connection,
    /// so this runs as often as `token` does.
    async fn prove_possession(&self, nonce: &str) -> Result<kax_relay_client::Proof, String> {
        self.rest
            .prove_possession(nonce)
            .map_err(|err| err.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shapes `scope_of` has to tell apart, including the sessionless commands a three-name
    /// list used to drop.
    #[test]
    fn the_scope_is_read_from_the_command_or_from_a_binary_header() {
        let scope = |value: serde_json::Value| RelayTransportClient::scope_of(&value);

        assert_eq!(
            scope(serde_json::json!({"type":"session.list"})),
            (FrameScope::Machine, None)
        );
        assert_eq!(
            scope(serde_json::json!({"type":"client.hello"})),
            (FrameScope::Machine, None)
        );
        assert_eq!(
            scope(serde_json::json!({"type":"session.spawn","machineId":"m-1"})),
            (FrameScope::Machine, None)
        );
        assert_eq!(
            scope(serde_json::json!({"type":"session.input","sessionId":"s-1"})),
            (FrameScope::Session, Some("s-1".to_owned()))
        );
        // A binary frame routes on its header, one field further in...
        assert_eq!(
            scope(serde_json::json!({
                "type":"binary.frame",
                "header":{"type":"fs.readFile.chunk","requestId":"r","sessionId":"s-2"},
                "payloadB64":""
            })),
            (FrameScope::Session, Some("s-2".to_owned()))
        );
        // ...and a headerless one is machine-scoped, not session-scoped with a null id — which is
        // the frame shape the relay's own schema rejects.
        assert_eq!(
            scope(serde_json::json!({
                "type":"binary.frame",
                "header":{"type":"fs.readFile.chunk","requestId":"r"},
                "payloadB64":""
            })),
            (FrameScope::Machine, None)
        );
        /*
          The commands the old three-name list dropped. Every one of these is sessionless and
          machine-addressed by the pool, so session scope with no id sealed under a key that does
          not exist was silence in both directions: nothing sent, nothing logged, and the caller
          waiting out its own deadline. `fs.roots` is the one that was reported.
        */
        for sessionless in [
            serde_json::json!({"type":"fs.roots","machineId":"m-1","requestId":"r-1"}),
            serde_json::json!({"type":"fs.listDir","machineId":"m-1","path":"/","requestId":"r-2"}),
            serde_json::json!({"type":"project.list"}),
            serde_json::json!({"type":"worktree.list","projectId":"p-1"}),
            serde_json::json!({"type":"request.cancel","requestId":"r-3","machineId":"m-1"}),
            serde_json::json!({"type":"daemon.info"}),
        ] {
            let kind = sessionless["type"].as_str().unwrap().to_owned();
            assert_eq!(
                scope(sessionless),
                (FrameScope::Machine, None),
                "{kind} names no session"
            );
        }
    }
}
