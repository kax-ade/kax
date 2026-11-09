//! `cadre-transport` — the **local** daemon<->client link, ported from `@cadre/transport`.
//!
//! Scope is the loopback WebSocket and its two codecs, and nothing else:
//!
//! | TypeScript | here |
//! |---|---|
//! | `server.ts` | [`server`] — the daemon-side `ws` server, on `tokio-tungstenite` |
//! | `client.ts` | [`client`] — the client side |
//! | `frame.ts` | [`frame`] — the JSON text frame |
//! | `binary-frame.ts` | [`binary_frame`] — the `CDR1` binary frame, its base64 fallback |
//! | `host.ts` | [`host`] — `ReplyContext`, `SessionHost` |
//! | `session-transport.ts` | [`session_transport`] — the structural client surface |
//! | `version.ts` (from `@cadre/protocol`) | [`version`] — the skew gate, on loan; see there |
//! | *(no TypeScript counterpart)* | [`tls`] — the workspace's one TLS trust policy |
//!
//! [`tls`] is the one module here with no TypeScript ancestor, and it is deliberately not in
//! `cadre-relay-client` where `wss://` is actually needed. `cadre-archive` already refused to
//! bring its own HTTP client on the grounds that a second one would mean "two TLS backends and two
//! sets of proxy/CA settings that can disagree"; `cadre-relay-client` and `cadred` both already
//! depend on this crate, so putting the policy here is what keeps that from happening. Read it for
//! the rustls-versus-native-tls trade and for the list of things that are refused rather than
//! silently downgraded.
//!
//! `relay-client.ts` (socket.io), `multi-machine.ts` and `webrtc/` are **out of scope** and are not
//! stubbed: a stub of a transport whose semantics nobody has read yet is a place for a wrong
//! assumption to be committed, and both of those files contain decisions ([`session_transport`]
//! already documents two of them) that only survive being ported deliberately.
//!
//! # What is fenced against the TypeScript, and how
//!
//! [`binary_frame`] is a wire format, so agreement with it is checked against **bytes the
//! TypeScript produced**, not against a second reading of the TypeScript source.
//! `tests/vectors/emit-ts-vectors.mjs` imports the built `@cadre/transport` and calls its real
//! `encodeBinaryFrame`, `base64Encode`, `toBinaryEnvelope` and `encodeFrame`; the resulting
//! `ts-transport-vectors.json` drives `tests/ts_vectors.rs`. Every "the TypeScript rejects this"
//! entry in that file is a claim the emitter *verified* before writing — it throws if the
//! TypeScript decoder disagrees — so the corpus cannot record a verdict the TypeScript does not
//! actually give.
//!
//! The reverse direction (a TypeScript decoder reading Rust-encoded frames) is checked by
//! `src/bin/emit_rust_frames.rs` plus `tests/vectors/check-rust-frames.mjs`; see the port report
//! for the run.

// `forbid` rather than `deny`, matching `cadre-crypto` and `cadre-claude-sdk` (deleted in #1182,
// which also forbade it): nothing in a transport needs to reach past the type system, and a crate
// that has never needed `unsafe` should not leave the door ajar for the first person in a hurry.
#![forbid(unsafe_code)]
// The two lints the sibling crates chose, for the two reasons they chose them: an undocumented
// public item in a wire-format crate is a decision nobody wrote down, and a type without `Debug` is
// one a daemon cannot log when a connection misbehaves.
#![warn(missing_docs, missing_debug_implementations)]

pub mod binary_frame;
pub mod client;
pub mod frame;
pub mod host;
pub mod identity;
pub mod origin;
pub mod server;
pub mod session_transport;
pub mod tls;
pub mod version;

pub use binary_frame::{
    base64_decode, base64_encode, decode_binary_frame, encode_binary_frame, from_binary_envelope,
    is_binary_frame, to_binary_envelope, BinaryFrame, EncodeError, BINARY_FRAME_MAGIC,
    BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
};
pub use client::{
    ClientError, TransportClient, TransportClientOptions, CLOSE_HANDSHAKE_GRACE_MS,
    DEFAULT_CONNECT_TIMEOUT_MS,
};
pub use frame::{
    decode_client_frame, decode_daemon_event_tolerant, decode_daemon_frame, encode_client_command,
    encode_daemon_event,
};
pub use host::{
    BinaryFrameMessage, CallerIdentity, EventHandler, ReplyChannel, ReplyContext, SessionHost,
    Subscription,
};
pub use identity::{
    identity_proof, identity_proof_matches, identity_transcript, loopback_port,
    new_challenge_nonce, present_loopback_token, verify_daemon_identity, IdentityError,
    IdentityVerdict, LoopbackCredentials, IDENTITY_TIMEOUT_MS, IDENTITY_TRANSCRIPT_PREFIX,
};
pub use origin::{tauri_origins, OriginPolicy, ALLOWED_ORIGINS_ENV, TAURI_ORIGINS};
pub use server::{
    is_loopback_address, serve_upgraded, ServerError, TransportServer, TransportServerOptions,
    AUTH_DEADLINE_MS, DEFAULT_MAX_OUTBOX_BYTES,
};
pub use session_transport::{
    can_receive_binary_frames, BinaryHandler, CloseHandler, SessionTransport, TransportCloseInfo,
    TransportInfo, TransportMode,
};
pub use tls::{
    certificate_refusal, refuse_unreachable_url, TlsError, TlsPolicy, TrustAnchors, TrustDecision,
};
pub use version::{
    describe_protocol_mismatch, is_protocol_compatible, parse_protocol_version,
    protocol_compatibility, ProtocolCompatibility, PROTOCOL_MISMATCH_CLOSE_CODE,
    PROTOCOL_MISMATCH_HINT, PROTOCOL_VERSION,
};
