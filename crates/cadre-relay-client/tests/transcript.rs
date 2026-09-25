//! The codec, replayed against **bytes a real Go relay produced**.
//!
//! `tests/live_relay.rs` skips itself on a machine with no `cadre-relay` binary, and a suite that
//! goes green while proving nothing is the failure mode this file exists to remove. The corpus in
//! `tests/transcripts/go-relay-transcript.json` was recorded by that test from a live relay (see
//! its `record_the_wire_transcript`), so what is checked here is agreement with the *server's own
//! output*, not with a second reading of the protocol document.
//!
//! What this can and cannot prove is worth being exact about:
//!
//! - it **can** prove the decoder accepts every envelope the relay emits, classifies each one,
//!   and that the encoder's output is byte-identical to what that relay accepted;
//! - it **cannot** prove any behaviour — close codes, the handshake deadline, room
//!   re-establishment — because a recording has no server in it. Those live in `live_relay.rs`.

use std::collections::BTreeMap;

use cadre_protocol::generated::{RelayFrame, RoomRequest};
use cadre_relay_client::{decode_envelope, encode_envelope, event, Ack, Ready};

fn transcript() -> BTreeMap<String, Vec<String>> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/transcripts/go-relay-transcript.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|err| panic!("reading {}: {err}", path.display()));
    let document: serde_json::Value = serde_json::from_str(&raw).expect("the transcript is JSON");
    ["clientToRelay", "relayToClient"]
        .into_iter()
        .map(|key| {
            let lines = document[key]
                .as_array()
                .unwrap_or_else(|| panic!("the transcript has no {key} array"))
                .iter()
                .map(|line| line.as_str().expect("a string line").to_owned())
                .collect::<Vec<_>>();
            assert!(
                !lines.is_empty(),
                "{key} is empty; re-record the transcript"
            );
            (key.to_owned(), lines)
        })
        .collect()
}

/// Every line the relay sent decodes, and each one is the message this client thinks it is.
///
/// The `expected` list is the point: asserting only "nothing was rejected" would pass just as
/// well if the decoder returned an empty envelope for everything.
#[test]
fn every_line_the_relay_sent_decodes_to_the_message_it_is() {
    let transcript = transcript();
    let lines = &transcript["relayToClient"];

    let mut seen: Vec<String> = Vec::new();
    for line in lines {
        let envelope = decode_envelope(line).unwrap_or_else(|err| {
            panic!("the relay sent a line this client ignores: {line} ({err})")
        });
        seen.push(envelope.name.clone());

        match envelope.name.as_str() {
            event::READY => {
                let ready: Ready = serde_json::from_value(envelope.data.expect("ready has data"))
                    .expect("ready carries a principal");
                assert_eq!(ready.principal.id, "u-owner");
                assert_eq!(
                    envelope.id.as_deref(),
                    Some("1"),
                    "§3: the hello's correlation id is echoed"
                );
            }
            event::ACK => {
                let ack: Ack = serde_json::from_value(envelope.data.expect("ack has data"))
                    .expect("an ack is {ok}");
                // The denial in the corpus is the `s-never-existed` join; the grants are the two
                // real rooms. Both verdicts have to be present or this file is only testing one.
                assert_eq!(ack.ok, envelope.id.as_deref() != Some("4"), "{line}");
            }
            event::FRAME => {
                let frame: RelayFrame =
                    serde_json::from_value(envelope.data.expect("frame has data"))
                        .expect("a forwarded frame decodes into the artifact's type");
                assert_eq!(frame.r#type, RelayFrame::TYPE);
                assert_eq!(frame.session_id.as_deref(), Some("s-1"));
                assert_eq!(frame.ciphertext, "cmVjb3JkZWQ");
                // The relay forwards a machine's frame without stamping a sender: §4.2 stamps
                // only the client -> machine direction.
                assert_eq!(frame.sender_user_id, None);
            }
            // `registry` and `presence` are handed to the caller raw. Asserted as *objects*
            // rather than decoded, because decoding them here would re-import the strictness the
            // client deliberately does not apply — see `RelayEvent::Event`.
            other => assert!(
                envelope
                    .data
                    .as_ref()
                    .is_some_and(serde_json::Value::is_object),
                "{other} carried no object payload: {line}"
            ),
        }
    }

    for expected in [
        event::READY,
        event::ACK,
        event::FRAME,
        "registry",
        "presence",
    ] {
        assert!(
            seen.iter().any(|name| name == expected),
            "the corpus has no {expected}: {seen:?}"
        );
    }
}

/// The encoder reproduces, byte for byte, the lines the relay accepted.
///
/// Decode-then-encode rather than rebuilding each message from scratch, so the check is on the
/// *codec* and not on the test's ability to guess what the recorder built. A member that this
/// encoder started adding or dropping — or a change of member order — turns this red.
#[test]
fn the_encoder_reproduces_the_bytes_the_relay_accepted() {
    let transcript = transcript();
    for line in &transcript["clientToRelay"] {
        let envelope = decode_envelope(line).expect("this client's own line decodes");
        assert_eq!(&encode_envelope(&envelope), line, "round trip");
    }
}

/// The `room` payloads in the corpus are exactly what this crate's constructors build today.
///
/// This is the drift check the round trip above cannot make: the round trip would still pass if
/// `session_join` started emitting `session_id` instead of `sessionId`, because it re-encodes the
/// *recorded* bytes rather than freshly built ones.
#[test]
fn the_room_constructors_still_build_the_recorded_payloads() {
    let transcript = transcript();
    let recorded: Vec<serde_json::Value> = transcript["clientToRelay"]
        .iter()
        .filter_map(|line| decode_envelope(line).ok())
        .filter(|envelope| envelope.name == event::ROOM)
        .filter_map(|envelope| envelope.data)
        .collect();
    assert_eq!(
        recorded.len(),
        3,
        "the corpus should carry three room requests"
    );

    let rebuilt = [
        cadre_relay_client::machine_join("m-1"),
        cadre_relay_client::session_join("s-1"),
        cadre_relay_client::session_join("s-never-existed"),
    ]
    .map(|request| serde_json::to_value(request).expect("serialize"));
    assert_eq!(recorded, rebuilt.to_vec());

    // ...and the relay's own decoder reads them back as the same request, which is what makes
    // this a wire check rather than a self-consistency one.
    for (value, expected) in recorded.iter().zip(rebuilt.iter()) {
        let request: RoomRequest =
            serde_json::from_value(value.clone()).expect("a recorded room request decodes");
        assert_eq!(serde_json::to_value(request).expect("serialize"), *expected);
    }
}
