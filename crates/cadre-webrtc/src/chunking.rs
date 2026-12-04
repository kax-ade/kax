//! # Chunking bulk payloads across a WebRTC data channel
//!
//! Port of `packages/transport/src/webrtc/chunking.ts`. **This module is a wire format**, and it is
//! the one place in this crate where a divergence is silent rather than loud: the peer on the far
//! end of a data channel may be a browser running the TypeScript, so a chunk this module sizes,
//! numbers or slices differently is a stalled transfer or a corrupt file, not a failing test.
//!
//! Every claim below is fenced by `tests/ts_vectors.rs` against output from the **real** TypeScript
//! chunker (`tests/vectors/emit-ts-vectors.mjs` imports the built `@cadre/transport` and calls it),
//! not against a second reading of the source. Where a vector could not be produced that way it
//! says so.
//!
//! # The chunk on the wire
//!
//! A chunk is not a new frame type. It is an ordinary [`BinaryEnvelope`] — the same
//! `{"type":"binary.frame","header":{...},"payloadB64":"..."}` JSON the text path already carries —
//! whose header is a `transport.chunk` and whose payload is a slice of the **encoded** original
//! frame:
//!
//! ```text
//!   original:  CDR1 | headerLen | header JSON | payload          (cadre_transport::binary_frame)
//!                        |
//!                        | encode, then slice at `chunkBytes`
//!                        v
//!   chunk i:   {"type":"binary.frame",
//!               "header":{"type":"transport.chunk",
//!                         "requestId":<groupId>,      // names the group; NOT the original's
//!                         "machineId":<copied>,       // present only if the original had one
//!                         "sessionId":<copied>,       // present only if the original had one
//!                         "seq":i,                    // 0-based, dense, no gaps
//!                         "final":i == count-1},
//!               "payloadB64":<base64 of encoded[i*w .. (i+1)*w]>}
//! ```
//!
//! Fields, and what is *verified* versus *derived*:
//!
//! | field | value | how it is established |
//! |---|---|---|
//! | envelope `type` | `binary.frame` | **verified** — literal envelope JSON in the vectors |
//! | header `type` | `transport.chunk` | **verified** — literal envelope JSON |
//! | header `requestId` | the group id, minted by the sender | **verified** (the emitter forces a fixed id so the output is reproducible; the *format* of a generated id is not a wire concern — see [`next_group_id`]) |
//! | header `machineId` / `sessionId` | copied from the original header, **omitted when absent** | **verified** — `with_routing_scope` and `empty_payload` vectors differ in exactly these keys |
//! | header `seq` | 0-based chunk index | **verified** |
//! | header `final` | `true` on the last chunk only | **verified** |
//! | `payloadB64` | standard padded base64 of the slice | **verified** — SHA-256 over each envelope's exact JSON string |
//! | chunk width | `min(requested, payload_budget(..))` | **verified** — the vectors record the chosen width per case, including the 60 KB-`machineId` case where the budget shrinks to 68060 |
//! | chunk count | `max(1, ceil(encoded_len / width))` | **verified** |
//!
//! Key *order* inside the header JSON is not in that table because it is not a wire property: both
//! ends parse the header as JSON. `serde` emits `BinaryFrameHeader`'s fields in declaration order
//! (alphabetical) and `JSON.stringify` emits them in insertion order, so the two produce the same
//! key/value set in a different sequence — the same permutation `cadre_transport::binary_frame`
//! documents and fences. The vectors therefore compare the *set* for header JSON and the exact
//! bytes for everything positional.
//!
//! # The limit, measured rather than assumed — and by whom
//!
//! The TypeScript's 262144 was measured against `node-datachannel@0.27.0` (libdatachannel) over a
//! real loopback channel. **That measurement is not inherited here**; see [`crate::peer`] for what
//! `webrtc-rs` does with the same number and where the two implementations could disagree. What
//! matters for *this* module is that 262144 is also what Chrome advertises
//! (`a=max-message-size:262144`), so it is the negotiated minimum against a webview peer either
//! way, and it is the number the TypeScript sizes its chunks against — which is what a Rust peer
//! talking to a TypeScript peer has to agree with.
//!
//! # Why the payload budget is 128 KiB
//!
//! A chunk does not travel as raw bytes. It is base64 inside a `binary.frame` envelope, that JSON
//! is sealed by `secretboxSeal`, and the ciphertext is base64 again inside a `RelayFrame` — two
//! base64 layers, so P payload bytes cost about 16/9 ≈ 1.78 P on the wire:
//!
//! ```text
//!   131072 payload
//! → 174764 base64                       (4/3)
//! → 174964 envelope JSON                (+ header, field names)
//! → 174980 sealed plaintext + MAC       (+16)
//! → 233308 ciphertext base64            (4/3)
//! → ~233470 relay.frame JSON            (+ nonce, scope, machineId)
//! ```
//!
//! 128 KiB is a *default*, not a constant: `machineId`, `sessionId` and `requestId` are unbounded
//! strings in the schema, so [`chunk_binary_frame`] recomputes the budget from the carrier header
//! it actually built and shrinks the chunk when the routing scope is unusually large. Sizing every
//! chunk at 128 KiB regardless would have turned one oversized send into several oversized sends.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use cadre_protocol::generated::{BinaryEnvelope, BinaryFrameHeader};
use cadre_transport::binary_frame::{
    decode_binary_frame, encode_binary_frame, to_binary_envelope, BinaryFrame,
    BINARY_FRAME_PREFIX_BYTES, MAX_HEADER_BYTES,
};

/// The SCTP message ceiling both ends size themselves against. See the module comment.
pub const MAX_DATACHANNEL_MESSAGE_BYTES: usize = 262_144;

/// Payload bytes per chunk, before the per-call budget derivation shrinks it.
pub const CHUNK_PAYLOAD_BYTES: usize = 128 * 1024;

/// The chunk carrier's `type`.
///
/// A transport-owned type rather than a re-use of the payload's own, because `seq`/`final` are
/// *already spoken for one layer up*: `FsManager` streams a file as `fs.readFile.chunk` frames
/// numbered 0..n under one `requestId`, and the client reassembles them. A transport that
/// renumbered those fields would be writing over application state. So the whole original frame —
/// its header included — becomes the opaque payload of a `transport.chunk` frame whose own
/// `seq`/`final` are the transport's.
pub const TRANSPORT_CHUNK: &str = "transport.chunk";

/// The wrapper's `type` for a **text** frame that has been split (§7.14).
///
/// A text command or event is not a binary frame, so it has no header to carry down into the
/// carriers. It is given one: its UTF-8 JSON becomes the payload of a `transport.text` frame, and
/// that frame is then split by [`chunk_binary_frame`] exactly as a bulk one is. The carriers are
/// ordinary [`TRANSPORT_CHUNK`]s — one scheme, one reassembler, one set of memory caps — and the
/// wrapper is what tells the far side that the bytes it just rebuilt are a message rather than a
/// payload.
///
/// A separate type rather than a flag on the carrier because the carrier is the *transport's*
/// envelope and stays uniform: the reassembler joins bytes and never inspects what they mean.
pub const TRANSPORT_TEXT: &str = "transport.text";

/// Highest chunk index accepted.
///
/// A frame claiming a two-billion `seq` would otherwise be a one-message denial of service.
///
/// **This is not the operative ceiling at small chunk widths, and the TypeScript's own comment
/// slightly oversells it.** It says 65536 chunks "still allows an 8 GiB message, which
/// `maxMessageBytes` refuses long before this does" — true, but the interaction runs the other way
/// too: the reassembler charges [`CHUNK_OVERHEAD_BYTES`] per chunk against `max_message_bytes`, so
/// at the 8 MiB default **no group of more than `floor(8 MiB / 257) = 32659` chunks can ever
/// complete, whatever its payload**, while [`chunk_binary_frame`] will happily emit 65536 of them.
/// Verified: the `at_max_seq_boundary` vector records a split the sender produces and a *default*
/// reassembler refuses. It cannot bite in production (the derived width is ~128 KiB, so 65536
/// chunks would be an 8 GiB message the message cap stops first) but it is a real asymmetry
/// between the two halves of this module and it is not written down anywhere else.
pub const MAX_CHUNK_SEQ: i64 = 65_535;

/// Ceiling on one reassembled message, when the receiver states no other.
///
/// `FsManager` streams 1 MiB frames, so this is eight of the largest thing the protocol asks for.
pub const DEFAULT_MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;

/// The most JSON one [`chunk_text_frame`] group may carry.
///
/// Derived from what the *receiver* will accept rather than chosen: a group is charged its payload
/// plus [`CHUNK_OVERHEAD_BYTES`] per chunk against [`DEFAULT_MAX_MESSAGE_BYTES`], so a sender that
/// ignored the accounting would spend several MB building a group the far side refuses on its last
/// chunk. This is the cheap early-out; [`chunk_text_frame`] also checks the exact charge against
/// the group it actually built, because an unusually large routing scope shrinks the chunk and
/// multiplies the per-chunk overhead.
///
/// The subtracted terms are the widest each can be: 64 chunks of overhead at the default width, the
/// frame prefix, and a full `MAX_HEADER_BYTES` wrapper header (a real one is ~120 bytes).
pub const MAX_CHUNKED_TEXT_BYTES: usize = DEFAULT_MAX_MESSAGE_BYTES
    - DEFAULT_MAX_MESSAGE_BYTES.div_ceil(CHUNK_PAYLOAD_BYTES) * CHUNK_OVERHEAD_BYTES
    - BINARY_FRAME_PREFIX_BYTES
    - MAX_HEADER_BYTES;

/// How many drops one reassembler will report before it goes quiet.
///
/// Verified against the TypeScript by *measurement* rather than by reading the constant: the
/// emitter provokes 500 drops through a throwing reporter and records how many calls arrived.
pub const DROP_REPORT_BUDGET: u32 = 32;

/// UTF-8 byte length.
///
/// In the TypeScript this is a 15-line hand-rolled scanner, and the reason is worth recording so
/// that its absence here does not read as an omission: **a JavaScript string is UTF-16**, so its
/// UTF-8 byte length is not knowable without a scan, and the scanner exists to avoid allocating an
/// encoded copy just to measure one. A Rust `str` is already UTF-8 and already knows its length.
///
/// The two implementations agree by construction for every string Rust can hold. They are checked
/// to agree anyway, over all twelve TypeScript vectors — including the three whose input is a
/// **lone surrogate**, which a Rust `String` cannot represent at all. Those are the interesting
/// ones: the TypeScript charges an unpaired surrogate 3 bytes (what it would encode to as U+FFFD),
/// which is exactly what `String::from_utf16_lossy` produces, so the numbers match rather than
/// merely being incomparable. See `ts_vectors::utf8_byte_length_agrees_with_the_typescript`.
#[must_use]
pub fn utf8_byte_length(value: &str) -> usize {
    value.len()
}

/// UTF-16 code units, which is what JavaScript's `String.prototype.length` counts.
///
/// Needed by [`frame_may_exceed`] alone, and needed *exactly* rather than approximately: the
/// TypeScript bound multiplies `machineId.length` by 6, and `.length` for `"中"` is 1 while for
/// `"😀"` it is 2. Reaching for `str::len` (bytes) here would give 3 and 4 — a different, larger,
/// still-safe bound that answers `true` where the TypeScript answers `false`. Fenced by the
/// `routing_multibyte` vector, which mixes both.
fn utf16_len(value: &str) -> usize {
    if value.is_ascii() {
        return value.len();
    }
    value.chars().map(char::len_utf16).sum()
}

/// Whether a wire string is too large for one message on a path with this `limit`.
///
/// The TypeScript brackets the scan with two fast paths (`length > limit` ⇒ over, `length * 3 <=
/// limit` ⇒ under) because measuring a 256 KiB JS string costs a scan. Here the length *is* the
/// byte count, so the fast paths and the slow path are the same comparison. Fenced by the
/// `three_byte_over` vector, whose whole purpose is to be undecidable by either fast path.
#[must_use]
pub fn exceeds_message_limit(value: &str, limit: usize) -> bool {
    value.len() > limit
}

/// The most a JSON string can cost per source character: `JSON.stringify` renders a control
/// character, or a lone surrogate, as a six-byte `\uXXXX` escape. Every unescaped alternative is
/// cheaper — at most 3 UTF-8 bytes for a BMP character, and 4 for a surrogate *pair*, which is two
/// UTF-16 units.
const MAX_JSON_BYTES_PER_CHAR: usize = 6;

/// The `relay.frame` skeleton with every field present and all values empty:
/// `{"type":"relay.frame","scope":"session","machineId":"","sessionId":"","senderUserId":"",`
/// `"targetUserId":"","nonce":"","ciphertext":""}`.
const RELAY_FRAME_SKELETON_BYTES: usize = 160;

/// The routing strings a `RelayFrame` carries in clear, for [`frame_may_exceed`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SealedFrameShape {
    /// Base64 ciphertext from the seal. One ASCII byte per character, needing no JSON escape.
    pub ciphertext: String,
    /// Base64 nonce from the seal. Same.
    pub nonce: String,
    /// The routing machine id, in clear on the outer frame.
    pub machine_id: String,
    /// The routing session id, when the frame is session-scoped.
    pub session_id: Option<String>,
    /// The reply target, on a daemon reply.
    pub target_user_id: Option<String>,
}

/// Borrowed variant of [`frame_may_exceed`] so senders do not have to clone the ciphertext string
/// just to test the upper bound.
#[must_use]
pub fn frame_may_exceed_parts(
    ciphertext: &str,
    nonce: &str,
    machine_id: &str,
    session_id: Option<&str>,
    target_user_id: Option<&str>,
    limit: usize,
) -> bool {
    let routing = utf16_len(machine_id)
        + session_id.map_or(0, utf16_len)
        + target_user_id.map_or(0, utf16_len);
    let bound = utf16_len(ciphertext)
        + utf16_len(nonce)
        + routing * MAX_JSON_BYTES_PER_CHAR
        + RELAY_FRAME_SKELETON_BYTES;
    bound > limit
}

/// Could the serialized `relay.frame` for this sealed payload exceed `limit`?
///
/// **A genuine upper bound, not an estimate**, and that is the whole requirement: `false` has to
/// mean "certainly under", because a sender that trusts a `false` skips the measurement and emits.
/// `ciphertext` and `nonce` are this process's own base64, so they are one ASCII byte per character
/// and need no escaping; the routing ids are unbounded strings from the schema, so they are charged
/// at the worst [`MAX_JSON_BYTES_PER_CHAR`] a JSON encoder can spend. A frame that answers `false`
/// here cannot be over `limit` however hostile its metadata.
///
/// The vectors check the *implication* (`false` ⇒ the real serialized wire is under `limit`) and
/// the exact boolean, on seven shapes including one whose routing ids are entirely control
/// characters — the worst case for the bound, where charging one byte per character instead of six
/// would answer "certainly under" for a frame six times the guess.
#[must_use]
pub fn frame_may_exceed(frame: &SealedFrameShape, limit: usize) -> bool {
    frame_may_exceed_parts(
        &frame.ciphertext,
        &frame.nonce,
        &frame.machine_id,
        frame.session_id.as_deref(),
        frame.target_user_id.as_deref(),
        limit,
    )
}

/// True for a frame this module produced. Senders use it to refuse to chunk a chunk.
#[must_use]
pub fn is_transport_chunk(header: &BinaryFrameHeader) -> bool {
    header.r#type == TRANSPORT_CHUNK
}

/// True for the wrapper [`chunk_text_frame`] builds: the rebuilt bytes are a text message.
#[must_use]
pub fn is_transport_text(header: &BinaryFrameHeader) -> bool {
    header.r#type == TRANSPORT_TEXT
}

/* ------------------------------------------------------------------ *
 * Sender
 * ------------------------------------------------------------------ */

/// Per-process group-id counter. The prefix is drawn once (see [`next_group_id`]).
static GROUP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A fresh group id: `chk-<per-process prefix>-<counter, base 36>`.
///
/// The TypeScript draws its prefix from `Math.random()`; a v4 UUID's low 32 bits are the same
/// thing with a real generator behind them, and `uuid` is already a workspace dependency. The
/// *format* is not a wire concern — the far end treats `requestId` as an opaque group key and
/// never parses it — so this is deliberately not fenced by a vector. What is fenced is that the
/// emitter can force a fixed id, i.e. that generation is not baked into the split.
///
/// `Relaxed` is the right ordering: the only requirement is that no two calls return the same
/// number, which `fetch_add` gives on its own. Nothing is published through this counter.
fn next_group_id() -> String {
    format!(
        "chk-{}-{}",
        sender_prefix(),
        to_base36(GROUP_COUNTER.fetch_add(1, Ordering::Relaxed) + 1)
    )
}

/// The per-process prefix both id generators share, so two senders on one channel cannot collide
/// by counting. Drawn once; `Math.random()` in the TypeScript, a v4 UUID's low 32 bits here.
fn sender_prefix() -> &'static str {
    use std::sync::OnceLock;
    static PREFIX: OnceLock<String> = OnceLock::new();
    PREFIX.get_or_init(|| to_base36(u64::from(uuid::Uuid::new_v4().as_fields().0)))
}

/// `Number.prototype.toString(36)`, for the group id's counter.
fn to_base36(mut value: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_owned();
    }
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[usize::try_from(value % 36).expect("modulo 36 fits usize")]);
        value /= 36;
    }
    out.reverse();
    String::from_utf8(out).expect("base36 digits are ASCII")
}

/// How a caller may override the split.
#[derive(Clone, Debug, Default)]
pub struct ChunkOptions {
    /// Requested payload width. Capped by the derived budget; `Some(0)` is refused.
    pub chunk_bytes: Option<usize>,
    /// Test hook. Production callers let the module number its own groups.
    pub group_id: Option<String>,
    /// The message ceiling to size against. Defaults to [`MAX_DATACHANNEL_MESSAGE_BYTES`].
    ///
    /// **Not in the TypeScript**, and added for a measured reason rather than for generality: the
    /// TypeScript hard-codes 262144 because libdatachannel and Chrome both negotiate that, and a
    /// `webrtc-rs` peer does not — `tests/loopback.rs` measures its ceiling at **65536**, and
    /// `crate::peer` explains why. A single hard-coded constant would mean this crate's own
    /// backend cannot carry a chunk this crate's own chunker produces.
    ///
    /// Leaving it `None` reproduces the TypeScript exactly, which is what every vector uses.
    pub message_limit: Option<usize>,
}

/// Wire cost of the two base64 layers over a chunk *payload*.
const PAYLOAD_INFLATION: f64 = 16.0 / 9.0;

/// Wire cost of the chunk *header*. It is JSON inside the sealed plaintext, so it pays the outer
/// base64 only — one 4/3, not two.
const HEADER_INFLATION: f64 = 4.0 / 3.0;

/// Everything neither payload nor header: the `relay.frame` field names, `machineId`, the base64
/// nonce, the seal's 16-byte MAC, `targetUserId` on a daemon reply, JSON punctuation. Measured at
/// ~160 bytes for a realistic frame; 1 KiB is a deliberate over-provision, and costs 576 payload
/// bytes per chunk to hold.
const WIRE_CONSTANT_BYTES: f64 = 1024.0;

/// The largest payload that still fits one message, given a carrier header of `header_bytes` of
/// which `routing_bytes` are `machineId`/`sessionId`.
///
/// The routing fields are charged twice over: once sealed inside the carrier header, and once **in
/// clear on the outer `RelayFrame`**, which is how the relay picks a room and how each end picks a
/// key. Charging them at 4/3 only — as if they appeared once — is what let a legal 60 KB
/// `machineId` produce chunks that were each still too large for the channel.
///
/// **The floating-point arithmetic is reproduced operation-for-operation, deliberately.** An
/// integer reformulation (`(MAX - CONST) * 9 / 16` and so on) would be tidier and would give a
/// different answer by a byte or two, and a chunk one byte wider than the TypeScript's is a chunk
/// a browser peer's reassembler rejects for width mismatch — its `rejectionFor` refuses an
/// interior chunk whose size differs from the group's. Both sides are IEEE-754 doubles evaluating
/// the same expression in the same order, so they produce the same bits. Fenced by
/// `huge_routing_scope_shrinks_the_chunk`, whose recorded width is 68060 — a number no rounding
/// scheme reaches by accident.
fn payload_budget(header_bytes: usize, routing_bytes: usize, limit: usize) -> i64 {
    #[allow(clippy::cast_precision_loss)] // both are far below 2^53
    let overhead = header_bytes as f64 * HEADER_INFLATION + routing_bytes as f64;
    #[allow(clippy::cast_precision_loss)]
    let budget = ((limit as f64 - WIRE_CONSTANT_BYTES - overhead) / PAYLOAD_INFLATION).floor();
    #[allow(clippy::cast_possible_truncation)] // bounded by MAX_DATACHANNEL_MESSAGE_BYTES above
    let budget = budget as i64;
    budget
}

/// Split one binary frame into `transport.chunk` envelopes small enough to cross the channel.
///
/// The *encoded* frame is what gets split — magic, header and payload as one byte string — so the
/// original arrives at the far side byte-identical, header included, and nothing above the
/// transport ever learns that it was divided. `requestId` names the group, `seq` numbers the
/// pieces from 0, and the last carries `final`.
///
/// `machineId`/`sessionId` are copied onto every chunk because they are the *routing* scope: the
/// relay picks a room from `sessionId` and both ends pick the sealing key from it. Copying them is
/// not a leak — the outer `RelayFrame` carries the same `sessionId` in clear today.
///
/// The chunk may come out **smaller than asked for**: [`payload_budget`] is recomputed from the
/// carrier header actually built, so an unusually large routing scope shrinks the pieces rather
/// than producing pieces that are each still too big.
///
/// # Returns `None`
///
/// When the frame cannot be split usefully, and the caller falls back to its socket floor:
///
/// - a `transport.chunk` is never nested (that would let one hostile frame expand without bound),
/// - `chunk_bytes` of `Some(0)`, which would loop forever,
/// - a header over the 64 KiB encode cap, which has nothing to split,
/// - more than `MAX_CHUNK_SEQ + 1` pieces, which the receiver would refuse the tail of,
/// - a routing scope that leaves no room for any payload at all.
///
/// The TypeScript refuses three further `chunkBytes` values — negative, fractional and `NaN` —
/// which `usize` makes unrepresentable. The corresponding vectors are checked by asserting the
/// *type* excludes them rather than by calling with them, which is the honest form of that claim.
#[must_use]
pub fn chunk_binary_frame(
    header: &BinaryFrameHeader,
    payload: &[u8],
    options: &ChunkOptions,
) -> Option<Vec<BinaryEnvelope>> {
    if is_transport_chunk(header) {
        return None;
    }
    let requested = options.chunk_bytes.unwrap_or(CHUNK_PAYLOAD_BYTES);
    if requested == 0 {
        return None;
    }

    // An over-cap header: nothing to split usefully, leave it to the caller's floor.
    let encoded = encode_binary_frame(header, payload).ok()?;

    let group_id = options.group_id.clone().unwrap_or_else(next_group_id);
    // The carrier is built as a `BinaryFrameHeader` rather than an ad-hoc map so that the *same*
    // struct is measured and emitted. Measuring one shape and sending another is how a budget
    // silently stops covering the thing it was computed for.
    let carrier = BinaryFrameHeader {
        r#type: TRANSPORT_CHUNK.to_owned(),
        request_id: group_id,
        machine_id: header.machine_id.clone(),
        session_id: header.session_id.clone(),
        seq: None,
        r#final: None,
        cols: None,
        rows: None,
        content_type: None,
        error: None,
        truncated: None,
    };
    // `seq`/`final` are added per chunk; MAX_CHUNK_SEQ and `false` are their widest renderings.
    let widest = BinaryFrameHeader {
        seq: Some(MAX_CHUNK_SEQ),
        r#final: Some(false),
        ..carrier.clone()
    };
    let carrier_bytes = serde_json::to_string(&widest)
        .expect("BinaryFrameHeader is a plain struct of scalars")
        .len();
    let routing_bytes = header.machine_id.as_deref().map_or(0, str::len)
        + header.session_id.as_deref().map_or(0, str::len);
    let budget = payload_budget(
        carrier_bytes,
        routing_bytes,
        options
            .message_limit
            .unwrap_or(MAX_DATACHANNEL_MESSAGE_BYTES),
    );
    if budget <= 0 {
        // The routing scope alone will not fit: the floor is the only path.
        return None;
    }
    let chunk_bytes = requested.min(usize::try_from(budget).expect("checked positive"));

    let count = encoded.len().div_ceil(chunk_bytes).max(1);
    if i64::try_from(count).unwrap_or(i64::MAX) > MAX_CHUNK_SEQ + 1 {
        return None; // the receiver would refuse the tail anyway
    }

    let mut out = Vec::with_capacity(count);
    for seq in 0..count {
        let start = seq * chunk_bytes;
        let end = (start + chunk_bytes).min(encoded.len());
        let piece = BinaryFrameHeader {
            seq: Some(i64::try_from(seq).expect("count <= MAX_CHUNK_SEQ + 1")),
            r#final: Some(seq == count - 1),
            ..carrier.clone()
        };
        out.push(to_binary_envelope(piece, &encoded[start..end]));
    }
    Some(out)
}

/// Per-process text-group counter, separate from [`GROUP_COUNTER`] as the TypeScript's is.
static TEXT_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A fresh text-wrapper id: `txt-<per-process prefix>-<counter, base 36>`.
///
/// The prefix is the same per-process one [`next_group_id`] draws, and the counter is a second one,
/// exactly as the TypeScript keeps `groupCounter` and `textCounter` apart. Neither the prefix nor
/// the `txt-` marker is a wire concern — the far end treats the wrapper's `requestId` as an opaque
/// group key — so the *format* is not fenced by a vector, only its uniqueness.
fn next_text_id() -> String {
    format!(
        "txt-{}-{}",
        sender_prefix(),
        to_base36(TEXT_COUNTER.fetch_add(1, Ordering::Relaxed) + 1)
    )
}

/// Split an oversized **text** frame — a `session.event`, a command — into the same carriers
/// (§7.14).
///
/// `json` is the serialized message, *not* the sealed `RelayFrame` around it: each carrier is
/// sealed on its own way out, so what travels is the message's own bytes. They become the payload
/// of a [`TRANSPORT_TEXT`] wrapper frame, and that frame is split by [`chunk_binary_frame`], so
/// everything §7.11 established — the budget derived from the routing scope, the never-nested rule,
/// the receiver's caps and its per-chunk charge — applies unchanged. The far side rebuilds the
/// wrapper, reads its payload back with [`text_from_frame`] and dispatches the message.
///
/// `machine_id`/`session_id` are the scope the carriers must carry: the relay picks a room from
/// `sessionId` and both ends pick the sealing key from it, so a session-scoped message must name
/// its session on every chunk or the pieces would be sealed with the wrong key and routed to the
/// wrong room.
///
/// Callers only use this where the frame would otherwise be dropped or where the peer explicitly
/// opted in. Otherwise a text frame that does not fit the channel crosses the relay socket whole
/// for compatibility with peers that predate text reassembly.
///
/// # Returns `None`
///
/// When the message cannot be moved this way, and the caller does what it did before: over
/// [`MAX_CHUNKED_TEXT_BYTES`], a routing scope that leaves no room for a payload, or a group whose
/// exact charge still exceeds what a default receiver accepts. The last is decided **after** the
/// group is built, because the chunk width is [`chunk_binary_frame`]'s to choose and re-deriving it
/// here would be a second copy of the budget to disagree with the first.
#[must_use]
pub fn chunk_text_frame(
    json: &str,
    machine_id: Option<&str>,
    session_id: Option<&str>,
    options: &ChunkOptions,
) -> Option<Vec<BinaryEnvelope>> {
    // Measured before the encode, not after: the string is already the largest thing in memory on
    // this path, and a message that is going to be refused should not be copied first.
    if utf8_byte_length(json) > MAX_CHUNKED_TEXT_BYTES {
        return None;
    }
    let payload = json.as_bytes();
    let header = BinaryFrameHeader {
        r#type: TRANSPORT_TEXT.to_owned(),
        request_id: next_text_id(),
        machine_id: machine_id.map(str::to_owned),
        session_id: session_id.map(str::to_owned),
        seq: None,
        r#final: None,
        cols: None,
        rows: None,
        content_type: None,
        error: None,
        truncated: None,
    };
    let chunks = chunk_binary_frame(&header, payload, options)?;
    // The charge a default receiver will apply, computed exactly rather than assumed: the encoded
    // wrapper's bytes plus the per-chunk floor. A group over this is refused on arrival, so sending
    // it would be several MB spent to lose them.
    let encoded = BINARY_FRAME_PREFIX_BYTES
        + serde_json::to_string(&header).map_or(usize::MAX, |json| json.len())
        + payload.len();
    if encoded.saturating_add(chunks.len().saturating_mul(CHUNK_OVERHEAD_BYTES))
        > DEFAULT_MAX_MESSAGE_BYTES
    {
        return None;
    }
    Some(chunks)
}

/// The text a [`TRANSPORT_TEXT`] frame carries, or `None` if it is not one or its payload is not
/// valid UTF-8.
///
/// The caller still has to parse and validate what comes back — this is a decoder, not a boundary.
///
/// The TypeScript uses a `fatal: true` `TextDecoder` here rather than the lossy default, "so that a
/// group that rebuilds into invalid UTF-8 is refused rather than silently repaired into a string
/// that then fails to parse for a reason nobody can trace back to the bytes". `String::from_utf8`
/// is that same refusal; `String::from_utf8_lossy` would be the defect.
///
/// # One measured divergence from `TextDecoder`, stated rather than engineered around
///
/// A WHATWG `TextDecoder("utf-8")` defaults to `ignoreBOM: false`, which means it **strips** a
/// leading `EF BB BF` — `fatal: true` does not change that. `String::from_utf8` keeps it, so a
/// group whose bytes begin with a BOM decodes to a string starting `U+FEFF`, which the caller's
/// `serde_json` then refuses. The TypeScript would have parsed it.
///
/// Unreachable for anything this workspace sends: the payload is `JSON.stringify` /
/// `serde_json::to_string` output, which never begins with a BOM. It is reachable only from a peer
/// that deliberately prepends one, and for that peer this port is **stricter** — the direction this
/// codebase has been bitten by twice, which is why it is written down rather than left to be
/// rediscovered. Stripping it here was rejected: it would make the decoder accept a byte sequence
/// no sender in this system produces, to match a browser quirk, at the cost of a decoder that does
/// something other than decode.
#[must_use]
pub fn text_from_frame(frame: &BinaryFrame) -> Option<String> {
    if !is_transport_text(&frame.header) {
        return None;
    }
    String::from_utf8(frame.payload.to_vec()).ok()
}

/* ------------------------------------------------------------------ *
 * Reassembler
 * ------------------------------------------------------------------ */

/// What one *chunk* costs the accounting on top of its payload.
///
/// Without it the caps are not a memory bound at all: a peer sending 65536 empty chunks per group
/// holds a map entry and an allocation each while `pending_bytes` stays at zero. Charging a floor
/// per chunk turns the byte ceilings into chunk ceilings too — at the defaults, 32768 chunks in one
/// message and 65536 across all of them.
///
/// 256 was "a deliberate over-estimate of a `Map` entry plus a typed-array header on V8". It is
/// kept **unchanged** here even though a Rust `HashMap` entry plus a `Vec` header costs less,
/// because the number is not really a memory model: it is the constant that decides which groups a
/// peer can hold open, and it appears in the arithmetic the vectors record. Retuning it for Rust's
/// allocator would make every recorded `pending_bytes` wrong and buy nothing.
const CHUNK_OVERHEAD_BYTES: usize = 256;

/// Tuning for [`BinaryChunkReassembler`]. Every field defaults; see each for what `None` means.
///
/// # How the TypeScript's `positiveLimit` maps onto these types
///
/// `positiveLimit(value, fallback)` returns `fallback` for `undefined` and for anything
/// non-finite, and otherwise `max(1, floor(value))`. Three of its five cases are unrepresentable
/// in `usize`/`u64` — negative, fractional, `NaN`/`Infinity` — so the type system does that work.
/// The one that survives is **zero**, and it does *not* mean "default": `positiveLimit(0, 16)` is
/// `1`. `Some(0)` therefore clamps to 1 here too.
///
/// That distinction is worth stating because the TypeScript's own test for it does not make it.
/// `chunking.test.ts:460` feeds `[NaN, 0, -5, 0.5, Infinity]` and asserts `pendingGroups <= 16`
/// with the comment "the default, not unbounded" — an assertion `0`, `-5` and `0.5` satisfy by
/// clamping to **1**, not by defaulting to 16. The vectors record the real numbers
/// (`unusable_max_groups_zero` reports "more than 1 groups assembling"), so this port is fenced
/// against the behaviour rather than against the comment.
#[derive(Clone, Debug, Default)]
pub struct ChunkReassemblerLimits {
    /// Ceiling on one reassembled message, charged over payload **plus**
    /// [`CHUNK_OVERHEAD_BYTES`] per chunk. Default 8 MiB.
    pub max_message_bytes: Option<usize>,
    /// Ceiling on everything assembling at once. Default 16 MiB. This is the memory bound.
    pub max_total_bytes: Option<usize>,
    /// How many groups may assemble concurrently. Default 16. Bytes alone are not a bound when a
    /// peer can open thousands of groups each one chunk short of completion.
    pub max_groups: Option<usize>,
    /// How long a group may sit without a new chunk, in milliseconds. Default 60 s.
    pub ttl_ms: Option<i64>,
}

/// A positive limit, defaulted and floored at 1. See [`ChunkReassemblerLimits`].
fn positive_limit(value: Option<usize>, fallback: usize) -> usize {
    value.map_or(fallback, |v| v.max(1))
}

/// The injectable clock. Named because `Box<dyn FnMut() -> i64 + Send>` in a struct field reads as
/// noise, and because both aliases below are the *same* shape the TypeScript passes as `limits.now`
/// and `limits.onDrop`.
type Clock = Box<dyn FnMut() -> i64 + Send>;

/// The drop-diagnostics sink. See [`BinaryChunkReassembler::with_drop_reporter`].
type DropReporter = Box<dyn FnMut(&str) + Send>;

#[derive(Debug)]
struct PendingGroup {
    chunks: HashMap<i64, Vec<u8>>,
    /// Payload bytes, for the completeness join.
    bytes: usize,
    /// Payload bytes plus [`CHUNK_OVERHEAD_BYTES`] per chunk, for the caps.
    charged: usize,
    max_seq: i64,
    final_seq: Option<i64>,
    /// Width of the interior chunks, learned from the first non-final arrival.
    chunk_size: Option<usize>,
    /// Width of the final chunk, which is never wider than an interior one.
    final_size: Option<usize>,
    touched: i64,
    /// Insertion rank, purely to reproduce JavaScript `Map` iteration order.
    ///
    /// Not decoration: [`BinaryChunkReassembler::oldest_except`] picks the *first* group with the
    /// smallest `touched`, and with a millisecond clock several groups routinely share one. JS
    /// `Map` iterates in insertion order, so "first" is well defined there; a Rust `HashMap`
    /// iterates arbitrarily, and the eviction victim would differ run to run. The vectors
    /// (`group_count_cap` evicts `chk-r-g-0` then `-1` then `-2`) would be flaky rather than
    /// wrong, which is worse.
    rank: u64,
}

/// Rebuilds frames split by [`chunk_binary_frame`], and passes everything else straight through.
///
/// One instance per inbound channel — per remote peer on the daemon, one per transport on the
/// client — because a group id is only unique within the sender that minted it.
///
/// # What it is defended against
///
/// - **Out-of-order arrival.** Chunks are stored by index in a map, never appended, so order of
///   arrival is irrelevant. A group completes when its `final` index has been seen *and* every
///   index below it is present, checked in O(1) from `max_seq` and the map's size.
/// - **Interleaving.** Groups are keyed by the sender-minted `requestId`, so any number of
///   transfers may be in flight over one channel without touching one another.
/// - **A peer that vanishes mid-message.** Nothing is waiting on the missing tail: the group ages
///   out on [`ChunkReassemblerLimits::ttl_ms`] (swept on the next accept, so there is no timer to
///   leak) and is dropped outright by [`Self::reset`] when the channel closes.
/// - **Unbounded growth.** Three independent caps: per-message bytes, total pending bytes, and
///   group count. A new chunk that would breach the total evicts the least recently touched groups
///   first, and is itself refused if it still does not fit.
/// - **A sender contradicting itself.** A repeated index, two different `final` indices, a chunk
///   past `final`, or a size that disagrees with the group's other chunks discards the whole group
///   rather than reassembling a plausible-looking splice of them.
///
/// # What it is *not*
///
/// **Not an integrity mechanism.** A group carries no length, count or digest of the frame it
/// rebuilds, so a peer that lies — one chunk labelled `final`, or two frames spliced under one
/// group id — produces a short frame. That is not a capability chunking adds: the same peer can
/// send the same short frame unchunked, over either path. Content integrity belongs to the
/// protocol that asked for the bytes, where it already lives.
pub struct BinaryChunkReassembler {
    groups: HashMap<String, PendingGroup>,
    max_message_bytes: usize,
    max_total_bytes: usize,
    max_groups: usize,
    ttl_ms: i64,
    now: Clock,
    report: Option<DropReporter>,
    total: usize,
    drops_reported: u32,
    next_rank: u64,
}

/// Hand-written because the clock and the drop reporter are boxed closures, which have no `Debug`.
/// The alternative — dropping `missing_debug_implementations` for this type — would make a
/// reassembler that has silently stopped completing groups unloggable, which is the one situation
/// where its state is the thing you need.
impl std::fmt::Debug for BinaryChunkReassembler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BinaryChunkReassembler")
            .field("pending_groups", &self.groups.len())
            .field("pending_bytes", &self.total)
            .field("max_message_bytes", &self.max_message_bytes)
            .field("max_total_bytes", &self.max_total_bytes)
            .field("max_groups", &self.max_groups)
            .field("ttl_ms", &self.ttl_ms)
            .field("drops_reported", &self.drops_reported)
            .finish_non_exhaustive()
    }
}

impl BinaryChunkReassembler {
    /// A reassembler with the given limits, the wall clock, and no drop reporting.
    #[must_use]
    pub fn new(limits: &ChunkReassemblerLimits) -> Self {
        Self {
            groups: HashMap::new(),
            max_message_bytes: positive_limit(limits.max_message_bytes, DEFAULT_MAX_MESSAGE_BYTES),
            max_total_bytes: positive_limit(limits.max_total_bytes, 16 * 1024 * 1024),
            max_groups: positive_limit(limits.max_groups, 16),
            #[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
            ttl_ms: limits.ttl_ms.map_or(60_000, |v| v.max(1)),
            now: Box::new(wall_clock_ms),
            report: None,
            total: 0,
            drops_reported: 0,
            next_rank: 0,
        }
    }

    /// Replace the clock. The TypeScript takes `now` as a limit field; here it is a builder step
    /// so that [`ChunkReassemblerLimits`] stays a plain `Clone + Debug` value.
    #[must_use]
    pub fn with_clock(mut self, now: impl FnMut() -> i64 + Send + 'static) -> Self {
        self.now = Box::new(now);
        self
    }

    /// Diagnostics for a discard. Silent by default, and **rate-limited** to
    /// [`DROP_REPORT_BUDGET`] calls for the life of the instance: a peer that can provoke a drop
    /// per frame must not be able to write the log at line rate.
    ///
    /// The TypeScript additionally swallows a throw from the subscriber, because a `log` that
    /// throws would take down the socket pump that called `accept`. A Rust closure that panics is
    /// not the same hazard — it unwinds the caller either way — and catching it would need
    /// `UnwindSafe` bounds on the closure that would exclude most useful loggers. So the guarantee
    /// here is narrower and stated rather than silently dropped: **a panicking reporter panics the
    /// caller.** The rate limit, which is the half that defends against a hostile peer, is kept.
    #[must_use]
    pub fn with_drop_reporter(mut self, report: impl FnMut(&str) + Send + 'static) -> Self {
        self.report = Some(Box::new(report));
        self
    }

    /// Groups still assembling.
    #[must_use]
    pub fn pending_groups(&self) -> usize {
        self.groups.len()
    }

    /// Accounted bytes held: payload plus [`CHUNK_OVERHEAD_BYTES`] per chunk. Never exceeds
    /// `max_total_bytes`, which is what makes that number a memory bound rather than a payload
    /// bound.
    #[must_use]
    pub fn pending_bytes(&self) -> usize {
        self.total
    }

    fn on_drop(&mut self, reason: &str) {
        if self.drops_reported >= DROP_REPORT_BUDGET {
            return;
        }
        self.drops_reported += 1;
        let suffix = if self.drops_reported == DROP_REPORT_BUDGET {
            " (further drops will not be reported)"
        } else {
            ""
        };
        if let Some(report) = self.report.as_mut() {
            report(&format!("{reason}{suffix}"));
        }
    }

    /// Feed every inbound binary frame through this.
    ///
    /// Returns the frame to dispatch — the frame itself when it was never chunked, the rebuilt
    /// original when a group just completed — or `None` while a group is still incomplete or when
    /// the frame was discarded.
    #[must_use]
    pub fn accept(&mut self, frame: BinaryFrame) -> Option<BinaryFrame> {
        // Before the early return, not after: a channel busy with ordinary frames and no further
        // chunks would otherwise hold an abandoned group for as long as it stayed busy. `sweep` is
        // a no-op when nothing is assembling, which is the overwhelmingly common case.
        self.sweep();
        if !is_transport_chunk(&frame.header) {
            return Some(frame);
        }

        let request_id = frame.header.request_id.clone();
        let seq = frame.header.seq;
        let is_final = frame.header.r#final == Some(true);
        let Some(seq) = seq.filter(|s| (0..=MAX_CHUNK_SEQ).contains(s)) else {
            // `String(undefined)` is "undefined" in the TypeScript's message, and the vector
            // records it, so `None` has to render the same way rather than as Rust's "None".
            let shown = frame
                .header
                .seq
                .map_or_else(|| "undefined".to_owned(), |s| s.to_string());
            self.on_drop(&format!(
                "chunk for {request_id} has an unusable seq {shown}"
            ));
            return None;
        };
        let size = frame.payload.len();
        let charge = size + CHUNK_OVERHEAD_BYTES;
        if charge > self.max_message_bytes {
            self.on_drop(&format!(
                "chunk {seq} of {request_id} is {size} bytes, over the {} message cap",
                self.max_message_bytes
            ));
            self.discard(&request_id);
            return None;
        }

        // Every rejection below is decided *before* `make_room` runs, so a chunk that is going to
        // be refused can never evict a healthy transfer on its way to being refused.
        if self.groups.contains_key(&request_id) {
            if let Some(failure) = self.rejection_for(&request_id, seq, size, is_final) {
                self.on_drop(&failure);
                self.discard(&request_id);
                return None;
            }
            if !self.make_room(charge, Some(&request_id)) {
                self.on_drop(&format!("no room for chunk {seq} of {request_id}"));
                self.discard(&request_id);
                return None;
            }
        } else {
            if !self.make_room(charge, None) {
                self.on_drop(&format!(
                    "no room for a new group {request_id} of {size} bytes"
                ));
                return None;
            }
            let rank = self.next_rank;
            self.next_rank += 1;
            let touched = (self.now)();
            self.groups.insert(
                request_id.clone(),
                PendingGroup {
                    chunks: HashMap::new(),
                    bytes: 0,
                    charged: 0,
                    max_seq: -1,
                    final_seq: None,
                    chunk_size: None,
                    final_size: None,
                    touched,
                    rank,
                },
            );
        }

        let touched = (self.now)();
        let group = self
            .groups
            .get_mut(&request_id)
            .expect("just inserted or already present");
        // Copied, not retained: `frame.payload` is a slice of the decoder's buffer (`Bytes` keeps
        // the whole inbound message alive for as long as any slice of it lives), and holding it
        // would pin the whole message for as long as the group is open. Exactly the TypeScript's
        // `Uint8Array.from(frame.payload)`, and for exactly its reason.
        group.chunks.insert(seq, frame.payload.to_vec());
        group.bytes += size;
        group.charged += charge;
        group.max_seq = group.max_seq.max(seq);
        group.touched = touched;
        self.total += charge;
        if is_final {
            group.final_seq = Some(seq);
            group.final_size = Some(size);
        } else if group.chunk_size.is_none() {
            group.chunk_size = Some(size);
        }

        // O(1): indices are unique map keys and none exceeds `max_seq`, so "every index up to
        // final_seq is present" is exactly "max_seq is final_seq and there are final_seq + 1".
        let final_seq = group.final_seq?;
        if group.max_seq != final_seq || i64::try_from(group.chunks.len()).ok()? != final_seq + 1 {
            return None;
        }

        let group = self.take(&request_id)?;
        let mut joined = Vec::with_capacity(group.bytes);
        for i in 0..=final_seq {
            joined.extend_from_slice(group.chunks.get(&i).expect("density just checked"));
        }
        let Some(rebuilt) = decode_binary_frame(joined) else {
            self.on_drop(&format!(
                "{request_id} reassembled into something that is not a binary frame"
            ));
            return None;
        };
        if is_transport_chunk(&rebuilt.header) {
            // A chunk carrying a chunk is either a bug or an attempt to make one message unfold
            // into many. The sender never nests, so refuse rather than recurse.
            self.on_drop(&format!("{request_id} reassembled into a nested chunk"));
            return None;
        }
        Some(rebuilt)
    }

    /// Forget everything in flight. Called when the channel that fed it is gone.
    pub fn reset(&mut self) {
        self.groups.clear();
        self.total = 0;
    }

    /// Drop groups that have gone quiet. Lazy — driven by traffic, so there is no timer to leak.
    fn sweep(&mut self) {
        if self.groups.is_empty() {
            return;
        }
        let deadline = (self.now)() - self.ttl_ms;
        // Collected first, then sorted by insertion rank: the TypeScript iterates its `Map` in
        // insertion order and reports each expiry as it goes, and the report budget makes that
        // order observable.
        let mut expired: Vec<(u64, String, usize)> = self
            .groups
            .iter()
            .filter(|(_, g)| g.touched <= deadline)
            .map(|(id, g)| (g.rank, id.clone(), g.chunks.len()))
            .collect();
        expired.sort_unstable();
        for (_, id, chunks) in expired {
            self.on_drop(&format!("{id} expired with {chunks} chunks assembled"));
            self.discard(&id);
        }
    }

    /// Evict least-recently-touched groups until `size` more bytes fit. False if it never will.
    fn make_room(&mut self, size: usize, keep: Option<&str>) -> bool {
        if size > self.max_total_bytes {
            return false;
        }
        while self.total + size > self.max_total_bytes {
            let Some(victim) = self.oldest_except(keep) else {
                return false;
            };
            self.on_drop(&format!("evicted {victim} to make room for {size} bytes"));
            self.discard(&victim);
        }
        if keep.is_none() {
            while self.groups.len() >= self.max_groups {
                let Some(victim) = self.oldest_except(None) else {
                    return false;
                };
                self.on_drop(&format!(
                    "evicted {victim}: more than {} groups assembling",
                    self.max_groups
                ));
                self.discard(&victim);
            }
        }
        true
    }

    /// The least recently touched group, ties broken by insertion order. See [`PendingGroup::rank`].
    fn oldest_except(&self, keep: Option<&str>) -> Option<String> {
        self.groups
            .iter()
            .filter(|(id, _)| Some(id.as_str()) != keep)
            .min_by_key(|(_, g)| (g.touched, g.rank))
            .map(|(id, _)| id.clone())
    }

    fn discard(&mut self, request_id: &str) {
        self.take(request_id);
    }

    fn take(&mut self, request_id: &str) -> Option<PendingGroup> {
        let group = self.groups.remove(request_id)?;
        self.total -= group.charged;
        Some(group)
    }

    /// Why this chunk cannot join this group, or `None` if it can.
    ///
    /// Pure with respect to the group — it inspects and returns a reason rather than discarding —
    /// so that every contradiction is known *before* [`Self::make_room`] is allowed to evict
    /// anything on its behalf.
    fn rejection_for(
        &self,
        request_id: &str,
        seq: i64,
        size: usize,
        is_final: bool,
    ) -> Option<String> {
        let group = self.groups.get(request_id)?;
        if group.chunks.contains_key(&seq) {
            return Some(format!("chunk {seq} of {request_id} arrived twice"));
        }
        if group.charged + size + CHUNK_OVERHEAD_BYTES > self.max_message_bytes {
            return Some(format!(
                "{request_id} exceeds the {}-byte message cap",
                self.max_message_bytes
            ));
        }
        if is_final {
            if let Some(known) = group.final_seq {
                if known != seq {
                    return Some(format!(
                        "chunk {seq} of {request_id} contradicts final chunk {known}"
                    ));
                }
            }
        } else if let Some(known) = group.final_seq {
            if seq > known {
                return Some(format!(
                    "chunk {seq} of {request_id} is past its final chunk {known}"
                ));
            }
        }
        if is_final && group.max_seq > seq {
            // Declaring a last chunk below one already delivered would leave the group permanently
            // incomplete — dead memory until the TTL. Refuse it as the contradiction it is.
            return Some(format!(
                "final chunk {seq} of {request_id} is below chunk {}, already seen",
                group.max_seq
            ));
        }
        // Uniform sizing. The sender slices at one fixed width, so every chunk but the last is
        // exactly that width and the last is no wider. A consistency check, not integrity: it
        // costs nothing and it refuses the sloppiest way of splicing two messages under one id.
        if let Some(width) = group.chunk_size {
            if !is_final && size != width {
                return Some(format!(
                    "chunk {seq} of {request_id} is {size} bytes among {width}-byte chunks"
                ));
            }
            if is_final && size > width {
                return Some(format!(
                    "final chunk {seq} of {request_id} is {size} bytes, wider than its {width}-byte chunks"
                ));
            }
        }
        if let Some(final_size) = group.final_size {
            if !is_final && size < final_size {
                return Some(format!(
                    "chunk {seq} of {request_id} is narrower than the {final_size}-byte final chunk"
                ));
            }
        }
        None
    }
}

/// Milliseconds since the Unix epoch, i.e. `Date.now()`.
fn wall_clock_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}
