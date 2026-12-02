//! The daemon-side peer, on `webrtc-rs` where the TypeScript has `node-datachannel`.
//!
//! Port of `packages/transport/src/webrtc/node-peer.ts`. `browser-peer.ts` is **not** ported: it
//! wraps the webview's native `RTCPeerConnection`, an object that does not exist in a Rust process,
//! and a "Rust browser peer" would just be a second daemon peer wearing the browser's name.
//!
//! # These are two different WebRTC implementations, and that is the risk
//!
//! `node-datachannel` is a native addon over **libdatachannel** (C++). `webrtc-rs` is an
//! independent pure-Rust stack. The P2P spike established that a `webrtc-rs` peer round-trips a
//! real protocol message with real headless Chromium
//! (`2026-06-10-p2p-spike-findings.md` Track B) — but `2026-08-06-rust-engine-port-evaluation.md`
//! §4.2 downgraded that from "low risk" to "medium" on the grounds that one Chromium round trip is
//! feasibility, not production parity, and that grading is the right one to carry into this file.
//!
//! What this port **checked** and what it **did not** is listed in the crate root
//! ([`crate`] — "What was and was not exercised"). Nothing in this module claims a behaviour that
//! was not either exercised or read out of `webrtc-rs`'s own source.
//!
//! # ICE server conversion: the TypeScript's function is a workaround this backend does not need
//!
//! `toNdcIceServers` decomposes `turn:host:port?transport=tcp` into
//! `{hostname, port, username, password, relayType}` because node-datachannel's config wants the
//! parts, and because the string form `turn:user:pass@host` cannot carry a coturn username
//! unambiguously (they contain `:` — `expiry:principal`).
//!
//! `webrtc-rs`'s [`RTCIceServer`] takes the WHATWG shape directly: `urls` with their scheme,
//! `username`, `credential`. So the decomposition is *not* ported. What **is** ported is the
//! accept/reject boundary around it, because that is the part with behaviour: an unparseable url is
//! skipped, and a TURN url with no credentials is skipped rather than passed through to fail later.
//! Dropping those two rules would change which servers a peer gathers against, which is a
//! connectivity difference, not a cosmetic one. See [`usable_ice_servers`].

use std::sync::{Arc, Weak};

use cadre_protocol::generated::IceServer;
use tokio::sync::{mpsc, Mutex};
use webrtc::api::setting_engine::SctpMaxMessageSize;
use webrtc::api::APIBuilder;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;

use crate::chunking::MAX_DATACHANNEL_MESSAGE_BYTES;
use crate::types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, PeerRole,
    RtcDataPeer,
};

/// One parsed ICE url, or `None` when the TypeScript's regex would not have matched.
///
/// The TypeScript pattern is
/// `^(stun|stuns|turn|turns):([^:?/]+)(?::(\d+))?(\?transport=(udp|tcp))?$`. Hand-parsed here
/// rather than with a regex engine, for the reason the Cargo.toml records. The pieces are returned
/// so that the *decision* (usable / not) can be made without them being needed for the config.
#[derive(Debug, PartialEq, Eq)]
struct IceUrl {
    scheme: &'static str,
    is_turn: bool,
}

fn parse_ice_url(url: &str) -> Option<IceUrl> {
    let (scheme, rest) = url.split_once(':')?;
    let (scheme, is_turn) = match scheme {
        "stun" => ("stun", false),
        "stuns" => ("stuns", false),
        "turn" => ("turn", true),
        "turns" => ("turns", true),
        _ => return None,
    };
    // `([^:?/]+)` — the host, at least one character, none of them `:`, `?` or `/`.
    let host_end = rest.find([':', '?', '/']).unwrap_or(rest.len());
    if host_end == 0 {
        return None;
    }
    let mut tail = &rest[host_end..];
    // `(?::(\d+))?` — an optional all-digits port.
    if let Some(port) = tail.strip_prefix(':') {
        let digits_end = port
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(port.len());
        if digits_end == 0 {
            return None; // a colon with no digits after it: the regex would not match
        }
        tail = &port[digits_end..];
    }
    // `(\?transport=(udp|tcp))?$` — nothing else may follow.
    match tail {
        "" | "?transport=udp" | "?transport=tcp" => Some(IceUrl { scheme, is_turn }),
        _ => None,
    }
}

/// Filter the protocol's ICE servers down to the ones this peer can actually use.
///
/// Two rules, both ported from `toNdcIceServers` because both are behaviour:
///
/// - an unparseable url is **skipped**, not passed through — the TypeScript's `if (!match) continue`;
/// - a `turn:`/`turns:` url on a server with no `username`/`credential` is **skipped** — "TURN
///   without creds is unusable", and handing it to the backend anyway would turn a config problem
///   into a gathering timeout.
///
/// A server whose urls all get skipped contributes nothing, so it is dropped entirely rather than
/// being emitted with an empty `urls` list — `webrtc-rs` errors on `RTCIceServer` with no urls.
#[must_use]
pub fn usable_ice_servers(servers: &[IceServer]) -> Vec<RTCIceServer> {
    let mut out = Vec::new();
    for server in servers {
        let has_credentials = server.username.is_some() && server.credential.is_some();
        let urls: Vec<String> = server
            .urls
            .iter()
            .filter(|url| {
                parse_ice_url(url).is_some_and(|parsed| !parsed.is_turn || has_credentials)
            })
            .cloned()
            .collect();
        if urls.is_empty() {
            continue;
        }
        out.push(RTCIceServer {
            urls,
            username: server.username.clone().unwrap_or_default(),
            credential: server.credential.clone().unwrap_or_default(),
        });
    }
    out
}

/// What SCTP will carry in one message, given the far end's SDP and what we can send.
///
/// Reproduces `RTCSctpTransport::calc_message_size` plus the RFC 8841 §6.1 default for an absent
/// attribute, because neither is reachable through `webrtc-rs`'s public API. See
/// [`WebRtcRsPeer::max_message_size`] for the evidence that this matches the library.
///
/// `a=max-message-size:0` means *unbounded* in the RFC and in `calc_message_size`, so it yields
/// `can_send` rather than zero.
#[must_use]
pub fn negotiated_message_size(remote_sdp: &str, can_send: usize) -> usize {
    let remote = remote_sdp
        .lines()
        .find_map(|line| line.trim().strip_prefix("a=max-message-size:"))
        .and_then(|value| value.trim().parse::<usize>().ok())
        // "If the SDP 'max-message-size' attribute is not present, the default value is 64K."
        // RFC 8841 §6.1, and the value `webrtc-rs` itself defaults to.
        .unwrap_or(65_536);
    if remote == 0 {
        can_send
    } else {
        can_send.min(remote)
    }
}

/// A `webrtc-rs` peer.
///
/// The `RTCPeerConnection` and the data channel are both held here for the life of the peer, which
/// is a P2P-spike lesson carried over verbatim: the TypeScript comment says "pc/dc references are
/// held by the returned closure so V8 can't GC them mid-gathering". Rust has no GC, but the same
/// hazard exists in a different costume — `webrtc-rs` drives gathering from tasks that hold `Weak`
/// references, and dropping the last `Arc<RTCPeerConnection>` stops the connection mid-handshake.
pub struct WebRtcRsPeer {
    pc: Arc<RTCPeerConnection>,
    channel: Mutex<Option<Arc<RTCDataChannel>>>,
    role: PeerRole,
    events: mpsc::UnboundedSender<PeerEvent>,
    /// One-shot latch for the open event.
    ///
    /// The same guard the TypeScript's `opened` flag is: a received channel (answerer) may already
    /// be open when `on_data_channel` fires, so the code both registers `on_open` *and* checks the
    /// current state, and exactly one of those two must be allowed to fire the event.
    opened: Arc<std::sync::atomic::AtomicBool>,
    /// The negotiated ceiling, learned from the remote SDP. 0 until then.
    negotiated_max: std::sync::atomic::AtomicUsize,
}

impl std::fmt::Debug for WebRtcRsPeer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebRtcRsPeer")
            .field("role", &self.role)
            .finish_non_exhaustive()
    }
}

impl WebRtcRsPeer {
    /// Build a peer and the stream it reports on.
    ///
    /// # Errors
    /// [`PeerError::Backend`] if `webrtc-rs` refuses the configuration — in practice an ICE server
    /// list it cannot parse, which [`usable_ice_servers`] has already filtered.
    pub async fn create(
        options: &PeerOptions,
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<PeerEvent>), PeerError> {
        // # The SCTP message ceiling, which `webrtc-rs` and libdatachannel do NOT agree on
        //
        // This is the largest single divergence found between the two backends, it is silent, and
        // it breaks bulk transfer outright. Measured and read out of the source, 2026-08-15:
        //
        // | | libdatachannel (`node-datachannel@0.27.0`) | `webrtc-rs` 0.17.2 |
        // |---|---|---|
        // | advertises `a=max-message-size` in its SDP | yes, `262144` | **no — never emits the attribute** |
        // | its own send cap when the peer advertises nothing | 262144 | **65536** (`SctpMaxMessageSize::DEFAULT_MESSAGE_SIZE`, RFC 8841's "absent means 64K") |
        // | an over-cap send | throws `Message size exceeds limit` | see `tests/loopback.rs` |
        //
        // `chunking`'s whole budget is sized against 262144, so an unconfigured `webrtc-rs` peer
        // emits ~233 KB chunks into a stack that will not send more than 65536 of them. Observed:
        // `a_1_mib_frame_crosses_the_channel_as_chunks` timed out with **zero** messages delivered
        // before this call existed — not an error, just silence, which is the worst shape a
        // transport bug can take.
        //
        // `set_sctp_max_message_size_can_send` fixes the **outbound** half:
        // `RTCSctpTransport::calc_message_size(remote, can_send)` takes `can_send` when the remote
        // advertises nothing, and the smaller of the two when it does — so 262144 here means this
        // peer sends what libdatachannel and Chrome (which also advertises 262144) will accept.
        //
        // **The inbound half is NOT fixed by this, and cannot be from here.** Because 0.17.2 never
        // writes `a=max-message-size` into its own offer or answer, a conformant far end must
        // assume 64 KiB when sending *to* us (RFC 8841 §6.1). A TypeScript peer's 128 KiB-payload
        // chunk would therefore be refused by *its own* send path before it ever reached this
        // process. That is a `webrtc-rs` gap, not a configuration choice, and it is recorded in the
        // crate root as unverified-against-a-browser rather than papered over: reaching parity
        // needs either an upstream fix, a local SDP rewrite between `create_offer` and
        // `set_local_description`, or a smaller `CHUNK_PAYLOAD_BYTES` negotiated for this backend.
        let mut settings = webrtc::api::setting_engine::SettingEngine::default();
        settings.set_sctp_max_message_size_can_send(SctpMaxMessageSize::Bounded(
            u32::try_from(crate::chunking::MAX_DATACHANNEL_MESSAGE_BYTES).expect("262144 fits u32"),
        ));
        let api = APIBuilder::new().with_setting_engine(settings).build();
        let config = RTCConfiguration {
            ice_servers: usable_ice_servers(&options.ice_servers),
            ice_transport_policy: if options.relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            },
            ..RTCConfiguration::default()
        };
        let pc = Arc::new(
            api.new_peer_connection(config)
                .await
                .map_err(|e| PeerError::Backend(e.to_string()))?,
        );
        let (tx, rx) = mpsc::unbounded_channel();
        let peer = Arc::new(Self {
            pc: Arc::clone(&pc),
            channel: Mutex::new(None),
            role: options.role,
            events: tx.clone(),
            opened: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            negotiated_max: std::sync::atomic::AtomicUsize::new(0),
        });

        // `on_ice_candidate` fires with `None` for end-of-candidates; the TypeScript's signaling
        // treats an empty candidate string as end-of-candidates and drops it, so nothing is
        // emitted for the `None`.
        let candidates = tx.clone();
        pc.on_ice_candidate(Box::new(move |candidate| {
            let candidates = candidates.clone();
            Box::pin(async move {
                if let Some(candidate) = candidate {
                    if let Ok(init) = candidate.to_json() {
                        let _ = candidates.send(PeerEvent::LocalCandidate {
                            candidate: init.candidate,
                            sdp_mid: init.sdp_mid,
                        });
                    }
                }
            })
        }));

        let states = tx.clone();
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let _ = states.send(PeerEvent::StateChange(state.to_string()));
            Box::pin(async {})
        }));

        let incoming = Arc::downgrade(&peer);
        pc.on_data_channel(Box::new(move |dc| {
            let incoming = Weak::clone(&incoming);
            Box::pin(async move {
                if let Some(incoming) = incoming.upgrade() {
                    incoming.wire_channel(dc).await;
                }
            })
        }));

        Ok((peer, rx))
    }

    /// Attach the event plumbing to a data channel, whichever side created it.
    async fn wire_channel(&self, dc: Arc<RTCDataChannel>) {
        *self.channel.lock().await = Some(Arc::clone(&dc));

        let opened = self.events.clone();
        let opened_latch = Arc::clone(&self.opened);
        dc.on_open(Box::new(move || {
            // The channel may report open both through this callback and the immediate state check
            // below. Route both through the same latch.
            use std::sync::atomic::Ordering;
            if !opened_latch.swap(true, Ordering::SeqCst) {
                let _ = opened.send(PeerEvent::ChannelOpen);
            }
            Box::pin(async {})
        }));
        let closed = self.events.clone();
        dc.on_close(Box::new(move || {
            let _ = closed.send(PeerEvent::ChannelClose);
            Box::pin(async {})
        }));
        let messages = self.events.clone();
        dc.on_message(Box::new(move |msg| {
            let messages = messages.clone();
            Box::pin(async move {
                // Text only. Everything CADRE puts on this channel is a JSON `relay.frame`, and a
                // binary SCTP message here would be some other speaker's — `String::from_utf8`
                // failing is the right place to notice that rather than to guess an encoding.
                if let Ok(text) = String::from_utf8(msg.data.to_vec()) {
                    let _ = messages.send(PeerEvent::Message(text));
                }
            })
        }));
        // A received channel may already be open by the time `on_data_channel` fires, in which case
        // `on_open` will never run. Checking after registering means the two can race, which is
        // what `opened` is for.
        if dc.ready_state() == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open {
            self.fire_open_once();
        }
    }

    /// The negotiated SCTP message ceiling for this connection, or `None` before the remote
    /// description has been applied.
    ///
    /// Callers size chunks from this ([`crate::chunking::ChunkOptions::message_limit`]) rather
    /// than from [`crate::chunking::MAX_DATACHANNEL_MESSAGE_BYTES`], because on this backend the
    /// two are **not** the same number.
    ///
    /// # Why this is recomputed rather than read
    ///
    /// `webrtc-rs` 0.17.2 has **no public accessor for it**. `RTCSctpTransport::get_capabilities`
    /// is a stub that returns `max_message_size: 0` unconditionally (`sctp_transport/mod.rs:125`),
    /// and the real value lives in a private `sctp::Association`. So this reproduces
    /// `RTCSctpTransport::calc_message_size` from the remote SDP instead.
    ///
    /// That reproduction is **confirmed against the library's own behaviour**, not assumed: with
    /// `can_send` configured to 262144 and a peer that advertises nothing, `tests/loopback.rs`
    /// observes the send path refusing at 65537 — which pins the library's negotiated value at
    /// 65536 and therefore pins its treatment of an absent attribute at RFC 8841's 64 KiB default,
    /// which is what [`negotiated_message_size`] encodes.
    #[must_use]
    pub fn max_message_size(&self) -> Option<usize> {
        let size = self
            .negotiated_max
            .load(std::sync::atomic::Ordering::SeqCst);
        if size == 0 {
            None
        } else {
            Some(size)
        }
    }

    fn fire_open_once(&self) {
        use std::sync::atomic::Ordering;
        if !self.opened.swap(true, Ordering::SeqCst) {
            let _ = self.events.send(PeerEvent::ChannelOpen);
        }
    }
}

#[async_trait::async_trait]
impl RtcDataPeer for WebRtcRsPeer {
    async fn start(&self) -> Result<(), PeerError> {
        if self.role != PeerRole::Offerer {
            return Ok(()); // the answerer's channel arrives with the offer
        }
        // `None` for the init options, which is **ordered and reliable** on both backends and is
        // checked rather than assumed: `webrtc-rs` builds `DataChannelParameters { ordered: true,
        // .. }` and only overrides it when `options.ordered` is `Some`
        // (`peer_connection/mod.rs:1847`), and `node-peer.ts` likewise passes no init, so
        // libdatachannel takes the WebRTC-spec default of ordered/reliable. Neither side sets
        // `maxRetransmits` or `maxPacketLifeTime`, so neither channel is partially reliable.
        //
        // This is the one dimension where a divergence would have cost nothing:
        // `chunking`'s reassembler stores chunks by index and completes on density, so it is
        // order-independent by construction. It is recorded anyway because "we relied on ordering"
        // and "ordering happened to hold" are different claims.
        let dc = self
            .pc
            .create_data_channel("cadre", None)
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        self.wire_channel(dc).await;
        // Creating the channel is what makes an offer worth generating, but `webrtc-rs` — unlike
        // libdatachannel — does **not** generate one on its own. This is the single largest API
        // difference between the two backends and it is not a detail: node-datachannel fires
        // `onLocalDescription` by itself, so `node-peer.ts` never calls anything like
        // `create_offer`. Omitting these three lines produces a peer that gathers nothing, signals
        // nothing, and simply never connects.
        let offer = self
            .pc
            .create_offer(None)
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        self.pc
            .set_local_description(offer.clone())
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        let _ = self.events.send(PeerEvent::LocalDescription {
            sdp: offer.sdp,
            kind: DescriptionKind::Offer,
        });
        Ok(())
    }

    async fn accept_remote_description(
        &self,
        sdp: &str,
        kind: DescriptionKind,
    ) -> Result<(), PeerError> {
        let description = match kind {
            DescriptionKind::Offer => RTCSessionDescription::offer(sdp.to_owned()),
            DescriptionKind::Answer => RTCSessionDescription::answer(sdp.to_owned()),
        }
        .map_err(|e| PeerError::Backend(e.to_string()))?;
        self.pc
            .set_remote_description(description)
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        self.negotiated_max.store(
            negotiated_message_size(sdp, MAX_DATACHANNEL_MESSAGE_BYTES),
            std::sync::atomic::Ordering::SeqCst,
        );
        if kind == DescriptionKind::Offer {
            // Same asymmetry as `start`: the answer has to be asked for. libdatachannel answers on
            // its own when a remote offer is applied.
            let answer = self
                .pc
                .create_answer(None)
                .await
                .map_err(|e| PeerError::Backend(e.to_string()))?;
            self.pc
                .set_local_description(answer.clone())
                .await
                .map_err(|e| PeerError::Backend(e.to_string()))?;
            let _ = self.events.send(PeerEvent::LocalDescription {
                sdp: answer.sdp,
                kind: DescriptionKind::Answer,
            });
        }
        Ok(())
    }

    async fn add_remote_candidate(
        &self,
        candidate: &str,
        sdp_mid: Option<&str>,
    ) -> Result<(), PeerError> {
        self.pc
            .add_ice_candidate(RTCIceCandidateInit {
                candidate: candidate.to_owned(),
                // `"0"` when the far end did not say, matching `node-peer.ts`'s
                // `sdpMid ?? "0"`: a data-channel-only session has exactly one m-line.
                sdp_mid: Some(sdp_mid.unwrap_or("0").to_owned()),
                sdp_mline_index: None,
                username_fragment: None,
            })
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))
    }

    async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        let pair = self
            .pc
            .sctp()
            .transport()
            .ice_transport()
            .get_selected_candidate_pair()
            .await?;
        Some(CandidatePair {
            local: pair.local.to_string(),
            remote: pair.remote.to_string(),
        })
    }

    async fn send(&self, data: &str) -> Result<(), PeerError> {
        let channel = self
            .channel
            .lock()
            .await
            .clone()
            .ok_or(PeerError::NotOpen)?;
        // **A guard against a measured `webrtc-rs` defect, not defensive habit.**
        //
        // `tests/loopback.rs` measures the boundary on a fresh channel per size. On 0.17.2, with
        // a negotiated ceiling of 65536:
        //
        // | bytes | send returns | delivered | channel afterwards |
        // |---|---|---|---|
        // | 65535 | `Ok` | 65535 | alive |
        // | **65536** | **`Ok`** | **nothing** | **dead** — every later send is "DataChannel is not opened" |
        // | 65537 | `Err(outbound packet larger than maximum message size)` | nothing | alive |
        //
        // So the library's own guard is `p.len() > max` (`webrtc-sctp` `stream/mod.rs:288`), which
        // lets a message of *exactly* `max` through to a receive path that cannot take it, and the
        // association dies. One byte either side behaves correctly, which is what makes it an
        // off-by-one rather than a policy.
        //
        // Refusing `>= max` here turns that into the clean, recoverable refusal every caller is
        // already written for: `WebRtcDataPath::send` drops the error and the owner stays on the
        // socket floor for that frame. Without it, one oversized frame takes the P2P path down for
        // the rest of the session — silently, because the send said `Ok`.
        //
        // The cost is one byte of capacity at the very top of the range, which no chunk sized by
        // `chunking` can ever be sitting on: the budget derivation leaves ~28 KiB of headroom.
        if let Some(max) = self.max_message_size() {
            if data.len() >= max {
                return Err(PeerError::Backend(format!(
                    "message is {} bytes, at or over this channel's {max}-byte ceiling",
                    data.len()
                )));
            }
        }
        channel
            .send_text(data.to_owned())
            .await
            .map(|_| ())
            .map_err(|e| PeerError::Backend(e.to_string()))
    }

    async fn close(&self) {
        if let Some(channel) = self.channel.lock().await.take() {
            let _ = channel.close().await;
        }
        let _ = self.pc.close().await;
    }
}

/// Builds [`WebRtcRsPeer`]s. The production [`PeerFactory`].
#[derive(Debug, Default)]
pub struct WebRtcRsPeerFactory;

impl PeerFactory for WebRtcRsPeerFactory {
    fn create(
        &self,
        options: PeerOptions,
    ) -> (Arc<dyn RtcDataPeer>, mpsc::UnboundedReceiver<PeerEvent>) {
        // `PeerFactory::create` is synchronous because the TypeScript's is, and because everything
        // it does is configuration — but `webrtc-rs`'s constructor is async. Rather than widen the
        // trait (and every test double with it) for one backend, the peer is built lazily on the
        // first await inside `start`: `DeferredPeer` holds the options, and the events channel is
        // created up front so the data path has something to listen to immediately.
        let (tx, rx) = mpsc::unbounded_channel();
        let peer: Arc<dyn RtcDataPeer> = Arc::new(DeferredPeer {
            options,
            events: tx,
            inner: Mutex::new(None),
        });
        (peer, rx)
    }
}

/// A [`WebRtcRsPeer`] that is constructed on first use. See [`WebRtcRsPeerFactory::create`].
struct DeferredPeer {
    options: PeerOptions,
    events: mpsc::UnboundedSender<PeerEvent>,
    inner: Mutex<Option<Arc<WebRtcRsPeer>>>,
}

impl std::fmt::Debug for DeferredPeer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeferredPeer")
            .field("role", &self.options.role)
            .finish_non_exhaustive()
    }
}

impl DeferredPeer {
    /// Build the real peer if it does not exist yet, and forward its events onto our stream.
    async fn get(&self) -> Result<Arc<WebRtcRsPeer>, PeerError> {
        let mut guard = self.inner.lock().await;
        if let Some(peer) = guard.as_ref() {
            return Ok(Arc::clone(peer));
        }
        let (peer, mut rx) = WebRtcRsPeer::create(&self.options).await?;
        let out = self.events.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = out.closed() => return,
                    event = rx.recv() => match event {
                        Some(event) => {
                            if out.send(event).is_err() {
                                return;
                            }
                        }
                        None => return,
                    },
                }
            }
        });
        *guard = Some(Arc::clone(&peer));
        Ok(peer)
    }
}

#[async_trait::async_trait]
impl RtcDataPeer for DeferredPeer {
    async fn start(&self) -> Result<(), PeerError> {
        self.get().await?.start().await
    }
    async fn accept_remote_description(
        &self,
        sdp: &str,
        kind: DescriptionKind,
    ) -> Result<(), PeerError> {
        self.get().await?.accept_remote_description(sdp, kind).await
    }
    async fn add_remote_candidate(
        &self,
        candidate: &str,
        sdp_mid: Option<&str>,
    ) -> Result<(), PeerError> {
        self.get()
            .await?
            .add_remote_candidate(candidate, sdp_mid)
            .await
    }
    async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        self.get().await.ok()?.selected_candidate_pair().await
    }
    async fn send(&self, data: &str) -> Result<(), PeerError> {
        self.get().await?.send(data).await
    }
    async fn close(&self) {
        if let Some(peer) = self.inner.lock().await.take() {
            peer.close().await;
        }
    }
}
