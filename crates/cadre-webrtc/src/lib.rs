//! `cadre-webrtc` — the P2P data path, ported from `packages/transport/src/webrtc/`.
//!
//! | TypeScript | here |
//! |---|---|
//! | `chunking.ts` (622 LOC) | [`chunking`] — the `transport.chunk` wire format and its reassembler |
//! | `types.ts` | [`types`] — the seam both backends satisfy |
//! | `data-path.ts` | [`data_path`] — the offer/answer/ICE state machine |
//! | `node-peer.ts` | [`peer`] — the daemon-side peer, on `webrtc-rs` |
//! | `browser-peer.ts` | **not ported**, and deliberately: it wraps the webview's native `RTCPeerConnection`. It stays TypeScript. |
//!
//! # What was and was not exercised
//!
//! The port evaluation (`2026-08-06-rust-engine-port-evaluation.md` §4.2) graded a `webrtc-rs`
//! port **medium** risk on the grounds that the P2P spike's single Chromium round trip was
//! feasibility rather than production parity. That grading is accepted, so this list is the point
//! of this doc comment rather than an appendix to it.
//!
//! **Exercised, in this crate's own test run:**
//!
//! - The whole of [`chunking`], against vectors produced by the **real TypeScript encoder** — the
//!   split widths, the chunk count, the envelope JSON byte-for-byte (by SHA-256), every
//!   reassembler acceptance and rejection with its exact drop message, and the byte accounting
//!   after each step. `tests/ts_vectors.rs`.
//! - The whole of [`data_path`], against a fake peer: offer/answer ordering, ICE queued before the
//!   remote description and flushed after it, signal filtering by machine/peer id, the pre-open
//!   send queue, the single-use re-offer refusal, and active-path classification.
//! - [`peer::usable_ice_servers`] — the accept/reject boundary ported from `toNdcIceServers`.
//! - That `webrtc = "0.17.2"` **builds on Windows**: 8m25s cold, no system libraries, no
//!   `node-gyp`-equivalent friction. This matches the spike's 8m47s for 0.11 and is the one number
//!   in §4.2's friction column that is now re-measured rather than inherited.
//! - That a `webrtc-rs` peer pair **completes a real handshake and carries real bytes**: two
//!   in-process peers over loopback, ICE/DTLS/SCTP end to end, a 1 MiB frame crossing as
//!   [`chunking`] chunks and reassembling byte for byte, two interleaved oversized transfers
//!   staying apart, and a close on one end observed by the other. `tests/loopback.rs`.
//! - **The SCTP message ceiling, measured on a fresh channel per size** — see below.
//!
//! **Not exercised here, and therefore not claimed:**
//!
//! - **Interop with a browser.** No Chromium was driven from this crate. The spike did that once,
//!   against `webrtc` 0.11; this crate is on 0.17.2 and did not repeat it.
//! - **Interop with `node-datachannel`.** A libdatachannel peer and a `webrtc-rs` peer have not
//!   been connected to each other in either direction. The wire-format agreement that *was*
//!   established is [`chunking`]'s, which is one layer above the data channel and is the layer
//!   where a divergence would corrupt data rather than merely fail to connect.
//! - **NAT traversal, TURN allocation with the relay's ephemeral credentials, and trickle ICE
//!   against a real network.** Loopback gathers host candidates and nothing else.
//! - **Back-pressure under a fast token stream.** See the defect note in [`data_path`]: there is
//!   nothing to port, because the TypeScript does not do it either.
//! - **Reconnect and renegotiation.** Out of scope by construction — the path is single-use.
//!
//! # Where `webrtc-rs` and libdatachannel could disagree
//!
//! Checked rather than assumed, because the two are independent implementations and the far end of
//! a channel may be either. Findings are recorded at the site that depends on them:
//!
//! | question | finding | where |
//! |---|---|---|
//! | **maximum message size** | **They do not agree, and it breaks bulk transfer.** libdatachannel advertises and negotiates **262144**; `webrtc-rs` 0.17.2 **never emits `a=max-message-size`** at all, so both ends fall back to RFC 8841's **65536**. `chunking`'s 128 KiB payload is ~233 KB on the wire — nothing it produces at TypeScript defaults crosses this backend. Hence [`chunking::ChunkOptions::message_limit`]. | [`peer`], `tests/loopback.rs` |
//! | ...and at *exactly* the ceiling | `webrtc-rs` accepts a 65536-byte send (`Ok`), delivers nothing, and **kills the association** — every later send is "DataChannel is not opened". 65535 works; 65537 is refused cleanly. An off-by-one in `webrtc-sctp`'s `p.len() > max` guard. Worked around by refusing `>= max` in [`peer`]. | `tests/loopback.rs` |
//! | who generates the offer/answer | **They differ.** libdatachannel emits a local description on its own once a channel exists, so `node-peer.ts` never calls anything like `createOffer`. `webrtc-rs` requires explicit `create_offer`/`create_answer` + `set_local_description`; omit them and the peer gathers nothing and never connects. | [`peer`] |
//! | reading the negotiated ceiling | `webrtc-rs` has **no public accessor**: `RTCSctpTransport::get_capabilities` is a stub returning 0. Recomputed from the remote SDP instead. | [`peer`] |
//! | `bufferedAmount` / `bufferedAmountLowThreshold` | **Neither side uses it.** Not a port gap — `bufferedAmount` appears nowhere in `packages/transport/src/webrtc/`. `webrtc-rs` does expose it, so the fix is newly available. | [`data_path`] |
//! | ordered vs unordered, reliability | Both default to **ordered and reliable**, and neither the TypeScript nor this port configures otherwise. `chunking`'s reassembler is order-independent regardless, so this is the one dimension where a divergence would cost nothing. | [`peer`] |
//! | close semantics | Compatible: closing one end is observed by the other. Exercised. | [`peer`], `tests/loopback.rs` |

// `forbid` rather than `deny`, matching the sibling crates: nothing in a transport needs to reach
// past the type system, and a crate that has never needed `unsafe` should not leave the door ajar.
#![forbid(unsafe_code)]
#![warn(missing_docs, missing_debug_implementations)]

pub mod chunking;
pub mod data_path;
pub mod peer;
pub mod types;

pub use chunking::{
    chunk_binary_frame, chunk_text_frame, exceeds_message_limit, frame_may_exceed,
    is_transport_chunk, is_transport_text, text_from_frame, utf8_byte_length,
    BinaryChunkReassembler, ChunkOptions, ChunkReassemblerLimits, SealedFrameShape,
    CHUNK_PAYLOAD_BYTES, DEFAULT_MAX_MESSAGE_BYTES, DROP_REPORT_BUDGET, MAX_CHUNKED_TEXT_BYTES,
    MAX_CHUNK_SEQ, MAX_DATACHANNEL_MESSAGE_BYTES, TRANSPORT_CHUNK, TRANSPORT_TEXT,
};
pub use data_path::{ActiveDataPath, WebRtcDataPath, WebRtcDataPathOptions};
pub use peer::{usable_ice_servers, WebRtcRsPeer, WebRtcRsPeerFactory};
pub use types::{
    CandidatePair, DescriptionKind, PeerError, PeerEvent, PeerFactory, PeerOptions, PeerRole,
    RtcDataPeer, SignalingChannel,
};
