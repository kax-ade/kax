//! §7.14's text path: `chunk_text_frame` / `text_from_frame`.
//!
//! # What fences this, and what does not
//!
//! `tests/ts_vectors.rs` checks the *binary* chunker against output from the real TypeScript
//! (`tests/vectors/emit-ts-vectors.mjs` imports the built `@cadre/transport` and calls it). **There
//! are no vectors for the text path**, and that is stated rather than glossed: this suite fences the
//! two things a second reading of the source can honestly establish —
//!
//! 1. **The constants match the TypeScript's**, read out of `chunking.ts` at test time rather than
//!    copied here, following `cadre-relay-client`'s `the_size_constants_match_the_typescript_source`.
//!    A drift in `TRANSPORT_TEXT` or in the `MAX_CHUNKED_TEXT_BYTES` expression is what would make a
//!    browser peer's reassembler and this one disagree about whether a group is acceptable.
//! 2. **The round trip**, including the refusals, because the wrapper is split by
//!    `chunk_binary_frame` — which *is* vector-fenced — so everything positional about the carriers
//!    is already covered one layer down.
//!
//! What is **not** established here: that the TypeScript, given the same message and routing scope,
//! emits the same number of carriers with the same widths. That follows from the wrapper header
//! being byte-identical and `chunk_binary_frame` being fenced, but it is an argument rather than a
//! measurement, and a real vector would settle it.

use cadre_protocol::generated::{BinaryEnvelope, BinaryFrameHeader};
use cadre_transport::binary_frame::from_binary_envelope;
use cadre_webrtc::chunking::{
    chunk_text_frame, is_transport_chunk, is_transport_text, text_from_frame,
    BinaryChunkReassembler, ChunkOptions, ChunkReassemblerLimits, CHUNK_PAYLOAD_BYTES,
    DEFAULT_MAX_MESSAGE_BYTES, MAX_CHUNKED_TEXT_BYTES, TRANSPORT_TEXT,
};

/// The TypeScript this is a port of, read rather than remembered.
fn typescript_source() -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/transport/src/webrtc/chunking.ts");
    std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("cannot read {}: {err}", path.display()))
}

/// Rebuild a group the way a receiver does.
fn rebuild(chunks: Vec<BinaryEnvelope>) -> Option<String> {
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut done = None;
    for chunk in chunks {
        assert!(
            is_transport_chunk(&chunk.header),
            "every carrier is a transport.chunk"
        );
        if let Some(whole) = reassembler.accept(from_binary_envelope(chunk)?) {
            assert!(done.is_none(), "a group completes once");
            done = Some(whole);
        }
    }
    text_from_frame(&done?)
}

/// The wrapper type and the size expression are a **second copy** of `chunking.ts`'s. This reads
/// that file and compares, so the copy cannot drift silently.
#[test]
fn the_text_constants_match_the_typescript_source() {
    let source = typescript_source();
    assert!(
        source.contains(&format!(
            r#"export const TRANSPORT_TEXT = "{TRANSPORT_TEXT}""#
        )),
        "TRANSPORT_TEXT has drifted from chunking.ts"
    );
    // `MAX_CHUNKED_TEXT_BYTES` is an expression there, so what is compared is the expression's
    // shape plus this side's evaluation of it. The terms are the ones that decide whether a group
    // the sender builds is one the receiver will accept.
    assert!(
        source.contains("export const MAX_CHUNKED_TEXT_BYTES = DEFAULT_MAX_MESSAGE_BYTES"),
        "the MAX_CHUNKED_TEXT_BYTES derivation has moved"
    );
    assert_eq!(DEFAULT_MAX_MESSAGE_BYTES, 8 * 1024 * 1024);
    // 8388608 − ceil(8388608/131072)·256 − 8 − 65536, evaluated: the same arithmetic the
    // TypeScript performs, written out so a change to any term is visible in the diff.
    assert_eq!(MAX_CHUNKED_TEXT_BYTES, 8_388_608 - 64 * 256 - 8 - 65_536);
    assert_eq!(MAX_CHUNKED_TEXT_BYTES, 8_306_680);
    assert_eq!(CHUNK_PAYLOAD_BYTES, 128 * 1024);
}

/// A message over the budget round-trips through the carriers unchanged, and the wrapper carries
/// the routing scope on **every** piece — which is what makes each one sealable and routable on its
/// own.
#[test]
fn a_message_over_the_budget_round_trips_with_its_routing_scope_on_every_chunk() {
    let message = serde_json::json!({
        "type": "session.event",
        "sessionId": "s-1",
        "event": { "kind": "tool_result", "data": { "output": "x".repeat(2 * 1024 * 1024) } },
    })
    .to_string();

    let chunks = chunk_text_frame(&message, Some("m-1"), Some("s-1"), &ChunkOptions::default())
        .expect("a 2 MiB message splits");
    assert!(
        chunks.len() > 1,
        "the case is only meaningful if it really splits"
    );
    for chunk in &chunks {
        assert_eq!(chunk.header.machine_id.as_deref(), Some("m-1"));
        assert_eq!(chunk.header.session_id.as_deref(), Some("s-1"));
    }

    assert_eq!(rebuild(chunks).expect("the group rebuilds"), message);
}

/// A message that fits in one carrier still round-trips: the wrapper is not a special case for
/// large inputs.
#[test]
fn a_small_message_round_trips_in_one_carrier() {
    let chunks = chunk_text_frame(
        r#"{"type":"session.list"}"#,
        None,
        None,
        &ChunkOptions::default(),
    )
    .expect("a small message wraps");
    assert_eq!(chunks.len(), 1);
    // Absent rather than null, so an older peer's header parse sees the same keys the TypeScript's
    // conditional spread produces.
    assert_eq!(chunks[0].header.machine_id, None);
    assert_eq!(chunks[0].header.session_id, None);
    assert_eq!(
        rebuild(chunks).expect("rebuild"),
        r#"{"type":"session.list"}"#
    );
}

/// Over [`MAX_CHUNKED_TEXT_BYTES`] the answer is `None` and the caller does what it did before.
///
/// Refused **before** the encode, deliberately: the string is already the largest thing in memory on
/// this path, and a message that is going to be refused should not be copied first.
#[test]
fn a_message_over_the_cap_is_refused_rather_than_split() {
    let over = "y".repeat(MAX_CHUNKED_TEXT_BYTES + 1);
    assert!(chunk_text_frame(&over, Some("m-1"), None, &ChunkOptions::default()).is_none());
    // ...and exactly at the cap it is not.
    let at = "y".repeat(MAX_CHUNKED_TEXT_BYTES);
    assert!(chunk_text_frame(&at, Some("m-1"), None, &ChunkOptions::default()).is_some());
}

/// A routing scope large enough to leave no room for a payload is refused, not split into pieces
/// that are each still too big.
#[test]
fn a_routing_scope_with_no_room_left_is_refused() {
    let huge = "m".repeat(300 * 1024);
    assert!(chunk_text_frame("{}", Some(&huge), None, &ChunkOptions::default()).is_none());
}

/// [`text_from_frame`] is a decoder for **this** wrapper and nothing else.
#[test]
fn only_a_text_wrapper_decodes_and_only_when_its_bytes_are_utf8() {
    let header = |kind: &str| BinaryFrameHeader {
        r#type: kind.to_owned(),
        request_id: "r".to_owned(),
        machine_id: None,
        session_id: None,
        seq: None,
        r#final: None,
        cols: None,
        rows: None,
        content_type: None,
        error: None,
        truncated: None,
    };
    let frame = |kind: &str, payload: &[u8]| cadre_transport::binary_frame::BinaryFrame {
        header: header(kind),
        payload: payload.to_vec().into(),
    };

    assert!(is_transport_text(&header(TRANSPORT_TEXT)));
    assert!(!is_transport_text(&header("fs.readFile.chunk")));
    assert_eq!(
        text_from_frame(&frame(TRANSPORT_TEXT, b"hello")).as_deref(),
        Some("hello")
    );
    // A bulk payload is not text however valid its bytes: the wrapper is the whole signal.
    assert_eq!(text_from_frame(&frame("fs.readFile.chunk", b"hello")), None);
    // Invalid UTF-8 is **refused**, not repaired. The TypeScript uses a `fatal: true` decoder for
    // exactly this: a lossy decode produces a string that then fails to parse for a reason nobody
    // can trace back to the bytes.
    assert_eq!(
        text_from_frame(&frame(TRANSPORT_TEXT, &[0xff, 0xfe, 0x00])),
        None
    );
}

/// Two groups minted in a row do not collide, which is the only property of either id format that
/// is load-bearing — both ends treat them as opaque group keys.
///
/// Two ids are in play and it is worth being explicit about which is which, because reading the
/// wrong one is the mistake this test made first: the **carriers** are numbered by
/// `chunk_binary_frame`'s `chk-` counter, and the `txt-` id belongs to the wrapper header, which
/// travels *inside* the encoded payload and is only visible after reassembly.
#[test]
fn the_two_group_id_counters_do_not_collide() {
    let one = chunk_text_frame("{}", None, None, &ChunkOptions::default()).expect("split");
    let two = chunk_text_frame("{}", None, None, &ChunkOptions::default()).expect("split");
    assert_ne!(
        one[0].header.request_id, two[0].header.request_id,
        "carrier group ids differ"
    );
    assert!(
        one[0].header.request_id.starts_with("chk-"),
        "{}",
        one[0].header.request_id
    );

    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut wrappers = Vec::new();
    for group in [one, two] {
        for chunk in group {
            if let Some(whole) = reassembler.accept(from_binary_envelope(chunk).expect("decode")) {
                assert!(is_transport_text(&whole.header));
                wrappers.push(whole.header.request_id.clone());
            }
        }
    }
    assert_eq!(wrappers.len(), 2);
    assert!(wrappers[0].starts_with("txt-"), "{}", wrappers[0]);
    assert_ne!(wrappers[0], wrappers[1], "wrapper ids differ");
}
