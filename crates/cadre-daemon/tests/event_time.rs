//! What a `session.event`'s `ts` means, and which of two clocks answers it (issue #455).
//!
//! Its own binary rather than a case in `activity.rs`: CI shards by file, and the question here —
//! *when did this happen* — is orthogonal to the lifecycle reducer that file is about.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::EventKind;
use common::{quiet_ctx, Harness, HarnessOptions, Sink, T};
use serde_json::json;

/// The `ts` of the first event of `kind`.
fn ts_of(out: &Sink, kind: EventKind) -> String {
    out.session_events(kind)
        .first()
        .map(|e| e.ts.clone())
        .expect("the event was emitted")
}

async fn live() -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    h.out.clear();
    (h, queue)
}

/// **The defect.** A tail replaying a three-week-old transcript reports when the vendor wrote each
/// line, not when this daemon happened to read it. Without this every message of an old
/// conversation claims to be from today, and #447's separators have no day change and no hour-long
/// gap to find anywhere in it.
#[tokio::test]
async fn a_replayed_line_is_dated_when_the_vendor_wrote_it_not_when_we_read_it() {
    let (h, queue) = live().await;

    queue.push(
        NormalizedEvent::new(
            EventKind::AssistantText,
            json!({ "text": "three weeks ago" }),
        )
        .at(Some("2026-05-19T08:14:02.500Z".to_string())),
    );
    h.settle().await;

    assert_eq!(
        ts_of(&h.out, EventKind::AssistantText),
        "2026-05-19T08:14:02.500Z"
    );
    assert_ne!(
        ts_of(&h.out, EventKind::AssistantText),
        T,
        "the read clock is not the answer"
    );
    h.manager.stop_all().await;
}

/// The other half, and the reason the vendor stamp is a *preference* rather than a replacement: a
/// live adapter observes an event as it happens, so arrival really is occurrence there and the
/// daemon's clock is the honest witness. An adapter that carries no stamp must keep it.
#[tokio::test]
async fn a_live_adapter_that_carries_no_stamp_keeps_its_real_arrival_time() {
    let (h, queue) = live().await;

    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "just now" }),
    ));
    h.settle().await;

    assert_eq!(ts_of(&h.out, EventKind::AssistantText), T);
    h.manager.stop_all().await;
}

/// A stamp does not buy an event a different position. `seq` counts emissions in the order they
/// were emitted, and it must keep doing so however the instants inside them sort — a rewound
/// transcript really does hold stamps that go backwards (10 of 8,780 sampled real records do), and
/// re-sorting the log to hide that would reorder a conversation nobody reordered.
#[tokio::test]
async fn a_backwards_stamp_moves_no_event_in_the_stream() {
    let (h, queue) = live().await;

    for (text, at) in [
        ("first", "2026-05-19T10:00:00.000Z"),
        ("second", "2026-05-19T09:00:00.000Z"),
        ("third", "2026-05-19T11:00:00.000Z"),
    ] {
        queue.push(
            NormalizedEvent::new(EventKind::AssistantText, json!({ "text": text }))
                .at(Some(at.to_string())),
        );
    }
    h.settle().await;

    let seen: Vec<(i64, String, String)> = h
        .out
        .session_events(EventKind::AssistantText)
        .into_iter()
        .map(|e| {
            let text = e
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("text"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            (e.seq, text, e.ts)
        })
        .collect();
    // The stamps, in emission order, with the middle one earlier than the one before it — the
    // transcript's own disorder, reproduced rather than smoothed over.
    assert_eq!(
        seen.iter()
            .map(|(_, text, ts)| (text.as_str(), ts.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("first", "2026-05-19T10:00:00.000Z"),
            ("second", "2026-05-19T09:00:00.000Z"),
            ("third", "2026-05-19T11:00:00.000Z"),
        ]
    );
    // …and `seq` still counts emissions. Not "0, 1, 2": the spawn's own events are numbered in the
    // same stream, so what is asserted is that these three ascend in the order they were pushed.
    let seqs: Vec<i64> = seen.iter().map(|(seq, _, _)| *seq).collect();
    assert!(
        seqs.windows(2).all(|w| w[0] < w[1]),
        "seq follows emission, not the clock: {seqs:?}"
    );
    h.manager.stop_all().await;
}
