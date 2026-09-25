//! # CADRE binary frame, layout v1
//!
//! Port of `packages/transport/src/binary-frame.ts`. **This module is a wire format**: a
//! byte-level divergence from the TypeScript is a silent interop failure with a client that is
//! not being replaced, so every claim below is fenced by `tests/ts_vectors.rs` against bytes
//! emitted by the real TypeScript encoder (`tests/vectors/emit-ts-vectors.mjs`), not against a
//! second reading of the source.
//!
//! A WebSocket *binary* message. Text frames are unchanged and unaffected: this is a second,
//! additive frame type that a peer distinguishes by the transport's own text/binary flag, never
//! by sniffing content.
//!
//! ```text
//!  byte:  0    1    2    3   4        7   8            8+H-1   8+H          N-1
//!        +----+----+----+----+---------+---+--------------+---+---------------+
//!        | 'C'| 'D'| 'R'| '1'|  headerLen  |  header JSON     |    payload    |
//!        | 43 | 44 | 52 | 31 |  uint32 BE  |  UTF-8, H bytes  |  opaque bytes |
//!        +----+----+----+----+---------+---+--------------+---+---------------+
//!          \_______________/  \_________/   \______________/   \_____________/
//!              magic (4)        length (4)      header (H)       N - 8 - H
//! ```
//!
//! - **Magic** — the four ASCII bytes `CDR1`. `1` is the *framing* version and is bumped only if
//!   this layout changes; it is deliberately **not** the protocol version, which versions message
//!   semantics. A frame that does not start with the magic is dropped, which keeps a stray binary
//!   message from some other speaker on the port from being interpreted as ours.
//! - **headerLen** — uint32, **big-endian**. Counts header bytes only, never the magic, the
//!   length field, or the payload.
//! - **header** — UTF-8 JSON, validated. Capped at [`MAX_HEADER_BYTES`] so a bogus length cannot
//!   make a decoder allocate.
//! - **payload** — everything after the header, byte-exact and never parsed. Its length is
//!   implied: WebSocket messages are already length-delimited, so a trailing length field would
//!   only be a second source of truth to disagree with.
//!
//! # Where Rust and TypeScript produce different bytes, and why it is not a divergence
//!
//! `JSON.stringify` emits an object's keys in **insertion order**; serde emits a struct's fields
//! in **declaration order**, and `cadre-protocol`'s generated `BinaryFrameHeader` declares them
//! alphabetically. So for the same logical header the two produce the same key/value set in a
//! different order.
//!
//! That is not an interop failure and it is not merely assumed to be one:
//!
//! - The header is self-describing JSON and key order carries no meaning in JSON. Each side
//!   *parses* the other's header rather than pattern-matching its bytes.
//! - `headerLen` is unaffected: reordering keys of an object permutes bytes without adding or
//!   removing any, so the byte count is identical. Fenced by
//!   `rust_header_json_is_a_permutation_of_the_typescript_one`, which asserts equal length and
//!   equal multiset of bytes over all nine TypeScript vectors — including the non-ASCII one,
//!   where a length in *characters* would differ from a length in bytes.
//! - The magic, the length field and the payload — the three spans a peer reads positionally —
//!   are byte-identical. Fenced by `rust_encoder_reproduces_the_typescript_prefix_and_payload`.
//!
//! # What is *not* ported
//!
//! `toBytes` / `toBytesAsync`. They exist because JavaScript hands a binary message over as one
//! of five unrelated types (`Buffer`, `Buffer[]`, `ArrayBuffer`, a `DataView`-ish view, or a
//! `Blob`) and the receiving code has to guess which. `tokio-tungstenite` delivers
//! `Message::Binary(Bytes)`, one type, already contiguous. Porting the coercion would be porting
//! a workaround for a problem this runtime does not have — and the `Blob` branch, the only reason
//! `toBytesAsync` exists at all, has no counterpart outside a browser.

use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::{DecodePaddingMode, Engine};
use bytes::Bytes;
use cadre_protocol::generated::{BinaryEnvelope, BinaryFrameHeader};

/// The four ASCII bytes `CDR1`.
pub const BINARY_FRAME_MAGIC: [u8; 4] = [0x43, 0x44, 0x52, 0x31];

/// Bytes before the header: 4 magic + 4 length.
pub const BINARY_FRAME_PREFIX_BYTES: usize = 8;

/// Ceiling on the JSON header. 64 KiB is thousands of times any real header and small enough that
/// a corrupt or hostile `headerLen` cannot be used to make a decoder allocate.
pub const MAX_HEADER_BYTES: usize = 64 * 1024;

/// A decoded binary frame: schema-checked header, opaque payload.
///
/// `payload` is a [`Bytes`] rather than a `Vec<u8>` so that decoding a 10 MiB frame slices the
/// received buffer instead of copying it — the same thing `bytes.subarray(headerEnd)` does in the
/// TypeScript. A `Vec<u8>` here would be a copy the signature does not admit to.
#[derive(Clone, Debug, PartialEq)]
pub struct BinaryFrame {
    /// The schema-checked header. See [`parse_binary_frame_header`] for what "checked" covers.
    pub header: BinaryFrameHeader,
    /// The bytes after the header, never parsed and never copied.
    pub payload: Bytes,
}

/// The one thing that can go wrong when *building* a frame.
///
/// The TypeScript throws a bare `Error` here; a typed error is the Rust equivalent of the
/// `/over the/` assertion its own test makes on the message.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum EncodeError {
    /// The serialized header exceeded [`MAX_HEADER_BYTES`]. Raised before the frame buffer is
    /// sized, so an oversized header never allocates for the frame it would have produced.
    #[error("binary frame header is {actual} bytes, over the {limit} limit")]
    HeaderTooLarge {
        /// What the header actually serialized to, in bytes.
        actual: usize,
        /// [`MAX_HEADER_BYTES`], repeated so the message is self-contained in a log.
        limit: usize,
    },
}

/// Build a binary frame. The payload is copied once, into the output buffer, and never inspected.
///
/// # Errors
///
/// [`EncodeError::HeaderTooLarge`] when the serialized header exceeds [`MAX_HEADER_BYTES`].
/// Checked *before* the output buffer is sized, so an oversized header never allocates for the
/// frame it would have produced.
pub fn encode_binary_frame(
    header: &BinaryFrameHeader,
    payload: &[u8],
) -> Result<Vec<u8>, EncodeError> {
    // `to_vec` on a struct of `String`/`i64`/`bool` cannot fail: serde_json's only error paths
    // here are a non-string map key and a `Serialize` impl that returns one, neither of which
    // this type can produce. Panicking on the impossible beats widening the error enum with a
    // variant no caller can trigger and every caller must match.
    let header_bytes = serde_json::to_vec(header)
        .expect("BinaryFrameHeader is a plain struct of scalars; serialization cannot fail");
    if header_bytes.len() > MAX_HEADER_BYTES {
        return Err(EncodeError::HeaderTooLarge {
            actual: header_bytes.len(),
            limit: MAX_HEADER_BYTES,
        });
    }
    let mut out =
        Vec::with_capacity(BINARY_FRAME_PREFIX_BYTES + header_bytes.len() + payload.len());
    out.extend_from_slice(&BINARY_FRAME_MAGIC);
    // `to_be_bytes`, spelled out, because the TypeScript relies on `DataView.setUint32` defaulting
    // to big-endian — a default that reads as an accident unless the port states the intent.
    // The cast cannot truncate: the length was just checked against 64 KiB.
    out.extend_from_slice(
        &u32::try_from(header_bytes.len())
            .expect("checked <= MAX_HEADER_BYTES")
            .to_be_bytes(),
    );
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(payload);
    Ok(out)
}

/// Parse a binary frame. Returns `None` for anything malformed — a wrong magic, a truncated
/// buffer, an oversized header, invalid UTF-8, invalid JSON, or a header the schema rejects.
///
/// Dropping rather than erroring matches how text frames behave ([`crate::frame::decode_client_frame`]
/// returns `None`): this is a zero-trust boundary, and a `Result` here would only invite the
/// caller pumping the socket to `?` its way out of the read loop on a frame some other speaker
/// sent.
///
/// `impl Into<Bytes>` rather than `&[u8]` so the zero-copy path is the *default* one: a `Bytes`
/// or a `Vec<u8>` is taken by value and sliced, and only a caller who has nothing but a borrowed
/// slice pays for a copy.
pub fn decode_binary_frame(bytes: impl Into<Bytes>) -> Option<BinaryFrame> {
    let bytes: Bytes = bytes.into();
    if bytes.len() < BINARY_FRAME_PREFIX_BYTES {
        return None;
    }
    if bytes[..BINARY_FRAME_MAGIC.len()] != BINARY_FRAME_MAGIC {
        return None;
    }
    // `u32::from_be_bytes` on the four length bytes; widened to `usize` before any arithmetic so
    // that a hostile 0xFFFFFFFF cannot wrap `header_end` on a 32-bit target and point the payload
    // slice back inside the header. Fenced by the `headerlen_uint32_max` vector.
    let header_len = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if header_len > MAX_HEADER_BYTES {
        return None;
    }
    let header_end = BINARY_FRAME_PREFIX_BYTES + header_len;
    if header_end > bytes.len() {
        return None;
    }
    // `from_utf8` refuses rather than repairing with U+FFFD, matching `new TextDecoder("utf-8",
    // { fatal: true })`. A lenient decoder would turn a corrupt byte into a character the schema
    // might then accept, which is how a mangled header becomes a *valid* one.
    let header_text = std::str::from_utf8(&bytes[BINARY_FRAME_PREFIX_BYTES..header_end]).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(header_text).ok()?;
    let header = parse_binary_frame_header(parsed)?;
    Some(BinaryFrame {
        header,
        payload: bytes.slice(header_end..),
    })
}

/// True when a buffer starts with the CADRE binary-frame magic. Cheap pre-filter for a decoder.
#[must_use]
pub fn is_binary_frame(bytes: &[u8]) -> bool {
    bytes.len() >= BINARY_FRAME_MAGIC.len()
        && bytes[..BINARY_FRAME_MAGIC.len()] == BINARY_FRAME_MAGIC
}

/* ------------------------------------------------------------------ *
 * Header validation
 * ------------------------------------------------------------------ */

/// `BinaryFrameHeader.safeParse`, hand-ported.
///
/// **The one place this crate re-implements a schema, and the only place it should.** The reason
/// it has to:
///
/// `cadre-protocol` is explicit that its generated types carry *shape* and the JSON Schema
/// artifact carries *constraints* — `minLength`, `minimum`, `maximum` and the four cross-field
/// refinements are enforced by validating against the artifact and by nothing in the type system.
/// That division is right for a message crate, and wrong for this function, because:
///
/// 1. The validator (`jsonschema`) is a **dev-dependency** of `cadre-protocol` on purpose: making
///    it a real one would carry the 135 KB artifact plus `fancy-regex`, `fraction`, `idna` and the
///    ICU tables into every binary, for a port whose stated purpose is footprint. So there is no
///    validator available to a consumer at run time, by design.
/// 2. This is the frame boundary of a daemon. `cols`/`rows` are capped at 1000 precisely so that
///    "a header is parsed before anything has been authorized" cannot let a caller choose how much
///    a renderer allocates (`packages/protocol/src/binary.ts`). A decoder that took `cols:
///    1_000_000` would delete the reason the cap exists.
/// 3. It is eleven constraints over eleven fields, all of them local — small enough to port
///    exactly, and small enough for `tests/ts_vectors.rs` to fence every one against a vector the
///    TypeScript decoder itself refused.
///
/// The rejected alternative was to accept whatever deserializes and document the gap. That reads
/// as a decision until the first frame that exercises it, at which point it is a hole in the
/// daemon that the type signature claimed was closed.
///
/// The wider text path (`ClientCommand`/`DaemonEvent`) is **not** given the same treatment, and
/// that asymmetry is deliberate: see [`crate::frame`] for what is unenforced there and why
/// porting 279 definitions by hand is the worse option.
fn parse_binary_frame_header(value: serde_json::Value) -> Option<BinaryFrameHeader> {
    // Shape first: this rejects a non-object, a missing `type`/`requestId`, a `null` in an
    // optional field (see `cadre_protocol::serde_support::optional_non_null`), a non-integer
    // `seq`, and a string where a number belongs. Unknown keys are dropped, as zod's `.strip()`
    // does.
    let header: BinaryFrameHeader = serde_json::from_value(value).ok()?;
    header_satisfies_the_schema(&header).then_some(header)
}

/// The constraint half of [`parse_binary_frame_header`], over an already-deserialized header.
///
/// Separate because there are **two** ways a header reaches this crate and only one of them goes
/// through `serde_json::from_value` here. The other is a `binary.frame` *text* command, whose
/// `header` field `cadre-protocol` deserializes for us with no constraint checking at all — so
/// [`from_binary_envelope`] has to run the same rules or the text path is a hole straight past the
/// careful byte path. (In the TypeScript there is no such hole, because `decodeClientCommand` runs
/// the same zod schema on the envelope's header that `decodeBinaryFrame` runs on the byte frame's.
/// This is that equivalence, restored by hand.)
fn header_satisfies_the_schema(header: &BinaryFrameHeader) -> bool {
    // `z.string().min(1)` on `type`, `requestId`, and — through the shared primitives —
    // `machineId`, `sessionId`, `contentType`, `error`.
    if header.r#type.is_empty() || header.request_id.is_empty() {
        return false;
    }
    for optional in [
        &header.machine_id,
        &header.session_id,
        &header.content_type,
        &header.error,
    ] {
        if optional.as_deref().is_some_and(str::is_empty) {
            return false;
        }
    }
    // `z.number().int().nonnegative()`. Integrality is already settled by the field being `i64`.
    if header.seq.is_some_and(|seq| seq < 0) {
        return false;
    }
    // `z.number().int().positive().max(1000)` — the allocation bound, inclusive at 1000.
    for axis in [header.cols, header.rows] {
        if axis.is_some_and(|n| !(1..=1000).contains(&n)) {
            return false;
        }
    }
    // The `superRefine`: a shell terminal's bytes may never carry a session id, because
    // `sessionId` is the relay's routing scope and a plain shell has no session. Keyed on the
    // `shell.` prefix rather than one literal, so a later shell operation inherits the rule.
    !(header.r#type.starts_with("shell.") && header.session_id.is_some())
}

/* ------------------------------------------------------------------ *
 * Text-transport fallback
 *
 * The relay socket and the WebRTC data channel carry a sealed frame whose ciphertext is a string,
 * and the seal itself takes UTF-8. So on those paths a binary frame travels as a `BinaryEnvelope`
 * text frame with a base64 payload: correct and byte-exact, but paying the base64 cost the direct
 * path avoids.
 *
 * Ported here rather than left to the relay crate because the *codec* is this module's — the
 * relay crate will own the transport that uses it, and two copies of a base64 acceptance rule is
 * how the two ends stop agreeing on what a valid payload is.
 * ------------------------------------------------------------------ */

/// Wrap a binary frame as the text `binary.frame` message.
#[must_use]
pub fn to_binary_envelope(header: BinaryFrameHeader, payload: &[u8]) -> BinaryEnvelope {
    BinaryEnvelope {
        r#type: BinaryEnvelope::TYPE.to_owned(),
        header,
        payload_b64: base64_encode(payload),
    }
}

/// Unwrap a `binary.frame` message back into header + bytes. `None` if the base64 is invalid **or
/// the header does not satisfy the schema**.
///
/// The header check is not redundant, and finding that out is what put it here. On the byte path
/// the header is validated by [`decode_binary_frame`]; on this path it arrives inside a
/// `ClientCommand`, which `cadre-protocol` deserializes for shape only — so without this, a text
/// `binary.frame` carrying `cols: 1_000_000` or a `shell.*` type with a `sessionId` would be handed
/// to a host that the byte path would have refused. The TypeScript has no such asymmetry because
/// one zod schema covers both.
#[must_use]
pub fn from_binary_envelope(envelope: BinaryEnvelope) -> Option<BinaryFrame> {
    if !header_satisfies_the_schema(&envelope.header) {
        return None;
    }
    let payload = base64_decode(&envelope.payload_b64)?;
    Some(BinaryFrame {
        header: envelope.header,
        payload: Bytes::from(payload),
    })
}

/// Standard base64 (RFC 4648 §4), padded — what `Buffer.from(bytes).toString("base64")` emits.
#[must_use]
pub fn base64_encode(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// The decoder's engine.
///
/// `allow_trailing_bits` is on, and that is a port of a documented decision rather than laxity:
/// the TypeScript tolerates non-zero padding bits (`"AB=="`) because "the payload is opaque bytes,
/// so the low bits of a final partial group change nothing a reader can observe". base64's default
/// engine *rejects* that string, so leaving the default would make the Rust reject a payload the
/// TypeScript accepts — a divergence in the direction that breaks a live connection rather than
/// one that admits garbage.
///
/// Padding mode is `Indifferent` because the canonical-length rule below has already settled it;
/// see [`base64_decode`].
const BASE64_DECODER: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// Decode standard base64, `None` for anything non-canonical.
///
/// The checks run **before** the engine, in the same order as the TypeScript, and that ordering is
/// the point of the function. The comment it ports:
///
/// > `atob` accepts unpadded input and `Buffer.from` truncates silently at the first bad byte;
/// > leaving the length check to the runtime made the same string decode in Node and fail in a
/// > webview.
///
/// The Rust engine is a third runtime with a fourth opinion, so the rule stays where the
/// TypeScript put it: in the caller, applied identically everywhere, with the engine used only
/// for the arithmetic.
#[must_use]
pub fn base64_decode(value: &str) -> Option<Vec<u8>> {
    if value.is_empty() {
        return Some(Vec::new());
    }
    if !base64_shape_is_canonical(value) {
        return None;
    }
    let expected = expected_base64_bytes(value)?;
    let decoded = BASE64_DECODER.decode(value).ok()?;
    // The TypeScript compares the decoded length against the length the *string* implies, because
    // `Buffer.from` silently truncates. Kept because it is a cheap assertion that the engine and
    // the shape check agree; if it ever fires, one of the two is wrong.
    (decoded.len() == expected).then_some(decoded)
}

/// `^[A-Za-z0-9+/]*={0,2}$`, by hand.
///
/// Anchored, so padding is only ever at the end. The TypeScript regex also refuses whitespace and
/// newlines, which several base64 readers accept.
///
/// **Measured redundant, kept deliberately.** Mutation check on 2026-08-15: replacing this call
/// with `if false` leaves all 11 vector tests green, because [`BASE64_DECODER`] independently
/// refuses every string in the corpus — `"YQ=A"`, `"===="`, `"a b"` and `"not base64!"` all fail
/// the engine's own alphabet and padding rules, and the length rule below catches the rest. So
/// this function is not fenced by a test and a reader should not assume it is.
///
/// It stays because the engine's strictness is a *configuration*, not a contract: two of its knobs
/// (`allow_trailing_bits`, `DecodePaddingMode`) are already tuned here to match the TypeScript, and
/// a third tune — or a `base64` release that changes a default — would move the verdict silently.
/// The rule the TypeScript applies belongs in the caller, applied identically everywhere, which is
/// the whole point of the comment it ports.
fn base64_shape_is_canonical(value: &str) -> bool {
    let bytes = value.as_bytes();
    let body_len = bytes.len() - bytes.iter().rev().take_while(|b| **b == b'=').count();
    let padding = bytes.len() - body_len;
    if padding > 2 {
        return false;
    }
    bytes[..body_len]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
}

/// Byte count for canonical base64, or `None` when the length itself is not canonical.
///
/// Non-zero padding bits (`"AB=="`) are tolerated: see [`BASE64_DECODER`].
fn expected_base64_bytes(value: &str) -> Option<usize> {
    if !value.len().is_multiple_of(4) {
        return None;
    }
    let padding = if value.ends_with("==") {
        2
    } else {
        usize::from(value.ends_with('='))
    };
    Some((value.len() / 4) * 3 - padding)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header() -> BinaryFrameHeader {
        BinaryFrameHeader {
            r#type: "fs.readFile.chunk".to_owned(),
            request_id: "r-1".to_owned(),
            seq: Some(0),
            r#final: Some(true),
            machine_id: None,
            session_id: None,
            content_type: None,
            error: None,
            cols: None,
            rows: None,
            truncated: None,
        }
    }

    /// The text path must not be a way past the byte path's schema check.
    ///
    /// `decode_binary_frame` validates the header it parses. A `binary.frame` *text* command
    /// carries a header that `cadre-protocol` deserializes for shape only — so without the check in
    /// [`from_binary_envelope`], the same header that is refused as bytes is accepted as text. The
    /// TypeScript has no such asymmetry: one zod schema covers both, which is why this asymmetry
    /// was a port defect rather than a design difference.
    #[test]
    fn the_envelope_path_applies_the_same_header_schema_as_the_byte_path() {
        /// Why the header is invalid, and the edit that makes it so.
        type Case = (&'static str, fn(&mut BinaryFrameHeader));
        let cases: [Case; 5] = [
            ("a shell frame may not carry a sessionId", |h| {
                h.r#type = "shell.output".to_owned();
                h.session_id = Some("s-1".to_owned());
            }),
            (
                "cols is capped so a header cannot size an allocation",
                |h| h.cols = Some(1_000_000),
            ),
            ("rows is capped too", |h| h.rows = Some(0)),
            ("seq is non-negative", |h| h.seq = Some(-1)),
            ("requestId is min(1)", |h| h.request_id = String::new()),
        ];
        for (why, break_it) in cases {
            let mut bad = header();
            break_it(&mut bad);

            // The byte path refuses it...
            let frame = encode_binary_frame(&bad, b"payload").expect("encoding does not validate");
            assert!(decode_binary_frame(frame).is_none(), "byte path: {why}");
            // ...and so must the text path.
            let envelope = to_binary_envelope(bad, b"payload");
            assert!(
                from_binary_envelope(envelope).is_none(),
                "envelope path: {why}"
            );
        }

        // And a good header still round-trips, so the check is not simply refusing everything.
        let good = to_binary_envelope(header(), b"payload");
        let back = from_binary_envelope(good).expect("a valid header still unwraps");
        assert_eq!(back.payload.as_ref(), b"payload");
    }
}
