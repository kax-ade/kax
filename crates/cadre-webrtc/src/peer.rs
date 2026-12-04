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
use rtc::ice::candidate::unmarshal_candidate;
use rtc::ice::network_type::NetworkType;
use rtc::peer_connection::configuration::setting_engine::SctpMaxMessageSize;
use tokio::sync::{mpsc, Mutex};
use webrtc::data_channel::{DataChannel, DataChannelEvent};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceCandidate, RTCIceCandidateInit, RTCIceCandidateType, RTCIceServer, RTCIceTransportPolicy,
    RTCPeerConnectionIceEvent, RTCPeerConnectionState, RTCSessionDescription, SettingEngineBuilder,
};

use crate::chunking::MAX_DATACHANNEL_MESSAGE_BYTES;
use crate::types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, PeerRole,
    RtcDataPeer,
};

// RFC 8841's implicit receive limit, including offers from older CADRE peers.
const DEFAULT_SCTP_MESSAGE_BYTES: usize = 65_536;
const WILDCARD_UDP_ADDRS: &[&str] = &["0.0.0.0:0", "[::]:0"];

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
/// Use the RFC 8841 §6.1 default when the remote SDP omits the attribute.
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
        .unwrap_or(DEFAULT_SCTP_MESSAGE_BYTES);
    if remote == 0 {
        can_send
    } else {
        can_send.min(remote)
    }
}

/// A `webrtc-rs` peer.
///
pub struct WebRtcRsPeer {
    pc: Arc<dyn PeerConnection>,
    events: Arc<PeerEvents>,
    role: PeerRole,
    /// The negotiated ceiling, learned from the remote SDP. 0 until then.
    negotiated_max: std::sync::atomic::AtomicUsize,
}

struct PeerEvents {
    channel: Mutex<Option<WiredChannel>>,
    tx: mpsc::UnboundedSender<PeerEvent>,
    relay_only: bool,
}

struct WiredChannel {
    handle: Arc<dyn DataChannel>,
    poller: tokio::task::JoinHandle<()>,
}

impl Drop for WiredChannel {
    fn drop(&mut self) {
        self.poller.abort();
    }
}

impl PeerEvents {
    async fn wire_channel(&self, channel: Arc<dyn DataChannel>) {
        let mut slot = self.channel.lock().await;
        if slot.is_some() {
            return;
        }
        let events = self.tx.clone();
        let polled = Arc::clone(&channel);
        let poller = tokio::spawn(async move {
            loop {
                let event = tokio::select! {
                    () = events.closed() => break,
                    event = polled.poll() => event,
                };
                let event = match event {
                    Some(DataChannelEvent::OnOpen) => PeerEvent::ChannelOpen,
                    Some(DataChannelEvent::OnClose) | None => {
                        let _ = events.send(PeerEvent::ChannelClose);
                        break;
                    }
                    Some(DataChannelEvent::OnMessage(message)) => {
                        let Ok(text) = String::from_utf8(message.data.to_vec()) else {
                            continue;
                        };
                        PeerEvent::Message(text)
                    }
                    Some(_) => continue,
                };
                if events.send(event).is_err() {
                    break;
                }
            }
        });
        *slot = Some(WiredChannel {
            handle: channel,
            poller,
        });
    }

    fn signal_description(
        &self,
        description: RTCSessionDescription,
        kind: DescriptionKind,
        receive_limit: usize,
    ) -> Result<(), PeerError> {
        let sdp = signaling_sdp(&description, self.relay_only, receive_limit)?;
        let _ = self.tx.send(PeerEvent::LocalDescription { sdp, kind });
        Ok(())
    }
}

fn relay_candidate_for_signal(mut candidate: RTCIceCandidate) -> Option<RTCIceCandidate> {
    if candidate.typ != RTCIceCandidateType::Relay {
        return None;
    }
    candidate.related_address = if candidate.address.contains(':') {
        "::".into()
    } else {
        "0.0.0.0".into()
    };
    candidate.related_port = 0;
    Some(candidate)
}

fn signaling_sdp(
    description: &RTCSessionDescription,
    relay_only: bool,
    receive_limit: usize,
) -> Result<String, PeerError> {
    let mut parsed = description
        .unmarshal()
        .map_err(|err| PeerError::Backend(err.to_string()))?;
    for attributes in std::iter::once(&mut parsed.attributes).chain(
        parsed
            .media_descriptions
            .iter_mut()
            .map(|media| &mut media.attributes),
    ) {
        attributes.retain_mut(|attribute| {
            if attribute.key == "max-message-size" {
                attribute.value = Some(receive_limit.to_string());
            }
            if !relay_only || !attribute.is_ice_candidate() {
                return true;
            }
            let Some(init) = attribute
                .value
                .as_deref()
                .and_then(|value| unmarshal_candidate(value).ok())
                .and_then(|candidate| relay_candidate_for_signal(RTCIceCandidate::from(&candidate)))
                .and_then(|candidate| candidate.to_json().ok())
            else {
                return false;
            };
            attribute.value = init.candidate.strip_prefix("candidate:").map(str::to_owned);
            attribute.value.is_some()
        });
    }
    Ok(parsed.marshal())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_only_sdp_keeps_only_the_relay_address() {
        let offer = RTCSessionDescription::offer(
            concat!(
                "v=0\r\n",
                "o=- 100 1 IN IP4 0.0.0.0\r\n",
                "s=-\r\n",
                "t=0 0\r\n",
                "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
                "c=IN IP4 0.0.0.0\r\n",
                "a=candidate:1 1 udp 2122260223 192.0.2.7 35000 typ host\r\n",
                "a=candidate:2 1 udp 1677734911 198.51.100.8 36000 typ relay raddr 192.0.2.7 rport 35000\r\n",
                "a=max-message-size:262144\r\n",
                "a=end-of-candidates\r\n",
            )
            .into(),
        )
        .unwrap();

        let signal = signaling_sdp(&offer, true, DEFAULT_SCTP_MESSAGE_BYTES).unwrap();
        assert!(!signal.contains("192.0.2.7"));
        assert!(!signal.contains("35000"));
        assert!(signal.contains("198.51.100.8 36000 typ relay raddr 0.0.0.0 rport 0"));
        assert!(signal.contains("a=end-of-candidates"));
        assert!(signal.contains("a=max-message-size:65536"));
    }
}

// The connection driver owns its callback. A weak link avoids a reference cycle through the
// stored data-channel handle.
struct PeerEventsHandler(Weak<PeerEvents>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for PeerEventsHandler {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if let Some(peer) = self.0.upgrade() {
            let candidate = if peer.relay_only {
                relay_candidate_for_signal(event.candidate)
            } else {
                Some(event.candidate)
            };
            if let Some(init) = candidate.and_then(|candidate| candidate.to_json().ok()) {
                let _ = peer.tx.send(PeerEvent::LocalCandidate {
                    candidate: init.candidate,
                    sdp_mid: init.sdp_mid,
                });
            }
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if let Some(peer) = self.0.upgrade() {
            let _ = peer.tx.send(PeerEvent::StateChange(state.to_string()));
        }
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        if let Some(peer) = self.0.upgrade() {
            peer.wire_channel(channel).await;
        }
    }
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
        Self::create_with_udp_addrs(options, WILDCARD_UDP_ADDRS).await
    }

    async fn create_with_udp_addrs(
        options: &PeerOptions,
        udp_addrs: &[&'static str],
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<PeerEvent>), PeerError> {
        let setting_engine = SettingEngineBuilder::default()
            .with_network_types(vec![NetworkType::Udp4, NetworkType::Udp6])
            .with_sctp_max_message_size(SctpMaxMessageSize::Bounded(
                u32::try_from(MAX_DATACHANNEL_MESSAGE_BYTES).expect("message limit fits u32"),
            ))
            .build();
        let config = RTCConfigurationBuilder::default()
            .with_ice_servers(usable_ice_servers(&options.ice_servers))
            .with_ice_transport_policy(if options.relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            })
            .build();
        let (tx, rx) = mpsc::unbounded_channel();
        let events = Arc::new(PeerEvents {
            channel: Mutex::new(None),
            tx,
            relay_only: options.relay_only,
        });
        let pc = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_setting_engine(setting_engine)
            .with_handler(Arc::new(PeerEventsHandler(Arc::downgrade(&events))))
            .with_udp_addrs(udp_addrs.to_vec())
            .build()
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        let peer = Arc::new(Self {
            pc: Arc::new(pc),
            role: options.role,
            events,
            negotiated_max: std::sync::atomic::AtomicUsize::new(0),
        });
        Ok((peer, rx))
    }

    /// The negotiated SCTP message ceiling for this connection, or `None` before the remote
    /// description has been applied.
    ///
    /// Cache the SDP limit for synchronous chunk sizing. The backend's transport accessor
    /// only has a negotiated value after SCTP starts.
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
}

#[async_trait::async_trait]
impl RtcDataPeer for WebRtcRsPeer {
    async fn start(&self) -> Result<(), PeerError> {
        if self.role != PeerRole::Offerer {
            return Ok(()); // the answerer's channel arrives with the offer
        }
        // The default is an ordered, reliable data channel.
        let dc = self
            .pc
            .create_data_channel("cadre", None)
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))?;
        self.events.wire_channel(dc).await;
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
        // The remote limit is still unknown, and an older answer may omit it.
        self.events
            .signal_description(offer, DescriptionKind::Offer, DEFAULT_SCTP_MESSAGE_BYTES)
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
        let limit = negotiated_message_size(sdp, MAX_DATACHANNEL_MESSAGE_BYTES);
        self.negotiated_max
            .store(limit, std::sync::atomic::Ordering::SeqCst);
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
            // The backend uses the smaller advertised limit for receive buffering too.
            self.events
                .signal_description(answer, DescriptionKind::Answer, limit)?;
        }
        Ok(())
    }

    async fn add_remote_candidate(
        &self,
        candidate: &str,
        sdp_mid: Option<&str>,
    ) -> Result<(), PeerError> {
        // Maintain the UDP-only transport policy for trickled candidates too.
        let attribute = candidate.strip_prefix("candidate:").unwrap_or(candidate);
        if unmarshal_candidate(attribute).is_ok_and(|candidate| candidate.network_type().is_tcp()) {
            return Ok(());
        }
        self.pc
            .add_ice_candidate(RTCIceCandidateInit {
                candidate: candidate.to_owned(),
                // `"0"` when the far end did not say, matching `node-peer.ts`'s
                // `sdpMid ?? "0"`: a data-channel-only session has exactly one m-line.
                sdp_mid: Some(sdp_mid.unwrap_or("0").to_owned()),
                ..RTCIceCandidateInit::default()
            })
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))
    }

    async fn selected_candidate_pair(&self) -> Option<CandidatePair> {
        let pair = self
            .pc
            .sctp()
            .await?
            .transport()
            .ice_transport()
            .get_selected_candidate_pair()
            .await
            .ok()??;
        let local = if self.events.relay_only {
            relay_candidate_for_signal(pair.local().clone())?
        } else {
            pair.local().clone()
        };
        Some(CandidatePair {
            local: local.to_json().ok()?.candidate,
            remote: pair.remote().to_json().ok()?.candidate,
        })
    }

    async fn send(&self, data: &str) -> Result<(), PeerError> {
        let channel = self
            .events
            .channel
            .lock()
            .await
            .as_ref()
            .map(|channel| Arc::clone(&channel.handle))
            .ok_or(PeerError::NotOpen)?;
        // Keep the conservative boundary for older peers. A clean refusal allows the owner to
        // send the frame over the relay without closing the channel.
        if let Some(max) = self.max_message_size() {
            if data.len() >= max {
                return Err(PeerError::Backend(format!(
                    "message is {} bytes, at or over this channel's {max}-byte ceiling",
                    data.len()
                )));
            }
        }
        channel
            .send_text(data)
            .await
            .map_err(|e| PeerError::Backend(e.to_string()))
    }

    async fn close(&self) {
        let channel = self.events.channel.lock().await.take();
        if let Some(channel) = channel {
            let handle = Arc::clone(&channel.handle);
            drop(channel);
            let _ = handle.close().await;
        }
        let _ = self.pc.close().await;
    }
}

/// Builds [`WebRtcRsPeer`]s. The production [`PeerFactory`].
#[derive(Debug, Default)]
pub struct WebRtcRsPeerFactory;

impl WebRtcRsPeerFactory {
    /// Bind integration-test peers to distinct ephemeral IPv4 loopback ports.
    #[doc(hidden)]
    pub fn ipv4_loopback_fixture() -> impl PeerFactory {
        BoundPeerFactory {
            udp_addrs: &["127.0.0.1:0"],
        }
    }
}

impl PeerFactory for WebRtcRsPeerFactory {
    fn create(
        &self,
        options: PeerOptions,
    ) -> (Arc<dyn RtcDataPeer>, mpsc::UnboundedReceiver<PeerEvent>) {
        BoundPeerFactory {
            udp_addrs: WILDCARD_UDP_ADDRS,
        }
        .create(options)
    }
}

struct BoundPeerFactory {
    udp_addrs: &'static [&'static str],
}

impl PeerFactory for BoundPeerFactory {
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
            udp_addrs: self.udp_addrs,
            events: tx,
            inner: Mutex::new(None),
        });
        (peer, rx)
    }
}

/// A [`WebRtcRsPeer`] that is constructed on first use. See [`WebRtcRsPeerFactory::create`].
struct DeferredPeer {
    options: PeerOptions,
    udp_addrs: &'static [&'static str],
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
        let (peer, mut rx) =
            WebRtcRsPeer::create_with_udp_addrs(&self.options, self.udp_addrs).await?;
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
