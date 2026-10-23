//! A plugin's turn is **attributable**, and it stays attributable.
//!
//! The owner's decision on §11 was to pay for a protocol change rather than take either cheaper
//! option, and what that money buys is exactly this: the claim travels on the command, the daemon
//! writes it into the `user_message`, and every reader of that event — another viewer, a client
//! that reconnects, a log — sees who composed the turn without having been there when it was sent.
//!
//! The property under test is not "a field round-trips". It is that **the daemon does not infer the
//! attribution, and does not lose it**: a plugin acts over the signed-in person's own socket, so at
//! the daemon the command is indistinguishable from that person typing, and the only thing that can
//! make the turn attributable is carrying the client's own claim into the event. If this test passed
//! with the field removed from the event, the protocol change bought nothing.

mod common;

use cadre_daemon::NormalizedEvent;
use cadre_protocol::generated::{ClientCommand, EventKind, PluginTurnOrigin, SessionInput};
use common::{ctx, quiet_ctx, Harness, HarnessOptions, Sink};
use serde_json::{json, Value};

/// The event data of the session's one `user_message`.
fn user_message_data(h: &Harness) -> Value {
    let events = h.out.session_events(EventKind::UserMessage);
    assert_eq!(
        events.len(),
        1,
        "one turn was sent, so one user_message: {events:?}"
    );
    events[0].event.data.clone().unwrap_or(Value::Null)
}

fn plugin_input(text: &str, plugin_id: &str, name: Option<&str>) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        // The signed-in person, deliberately: a plugin's call arrives on that person's own socket,
        // which is precisely why the attribution cannot be inferred here.
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: "m-plugin".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: Some(PluginTurnOrigin {
            plugin_id: plugin_id.to_string(),
            contribution_id: Some("cadre.example.view".to_string()),
            name: name.map(str::to_string),
        }),
        effort: None,
        reply_language: None,
    })
}

/// A plugin's turn that asks to wait for a turn boundary.
fn queued_plugin_input(text: &str, plugin_id: &str) -> ClientCommand {
    match plugin_input(text, plugin_id, None) {
        ClientCommand::SessionInput(mut input) => {
            input.queue_when_busy = true;
            ClientCommand::SessionInput(input)
        }
        other => other,
    }
}

fn human_input(text: &str) -> ClientCommand {
    ClientCommand::SessionInput(SessionInput {
        r#type: SessionInput::TYPE.to_string(),
        session_id: "s-1".to_string(),
        user_id: "u-1".to_string(),
        text: text.to_string(),
        client_msg_id: "m-human".to_string(),
        mentions: vec![],
        queue_when_busy: false,
        steer: false,
        plugin_origin: None,
        effort: None,
        reply_language: None,
    })
}

async fn live() -> (Harness, cadre_daemon::testing::EventQueue) {
    let h = Harness::build(HarnessOptions::default());
    h.spawn(&quiet_ctx("c-1", Some(("u-1", "Ann")))).await;
    let queue = h.adapter.last_session().expect("one session").queue();
    h.out.clear();
    (h, queue)
}

/// **The whole point.** A plugin's turn carries its class *and* its identity into the transcript.
#[tokio::test]
async fn a_plugins_turn_is_attributed_in_the_transcript() {
    let (h, _queue) = live().await;
    h.manager
        .handle(
            plugin_input("run the tests", "cadre.example", Some("Example Plugin")),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let data = user_message_data(&h);
    // The text is the plugin's, not a rewritten copy: attribution adds a claim, it does not change
    // what the model was asked.
    assert_eq!(data["text"], json!("run the tests"));
    // The **class**, which is what a transcript dispatches on to draw the turn as machine-authored.
    assert_eq!(data["origin"], json!("plugin"));
    // The **identity**, which is what a reader needs to know *which* plugin. Both halves: the id is
    // what anything checkable keys on, the name is what a person recognises.
    assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.example"));
    assert_eq!(
        data["pluginOrigin"]["contributionId"],
        json!("cadre.example.view")
    );
    assert_eq!(data["pluginOrigin"]["name"], json!("Example Plugin"));
    // Still the person's turn as far as authorship goes — a plugin acts *as* them — which is the
    // reason the two fields exist rather than one replacing the other.
    assert_eq!(data["userId"], json!("u-1"));
    h.manager.stop_all().await;
}

/// **A `pluginOrigin` outside its schema is refused, not logged** (#1117).
///
/// The generated type is a bare `String`, so a multi-megabyte id used to decode, land in the
/// `user_message`, and be charged in full against the replay ring — flushing every other event a late
/// attacher would have been shown. Each field is checked; the refusal goes to the sender, answers
/// the message so its draft can be handed back, and never repeats the value.
#[tokio::test]
async fn a_plugin_origin_outside_its_schema_is_refused_before_anything_is_logged() {
    let huge = "a".repeat(4 * 1024 * 1024);
    let cases = [
        ("an oversized id", plugin_input("hi", &huge, None)),
        (
            "an id outside the grammar",
            plugin_input("hi", "Not.A.Plugin", None),
        ),
        ("an oversized contribution id", {
            let ClientCommand::SessionInput(mut input) = plugin_input("hi", "cadre.example", None)
            else {
                unreachable!()
            };
            input.plugin_origin.as_mut().unwrap().contribution_id = Some(huge.clone());
            ClientCommand::SessionInput(input)
        }),
        (
            "an oversized name",
            plugin_input("hi", "cadre.example", Some(&huge)),
        ),
    ];
    for (what, command) in cases {
        let (h, _queue) = live().await;
        let sink = Sink::new();
        h.manager
            .handle(command, &ctx("c-1", Some(("u-1", "Ann")), &sink))
            .await;
        h.settle().await;

        assert!(
            h.out.session_events(EventKind::UserMessage).is_empty(),
            "{what}: nothing may be logged, so nothing is charged against the ring"
        );
        assert!(
            h.out.session_events(EventKind::Error).is_empty(),
            "{what}: the refusal is the sender's alone, not broadcast to every viewer"
        );
        assert!(
            h.adapter.last_session().unwrap().sent().is_empty(),
            "{what}: the agent is never handed the turn"
        );
        let refusals = sink.session_events(EventKind::Error);
        assert_eq!(
            refusals.len(),
            1,
            "{what}: the sender is told: {refusals:?}"
        );
        assert_eq!(
            refusals[0].request_id.as_deref(),
            Some("m-plugin"),
            "{what}: the refusal answers the message, so its draft can be handed back"
        );
        assert!(
            sink.error_text().len() < 200,
            "{what}: the refusal does not repeat the value: {}",
            sink.error_text().len()
        );
        h.manager.stop_all().await;
    }

    // The bound is the schema's, not tighter: a two-part id at its maximum still goes through.
    let longest = format!("{}.{}", "a".repeat(64), "b".repeat(64));
    let (h, _queue) = live().await;
    h.manager
        .handle(
            plugin_input("hi", &longest, Some(&"n".repeat(200))),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;
    assert_eq!(
        user_message_data(&h)["pluginOrigin"]["pluginId"],
        json!(longest)
    );
    h.manager.stop_all().await;
}

/// A human turn says nothing, which is the field's absence being load-bearing.
#[tokio::test]
async fn a_persons_turn_carries_no_plugin_attribution() {
    let (h, _queue) = live().await;
    h.manager
        .handle(
            human_input("hello"),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let data = user_message_data(&h);
    assert_eq!(data["text"], json!("hello"));
    // Neither key at all — not `origin: null`, not `pluginOrigin: {}`. A reader that checks for the
    // key's presence (which is the cheap check, and the one a renderer will do) must find nothing.
    assert!(
        data.get("origin").is_none(),
        "no origin on a human turn: {data}"
    );
    assert!(
        data.get("pluginOrigin").is_none(),
        "no pluginOrigin on a human turn: {data}"
    );
    h.manager.stop_all().await;
}

/// The name is optional, and its absence is not the id's absence.
#[tokio::test]
async fn an_unnamed_plugin_is_still_attributed_by_id() {
    // A manifest with no display name, or a roster the daemon has no row for. The id is what
    // anything security-relevant keys on, so it must survive alone.
    let (h, _queue) = live().await;
    h.manager
        .handle(
            plugin_input("go", "cadre.anonymous", None),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let data = user_message_data(&h);
    assert_eq!(data["origin"], json!("plugin"));
    assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.anonymous"));
    assert!(
        data["pluginOrigin"].get("name").is_none(),
        "no invented name: {data}"
    );
    h.manager.stop_all().await;
}

/// **It survives the round trip through the wire**, which is what "attributable everywhere" means.
///
/// The event above is read from the daemon's own sink; this one is serialised and parsed back the
/// way another client would receive it, so a field that only existed in the daemon's memory would
/// fail here rather than passing on the strength of an in-process clone.
#[tokio::test]
async fn the_attribution_survives_serialisation_to_another_viewer() {
    let (h, _queue) = live().await;
    h.manager
        .handle(
            plugin_input("ship it", "cadre.example", Some("Example Plugin")),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    let event = h.out.session_events(EventKind::UserMessage).remove(0);
    let wire = serde_json::to_string(&event).expect("the event serialises");
    let seen: cadre_protocol::generated::SessionEvent =
        serde_json::from_str(&wire).expect("and parses back");
    let data = seen.event.data.expect("data rides the event");
    assert_eq!(data["origin"], json!("plugin"));
    assert_eq!(data["pluginOrigin"]["pluginId"], json!("cadre.example"));
    assert_eq!(data["pluginOrigin"]["name"], json!("Example Plugin"));
    h.manager.stop_all().await;
}

/// A reconnect reads the same fact, because it is a property of the event and not of the sender.
#[tokio::test]
async fn a_reattaching_client_sees_the_attribution() {
    let (h, _queue) = live().await;
    h.manager
        .handle(
            plugin_input("attribute me", "cadre.example", None),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    // A second connection attaching from the start replays the stream; the attribution it reads is
    // the daemon's record rather than anything the original sender told it.
    let replay = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &common::ctx("c-2", Some(("u-2", "Bob")), &replay),
        )
        .await;
    h.settle().await;

    let replayed = replay.session_events(EventKind::UserMessage);
    assert_eq!(
        replayed.len(),
        1,
        "the replay carries the turn: {replayed:?}"
    );
    let data = replayed[0].event.data.clone().unwrap_or(Value::Null);
    assert_eq!(
        data["origin"],
        json!("plugin"),
        "a second viewer sees the class"
    );
    assert_eq!(
        data["pluginOrigin"]["pluginId"],
        json!("cadre.example"),
        "and the identity"
    );
    h.manager.stop_all().await;
}

/// **The queued path, which is the ordinary one for a plugin's send.**
///
/// The GUI always sets `queueWhenBusy`, so a plugin's message into a *busy* session waits in the
/// queue before it is logged — not an edge case but the common case. The queue kept only the author
/// and the text, so a turn that waited for a boundary came out attributed to the person whose socket
/// it arrived on: exactly the failure the protocol field exists to prevent, on the path most plugin
/// sends actually take. This asserts the wait preserves it.
#[tokio::test]
async fn a_queued_plugin_turn_keeps_its_attribution_when_it_flushes() {
    let (h, queue) = live().await;

    // Put the session mid-turn, so the next send is queued rather than delivered.
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();

    let first = Sink::new();
    let ctx = quiet_ctx("c-1", Some(("u-1", "Ann")));
    h.manager
        .handle(
            plugin_input("first", "cadre.example", Some("Example Plugin")),
            &ctx,
        )
        .await;
    h.settle().await;
    let _ = first;

    // The second one names a *different* plugin and must wait.
    h.manager
        .handle(
            queued_plugin_input("second", "cadre.other"),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    // Flush it: the next turn boundary releases what waited.
    h.manager
        .handle(human_input("go"), &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;

    let turns = h
        .out
        .session_events(EventKind::UserMessage)
        .into_iter()
        .map(|e| e.event.data.unwrap_or(Value::Null))
        .collect::<Vec<_>>();
    let queued = turns
        .iter()
        .find(|data| data["text"] == json!("second"))
        .unwrap_or_else(|| panic!("the queued turn is in the transcript: {turns:?}"));
    // The attribution survived the wait, and it is *this* plugin's rather than the flushing one's.
    assert_eq!(
        queued["origin"],
        json!("plugin"),
        "the wait preserved the class: {queued}"
    );
    assert_eq!(
        queued["pluginOrigin"]["pluginId"],
        json!("cadre.other"),
        "and the identity"
    );
    h.manager.stop_all().await;
}

/// **The wait itself is attributed, which is the half `queue.state` was missing (#1110).**
///
/// The flush above keeps the attribution into the transcript, and this covers the other window: the
/// message is on screen *before* it is a turn, drawn by `QueueStrip` from `queue.state`, and that
/// payload carried only the author. For a plugin's send the wait is not a race — the GUI always asks
/// the daemon to queue — so this was the misattribution a person would actually look at, for as long
/// as the session stayed busy.
///
/// **Broadcast, so it is checked on a second connection.** `queue.state` is how every viewer learns
/// what is waiting, and a viewer who attached after the message was queued is the case the
/// attribution exists for; asserting on the sender's own reply would prove nothing about them.
#[tokio::test]
async fn a_waiting_plugin_message_is_attributed_on_the_wire_to_every_viewer() {
    let (h, queue) = live().await;

    // Mid-turn, so the plugin's send waits rather than being delivered.
    queue.push(NormalizedEvent::new(
        EventKind::AssistantText,
        json!({ "text": "working" }),
    ));
    h.settle().await;
    h.out.clear();

    h.manager
        .handle(
            queued_plugin_input("wait for me", "cadre.example"),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;

    /*
      A connection that was not there when the message was queued, so what it reads is the *replay*.

      `queue.state` is **broadcast** and replayed to a connection on attach (`state.rs`'s
      `emit_queue_state` / `reply_queue_state`), so these are the two halves of "every viewer": the
      harness sink carries the broadcast every attached viewer received, and this latecomer carries
      what the daemon hands somebody who asks afterwards. Both are built by the one `queue_state`
      builder, which is what makes them agree — and a viewer who arrived late is the case the whole
      attribution guarantee exists for.
    */
    let latecomer = Sink::new();
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &ctx("c-2", Some(("u-2", "Bob")), &latecomer),
        )
        .await;
    h.settle().await;

    // Read from the **serialised** form, because `queue.state` goes over a wire: an in-process clone
    // would pass on a field the generated struct dropped.
    let carried = |sink: &Sink| -> Value {
        let event = sink
            .events()
            .into_iter()
            .find_map(|event| match event {
                cadre_protocol::generated::DaemonEvent::QueueState(state) => Some(state),
                _ => None,
            })
            .expect("a queue.state was published");
        let wire = serde_json::to_string(&event).expect("it serialises");
        let seen: cadre_protocol::generated::QueueState =
            serde_json::from_str(&wire).expect("and parses back");
        serde_json::to_value(&seen.entries).expect("entries serialise")
    };

    for (who, seen) in [
        ("the broadcast", carried(&h.out)),
        ("a late viewer", carried(&latecomer)),
    ] {
        let entry = seen
            .as_array()
            .and_then(|entries| entries.first())
            .cloned()
            .unwrap_or(Value::Null);
        assert_eq!(entry["text"], json!("wait for me"), "{who}: {entry}");
        assert_eq!(
            entry["pluginOrigin"]["pluginId"],
            json!("cadre.example"),
            "{who} must see which plugin is waiting: {entry}"
        );
    }
    // And the author is still the person whose socket it arrived on, which is why the identity
    // travels beside it rather than replacing it.
    let seen = carried(&latecomer);
    assert_eq!(seen[0]["userId"], json!("u-1"));
    h.manager.stop_all().await;
}

/// **A held `@`-mention turn keeps the attribution too (#1114).**
///
/// The mention branch runs *before* the queue and delivery branches and builds its `user_message`
/// from scratch, so it was the one emit that never stamped — the same shape as the image send #1111
/// fixed, one branch over. A held turn is still a turn every viewer reads (it is logged, and only
/// withheld from the agent), so a plugin's held message drawn under the person's name is exactly the
/// misattribution this field exists to prevent: not a permission question, only who composed it.
#[tokio::test]
async fn a_held_mention_turn_keeps_its_attribution() {
    let (h, _queue) = live().await;
    /*
      Bob has to be somebody the daemon has heard of, or `usable_mentions` drops the mention and the
      message falls through to the ordinary path — which would make this test pass without ever
      reaching the branch it is about. An attach is what registers him, exactly as `mentions.rs`
      does it.
    */
    h.manager
        .handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                session_id: "s-1".to_string(),
                from_seq: 0,
            }),
            &quiet_ctx("c-b", Some(("u-2", "Bob"))),
        )
        .await;
    h.settle().await;
    h.out.clear();

    let mut command = plugin_input("@Bob take a look", "cadre.example", Some("Example Plugin"));
    if let ClientCommand::SessionInput(input) = &mut command {
        input.mentions = vec![cadre_protocol::generated::MentionRef {
            user_id: "u-2".to_string(),
            name: "Bob".to_string(),
            relay_url: None,
            start: 0,
            len: 4,
        }];
    }
    h.manager
        .handle(command, &quiet_ctx("c-1", Some(("u-1", "Ann"))))
        .await;
    h.settle().await;

    let data = user_message_data(&h);
    // Held, so the agent never saw it — which is what makes this branch worth attributing at all:
    // the event is the only record a reader has.
    assert!(
        data["mentions"].as_array().is_some_and(|m| !m.is_empty()),
        "the turn was held: {data}"
    );
    assert_eq!(data["origin"], json!("plugin"), "the class: {data}");
    assert_eq!(
        data["pluginOrigin"]["pluginId"],
        json!("cadre.example"),
        "and the identity: {data}"
    );

    // A person's held turn says nothing, so the field is the plugin's and not an artefact of holding.
    h.out.clear();
    h.manager
        .handle(
            ClientCommand::SessionInput(SessionInput {
                r#type: SessionInput::TYPE.to_string(),
                session_id: "s-1".to_string(),
                user_id: "u-1".to_string(),
                text: "@Bob and one more look".to_string(),
                client_msg_id: "m-human-held".to_string(),
                mentions: vec![cadre_protocol::generated::MentionRef {
                    user_id: "u-2".to_string(),
                    name: "Bob".to_string(),
                    relay_url: None,
                    start: 0,
                    len: 4,
                }],
                queue_when_busy: false,
                steer: false,
                plugin_origin: None,
                effort: None,
                reply_language: None,
            }),
            &quiet_ctx("c-1", Some(("u-1", "Ann"))),
        )
        .await;
    h.settle().await;
    let human = user_message_data(&h);
    assert!(
        human["mentions"].as_array().is_some_and(|m| !m.is_empty()),
        "held: {human}"
    );
    assert!(
        human.get("origin").is_none(),
        "a person's held turn carries no class: {human}"
    );
    assert!(
        human.get("pluginOrigin").is_none(),
        "nor an identity: {human}"
    );
    h.manager.stop_all().await;
}
