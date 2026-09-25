//! Emits Rust-encoded frames as JSON on stdout, for `tests/vectors/check-rust-frames.mjs` to feed
//! to the **real** TypeScript decoder.
//!
//! `tests/ts_vectors.rs` checks one direction — Rust reading bytes the TypeScript wrote. This
//! binary exists for the other, which is the direction the key-order difference actually lands in:
//! a Rust daemon writes an alphabetically-ordered header, and a TypeScript client has to parse it.
//! Asserting in Rust that "JSON key order does not matter" proves nothing about what
//! `BinaryFrameHeader.safeParse` does with it.
//!
//! ```sh
//! cargo run -p cadre-transport --bin emit_rust_frames > /tmp/rust-frames.json
//! node crates/cadre-transport/tests/vectors/check-rust-frames.mjs <repo> /tmp/rust-frames.json
//! ```

use cadre_protocol::generated::BinaryFrameHeader;
use cadre_transport::{encode_binary_frame, to_binary_envelope};

fn header(
    r#type: &str,
    request_id: &str,
    seq: Option<i64>,
    r#final: Option<bool>,
) -> BinaryFrameHeader {
    BinaryFrameHeader {
        r#type: r#type.to_owned(),
        request_id: request_id.to_owned(),
        seq,
        r#final,
        machine_id: None,
        session_id: None,
        content_type: None,
        error: None,
        cols: None,
        rows: None,
        truncated: None,
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
            use std::fmt::Write as _;
            let _ = write!(out, "{b:02x}");
            out
        })
}

fn main() {
    let mut cases = Vec::new();
    let mut push = |name: &str, header: BinaryFrameHeader, payload: Vec<u8>| {
        let frame = encode_binary_frame(&header, &payload).expect("encodes");
        let envelope = to_binary_envelope(header.clone(), &payload);
        cases.push(serde_json::json!({
            "name": name,
            "header": header,
            "payloadHex": hex(&payload),
            "frameHex": hex(&frame),
            "envelopeJson": serde_json::to_string(&envelope).expect("serializes"),
        }));
    };

    push(
        "canonical_fs_chunk",
        header("fs.readFile.chunk", "r-1", Some(0), Some(true)),
        vec![0, 1, 2, 253, 254, 255],
    );
    push(
        "empty_payload",
        header("fs.readFile.chunk", "r-1", Some(0), Some(true)),
        Vec::new(),
    );
    push("minimal_header", header("x", "r", None, None), vec![0x41]);
    push(
        "non_ascii_header",
        header("fs.readFile.chunk", "r-é→🙂", None, None),
        (0..=255u8).collect(),
    );
    push(
        "escaped_header",
        header("fs.readFile.chunk", "q\"\\\n\t\u{1}\u{1f}", None, None),
        vec![2],
    );
    push(
        "shell_without_session",
        header("shell.output", "r-2", Some(3), None),
        vec![3, 4],
    );
    {
        let mut all = header("pty.snapshot", "r-9", Some(7), Some(false));
        all.machine_id = Some("m-1".to_owned());
        all.session_id = Some("s-1".to_owned());
        all.content_type = Some("application/octet-stream".to_owned());
        all.error = Some("EACCES".to_owned());
        all.cols = Some(120);
        all.rows = Some(40);
        all.truncated = Some(true);
        push("all_optionals", all, (0..=255u8).collect());
    }
    push(
        "large_payload_64k",
        header("fs.readFile.chunk", "r-big", Some(1), Some(false)),
        (0..65_600u32).map(|i| ((i * 31) % 256) as u8).collect(),
    );

    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({ "frames": cases })).expect("serializes")
    );
}
