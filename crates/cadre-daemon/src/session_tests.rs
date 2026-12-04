//! `packages/daemon/src/session.test.ts`.
//!
//! In `src/` and included by `session.rs` because `Session` is `pub(crate)`: the ring, the seq
//! stream and the two narrowing rules are internal to the daemon, and exposing them just so an
//! integration test could reach them would widen the API to suit the tests.

use super::*;
use crate::adapter::{AgentError, ApprovalScope, Decision};
use cadre_protocol::generated::EventKind;

#[test]
fn persisted_session_stamps_keep_legacy_epoch_milliseconds() {
    for (stamp, expected) in [
        ("1969-12-31T23:59:59.999999999Z", Some(-1)),
        ("1970-01-01 00:00:00.123456789123z", Some(123)),
        ("1970-01-01T00:00:00\u{2212}00:01", Some(60_000)),
        ("2016-12-31T23:59:60.987Z", Some(1_483_228_800_987)),
        ("1970-01-01x00:00:00Z", None),
    ] {
        assert_eq!(parse_ms(stamp), expected);
    }
}

/// A session needs an agent handle even for tests that never call one.
struct Inert;

#[async_trait::async_trait]
impl AgentSession for Inert {
    async fn send(&self, _text: &str) -> Result<(), AgentError> {
        Ok(())
    }
    async fn respond_permission(
        &self,
        _request_id: &str,
        _decision: Decision,
        _scope: ApprovalScope,
        _by: Option<crate::adapter::ApprovalDecider>,
    ) -> Result<(), AgentError> {
        Ok(())
    }
    async fn stop(&self) -> Result<(), AgentError> {
        Ok(())
    }
}

fn session(options: SessionOptions) -> Session {
    Session::new("s-1".to_string(), Arc::new(Inert), 0, options)
}

const T: &str = "2026-06-09T00:00:00.000Z";

#[test]
fn seq_is_monotonic_and_last_seq_starts_below_zero() {
    let mut s = session(SessionOptions::default());
    assert_eq!(s.last_seq(), -1, "nothing emitted yet");
    assert_eq!(s.emit_event(EventKind::Status, json!({}), T).seq, 0);
    assert_eq!(s.emit_event(EventKind::AssistantText, json!({}), T).seq, 1);
    assert_eq!(s.last_seq(), 1);
}

#[test]
fn vendor_timestamp_is_preserved_in_the_replay_ring() {
    let mut s = session(SessionOptions::default());
    let vendor_time = "2026-06-08T00:00:00.000Z";
    let recorded = s.emit_dated_event(EventKind::AssistantText, json!({}), T, Some(vendor_time));
    let observed = s.emit_dated_event(EventKind::AssistantText, json!({}), T, None);
    assert_eq!(
        (recorded.ts.as_str(), recorded.vendor_timestamp),
        (vendor_time, Some(true))
    );
    assert_eq!((observed.ts.as_str(), observed.vendor_timestamp), (T, None));
    assert_eq!(s.buffered(0), vec![recorded, observed]);
}

#[test]
fn a_resumed_session_continues_the_seq_stream_and_is_not_fresh() {
    let mut s = session(SessionOptions {
        start_seq: 7,
        ..SessionOptions::default()
    });
    assert!(
        !s.is_fresh(),
        "a resumed session must not re-announce itself as spawned"
    );
    assert_eq!(s.emit_event(EventKind::AssistantText, json!({}), T).seq, 7);
}

#[test]
fn the_replay_ring_is_bounded_by_count_and_keeps_the_newest() {
    let mut s = session(SessionOptions {
        buffer_limit: Some(2),
        ..SessionOptions::default()
    });
    for n in 0..5 {
        s.emit_event(EventKind::AssistantText, json!({ "n": n }), T);
    }
    let seqs: Vec<i64> = s.buffered(0).into_iter().map(|e| e.seq).collect();
    assert_eq!(seqs, vec![3, 4]);
}

#[test]
fn the_replay_ring_is_bounded_by_bytes_too() {
    // A count cap alone is not a memory bound: one transcript line reaches 1.3 MB.
    let mut s = session(SessionOptions {
        buffer_limit: Some(1000),
        buffer_bytes_limit: Some(64),
        ..SessionOptions::default()
    });
    for _ in 0..5 {
        s.emit_event(
            EventKind::AssistantText,
            json!({ "text": "x".repeat(50) }),
            T,
        );
    }
    assert_eq!(
        s.buffered(0).len(),
        1,
        "50-char payloads at a 64-byte cap keep one"
    );
}

#[test]
fn an_oversized_event_is_still_kept() {
    let mut s = session(SessionOptions {
        buffer_bytes_limit: Some(8),
        ..SessionOptions::default()
    });
    s.emit_event(
        EventKind::AssistantText,
        json!({ "text": "x".repeat(1000) }),
        T,
    );
    assert_eq!(
        s.buffered(0).len(),
        1,
        "always keep the newest, even over the cap"
    );
}

#[test]
fn buffered_filters_by_from_seq() {
    let mut s = session(SessionOptions::default());
    for _ in 0..4 {
        s.emit_event(EventKind::AssistantText, json!({}), T);
    }
    let seqs: Vec<i64> = s.buffered(2).into_iter().map(|e| e.seq).collect();
    assert_eq!(seqs, vec![2, 3]);
}

#[test]
fn a_seeded_ring_carries_across_a_replacement() {
    let mut first = session(SessionOptions::default());
    first.emit_event(EventKind::AssistantText, json!({ "text": "before" }), T);
    let mut second = session(SessionOptions {
        start_seq: first.last_seq() + 1,
        seed: first.snapshot(),
        ..SessionOptions::default()
    });
    second.emit_event(EventKind::AssistantText, json!({ "text": "after" }), T);
    let texts: Vec<String> = second
        .buffered(0)
        .into_iter()
        .filter_map(|e| {
            e.event
                .data?
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert_eq!(texts, vec!["before".to_string(), "after".to_string()]);
}

#[test]
fn a_withdrawal_from_an_adapter_is_narrowed_to_three_fields() {
    let mut s = session(SessionOptions::default());
    let data = s.from_agent(
        EventKind::PermissionWithdrawn,
        json!({
            "requestId": "r-1", "cause": "expired", "reason": "nobody answered",
            "userId": "u-ghost", "name": "Nobody At All", "decision": "allow", "scope": "session"
        }),
        T,
    );
    assert_eq!(
        data,
        json!({ "requestId": "r-1", "cause": "expired", "reason": "nobody answered" })
    );
}

#[test]
fn a_withdrawal_missing_a_field_is_left_missing_rather_than_defaulted() {
    let mut s = session(SessionOptions::default());
    let data = s.from_agent(
        EventKind::PermissionWithdrawn,
        json!({ "requestId": "r-1" }),
        T,
    );
    assert_eq!(
        data,
        json!({ "requestId": "r-1" }),
        "inventing a cause is the sin it prevents"
    );
}

#[test]
fn a_parked_sender_is_stamped_onto_the_matching_tail_event() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", None, T);
    let data = s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), T);
    assert_eq!(
        data,
        json!({ "text": "hello", "userId": "u-1", "name": "Alice" })
    );
}

/// The terminal path's half of #1503: the sender's `clientMsgId` is parked with its name and lands
/// on the tail's own event, in send order, so two identical texts keep their own ids.
#[test]
fn a_parked_sender_carries_its_client_msg_id_onto_the_tail_event() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", Some("m-1"), T);
    s.expect_user_message("u-1", "Alice", "hello", Some("m-2"), T);
    let first = s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), T);
    let second = s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), T);
    assert_eq!(first["clientMsgId"], json!("m-1"));
    assert_eq!(second["clientMsgId"], json!("m-2"));
}

#[test]
fn a_parked_sender_is_spent_once() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", None, T);
    s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), T);
    let second = s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), T);
    assert_eq!(
        second,
        json!({ "text": "hello" }),
        "the same name must not land twice"
    );
}

#[test]
fn a_non_matching_text_stays_unattributed() {
    // A turn the CLI rewrote before writing it down simply does not match. The alternative --
    // spending the oldest pending identity on whatever arrives -- would eventually put one
    // participant's name on another's words.
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "/compact", None, T);
    let data = s.from_agent(EventKind::UserMessage, json!({ "text": "Compacted." }), T);
    assert_eq!(data, json!({ "text": "Compacted." }));
}

#[test]
fn an_event_that_already_names_a_sender_is_left_alone() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", None, T);
    let data = s.from_agent(
        EventKind::UserMessage,
        json!({ "text": "hello", "userId": "u-2", "name": "Bob" }),
        T,
    );
    assert_eq!(
        data,
        json!({ "text": "hello", "userId": "u-2", "name": "Bob" })
    );
}

#[test]
fn a_parked_sender_expires_rather_than_naming_a_later_identical_turn() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", None, "2026-06-09T00:00:00.000Z");
    // An hour later somebody types the same words at the terminal.
    let data = s.from_agent(
        EventKind::UserMessage,
        json!({ "text": "hello" }),
        "2026-06-09T01:00:00.000Z",
    );
    assert_eq!(data, json!({ "text": "hello" }));
}

#[test]
fn parked_senders_are_bounded_and_the_oldest_goes_first() {
    let mut s = session(SessionOptions::default());
    for n in 0..MAX_PENDING_AUTHORS + 4 {
        s.expect_user_message(&format!("u-{n}"), "Someone", &format!("msg-{n}"), None, T);
    }
    // The oldest are dropped, not the newest: the newest is the one still plausibly in flight.
    let oldest = s.from_agent(EventKind::UserMessage, json!({ "text": "msg-0" }), T);
    assert_eq!(oldest, json!({ "text": "msg-0" }));
    let newest_text = format!("msg-{}", MAX_PENDING_AUTHORS + 3);
    let newest = s.from_agent(EventKind::UserMessage, json!({ "text": newest_text }), T);
    assert_eq!(
        newest.get("userId").and_then(Value::as_str),
        Some(format!("u-{}", MAX_PENDING_AUTHORS + 3).as_str())
    );
}

#[test]
fn a_clock_a_test_made_up_keeps_parked_senders_rather_than_dropping_them_all() {
    let mut s = session(SessionOptions::default());
    s.expect_user_message("u-1", "Alice", "hello", None, "T");
    let data = s.from_agent(EventKind::UserMessage, json!({ "text": "hello" }), "T");
    assert_eq!(data.get("name").and_then(Value::as_str), Some("Alice"));
}

#[test]
fn approx_bytes_charges_strings_by_length_and_scalars_flat() {
    assert_eq!(approx_bytes(&json!("abcde"), 999_999), 5);
    assert_eq!(approx_bytes(&json!(42), 999_999), APPROX_SCALAR_BYTES);
    assert_eq!(approx_bytes(&json!({ "ab": "cde" }), 999_999), 2 + 3);
}

#[test]
fn approx_bytes_charges_the_cap_for_a_payload_past_its_walk_budget() {
    let deep = (0..APPROX_DEPTH_BUDGET + 2).fold(json!(1), |acc, _| json!({ "n": acc }));
    assert_eq!(
        approx_bytes(&deep, 4242),
        4242,
        "an unusual payload is treated as large"
    );
    let wide = Value::Array((0..APPROX_NODE_BUDGET + 10).map(|n| json!(n)).collect());
    assert_eq!(approx_bytes(&wide, 4242), 4242);
}

// ------------------------------------------------------------ mentions: rebuild from the ring

/// A `user_message` as the ring holds one, at `seq`.
fn buffered_user_message(seq: i64, data: Value) -> Buffered {
    Buffered {
        event: SessionEvent {
            vendor_timestamp: None,
            r#type: SessionEvent::TYPE.to_string(),
            session_id: "s-1".to_string(),
            seq,
            ts: T.to_string(),
            request_id: None,
            event: SessionEventEvent {
                kind: EventKind::UserMessage,
                data: Some(data),
            },
        },
        bytes: 1,
    }
}

fn said(user_id: &str, name: &str, text: &str) -> Value {
    json!({ "userId": user_id, "name": name, "text": text })
}

fn mentioned(user_id: &str, name: &str, text: &str, to: (&str, &str)) -> Value {
    json!({
        "userId": user_id, "name": name, "text": text,
        "mentions": [{ "userId": to.0, "name": to.1, "start": 0, "len": 4 }],
    })
}

/// A carry, i.e. the event that proves the queue was drained at this seq.
fn flushed(user_id: &str, name: &str, text: &str) -> Value {
    json!({
        "userId": user_id, "name": name, "text": text,
        "fullText": format!("<human-side-conversation>\nx\n</human-side-conversation>\n{text}"),
        "injected": [{ "kind": "human_side_conversation", "chars": 42 }],
    })
}

#[test]
fn a_re_materialised_session_recovers_its_held_queue_from_the_ring() {
    // A mirror that comes back must not silently un-ask every outstanding question: to the people
    // involved, a cleared queue and a cleared badge read exactly like their colleague having
    // answered.
    let s = session(SessionOptions {
        seed: vec![buffered_user_message(
            0,
            mentioned("u-a", "Alice", "@Bob ping", ("u-b", "Bob")),
        )],
        ..SessionOptions::default()
    });
    assert_eq!(s.held().len(), 1);
    assert_eq!(s.pending_mentions().get("u-b"), Some(&1));
}

#[test]
fn a_flush_in_the_ring_is_where_the_recovered_queue_starts() {
    // The rebuild needs no extra field on the wire *because* a flush drains the whole queue: what
    // is still held is exactly what came after the last one.
    let s = session(SessionOptions {
        seed: vec![
            buffered_user_message(0, mentioned("u-a", "Alice", "@Bob one", ("u-b", "Bob"))),
            buffered_user_message(1, flushed("u-a", "Alice", "go")),
            buffered_user_message(2, mentioned("u-a", "Alice", "@Bob two", ("u-b", "Bob"))),
        ],
        ..SessionOptions::default()
    });
    assert_eq!(s.held().len(), 1, "only the one after the flush");
    assert_eq!(s.held()[0].seq, 2);
}

#[test]
fn a_recovered_badge_is_cleared_by_the_reply_that_followed_it() {
    // D4 rebuilt: a mention counts only if its recipient has not spoken since.
    let s = session(SessionOptions {
        seed: vec![
            buffered_user_message(0, mentioned("u-a", "Alice", "@Bob ping", ("u-b", "Bob"))),
            buffered_user_message(1, said("u-b", "Bob", "on it")),
        ],
        ..SessionOptions::default()
    });
    assert_eq!(
        s.pending_mentions().get("u-b"),
        None,
        "Bob answered before the restart"
    );
}

#[test]
fn a_carried_question_is_still_owed_an_answer() {
    // The badge tracks the *answer*, not the carry: handing a question to the model does not
    // discharge the person who was asked.
    let s = session(SessionOptions {
        seed: vec![
            buffered_user_message(0, mentioned("u-a", "Alice", "@Bob ping", ("u-b", "Bob"))),
            buffered_user_message(1, flushed("u-a", "Alice", "go")),
        ],
        ..SessionOptions::default()
    });
    assert!(s.held().is_empty(), "drained");
    assert_eq!(
        s.pending_mentions().get("u-b"),
        Some(&1),
        "but still unanswered"
    );
}

#[test]
fn a_recovered_message_is_stripped_the_way_the_live_path_strips_it() {
    // The live hold path stores `strip_mentions(...)`; the *event* carries the raw text, because
    // that is what the person typed and what every reader renders. Assigning it straight across made
    // a re-materialised session carry `Alice -> @Bob: @Bob hi` -- the recipient named twice -- so the
    // same conversation read differently depending on whether a mirror had been recycled. Raised by
    // an independent review.
    let s = session(SessionOptions {
        seed: vec![buffered_user_message(
            0,
            mentioned("u-a", "Alice", "@Bob hi", ("u-b", "Bob")),
        )],
        ..SessionOptions::default()
    });
    assert_eq!(
        s.held()[0].text,
        "hi",
        "the `@Bob` run belongs on the left of the line, once"
    );
}

#[test]
fn an_empty_ring_recovers_nothing() {
    let s = session(SessionOptions::default());
    assert!(s.held().is_empty());
    assert!(s.pending_mentions().is_empty());
}
