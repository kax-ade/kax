//! @-mentions: a message addressed to a colleague rather than to the agent.
//!
//! See `docs/superpowers/specs/2026-08-27-at-mentions-design.md`. The property the whole feature
//! rests on is negative — **a held message does not reach the adapter** — so almost every test here
//! asserts against `FakeAdapter::sent()`, which is the only witness to what the model was actually
//! given. Asserting on the event log instead would pass for a message that was logged *and* sent.

mod common;

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MentionRef, Role, RoleGrant, SessionAttach, SessionInput,
};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};

const ALICE: (&str, &str) = ("u-a", "Alice");
const BOB: (&str, &str) = ("u-b", "Bob");

fn mention(user_id: &str, name: &str, start: i64, len: i64) -> MentionRef {
    MentionRef {
        user_id: user_id.to_string(),
        name: name.to_string(),
        relay_url: None,
        start,
        len,
    }
}

fn input(user: (&str, &str), text: &str, msg_id: &str, mentions: Vec<MentionRef>) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: user.0.to_string(),
        text: text.to_string(),
        client_msg_id: msg_id.to_string(),
        mentions,
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

fn attach(connection: &str, user: (&str, &str)) -> (ClientCommand, cadre_daemon::ReplyContext) {
    (
        ClientCommand::SessionAttach(SessionAttach {
            r#type: SessionAttach::TYPE.to_string(),
            session_id: "s-1".to_string(),
            from_seq: 0,
        }),
        quiet_ctx(connection, Some(user)),
    )
}

/// Alice owns `s-1`; Bob is attached, so he is somebody the daemon has heard of and may be
/// mentioned. Events cleared, so every assertion below sees only what its own test caused.
async fn shared() -> Harness {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-a", Some(ALICE))).await;
    let (cmd, ctx) = attach("c-b", BOB);
    h.manager.handle(cmd, &ctx).await;
    h.out.clear();
    h
}

fn mention_states(h: &Harness) -> Vec<std::collections::BTreeMap<String, i64>> {
    h.out
        .events()
        .into_iter()
        .filter_map(|event| match event {
            DaemonEvent::MentionState(state) => Some(state.pending),
            _ => None,
        })
        .collect()
}

/// What the agent was actually handed, in order.
///
/// The witness every test here turns on: the event log cannot distinguish a message that was logged
/// and held from one that was logged and sent, and this can.
fn sent(h: &Harness) -> Vec<String> {
    h.adapter
        .last_session()
        .map(|session| session.sent())
        .unwrap_or_default()
}

fn user_message_texts(h: &Harness) -> Vec<String> {
    h.out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .filter_map(|event| {
            event
                .event
                .data?
                .get("text")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

// --------------------------------------------------------------------- holding

#[tokio::test]
async fn a_mention_is_not_delivered_to_the_agent() {
    let h = shared().await;
    h.manager
        .handle(
            input(
                ALICE,
                "@Bob can you check the creds?",
                "m-1",
                vec![mention("u-b", "Bob", 0, 4)],
            ),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert!(
        sent(&h).is_empty(),
        "a message addressed to a colleague must not reach the agent, got {:?}",
        sent(&h)
    );
}

#[tokio::test]
async fn a_held_message_is_still_logged_for_the_humans() {
    // Held is not silent. Everyone in the room has to see the question, or @-ing somebody would be
    // indistinguishable from saying nothing.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(user_message_texts(&h), vec!["@Bob ping".to_string()]);
}

#[tokio::test]
async fn a_held_message_carries_its_mentions_on_the_event() {
    // This field is how a reader tells a turn the model saw from one it did not.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    let events = h.out.session_events(EventKind::UserMessage);
    let mentions = events[0]
        .event
        .data
        .as_ref()
        .unwrap()
        .get("mentions")
        .unwrap();
    assert_eq!(mentions.as_array().unwrap().len(), 1);
    assert_eq!(mentions[0]["userId"], "u-b");
}

#[tokio::test]
async fn a_message_mentioning_nobody_still_goes_straight_to_the_agent() {
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "run the tests", "m-1", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(sent(&h), vec!["run the tests".to_string()]);
}

// ---------------------------------------------------------------------- carry

#[tokio::test]
async fn the_next_mention_free_message_carries_the_held_exchange() {
    let h = shared().await;
    h.manager
        .handle(
            input(
                ALICE,
                "@Bob what's the staging URL?",
                "m-1",
                vec![mention("u-b", "Bob", 0, 4)],
            ),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(
                BOB,
                "@Alice it's staging.foo.com",
                "m-2",
                vec![mention("u-a", "Alice", 0, 6)],
            ),
            &quiet_ctx("c-b", Some(BOB)),
        )
        .await;
    assert!(sent(&h).is_empty(), "both were addressed to a person");

    h.manager
        .handle(
            input(ALICE, "ok, deploy", "m-3", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;

    let sent = sent(&h);
    assert_eq!(sent.len(), 1, "one turn, not three");
    let turn = &sent[0];
    assert!(turn.contains("<human-side-conversation>"), "{turn}");
    assert!(
        turn.contains("Alice -> @Bob: what's the staging URL?"),
        "{turn}"
    );
    assert!(
        turn.contains("Bob -> @Alice: it's staging.foo.com"),
        "{turn}"
    );
    assert!(
        turn.ends_with("ok, deploy"),
        "the human's own words come last: {turn}"
    );
    // Order is the exchange's, so it reads as a conversation rather than a set.
    assert!(turn.find("Alice ->") < turn.find("Bob ->"), "{turn}");
}

#[tokio::test]
async fn the_carry_tells_the_model_not_to_act_on_it() {
    // A bare transcript of somebody else's conversation reads, to a model, exactly like an
    // instruction. The preamble is the whole reason the wrapper is more than a tag.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(ALICE, "go", "m-2", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    let turn = &sent(&h)[0];
    assert!(turn.contains("not addressed to you"), "{turn}");
    assert!(turn.contains("act on the message that follows"), "{turn}");
}

#[tokio::test]
async fn the_flushing_turn_keeps_the_carry_out_of_its_text_and_reports_it_as_injected() {
    // `text` is the chat bubble and `fullText` is what the model got. Putting the wrapper in `text`
    // would attribute CADRE's preamble to a person.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.out.clear();
    h.manager
        .handle(
            input(ALICE, "go", "m-2", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;

    let events = h.out.session_events(EventKind::UserMessage);
    let data = events.last().unwrap().event.data.as_ref().unwrap();
    assert_eq!(data["text"], "go");
    assert!(data["fullText"]
        .as_str()
        .unwrap()
        .contains("<human-side-conversation>"));
    assert_eq!(data["injected"][0]["kind"], "human_side_conversation");
    assert!(data["injected"][0]["chars"].as_i64().unwrap() > 0);
}

#[tokio::test]
async fn the_queue_is_emptied_by_a_flush_so_the_next_turn_is_clean() {
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(ALICE, "first", "m-2", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(ALICE, "second", "m-3", vec![]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;

    let sent = sent(&h);
    assert!(sent[0].contains("<human-side-conversation>"));
    assert_eq!(
        sent[1], "second",
        "a drained queue must not be carried twice"
    );
}

// --------------------------------------------------------------------- badges

#[tokio::test]
async fn mentioning_somebody_raises_their_count() {
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), Some(&1));
}

#[tokio::test]
async fn two_mentions_count_twice() {
    let h = shared().await;
    for (i, msg) in ["m-1", "m-2"].iter().enumerate() {
        h.manager
            .handle(
                input(ALICE, "@Bob ping", msg, vec![mention("u-b", "Bob", 0, 4)]),
                &quiet_ctx("c-a", Some(ALICE)),
            )
            .await;
        let _ = i;
    }
    h.settle().await;
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), Some(&2));
}

#[tokio::test]
async fn replying_clears_the_badge_even_when_the_reply_mentions_somebody_back() {
    // D4, and the bug the design's "both paths" bullet exists to prevent: a reply that itself
    // contains an `@` must still clear its sender's own badge, or it sticks for ever.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), Some(&1));

    h.manager
        .handle(
            input(
                BOB,
                "@Alice done",
                "m-2",
                vec![mention("u-a", "Alice", 0, 6)],
            ),
            &quiet_ctx("c-b", Some(BOB)),
        )
        .await;
    h.settle().await;

    let latest = mention_states(&h).last().unwrap().clone();
    assert_eq!(
        latest.get("u-b"),
        None,
        "Bob replied, so Bob owes nothing: {latest:?}"
    );
    assert_eq!(
        latest.get("u-a"),
        Some(&1),
        "and Alice now owes an answer: {latest:?}"
    );
}

#[tokio::test]
async fn a_plain_reply_clears_the_badge_too() {
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(BOB, "on it", "m-2", vec![]),
            &quiet_ctx("c-b", Some(BOB)),
        )
        .await;
    h.settle().await;
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), None);
}

#[tokio::test]
async fn mentioning_yourself_raises_no_badge() {
    // A badge you clear by the very act of creating it would be permanent noise.
    let h = shared().await;
    h.manager
        .handle(
            input(
                ALICE,
                "@Alice remember this",
                "m-1",
                vec![mention("u-a", "Alice", 0, 6)],
            ),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    // No counter moved, so there was nothing to announce: `mention.state` is emitted on *change*.
    // Asserting "an event whose map lacks Alice" would pass for a spurious emission too.
    assert!(
        mention_states(&h).iter().all(|m| m.get("u-a").is_none()),
        "self-mention must badge nobody: {:?}",
        mention_states(&h)
    );
    assert!(
        sent(&h).is_empty(),
        "still a human-side note, so still held"
    );
}

// -------------------------------------------------------------- authorisation

#[tokio::test]
async fn a_mention_of_somebody_the_session_has_never_heard_of_is_dropped_and_the_message_is_sent() {
    // **The failure direction that matters.** A stale roster must cost the mention, never the
    // message: if every mention is dropped the text is no longer addressed to a colleague, so it
    // must go to the agent rather than vanish into a queue nobody will ever drain.
    let h = shared().await;
    h.manager
        .handle(
            input(
                ALICE,
                "@Nobody hello",
                "m-1",
                vec![mention("u-ghost", "Nobody", 0, 7)],
            ),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(sent(&h), vec!["@Nobody hello".to_string()]);
    assert!(
        mention_states(&h).is_empty(),
        "nothing to badge, so nothing to announce"
    );
}

#[tokio::test]
async fn a_malformed_span_is_dropped_and_the_message_is_sent() {
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob hi", "m-1", vec![mention("u-b", "Bob", 0, 999)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(sent(&h), vec!["@Bob hi".to_string()]);
}

#[tokio::test]
async fn a_revoked_user_cannot_be_mentioned() {
    let h = shared().await;
    h.manager.revoke_default_role("u-b");
    h.manager
        .handle(
            input(ALICE, "@Bob hi", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert_eq!(
        sent(&h),
        vec!["@Bob hi".to_string()],
        "revoked: dropped, and delivered"
    );
}

#[tokio::test]
async fn an_observer_may_still_be_mentioned() {
    // They cannot answer in-channel yet, and the badge is precisely the prompt to take the
    // keyboard. Refusing the mention would make the read-only role unaskable.
    let h = shared().await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-b".to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(ALICE, "@Bob hi", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    assert!(sent(&h).is_empty(), "still held");
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), Some(&1));
}

#[tokio::test]
async fn an_observer_cannot_send_a_mention() {
    // The read-only gate is unchanged and still runs first: mentions do not open a write path.
    let h = shared().await;
    h.manager
        .handle(
            ClientCommand::RoleGrant(RoleGrant {
                r#type: RoleGrant::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-b".to_string(),
                role: Role::Observer,
            }),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.out.clear();
    // A refusal is *replied* to the sender rather than broadcast, so this needs a context that
    // records. `quiet_ctx` discards the reply and the assertion would read as "no error raised".
    let replies = Sink::new();
    h.manager
        .handle(
            input(BOB, "@Alice hi", "m-1", vec![mention("u-a", "Alice", 0, 6)]),
            &ctx("c-b", Some(BOB), &replies),
        )
        .await;
    h.settle().await;
    assert!(
        replies.error_text().contains("observer"),
        "got {:?}",
        replies.errors()
    );
    assert!(
        mention_states(&h).is_empty(),
        "a refused write badges nobody"
    );
}

// ----------------------------------------------------------- the relay's seed (phase 2)

#[tokio::test]
async fn the_relay_seed_fills_a_counter_this_daemon_does_not_have() {
    // **The correctness linchpin of Phase 2.** These counters are rebuilt from an in-memory replay
    // ring, so a restart leaves them incomplete; the uplink write is a *replace* over a map that is
    // meant to be complete, so an unseeded daemon would wipe every badge the relay had stored the
    // first time anybody was mentioned. The seed is what makes the map whole again first.
    let h = shared().await;
    h.manager
        .seed_mentions("s-1", [("u-b".to_string(), 3)].into_iter().collect());
    h.settle().await;
    assert_eq!(mention_states(&h).last().unwrap().get("u-b"), Some(&3));
}

#[tokio::test]
async fn a_seed_never_resurrects_a_badge_this_daemon_has_cleared() {
    // The other half of the merge, and the direction a replace got wrong. This daemon has watched
    // the event stream since the relay's row was written, so if it holds a counter it knows better --
    // here it knows Bob replied. A replacing seed would put his badge back on every reconnect, and
    // the echo would write the resurrection back to the relay.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.manager
        .handle(
            input(BOB, "on it", "m-2", vec![]),
            &quiet_ctx("c-b", Some(BOB)),
        )
        .await;
    h.settle().await;
    assert_eq!(
        mention_states(&h).last().unwrap().get("u-b"),
        None,
        "Bob replied"
    );

    // The relay still holds the pre-reply count; the seed must not undo the reply.
    h.manager
        .seed_mentions("s-1", [("u-b".to_string(), 1)].into_iter().collect());
    h.settle().await;
    assert_eq!(
        mention_states(&h).last().unwrap().get("u-b"),
        None,
        "a stale seed must not resurrect a cleared badge: {:?}",
        mention_states(&h)
    );
}

#[tokio::test]
async fn a_seed_that_says_nothing_new_is_silent_on_the_wire() {
    // A reconnect re-seeds every session, so a daemon that re-broadcast what it already knew would
    // put the whole fleet's badge state on the wire on every relay hiccup.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    let before = mention_states(&h).len();

    h.manager
        .seed_mentions("s-1", [("u-b".to_string(), 1)].into_iter().collect());
    h.settle().await;
    assert_eq!(
        mention_states(&h).len(),
        before,
        "no change, so nothing announced"
    );
    assert_eq!(
        mention_states(&h).last().unwrap().get("u-b"),
        Some(&1),
        "and the count stands"
    );
}

#[tokio::test]
async fn a_seed_for_an_unknown_session_is_ignored() {
    // A stale relay row naming a conversation this daemon has since dropped would otherwise mint a
    // counter nothing can ever clear -- there is no session left for its owner to reply in.
    let h = shared().await;
    h.manager
        .seed_mentions("s-gone", [("u-b".to_string(), 2)].into_iter().collect());
    h.settle().await;
    assert!(mention_states(&h).is_empty(), "{:?}", mention_states(&h));
}

#[tokio::test]
async fn a_seed_drops_a_zero_rather_than_storing_it() {
    let h = shared().await;
    h.manager
        .seed_mentions("s-1", [("u-b".to_string(), 0)].into_iter().collect());
    h.settle().await;
    assert!(
        mention_states(&h).is_empty(),
        "a zero is an absence, not a badge of nothing"
    );
}

// ------------------------------------------------------------------ lifecycle

#[tokio::test]
async fn a_held_message_does_not_start_a_turn() {
    // Nothing is executing, so a session that was idle must stay idle. A `running` state with no
    // work behind it never settles.
    let h = shared().await;
    h.manager
        .handle(
            input(ALICE, "@Bob ping", "m-1", vec![mention("u-b", "Bob", 0, 4)]),
            &quiet_ctx("c-a", Some(ALICE)),
        )
        .await;
    h.settle().await;
    let states: Vec<String> = h
        .out
        .session_events(EventKind::StateUpdate)
        .into_iter()
        .filter_map(|e| {
            e.event
                .data?
                .get("state")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert!(
        !states.contains(&"running".to_string()),
        "held, so nothing runs: {states:?}"
    );
}
