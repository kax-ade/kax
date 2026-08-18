//! `cadre-relay-client` — a client for the relay's **raw-WebSocket** ingress, `/relay/v1`.
//!
//! The normative document is [`docs/relay-ws-protocol.md`]. The reference implementation is the
//! **Go relay** (`services/api/internal/relay`, `cmd/cadre-relay`), and this crate is fenced
//! against the real binary rather than against a mock: `tests/live_relay.rs` starts
//! `cadre-relay` against a JSON authorization fixture and drives it.
//!
//! [`docs/relay-ws-protocol.md`]: https://github.com/AlayaCapybara/gear-cadre/blob/main/docs/relay-ws-protocol.md
//!
//! # This is not a socket.io client, and that is the decision it is built on
//!
//! `packages/transport/src/relay-client.ts` is the existing client and it speaks socket.io.
//! Architecture §8.1 rejected carrying socket.io into Go, so what is ported here is that file's
//! *responsibilities* — the handshake credential, room join/leave, server-acked requests, the
//! oversized-frame refusal, and re-establishing room membership on every reconnect — over a
//! different transport. See [`client`] for the responsibility-by-responsibility table.
//!
//! ```no_run
//! use cadre_relay_client::{RelayClient, RelayClientOptions, StaticToken};
//!
//! # async fn example() -> Result<(), Box<dyn std::error::Error>> {
//! let (client, principal, mut events) = RelayClient::connect(
//!     RelayClientOptions::new("ws://127.0.0.1:8790"),
//!     StaticToken("eyJ…".to_owned()),
//! )
//! .await?;
//! assert!(client.join_machine(&principal.id).await?);
//! while let Some(event) = events.recv().await {
//!     println!("{event:?}");
//! }
//! # Ok(())
//! # }
//! ```
//!
//! # `wss://`
//!
//! A production relay is `wss://` and this client reaches one. The TLS backend, the trust anchors
//! and the one escape hatch live in [`cadre_transport::tls`] rather than here, because `cadred`'s
//! HTTP transport needs the identical policy and two independently-configured TLS stacks in one
//! daemon is what `cadre-archive/src/http.rs` already argued against. In short: rustls over the
//! `ring` provider that `webrtc` already puts in this workspace, verifying against the machine's
//! trust store with the bundled Mozilla roots as a floor.
//!
//! `connect` used to refuse `wss://` outright — no TLS was linked, and refusing beat downgrading in
//! silence. The *property* survives the feature: nothing here ever falls back to plaintext, and
//! what this build genuinely cannot do still fails by name. A URL whose scheme is not `ws`/`wss`,
//! a host that an `HTTPS_PROXY`/`ALL_PROXY` says must be proxied (`tokio-tungstenite` has no proxy
//! support and would have dialled straight past it), and a trust configuration with no anchors are
//! all [`client::ConnectError::Unreachable`] before a socket is opened. A certificate that does not
//! verify is [`client::CloseCause::TlsRefused`] and is **terminal** — it is the same certificate on
//! every redial.
//!
//! The Go relay serves plain `ws://`, so there is no end-to-end TLS run against it and none is
//! claimed; `tests/tls.rs` proves the path against an in-process rustls relay stub that refuses
//! plaintext, and `tests/live_relay.rs` continues to prove everything else against the real binary.
//!
//! # Scope: what is deliberately absent
//!
//! Three things `relay-client.ts` does are **not** here, and none of them is an oversight:
//!
//! - **The E2E crypto layer.** `secretboxSeal`/`secretboxOpen` around every command, `KeyGrant`
//!   unwrapping, and the machine-key pin that closes the 0b trust boundary. That layer sits
//!   *above* this one — the relay cannot read a frame and neither can this crate. It lives in
//!   `cadre-forwarder`: `forwarder` publishes and seals, `relay_transport` unwraps and opens.
//!
//!   This note used to add that the layer *could* not be written yet, because it needs
//!   `GET /machines/:id/keys` and "the Go relay does not serve it". That is **no longer true and
//!   was too broad when written**: `internal/relay/machines.go` mounts the route, and
//!   `cmd/cadre-relay`'s `main.go` wires a reader for it in both deployments — the archive store on
//!   Postgres and the in-memory registry on a fixture, with a comment recording the boot failure
//!   that taught it. `cadre-forwarder/tests/live_relay.rs` fetches grants over that route from the
//!   running binary.
//! - **The WebRTC data path** and its `transport.chunk` splitting/reassembly. Signaling is
//!   carried ([`client::RelayClient::send_signal`], and `signal` events are delivered), because
//!   signaling is a relay message; the peer connection is not, because it is not.
//! - **Binary framing.** §7: "there is no binary" on this seam. `CDR1` belongs to the local
//!   daemon↔client link and stops there; [`client::RelayClient::send_raw_binary`] exists only so
//!   a test can prove the relay refuses one with close `4400`.
//!
//! # What §8.3 says, and what the relay does
//!
//! Architecture §8.3 states that the dual-stack migration gets capability negotiation from "the
//! existing `ClientHello.protocolVersion` mechanism and the `4426` mismatch close code". **On
//! this seam neither exists.** `ClientHello` is a *local daemon* command
//! (`packages/protocol/src/commands.ts:189`); the relay's `hello` carries `{token}` and its
//! `DecodeHello` reads that member and no other; and its close-code table is 4400/4401/4408/1009
//! plus a 1000 after `revoked` — 4426 appears nowhere in `internal/relay`. So this client sends
//! no version and negotiates no capability. It does *classify* 4426
//! ([`client::CloseCause::ProtocolMismatch`], using `cadre-transport`'s constant rather than a
//! second copy of it) so that if the seam ever grows negotiation, a client built today reports a
//! refusal as a refusal instead of as an unexplained disconnect. The divergence is recorded here
//! rather than papered over, because a client that *sent* a `protocolVersion` the relay ignores
//! would read like negotiation and be inert.

// `forbid` rather than `deny`, following the sibling crates: nothing in a WebSocket client needs
// to reach past the type system.
#![forbid(unsafe_code)]
// An undocumented public item on a wire seam is a decision nobody wrote down; a type without
// `Debug` is one an operator cannot log when a connection misbehaves.
#![warn(missing_docs, missing_debug_implementations)]

pub mod client;
pub mod envelope;
pub mod messages;

pub use client::{
    CloseCause, ConnectError, ReconnectPolicy, RelayClient, RelayClientOptions, RelayError,
    RelayEvent, RelayEvents, StaticToken, TokenSource,
};
pub use envelope::{
    close_code, decode_envelope, encode_envelope, event, utf16_length, Envelope,
    MalformedEnvelope, HANDSHAKE_TIMEOUT, MAX_CORRELATION_ID_LENGTH, MAX_FRAME_BYTES,
    MAX_SOCKET_MESSAGE_BYTES, PATH, SOCKET_IO_ENVELOPE_BYTES,
};
pub use messages::{
    machine_join, possession_transcript, session_join, session_leave, Ack, Challenge, Hello,
    Principal, PrincipalKind, Proof, Ready, RevokedEvent,
};
