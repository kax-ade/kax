//! The JSON text frame. Port of `packages/transport/src/frame.ts`.
//!
//! Four functions, one rule: **a frame that does not decode is dropped, not raised.** Both ends of
//! this link are zero-trust boundaries, and `decodeClientFrame` returning `null` is what keeps a
//! malformed message from a stranger on the loopback port out of the socket pump's error path.
//!
//! # What these decoders do *not* check, and why that is a stated gap
//!
//! The TypeScript `decodeClientCommand` is a zod parse: it enforces every `minLength`, `minimum`,
//! `max`, `pattern` and cross-field refinement in the protocol. These functions enforce **shape
//! only** — the discriminated union's `type`, each field's presence, each field's JSON type, and
//! serde's refusal of a `null` in a non-nullable optional. A `session.input` with `sessionId: ""`
//! is refused by the TypeScript and accepted here.
//!
//! Three reasons this is documented rather than fixed, in the order they were considered:
//!
//! 1. `cadre-protocol` states the division as a design decision — types carry shape, the
//!    artifact carries constraints — and keeps its validator (`jsonschema`) a dev-dependency so
//!    that a 135 KB schema and the ICU tables do not land in every binary. Reversing that from a
//!    consumer crate is not this crate's call to make.
//! 2. Hand-porting is bounded for one 11-field header ([`crate::binary_frame`] does exactly that,
//!    and says why) and unbounded for 279 definitions. A hand-port that covered 133 `minLength`
//!    keywords and silently missed 61 others would read as a guarantee while being none.
//! 3. The gap's blast radius is asymmetric. Every constraint here is `minLength: 1` or a numeric
//!    bound on an *identifier*, and the daemon looks those identifiers up in a map — an empty
//!    string is a miss, not a breach. The one place a constraint bounds an *allocation* is
//!    `cols`/`rows` on the binary header, which is why that one is enforced.
//!
//! The fix belongs upstream: a `validate` feature on `cadre-protocol`, which its own manifest
//! already names as the intended route. Until then, a caller that needs the full verdict validates
//! against the artifact itself.

use cadre_protocol::generated::{ClientCommand, DaemonEvent};

/// Serialize a client command to the wire.
///
/// # Panics
///
/// Never, for a value of this type: serde_json's error paths are a non-string map key or a
/// failing `Serialize`, and the generated types contain neither. The alternative — a `Result` no
/// caller can act on — would put a `?` in every send path to describe an impossibility.
#[must_use]
pub fn encode_client_command(command: &ClientCommand) -> String {
    serde_json::to_string(command).expect("generated protocol types always serialize")
}

/// Serialize a daemon event to the wire. See [`encode_client_command`] for the panic note.
///
/// # Panics
///
/// Never, for a value of this type.
#[must_use]
pub fn encode_daemon_event(event: &DaemonEvent) -> String {
    serde_json::to_string(event).expect("generated protocol types always serialize")
}

/// Decode a client command, or `None` for invalid JSON or a message the union rejects.
#[must_use]
pub fn decode_client_frame(raw: &str) -> Option<ClientCommand> {
    serde_json::from_str(raw).ok()
}

/// Decode a daemon event, or `None` for invalid JSON or a message the union rejects.
#[must_use]
pub fn decode_daemon_frame(raw: &str) -> Option<DaemonEvent> {
    serde_json::from_str(raw).ok()
}
