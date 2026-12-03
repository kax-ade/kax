//! The wire envelope of `docs/relay-ws-protocol.md` §2, and the constants around it.
//!
//! Every rule below is a line of the Go relay's `internal/relay/envelope.go`, which is itself a
//! transcription of `packages/relay/src/ws-envelope.ts`. Three of them look like pedantry and
//! are not — each is a case where a "reasonable" Rust decoder disagrees with the relay:
//!
//! 1. **An `id` that is present and empty is not an absent `id`.** The relay acks whenever the
//!    envelope carried one, `""` included, so a client that read `""` as "no id" would wait for
//!    a reply that was in fact delivered. `Option<String>` with `skip_serializing_if` on the
//!    *option*, not on the emptiness, is what expresses that.
//! 2. **A `null` member is not an absent member.** `{"id":null}` is malformed, not "no id":
//!    `typeof null !== "string"`. `serde(default)` on a plain `Option<String>` would happily
//!    read `null` as `None` and admit a message the relay drops.
//! 3. **`id` is bounded in UTF-16 code units**, because the bound is `String.length` in
//!    JavaScript. 33 astral characters are 66 units and are refused; a `chars().count()` bound
//!    would admit them, and a `len()` bound would refuse 22 of them that the relay accepts.
//!
//! Decoding is written against `serde_json::Map` rather than a `#[derive(Deserialize)]` struct
//! for the same reason the Go relay decodes into a map: exact-name member lookup. Serde's derive
//! is exact-name too, so this particular hazard (Go's case-insensitive struct matching) does not
//! exist here — but `null`, the empty-vs-absent distinction and the UTF-16 bound all still do,
//! and one hand-written decoder that states all four rules is easier to check against the
//! document than a derive plus three attributes and a comment explaining what they do not cover.

use std::time::Duration;

use cadre_protocol::generated::RelayFrame;
use serde::de::{self, MapAccess, Visitor};
use serde_json::Value;
use std::fmt;

/// Where the ingress is served (§1). Versioned in the path, which is the one piece of routing
/// every proxy in front of a relay already understands.
pub const PATH: &str = "/relay/v1";

/// How long a connection may stay unauthenticated (§3). The relay closes with
/// [`close_code::HANDSHAKE_TIMEOUT`] past it; this crate uses the same number as its own
/// deadline for *receiving* `ready`, so a client gives up at the moment the relay would.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// The ceiling on the correlation id the relay echoes (§2), in **UTF-16 code units**.
pub const MAX_CORRELATION_ID_LENGTH: usize = 64;

/// The inbound message ceiling (§6): 1 MiB. Mirrors `MAX_RELAY_SOCKET_MESSAGE_BYTES` in
/// `packages/protocol/src/relay.ts`, and `the_size_constants_match_the_typescript_source` reads
/// that file and compares, so this copy cannot drift silently.
pub const MAX_SOCKET_MESSAGE_BYTES: usize = 1024 * 1024;

/// What the relay's *other* ingress spends on framing, reserved so one number serves both (§6).
pub const SOCKET_IO_ENVELOPE_BYTES: usize = 64;

/// The budget for one serialized `RelayFrame` (§6). **This is the number a sender checks.**
///
/// It is the socket.io reserve even on the raw path, and deliberately so: this envelope costs 24
/// bytes around a `frame` where socket.io's `42["frame",…]` costs 12, both inside the same
/// 64-byte reserve, so a client that sized a payload for one ingress fits on the other and needs
/// no per-path arithmetic.
pub const MAX_FRAME_BYTES: usize = MAX_SOCKET_MESSAGE_BYTES - SOCKET_IO_ENVELOPE_BYTES;

/// The close codes of §3.
///
/// 4000-4999 is RFC 6455's application range, so none of these can be produced by a network
/// failure or an intermediary — which is the whole point of using them: a client that sees 4401
/// knows the relay spoke and said no, rather than never having answered.
pub mod close_code {
    /// A broken framing rule: a non-`hello` first message, or **any** binary message (§7).
    pub const PROTOCOL: u16 = 4400;
    /// The single handshake refusal verdict. It says nothing about which rule refused the token —
    /// signature, issuer, audience, expiry, the revocation floor, and a machine token carrying no
    /// `cnf` binding are one answer.
    pub const UNAUTHORIZED: u16 = 4401;
    /// A machine handshake whose token was accepted and whose **proof of possession** was not
    /// (issue #153).
    ///
    /// Its own code rather than a 4401, and this crate is the reason the relay spends one: the
    /// two verdicts call for opposite behaviour here. A 4401 can mean an expired credential, so a
    /// [`TokenSource`](crate::TokenSource) that mints per attempt makes redialling worth trying;
    /// a 4403 means this process does not hold the key its own token names, which no redial
    /// fixes. Folding them together would give a daemon with a wrong or missing machine key an
    /// infinite backoff loop and nothing in any log to say why.
    pub const PROOF_FAILED: u16 = 4403;
    /// No `hello` within [`super::HANDSHAKE_TIMEOUT`].
    pub const HANDSHAKE_TIMEOUT: u16 = 4408;
    /// A message past [`super::MAX_SOCKET_MESSAGE_BYTES`]. Emitted by the WebSocket layer, not by
    /// the relay's own code, which is why it is a 1xxx and not a 4xxx.
    pub const TOO_LARGE: u16 = 1009;
    /// What follows the terminal `revoked` event.
    ///
    /// **Normal closure, not an application code, and the protocol document does not settle it.**
    /// §3's table covers handshake refusals only and §4.3 says merely that `revoked` "is followed
    /// by a close"; the TypeScript ingress calls `ws.close()` with no arguments, so its peer sees
    /// no status at all (1005), while the Go relay always sends a code and chose 1000. The
    /// consequence for *this* crate is the important half: 1000 is indistinguishable from an
    /// ordinary hang-up, so a revocation is recognised by the **event**, never by the code. See
    /// `client::Driver`'s `terminal` handling.
    pub const REVOKED: u16 = 1000;
}

/// The envelope names this crate knows. An unknown one is delivered, not refused (§2).
pub mod event {
    /// Client -> relay, the first message.
    pub const HELLO: &str = "hello";
    /// Relay -> client, the handshake's answer.
    pub const READY: &str = "ready";
    /// Relay -> machine, a nonce to prove possession of the enrolment key with (§3, issue #153).
    /// Only a machine principal is ever sent one.
    pub const CHALLENGE: &str = "challenge";
    /// Machine -> relay, the answer to a [`CHALLENGE`].
    pub const PROOF: &str = "proof";
    /// Relay -> client, the correlated reply to a `room` request.
    pub const ACK: &str = "ack";
    /// Client -> relay, join/leave a room.
    pub const ROOM: &str = "room";
    /// Both directions: the one envelope all forwarded traffic rides in.
    pub const FRAME: &str = "frame";
    /// Both directions: WebRTC signaling.
    pub const SIGNAL: &str = "signal";
    /// Machine -> relay: registry writes. A user principal's `uplink` is ignored by the relay.
    pub const UPLINK: &str = "uplink";
    /// Relay -> client: an uplink superseded under the writer lease. Terminal.
    pub const FENCED: &str = "fenced";
    /// Relay -> client: this principal's authorization epoch fell below the floor. Terminal.
    pub const REVOKED: &str = "revoked";
}

/// One decoded text message: `{"type":…, "id"?:…, "data"?:…}`.
///
/// `data` stays a [`Value`]. The envelope layer does not know what a `frame` payload looks like
/// and must not: §2 says a payload that fails its schema is dropped **silently** while a
/// malformed envelope is **ignored**, and those two are only distinguishable if the decodes are
/// separate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Envelope {
    /// The discriminant. Never empty — an empty `type` is a malformed envelope.
    pub name: String,
    /// The correlation id, echoed on the reply. `Some(String::new())` is a real, distinct value.
    pub id: Option<String>,
    /// The payload. `Some(Value::Null)` is an explicit `null` and is distinct from `None`.
    pub data: Option<Value>,
}

impl Envelope {
    /// An envelope with a payload and no correlation id — every relay -> client event (§4.3), and
    /// every fire-and-forget client message.
    #[must_use]
    pub fn new(name: impl Into<String>, data: Value) -> Self {
        Self {
            name: name.into(),
            id: None,
            data: Some(data),
        }
    }

    /// An envelope carrying a correlation id, which is what asks the relay for an `ack` (§5).
    #[must_use]
    pub fn correlated(name: impl Into<String>, id: impl Into<String>, data: Value) -> Self {
        Self {
            name: name.into(),
            id: Some(id.into()),
            data: Some(data),
        }
    }
}

/// "Ignore this message." Never "close the connection": after the handshake the relay always
/// ignores, and so does this client (§2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("relay: malformed envelope")]
pub struct MalformedEnvelope;

/// Parse one inbound text message.
///
/// # Errors
///
/// [`MalformedEnvelope`] for each of §2's four rejections: not JSON or not a JSON object (an
/// array, `null`, a bare string and a number all count as not an object); no `type`, or a `type`
/// that is not a non-empty string; an `id` that is present and not a string; an `id` longer than
/// [`MAX_CORRELATION_ID_LENGTH`] UTF-16 code units.
pub fn decode_envelope(raw: &str) -> Result<Envelope, MalformedEnvelope> {
    // Into a map, not a struct: this is the shape that makes "present but null" and "absent"
    // separable members rather than one `Option`.
    let Ok(Value::Object(mut members)) = serde_json::from_str::<Value>(raw) else {
        return Err(MalformedEnvelope);
    };

    let name = match members.get("type") {
        Some(Value::String(name)) if !name.is_empty() => name.clone(),
        _ => return Err(MalformedEnvelope),
    };

    // `remove` rather than `get`: `id` is checked for *presence* and a `null` must fail, so the
    // three cases (absent / null-or-non-string / string) are distinguished before anything else.
    let id = match members.remove("id") {
        None => None,
        Some(Value::String(id)) => {
            if utf16_length(&id) > MAX_CORRELATION_ID_LENGTH {
                return Err(MalformedEnvelope);
            }
            Some(id)
        }
        Some(_) => return Err(MalformedEnvelope),
    };

    Ok(Envelope {
        name,
        id,
        data: members.remove("data"),
    })
}

/// Serialize one envelope, with absent members omitted.
///
/// The omission is what keeps the constant overhead inside the reserve [`MAX_FRAME_BYTES`]
/// already subtracts: `{"type":"frame","data":` … `}` is 24 bytes, and an `id` nobody asked for
/// would be 12 more on every frame.
///
/// Member order is `type`, `id`, `data` — the Go relay's struct order — and it is **built by
/// hand rather than through a `Map`** for exactly that reason. `serde_json::Map` is a `BTreeMap`
/// unless the `preserve_order` feature is on, so an object built by insertion emits
/// `{"data":…,"id":…,"type":…}`. Turning that feature on would have been the smaller diff and is
/// the wrong fix: features unify across a workspace, so it would silently change the emitted
/// member order of every other crate here, including `cadre-protocol`, whose conformance corpus
/// is compared byte for byte.
///
/// Order inside `data` is *not* controlled: a payload serialized by serde comes out
/// alphabetically, where the TypeScript and Go emitters produce declaration order. Nothing on
/// this seam reads a payload positionally or hashes one — every member is read by name on both
/// sides — so the difference is invisible to the relay, and `tests/transcripts/` therefore pins
/// this client's own bytes rather than claiming byte-equality with the other implementations.
#[must_use]
pub fn encode_envelope(envelope: &Envelope) -> String {
    // A `String` of two JSON strings and one already-valid `Value` cannot fail to serialize:
    // there is no non-string key and no non-finite float to reject anywhere in it. The Go
    // relay's `mustEncode` drops the same impossible error for the same reason.
    let mut out = String::from("{\"type\":");
    out.push_str(&Value::String(envelope.name.clone()).to_string());
    if let Some(id) = &envelope.id {
        out.push_str(",\"id\":");
        out.push_str(&Value::String(id.clone()).to_string());
    }
    if let Some(data) = &envelope.data {
        out.push_str(",\"data\":");
        out.push_str(&data.to_string());
    }
    out.push('}');
    out
}

/// Count a string the way JavaScript's `String.length` does: one per UTF-16 code unit, so two
/// for anything outside the Basic Multilingual Plane.
#[must_use]
pub fn utf16_length(value: &str) -> usize {
    if value.is_ascii() {
        return value.len();
    }
    value.chars().map(char::len_utf16).sum()
}

/// Decoded inbound message that avoids building a `serde_json::Value` DOM for hot `frame`
/// envelopes when `"type":"frame"` precedes `"data"` (the canonical Go relay key order).
pub(crate) enum InboundEnvelope {
    Frame(Option<Box<RelayFrame>>),
    Generic(Envelope),
}

pub(crate) fn decode_inbound(raw: &str) -> Result<InboundEnvelope, MalformedEnvelope> {
    struct InboundVisitor;

    impl<'de> Visitor<'de> for InboundVisitor {
        type Value = InboundEnvelope;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a relay envelope JSON object")
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            let mut name: Option<String> = None;
            let mut id: Option<String> = None;
            let mut id_invalid = false;
            let mut type_invalid = false;
            let mut fast_frame: Option<Option<Box<RelayFrame>>> = None;
            let mut data: Option<Value> = None;

            while let Some(key) = map.next_key::<String>()? {
                match key.as_str() {
                    "type" => {
                        if fast_frame.is_some() {
                            return Err(de::Error::custom("fallback-to-generic"));
                        }
                        let value: Value = map.next_value()?;
                        match value {
                            Value::String(s) if !s.is_empty() => {
                                name = Some(s);
                                type_invalid = false;
                            }
                            _ => {
                                name = None;
                                type_invalid = true;
                            }
                        }
                    }
                    "id" => {
                        let value: Value = map.next_value()?;
                        match value {
                            Value::String(s) if utf16_length(&s) <= MAX_CORRELATION_ID_LENGTH => {
                                id = Some(s);
                                id_invalid = false;
                            }
                            _ => {
                                id = None;
                                id_invalid = true;
                            }
                        }
                    }
                    "data" => {
                        if name.as_deref() == Some(event::FRAME) && data.is_none() {
                            // Fast path: deserialize `RelayFrame` directly from the JSON stream
                            // without materialising a `Value` DOM + copying `ciphertext`.
                            match map.next_value::<RelayFrame>() {
                                Ok(frame) => fast_frame = Some(Some(Box::new(frame))),
                                Err(_) => {
                                    // `RelayFrame` failed to deserialize (e.g. malformed `data`);
                                    // cannot re-parse consumed tokens, so fail to generic fallback
                                    // only on syntax errors — `serde_json` already consumed valid
                                    // JSON or returned a syntax error. Wait: a serde type mismatch
                                    // aborts the deserializer, so we signal fallback via error.
                                    return Err(de::Error::custom("fallback-to-generic"));
                                }
                            }
                        } else {
                            fast_frame = None;
                            data = Some(map.next_value::<Value>()?);
                        }
                    }
                    _ => {
                        let _: de::IgnoredAny = map.next_value()?;
                    }
                }
            }

            if type_invalid || id_invalid {
                return Err(de::Error::custom("malformed-envelope"));
            }
            let Some(name) = name else {
                return Err(de::Error::custom("malformed-envelope"));
            };
            if name == event::FRAME {
                if let Some(frame) = fast_frame {
                    return Ok(InboundEnvelope::Frame(frame));
                }
            }
            Ok(InboundEnvelope::Generic(Envelope { name, id, data }))
        }
    }

    let mut de = serde_json::Deserializer::from_str(raw);
    match de::Deserializer::deserialize_any(&mut de, InboundVisitor) {
        Ok(env) if de.end().is_ok() => Ok(env),
        _ => decode_envelope(raw).map(InboundEnvelope::Generic),
    }
}

/// Serialize `{"type":"<name>","data":<payload>}` directly in one pass without building an
/// intermediate `serde_json::Value` DOM. Returns `(wire, payload_byte_len)`.
pub(crate) fn encode_fire_direct<T: serde::Serialize>(
    event_name: &str,
    payload: &T,
    capacity_hint: usize,
) -> (String, usize) {
    let prefix = format!("{{\"type\":\"{event_name}\",\"data\":");
    let prefix_len = prefix.len();
    let mut buf = Vec::with_capacity(prefix_len + capacity_hint + 1);
    buf.extend_from_slice(prefix.as_bytes());
    serde_json::to_writer(&mut buf, payload).expect("relay payload always serializes");
    let payload_len = buf.len() - prefix_len;
    buf.push(b'}');
    let wire = String::from_utf8(buf).expect("serde_json emits valid UTF-8");
    (wire, payload_len)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// §2's accepted shapes, case for case from the Go relay's `envelope_test.go`.
    #[test]
    fn the_documents_shapes_decode() {
        let cases: &[(&str, &str, Option<&str>, Option<&str>)] = &[
            ("{\"type\":\"frame\"}", "frame", None, None),
            (
                r#"{"type":"room","id":"7","data":{"type":"session.join","sessionId":"s-1"}}"#,
                "room",
                Some("7"),
                Some(r#"{"type":"session.join","sessionId":"s-1"}"#),
            ),
            (r#"{"type":"x","data":[1,2]}"#, "x", None, Some("[1,2]")),
            (
                r#"{"type":"from-the-future"}"#,
                "from-the-future",
                None,
                None,
            ),
            // An id that is present and empty is *not* absent: the relay acks it.
            (r#"{"type":"room","id":""}"#, "room", Some(""), None),
            // A duplicated key takes the last occurrence, as JavaScript does.
            (r#"{"type":"a","type":"b"}"#, "b", None, None),
            // `data` may be an explicit null, which is present and not absent.
            (r#"{"type":"x","data":null}"#, "x", None, Some("null")),
        ];
        for (raw, name, id, data) in cases {
            let envelope = decode_envelope(raw).unwrap_or_else(|_| panic!("{raw} was ignored"));
            assert_eq!(envelope.name, *name, "{raw}");
            assert_eq!(envelope.id.as_deref(), *id, "{raw}");
            // Compared as values, not as strings: `data` is carried through as a `Value`, whose
            // member order is serde's rather than the sender's. See `encode_envelope`.
            let expected = data.map(|text| {
                serde_json::from_str::<Value>(text).expect("the case's own data parses")
            });
            assert_eq!(envelope.data, expected, "{raw}");
        }

        let limit = "i".repeat(MAX_CORRELATION_ID_LENGTH);
        let raw = format!(r#"{{"type":"room","id":"{limit}"}}"#);
        assert_eq!(
            decode_envelope(&raw).expect("an id at the limit").id,
            Some(limit)
        );
    }

    /// §2's rejections. Every one of these is *ignored* by the relay rather than refused, which
    /// is why they are one error type and not several.
    #[test]
    fn malformed_messages_are_ignored() {
        for raw in [
            "not json",
            r#"["type","hello"]"#,
            "null",
            r#""hello""#,
            "7",
            r#"{"data":{}}"#,
            r#"{"type":""}"#,
            r#"{"type":7}"#,
            r#"{"type":null}"#,
            r#"{"type":"room","id":7}"#,
            // The one that a `#[serde(default)] Option<String>` would get wrong.
            r#"{"type":"room","id":null}"#,
            r#"{"TYPE":"hello"}"#,
        ] {
            assert_eq!(decode_envelope(raw), Err(MalformedEnvelope), "{raw}");
        }

        let over = "i".repeat(MAX_CORRELATION_ID_LENGTH + 1);
        assert_eq!(
            decode_envelope(&format!(r#"{{"type":"room","id":"{over}"}}"#)),
            Err(MalformedEnvelope)
        );
    }

    /// The bound is UTF-16 code units, so 33 astral characters (66 units) are refused and 32 (64)
    /// are not. A `chars().count()` bound would admit both; a `len()` bound would refuse both.
    #[test]
    fn correlation_ids_are_bounded_in_utf16_code_units() {
        let refused = "\u{1F600}".repeat(33);
        let admitted = "\u{1F600}".repeat(32);
        assert_eq!(utf16_length(&refused), 66);
        assert_eq!(utf16_length(&admitted), 64);
        assert_eq!(
            decode_envelope(&serde_json::json!({"type":"room","id":refused}).to_string()),
            Err(MalformedEnvelope)
        );
        assert!(
            decode_envelope(&serde_json::json!({"type":"room","id":admitted}).to_string()).is_ok()
        );
    }

    /// The encoder drops absent members and keeps present-but-empty ones.
    #[test]
    fn the_encoder_omits_absent_members() {
        assert_eq!(
            encode_envelope(&Envelope::new("frame", serde_json::json!({"a":1}))),
            r#"{"type":"frame","data":{"a":1}}"#
        );
        assert_eq!(
            encode_envelope(&Envelope {
                name: "ack".into(),
                id: Some("7".into()),
                data: None
            }),
            r#"{"type":"ack","id":"7"}"#
        );
        // ...and an id that is present and empty survives, which `skip_serializing_if =
        // "String::is_empty"` could not express.
        assert_eq!(
            encode_envelope(&Envelope {
                name: "ack".into(),
                id: Some(String::new()),
                data: None
            }),
            r#"{"type":"ack","id":""}"#
        );
    }

    /// The `frame` envelope's overhead is the 24 bytes §6 budgets for it. Measured, not asserted
    /// from the document: if this crate ever grew a member on the envelope, the sender's budget
    /// would silently stop being the number the other ingress uses.
    #[test]
    fn the_frame_envelope_costs_the_documented_24_bytes() {
        let payload = serde_json::json!({});
        let encoded = encode_envelope(&Envelope::new(event::FRAME, payload.clone()));
        assert_eq!(encoded.len() - payload.to_string().len(), 24, "{encoded}");
        const {
            assert!(
                24 <= SOCKET_IO_ENVELOPE_BYTES,
                "the envelope must fit the reserve"
            )
        };
    }

    /// [`MAX_SOCKET_MESSAGE_BYTES`] and [`MAX_FRAME_BYTES`] are a **second copy** of
    /// `packages/protocol/src/relay.ts`'s constants. This reads that file and compares, following
    /// `cadre-transport::version`'s precedent, so the copy cannot drift silently.
    #[test]
    fn the_size_constants_match_the_typescript_source() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/src/relay.ts");
        let source = std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("reading {}: {err}", path.display()));
        assert!(
            source.contains("export const MAX_RELAY_SOCKET_MESSAGE_BYTES = 1024 * 1024;"),
            "the socket ceiling has drifted from {}",
            path.display()
        );
        assert_eq!(MAX_SOCKET_MESSAGE_BYTES, 1024 * 1024);
        assert!(
            source.contains("export const SOCKET_IO_ENVELOPE_BYTES = 64;"),
            "the framing reserve has drifted"
        );
        assert_eq!(SOCKET_IO_ENVELOPE_BYTES, 64);
        assert!(
            source.contains(
                "export const MAX_RELAY_FRAME_BYTES = MAX_RELAY_SOCKET_MESSAGE_BYTES - SOCKET_IO_ENVELOPE_BYTES;"
            ),
            "the frame budget has drifted"
        );
        assert_eq!(MAX_FRAME_BYTES, 1_048_512);
    }
}
