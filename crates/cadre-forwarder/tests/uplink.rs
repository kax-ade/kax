//! The uplink: sender demux, targeted replies, the version gate, presence, the fence, and the
//! oversize rules.
//!
//! # Every test here was watched failing first
//!
//! The mutation each test was run against; every one produced a red run before the fix was put
//! back. Recorded because this repository has found six false-greens in a day, one of them in a
//! crate commissioned during it.
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `senders_are_demuxed_by_the_relay_stamped_id` | `caller_for` ignores `sender` and always returns the legacy slot | red |
//! | `a_hello_cannot_claim_another_users_identity` | the cached identity takes `hello.user_id` instead of the stamped id | red |
//! | `an_unstamped_frame_is_not_served_and_cannot_claim_any_identity` | the `let Some(sender) = … else { continue }` drop removed, so unstamped frames are dispatched | red |
//! | `a_reply_is_addressed_to_the_requesting_user` | `target_user_id: None` in `send_event` | red |
//! | `a_version_mismatch_is_refused_with_a_targeted_reply` | the standing refusal is read and ignored | red |
//! | `a_refused_sender_is_let_back_in_by_a_compatible_hello` | the `refused.remove(sender)` line deleted | red |
//! | `relay_merged_presence_is_not_uplinked_again` | the `verified.is_none()` loop guard removed | red |
//! | `a_departing_viewer_is_retired_under_the_id_the_commands_used` | `connection_id_for` drops the machine segment | red |
//! | `a_stale_fence_for_a_superseded_epoch_is_ignored` | the `fence_epoch < held` guard removed | red |
//! | `a_chunk_group_cannot_be_spliced_across_two_senders` | the reassembler map keyed on `""` rather than on the sender | red |
//! | `an_oversized_reply_is_split_rather_than_closing_the_uplink` | `send_chunked` returns `false` | red |
//! | `an_unsplittable_oversized_reply_is_dropped_and_logged` | the `MAX_FRAME_BYTES` refusal removed | red |
//! | `a_session_less_reply_is_machine_scoped` | a session-less reply sealed under a key stored at `""` and scoped `session` | red |
//! | `an_inbound_frame_for_an_unknown_session_is_reported` | the whole `report_inbound_drop` change reverted to `HEAD` | red |
//! | `an_inbound_frame_the_key_does_not_open_is_reported` | as above | red |
//! | `an_inbound_payload_that_is_not_a_command_is_reported` | as above | red |
//! | `inbound_plaintext_that_is_not_json_is_reported` | as above | red |
//! | `an_inbound_session_frame_without_a_session_id_is_reported` | as above | red |
//! | `repeated_inbound_drops_are_reported_once_per_scope_and_reason` | as above | red |
//! | `a_spawns_lifecycle_is_posted_back_to_the_client_that_asked_for_it` | both `mirror_spawn_answer` calls deleted | red |
//! | `a_refused_spawn_reaches_the_client_that_asked_even_though_no_session_exists` | as above | red |
//! | `two_concurrent_spawns_are_answered_to_the_client_that_asked` | as above | red |
//! | `the_correlation_is_spent_by_the_first_answer` | as above | red |
//! | `a_spawns_lifecycle_is_posted_back_to_the_client_that_asked_for_it` | `send_event_scoped(.., machine_scope: false)` | red |
//! | `a_request_id_two_senders_claim_is_answered_to_neither` | the collision guard in `remember_spawn` short-circuited to `false` | red |
//! | `a_collided_request_id_cannot_be_reclaimed_by_a_later_spawn` | a poisoned entry lets the next spawn take the slot | red |
//! | `a_project_lifecycle_is_broadcast_even_though_it_names_no_session` | the gate back to `matches!(event, DaemonEvent::SessionListResult(_))` | red |
//!
//! **A false green found and answered.** `a_binary_frame_reaches_the_bulk_path` survived keying the
//! reassembler map on `""` instead of on the sender — it asserts attribution, which comes from
//! `caller_for` and not from that map. `a_chunk_group_cannot_be_spliced_across_two_senders` is the
//! test that closes the hole, and it asserts the property that actually matters: two clients cannot
//! each supply half of one frame.

mod common;

use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, FrameScope, Presence, PresenceViewer,
    ProjectInfo, ProjectLifecycle, ProjectLifecycleChange, SessionListResult, VcsCapabilities,
    VcsDescriptor, VcsHealth, VcsIsolation,
};
use cadre_webrtc::chunking::{
    exceeds_message_limit, BinaryChunkReassembler, ChunkReassemblerLimits,
    MAX_DATACHANNEL_MESSAGE_BYTES, TRANSPORT_CHUNK,
};

use common::{deliver, deliver_sealed, harness, machine_key, open_frame, summary, wait_for_log};

fn session_list() -> serde_json::Value {
    serde_json::json!({ "type": "session.list" })
}

fn list_result() -> DaemonEvent {
    DaemonEvent::SessionListResult(SessionListResult {
        r#type: SessionListResult::TYPE.to_owned(),
        sessions: Vec::new(),
    })
}

// ---------------------------------------------------------------------------------------------
// 3R: relay-stamped identity
// ---------------------------------------------------------------------------------------------

/// Two users on one uplink are two callers, with two connection ids and two identities.
///
/// This is the whole of the multi-human model. The daemon has *one* socket to the relay; without
/// the demux, everyone attached to a machine shares one manager connection, so presence shows one
/// viewer, a role check reads whoever said hello last, and a reply goes to everybody.
#[tokio::test]
async fn senders_are_demuxed_by_the_relay_stamped_id() {
    let h = harness("m-demux", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-demux",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"Alice"}),
        Some("u-a"),
    );
    deliver(
        &h,
        "m-demux",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-b","name":"Bob"}),
        Some("u-b"),
    );
    deliver(&h, "m-demux", &key, session_list(), Some("u-a"));
    deliver(&h, "m-demux", &key, session_list(), Some("u-b"));

    wait_for_commands(&h.host, 2).await;
    assert_eq!(
        h.host.connection_ids(),
        vec![
            "relay:m-demux:u-a".to_owned(),
            "relay:m-demux:u-b".to_owned()
        ]
    );
    let names: Vec<String> = h
        .host
        .identities()
        .into_iter()
        .map(|identity| {
            identity
                .expect("a relay caller always has an identity")
                .name
        })
        .collect();
    assert_eq!(
        names,
        vec!["Alice".to_owned(), "Bob".to_owned()],
        "identities must not clobber"
    );
}

/// A `client.hello` that names someone else's userId is answered as the sender the **relay**
/// vouched for.
///
/// The relay overwrites `senderUserId` on every client → machine frame, so the stamped id is the
/// only unforgeable one on this seam. Taking the hello's own `userId` would make impersonation a
/// one-line client change.
#[tokio::test]
async fn a_hello_cannot_claim_another_users_identity() {
    let h = harness("m-spoof", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-spoof",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-owner","name":"Impostor"}),
        Some("u-attacker"),
    );
    deliver(&h, "m-spoof", &key, session_list(), Some("u-attacker"));

    wait_for_commands(&h.host, 1).await;
    let identity = h.host.identities()[0].clone().expect("an identity");
    assert_eq!(
        identity.user_id, "u-attacker",
        "the relay-verified id wins over the hello's"
    );
    assert_eq!(
        identity.name, "Impostor",
        "the display name is still the client's to choose"
    );
    assert_eq!(
        h.host.connection_ids(),
        vec!["relay:m-spoof:u-attacker".to_owned()]
    );
}

/// **#1005.** A frame the relay did not stamp is **not served at all** — not a hello claiming the
/// machine owner's id, and not a read either — and the owner is told why, once.
///
/// Before the fix the unstamped hello's `userId` was kept and handed to every role check, so on a
/// relay that does not stamp, any client it forwards could name itself the owner. Refusing only
/// the role-gated writes would still have let such a client read (`session.list`,
/// `session.attach`, `pty.attach` are not gated on a role in the daemon), which is why the frame is
/// dropped before dispatch rather than dispatched with no identity. `cadred`'s
/// `an_unstamped_relay_caller_claiming_the_owner_is_refused_and_the_stamped_owner_is_not` asserts
/// the second line: an identity-less caller that did get through would hold no role.
#[tokio::test]
async fn an_unstamped_frame_is_not_served_and_cannot_claim_any_identity() {
    let h = harness("m-unstamped", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let owner = h.rest.owner_user_id.clone();
    assert!(h.forwarder.unstamped_sender_warning().is_none());

    deliver(
        &h,
        "m-unstamped",
        &key,
        serde_json::json!({"type":"client.hello","userId": owner,"name":"Owner"}),
        None,
    );
    deliver(&h, "m-unstamped", &key, session_list(), None);
    deliver(&h, "m-unstamped", &key, session_list(), None);

    // Told once, and reported for `daemon.info`.
    wait_for_log(&h, "the unstamped-sender warning", |line| {
        line.contains(cadre_forwarder::UNSTAMPED_SENDER_WARNING)
    })
    .await;
    assert_eq!(
        h.forwarder.unstamped_sender_warning().as_deref(),
        Some(cadre_forwarder::UNSTAMPED_SENDER_WARNING)
    );

    // A stamped sender on the same uplink is unaffected. Frames are dispatched strictly in order,
    // so once this one has been served every unstamped frame before it has been dealt with — and
    // none of them reached the host.
    deliver(
        &h,
        "m-unstamped",
        &key,
        serde_json::json!({"type":"client.hello","userId": owner,"name":"Owner"}),
        Some(&owner),
    );
    deliver(&h, "m-unstamped", &key, session_list(), Some(&owner));
    wait_for_commands(&h.host, 1).await;
    assert_eq!(
        h.host.commands().len(),
        1,
        "no unstamped frame was dispatched, reads included"
    );
    assert_eq!(
        h.host.connection_ids(),
        vec![format!("relay:m-unstamped:{owner}")]
    );
    let identity = h.host.identities()[0].clone().expect("a stamped identity");
    assert_eq!(identity.user_id, owner);

    // Counted only now, behind the barrier above: every unstamped frame has been handled, so a
    // warning logged per frame would show here as three.
    let warnings = h
        .logs
        .lock()
        .expect("log mutex")
        .iter()
        .filter(|line| line.contains(cadre_forwarder::UNSTAMPED_SENDER_WARNING))
        .count();
    assert_eq!(warnings, 1, "logged once per uplink, not once per frame");
}

/// A reply carries `targetUserId`, so the relay delivers it to the requesting user's room only.
#[tokio::test]
async fn a_reply_is_addressed_to_the_requesting_user() {
    let h = harness("m-reply", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    *h.host.echo.lock().expect("echo") = Some(list_result());

    deliver(&h, "m-reply", &key, session_list(), Some("u-a"));

    let recorded = h
        .relay
        .wait_for("the reply frame", |r| !r.frames().is_empty())
        .await;
    let reply = &recorded.frames()[0];
    assert_eq!(reply.target_user_id.as_deref(), Some("u-a"));
    assert_eq!(reply.scope, FrameScope::Machine);
    assert_eq!(open_frame(reply, &key)["type"], "session.list.result");
}

// ---------------------------------------------------------------------------------------------
// The version gate
// ---------------------------------------------------------------------------------------------

/// A patch-level difference is compatible; a minor one is refused, targeted at the sender, and
/// everything after it from that sender is dropped.
#[tokio::test]
async fn a_version_mismatch_is_refused_with_a_targeted_reply() {
    let h = harness("m-proto", vec![], |options| {
        options.protocol_version = Some("0.1.0".to_owned());
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-proto",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A","protocolVersion":"0.1.4"}),
        Some("u-a"),
    );
    deliver(&h, "m-proto", &key, session_list(), Some("u-a"));
    wait_for_commands(&h.host, 1).await;

    deliver(
        &h,
        "m-proto",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-b","name":"B","protocolVersion":"0.2.0"}),
        Some("u-b"),
    );
    deliver(&h, "m-proto", &key, session_list(), Some("u-b"));

    let recorded = h
        .relay
        .wait_for("the mismatch reply", |r| !r.frames().is_empty())
        .await;
    let mismatch = &recorded.frames()[0];
    assert_eq!(
        mismatch.target_user_id.as_deref(),
        Some("u-b"),
        "not broadcast to the machine room"
    );
    let body = open_frame(mismatch, &key);
    assert_eq!(body["type"], "daemon.protocol.mismatch");
    assert_eq!(body["daemonVersion"], "0.1.0");
    assert_eq!(body["clientVersion"], "0.2.0");
    assert!(body["hint"].as_str().is_some_and(|hint| !hint.is_empty()));

    // Give the refused sender's `session.list` every chance to arrive before concluding it did not.
    h.relay
        .wait_for("the mismatch reply to have landed", |r| {
            !r.frames().is_empty()
        })
        .await;
    tokio::task::yield_now().await;
    assert_eq!(
        h.host.connection_ids(),
        vec!["relay:m-proto:u-a".to_owned()],
        "only the compatible sender's command was dispatched"
    );
}

/// The refusal is per sender, and it is lifted by a compatible hello — which is what an upgraded
/// client sends on reconnect.
///
/// Over the relay there is no socket to close: the daemon has one uplink shared by every client, so
/// a refusal has to be a standing per-sender state rather than a disconnect.
#[tokio::test]
async fn a_refused_sender_is_let_back_in_by_a_compatible_hello() {
    let h = harness("m-recover", vec![], |options| {
        options.protocol_version = Some("0.1.0".to_owned());
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-recover",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A","protocolVersion":"0.2.0"}),
        Some("u-a"),
    );
    deliver(&h, "m-recover", &key, session_list(), Some("u-a"));
    h.relay
        .wait_for("the mismatch reply", |r| !r.frames().is_empty())
        .await;
    assert!(h.host.commands().is_empty());

    deliver(
        &h,
        "m-recover",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A","protocolVersion":"0.1.0"}),
        Some("u-a"),
    );
    deliver(&h, "m-recover", &key, session_list(), Some("u-a"));
    wait_for_commands(&h.host, 1).await;
}

/// An unversioned hello still works. Every client built before the field existed omits it, and
/// locking them out would be a breaking change made to enforce an additive one.
#[tokio::test]
async fn an_unversioned_hello_is_accepted() {
    let h = harness("m-legacy", vec![], |options| {
        options.protocol_version = Some("9.9.9".to_owned());
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-legacy",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A"}),
        Some("u-a"),
    );
    deliver(&h, "m-legacy", &key, session_list(), Some("u-a"));
    wait_for_commands(&h.host, 1).await;
    assert!(
        h.relay.recorded().frames().is_empty(),
        "no mismatch was sent"
    );
}

// ---------------------------------------------------------------------------------------------
// Presence, shares, departures
// ---------------------------------------------------------------------------------------------

/// A local presence delta is uplinked; a relay-merged one is not, and neither is forwarded as a
/// sealed frame.
///
/// The loop guard is `verified`: the relay stamps it on viewers it merged in, so echoing such a
/// list back would have the relay merge its own output into itself, forever.
#[tokio::test]
async fn relay_merged_presence_is_not_uplinked_again() {
    let h = harness("m-presence", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let before = h.relay.recorded().uplinks("uplink.presence").len();

    h.forwarder
        .on_daemon_event(&DaemonEvent::Presence(Presence {
            session_id: "s-1".to_owned(),
            r#type: Presence::TYPE.to_owned(),
            viewers: vec![PresenceViewer {
                avatar: None,
                name: "Local".to_owned(),
                role: None,
                user_id: "gui-1".to_owned(),
                verified: None,
            }],
        }));
    let recorded = h
        .relay
        .wait_for("the local presence delta", |r| {
            r.uplinks("uplink.presence").len() > before
        })
        .await;
    let after_local = recorded.uplinks("uplink.presence").len();
    assert!(
        recorded.frames().is_empty(),
        "presence is not forwarded as a sealed frame any more"
    );

    h.forwarder
        .on_daemon_event(&DaemonEvent::Presence(Presence {
            session_id: "s-1".to_owned(),
            r#type: Presence::TYPE.to_owned(),
            viewers: vec![PresenceViewer {
                avatar: None,
                name: "Remote".to_owned(),
                role: None,
                user_id: "u-1".to_owned(),
                verified: Some(true),
            }],
        }));
    // A negative: nothing new may appear. Driven by pushing a *different* uplink through the same
    // socket and waiting for it, so this is not a sleep pretending to be a synchronisation.
    h.forwarder
        .on_daemon_event(&DaemonEvent::Presence(Presence {
            session_id: "s-1".to_owned(),
            r#type: Presence::TYPE.to_owned(),
            viewers: Vec::new(),
        }));
    let recorded = h
        .relay
        .wait_for("the trailing local delta", |r| {
            r.uplinks("uplink.presence").len() > after_local
        })
        .await;
    assert_eq!(
        recorded.uplinks("uplink.presence").len(),
        after_local + 1,
        "the relay-merged list must not have been uplinked"
    );
}

/// Relay presence is injected into the local broadcast; a malformed payload is dropped.
#[tokio::test]
async fn inbound_relay_presence_is_injected_locally() {
    let h = harness("m-inject", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay
        .push("presence", serde_json::json!({ "garbage": true }));
    h.relay.push(
        "presence",
        serde_json::json!({
            "type": "presence", "sessionId": "s-1",
            "viewers": [{ "userId": "u-1", "name": "Remote", "verified": true }],
        }),
    );

    wait_until("presence to be injected", || {
        !h.host.log.lock().expect("log").external_presence.is_empty()
    })
    .await;
    let injected = h.host.log.lock().expect("log").external_presence.clone();
    assert_eq!(
        injected.len(),
        1,
        "the malformed payload was dropped, not injected"
    );
    assert_eq!(injected[0].session_id, "s-1");
}

/// A departing relay viewer is retired under exactly the connection id their commands used.
///
/// The relay is the only witness to a relay viewer leaving, so this is the whole of the daemon's
/// retirement path for them — and a mismatch between the two spellings retires nothing at all,
/// leaving a presence ghost that also keeps `has_viewers` true and suppresses out-of-band
/// escalation.
#[tokio::test]
async fn a_departing_viewer_is_retired_under_the_id_the_commands_used() {
    let h = harness("m-left", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(&h, "m-left", &key, session_list(), Some("u-remote"));
    wait_for_commands(&h.host, 1).await;
    let used = h.host.connection_ids()[0].clone();

    // Ignored: another machine, a session this daemon does not own, and a malformed payload.
    h.relay.push(
        "viewer.left",
        serde_json::json!({"type":"relay.viewer.left","machineId":"m-other","sessionId":"s-1","userId":"u-remote"}),
    );
    h.relay.push(
        "viewer.left",
        serde_json::json!({"type":"relay.viewer.left","machineId":"m-left","sessionId":"not-ours","userId":"u-remote"}),
    );
    h.relay.push(
        "viewer.left",
        serde_json::json!({"machineId":"m-left","sessionId":"s-1"}),
    );
    // Honoured.
    h.relay.push(
        "viewer.left",
        serde_json::json!({"type":"relay.viewer.left","machineId":"m-left","sessionId":"s-1","userId":"u-remote"}),
    );

    wait_until("the departure to be retired", || {
        !h.host.log.lock().expect("log").released.is_empty()
    })
    .await;
    assert_eq!(
        h.host.log.lock().expect("log").released,
        vec![(used.clone(), "s-1".to_owned())],
        "exactly one departure, under the id the commands used"
    );
    assert_eq!(used, "relay:m-left:u-remote");
}

/// A `session.fork` and a `session.rotate-key` reach their hooks; a payload with the wrong `type`
/// does not.
#[tokio::test]
async fn relay_pushed_session_events_reach_their_hooks() {
    let h = harness("m-hooks", vec![], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay.push(
        "session.fork",
        serde_json::json!({
            "type":"session.fork","archiveSessionId":"s-old","newSessionId":"s-new",
            "parentSessionId":"s-old","vendor":"claude","cwd":"C:/repo","workspaceId":"w-1"
        }),
    );
    h.relay.push(
        "session.rotate-key",
        serde_json::json!({"type":"session.rotate-key","sessionId":"s-1","archiveId":"a-1","newKeyId":1}),
    );
    h.relay
        .push("session.rotate-key", serde_json::json!({"nonsense": true}));

    wait_until("the hooks to fire", || {
        let log = h.host.log.lock().expect("log");
        !log.forks.is_empty() && !log.rotations.is_empty()
    })
    .await;
    let log = h.host.log.lock().expect("log");
    assert_eq!(log.forks.len(), 1);
    assert_eq!(log.rotations.len(), 1);
    assert_eq!(log.rotations[0].new_key_id, 1.0);
}

// ---------------------------------------------------------------------------------------------
// F1: the writer lease
// ---------------------------------------------------------------------------------------------

/// The lease rides `hello` and is published for the archiver to present.
#[tokio::test]
async fn the_writer_lease_rides_the_hello_and_is_published() {
    let h = harness("m-lease", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let hello = recorded.hello().expect("a hello");
    assert_eq!(hello["writerId"], "w-m-lease");
    assert!(hello["fenceEpoch"].as_i64().is_some_and(|epoch| epoch >= 1));

    let lease =
        cadre_archive::writer_lease_for("m-lease").expect("the archiver can read the lease");
    assert_eq!(lease.writer_id, "w-m-lease");
    cadre_archive::revoke_writer_lease("m-lease");
}

/// A fence is terminal: the lease is revoked, the hook fires, and the uplink stops.
#[tokio::test]
async fn a_fence_revokes_the_lease_and_is_terminal() {
    let fenced: std::sync::Arc<std::sync::Mutex<Vec<i64>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = std::sync::Arc::clone(&fenced);
    let h = harness("m-fenced", vec![], move |options| {
        options.on_fenced = Some(std::sync::Arc::new(move |event| {
            sink.lock().expect("fenced mutex").push(event.fence_epoch);
        }));
    })
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    assert!(cadre_archive::writer_lease_for("m-fenced").is_some());

    h.relay.push(
        "fenced",
        serde_json::json!({
            "type":"machine.fenced","machineId":"m-fenced","reason":"identity-fenced","fenceEpoch":9999
        }),
    );

    wait_until("the fence to be honoured", || {
        !fenced.lock().expect("fenced mutex").is_empty()
    })
    .await;
    assert_eq!(*fenced.lock().expect("fenced mutex"), vec![9999]);
    assert!(
        cadre_archive::writer_lease_for("m-fenced").is_none(),
        "the archiver must stop presenting a lease this daemon no longer holds"
    );
    assert!(h
        .logs
        .lock()
        .expect("logs")
        .iter()
        .any(|line| line.contains("identity-fenced")));
    // A fenced identity must not re-announce itself.
    assert!(h.forwarder.start().await.is_err());
}

/// A fence for an epoch this daemon has already superseded does **not** take its lease.
///
/// With two relay nodes the broadcast is asynchronous, so a notice aimed at our predecessor can
/// arrive after we took the lease. Honouring it would stop the actual winner — an outage caused
/// entirely by the mechanism that exists to prevent one.
///
/// The observable is the *lease*, not the socket, and that difference is worth stating: on the raw
/// WebSocket seam `cadre-relay-client` treats **any** `fenced` envelope as terminal for the
/// connection, because the Go relay writes one only to the uplink it is closing. So the socket goes
/// away either way; what a stale notice must not do is revoke the writer lease or mark this identity
/// fenced. The hang-up is what makes this a real assertion rather than a race: it proves the
/// forwarder saw the notice and finished with it before the lease is read.
#[tokio::test]
async fn a_stale_fence_for_a_superseded_epoch_is_ignored() {
    let fenced: std::sync::Arc<std::sync::Mutex<Vec<i64>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = std::sync::Arc::clone(&fenced);
    let h = harness("m-stale", vec![], move |options| {
        options.on_fenced = Some(std::sync::Arc::new(move |event| {
            sink.lock().expect("fenced mutex").push(event.fence_epoch);
        }));
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let held = recorded.hello().expect("a hello")["fenceEpoch"]
        .as_i64()
        .expect("an epoch");
    assert!(
        held >= 1,
        "the harness claims a real epoch from its own counter"
    );

    h.relay.push(
        "fenced",
        serde_json::json!({
            "type":"machine.fenced","machineId":"m-stale","reason":"identity-fenced",
            "fenceEpoch": held - 1
        }),
    );
    h.relay
        .wait_hung_up("the connection to end after the stale notice")
        .await;

    assert!(
        fenced.lock().expect("fenced mutex").is_empty(),
        "the hook must not have fired"
    );
    assert!(
        cadre_archive::writer_lease_for("m-stale").is_some(),
        "a stale notice must not take this daemon's lease"
    );
    // ...and the identity is not marked fenced, so a reconnect is still allowed. (`start` here dials
    // a relay that is gone, so it fails on the *connect*, not on the fence guard — which is exactly
    // the distinction being asserted.)
    assert!(
        !matches!(
            h.forwarder.start().await,
            Err(cadre_forwarder::ForwarderError::Fenced)
        ),
        "a stale notice must not mark this identity fenced"
    );
    cadre_archive::revoke_writer_lease("m-stale");
}

/// A fence naming a different machine is ignored, whatever its epoch.
#[tokio::test]
async fn a_fence_for_another_machine_is_ignored() {
    let h = harness("m-keep", vec![], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay.push(
        "fenced",
        serde_json::json!({
            "type":"machine.fenced","machineId":"m-somebody-else","reason":"identity-fenced",
            "fenceEpoch": 9999
        }),
    );
    h.relay
        .wait_hung_up("the connection to end after the foreign notice")
        .await;

    assert!(
        cadre_archive::writer_lease_for("m-keep").is_some(),
        "another machine's fence must not take this one's lease"
    );
    cadre_archive::revoke_writer_lease("m-keep");
}

// ---------------------------------------------------------------------------------------------
// Bulk payloads: §7.11 and §7.13
// ---------------------------------------------------------------------------------------------

/// An inbound binary frame reaches `handle_binary` byte for byte, attributed to its sender, and is
/// not mistaken for a text command.
#[tokio::test]
async fn a_binary_frame_reaches_the_bulk_path() {
    let h = harness("m-binary", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let payload: Vec<u8> = (0..300u32)
        .map(|i| u8::try_from((i * 13) % 256).unwrap_or(0))
        .collect();

    let envelope = cadre_transport::to_binary_envelope(
        BinaryFrameHeader {
            cols: None,
            content_type: None,
            error: None,
            r#final: Some(true),
            machine_id: None,
            request_id: "r-1".to_owned(),
            rows: None,
            seq: None,
            session_id: None,
            truncated: None,
            r#type: "fs.writeFile.chunk".to_owned(),
        },
        &payload,
    );
    deliver(
        &h,
        "m-binary",
        &key,
        serde_json::to_value(&envelope).expect("serialize"),
        Some("u-owner"),
    );

    wait_until("the bulk payload", || {
        !h.host.log.lock().expect("log").binaries.is_empty()
    })
    .await;
    let log = h.host.log.lock().expect("log");
    assert_eq!(log.binaries[0].0.payload.as_ref(), payload.as_slice());
    assert_eq!(log.binaries[0].1, "relay:m-binary:u-owner");
    assert!(
        log.commands.is_empty(),
        "a binary frame is not a text command"
    );
}

/// One sender's half-assembled chunk group cannot be completed by another sender's chunks.
///
/// §7.11: a group id is only unique **within the peer that minted it**, so a single reassembler
/// shared across the uplink is a splice primitive — two clients can each supply half of a frame the
/// daemon then treats as one caller's request, and the resulting `fs.writeFile` is attributed to
/// whichever of them sent the last chunk. One reassembler per relay-stamped sender is what makes
/// that impossible rather than merely unlikely.
#[tokio::test]
async fn a_chunk_group_cannot_be_spliced_across_two_senders() {
    let h = harness("m-splice", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let header = BinaryFrameHeader {
        cols: None,
        content_type: None,
        error: None,
        r#final: Some(true),
        machine_id: None,
        request_id: "r-splice".to_owned(),
        rows: None,
        seq: None,
        session_id: None,
        truncated: None,
        r#type: "fs.writeFile.chunk".to_owned(),
    };
    let payload: Vec<u8> = (0..4096u32)
        .map(|i| u8::try_from(i % 256).unwrap_or(0))
        .collect();
    // A **fixed** group id, which is exactly what two independent senders can legitimately collide
    // on: each mints from its own counter and neither can see the other's.
    let split = |group: &str| {
        cadre_webrtc::chunking::chunk_binary_frame(
            &header,
            &payload,
            &cadre_webrtc::chunking::ChunkOptions {
                chunk_bytes: Some(2048),
                group_id: Some(group.to_owned()),
                message_limit: None,
            },
        )
        .expect("the fixture splits")
    };
    let colliding = split("g-collision");
    assert!(colliding.len() >= 2, "the fixture must actually split");

    // The opening chunk from one sender, the rest from another. A shared reassembler completes this
    // into a frame neither of them sent.
    deliver(
        &h,
        "m-splice",
        &key,
        serde_json::to_value(&colliding[0]).expect("json"),
        Some("u-a"),
    );
    for chunk in &colliding[1..] {
        deliver(
            &h,
            "m-splice",
            &key,
            serde_json::to_value(chunk).expect("json"),
            Some("u-b"),
        );
    }
    // ...then one honest transfer, under its own group id. Its arrival is the synchronisation point:
    // it can only be observed after every delivery above was processed, so "exactly one" below is a
    // real count rather than a race.
    for chunk in &split("g-honest") {
        deliver(
            &h,
            "m-splice",
            &key,
            serde_json::to_value(chunk).expect("json"),
            Some("u-a"),
        );
    }

    wait_until("the honest transfer", || {
        !h.host.log.lock().expect("log").binaries.is_empty()
    })
    .await;
    let log = h.host.log.lock().expect("log");
    assert_eq!(
        log.binaries.len(),
        1,
        "the spliced pair must not have completed a frame"
    );
    assert_eq!(log.binaries[0].1, "relay:m-splice:u-a");
    assert_eq!(log.binaries[0].0.payload.as_ref(), payload.as_slice());
}

/// A reply too large for one message is split into `transport.chunk` carriers, each within the
/// budget, and reassembles byte-identically — with `targetUserId` preserved chunk by chunk.
///
/// §7.13. This is the direction with **no data channel at all**, which is the reliability floor:
/// an unsplit 1 MiB `fs.readFile` frame there does not merely fail, it makes the relay close the
/// daemon's one socket and end every session on it.
#[tokio::test]
async fn an_oversized_reply_is_split_rather_than_closing_the_uplink() {
    let h = harness("m-big", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let big: Vec<u8> = (0..1024u32 * 1024)
        .map(|i| u8::try_from((i.wrapping_mul(13).wrapping_add(i >> 9)) % 256).unwrap_or(0))
        .collect();
    let header = BinaryFrameHeader {
        cols: None,
        content_type: None,
        error: None,
        r#final: Some(true),
        machine_id: None,
        request_id: "r-big".to_owned(),
        rows: None,
        seq: Some(2),
        session_id: None,
        truncated: None,
        r#type: "fs.readFile.chunk".to_owned(),
    };
    // How many carriers the splitter will produce, computed rather than guessed — waiting for
    // "more than one" would return before the `final` chunk and reassemble nothing, which is a
    // flake that reads exactly like a broken splitter.
    let expected = cadre_webrtc::chunking::chunk_binary_frame(
        &header,
        &big,
        &cadre_webrtc::chunking::ChunkOptions::default(),
    )
    .expect("a 1 MiB frame splits")
    .len();
    assert!(expected > 1, "the fixture must actually be oversized");

    *h.host.echo_binary.lock().expect("echo") = Some((header.clone(), big.clone()));
    deliver(&h, "m-big", &key, session_list(), Some("u-owner"));

    let recorded = h
        .relay
        .wait_for("every chunk of the split reply", |r| {
            r.frames().len() >= expected
        })
        .await;
    let frames = recorded.frames();
    let mut reassembler = BinaryChunkReassembler::new(&ChunkReassemblerLimits::default());
    let mut restored = Vec::new();
    for frame in &frames {
        let wire = serde_json::to_string(frame).expect("serialize");
        assert!(
            !exceeds_message_limit(&wire, MAX_DATACHANNEL_MESSAGE_BYTES),
            "every chunk must fit one message"
        );
        assert_eq!(
            frame.target_user_id.as_deref(),
            Some("u-owner"),
            "targeted chunk by chunk"
        );
        let body = open_frame(frame, &key);
        assert_eq!(body["header"]["type"], TRANSPORT_CHUNK);
        let envelope: cadre_protocol::generated::BinaryEnvelope =
            serde_json::from_value(body).expect("a binary envelope");
        let chunk = cadre_transport::from_binary_envelope(envelope).expect("a decodable chunk");
        if let Some(whole) = reassembler.accept(chunk) {
            restored.push(whole);
        }
    }
    assert_eq!(
        restored.len(),
        1,
        "the group reassembles into exactly one frame"
    );
    assert_eq!(restored[0].header.request_id, "r-big");
    assert_eq!(restored[0].payload.as_ref(), big.as_slice());
}

/// A reply over the relay's frame budget with no split available is **dropped and logged**, not
/// sent.
///
/// A `transport.chunk` is never nested, so this one has nowhere to go. Sending it would have the
/// relay close the uplink, which costs every session on this daemon in order to fail one request.
#[tokio::test]
async fn an_unsplittable_oversized_reply_is_dropped_and_logged() {
    let h = harness("m-drop", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    let huge: Vec<u8> = (0..900u32 * 1024)
        .map(|i| u8::try_from(i % 256).unwrap_or(0))
        .collect();
    *h.host.echo_binary.lock().expect("echo") = Some((
        BinaryFrameHeader {
            cols: None,
            content_type: None,
            error: None,
            r#final: Some(true),
            machine_id: None,
            request_id: "chk-huge".to_owned(),
            rows: None,
            seq: Some(0),
            session_id: None,
            truncated: None,
            r#type: TRANSPORT_CHUNK.to_owned(),
        },
        huge,
    ));
    *h.host.echo.lock().expect("echo") = Some(list_result());
    deliver(&h, "m-drop", &key, session_list(), Some("u-owner"));

    // The text reply is emitted after the binary one, so its arrival is proof the binary one was
    // considered and refused rather than merely still in flight.
    let recorded = h
        .relay
        .wait_for("the text reply", |r| !r.frames().is_empty())
        .await;
    assert_eq!(recorded.frames().len(), 1, "only the small reply went out");
    assert_eq!(
        open_frame(&recorded.frames()[0], &key)["type"],
        "session.list.result"
    );
    assert!(
        h.logs
            .lock()
            .expect("logs")
            .iter()
            .any(|line| line.contains("relay frame budget")),
        "the refusal must be logged: {:?}",
        h.logs.lock().expect("logs")
    );
}

/// A reply with no session id is **machine**-scoped, which is what makes it deliverable at all.
///
/// Scoping on the presence of a session id rather than on a hard-coded type list is the fix for a
/// real defect: `fs.*`, `project.*` and `worktree.*` replies used to fall into the session branch
/// with `sessionId: undefined`, seal themselves under a key stored at `undefined`, and produce a
/// frame the relay's own schema rejects. They never reached a client.
#[tokio::test]
async fn a_session_less_reply_is_machine_scoped() {
    let h = harness("m-scope", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    *h.host.echo.lock().expect("echo") = Some(DaemonEvent::FsRootsResult(
        cadre_protocol::generated::FsRootsResult {
            error: None,
            error_detail: None,
            scoped: None,
            home: "/home/u".to_owned(),
            machine_id: "m-scope".to_owned(),
            request_id: "r-9".to_owned(),
            roots: Vec::new(),
            separator: "/".to_owned(),
            r#type: cadre_protocol::generated::FsRootsResult::TYPE.to_owned(),
        },
    ));

    deliver(&h, "m-scope", &key, session_list(), Some("u-owner"));

    let recorded = h
        .relay
        .wait_for("the fs reply", |r| !r.frames().is_empty())
        .await;
    let reply = &recorded.frames()[0];
    assert_eq!(reply.scope, FrameScope::Machine);
    assert_eq!(reply.session_id, None);
    assert_eq!(open_frame(reply, &key)["type"], "fs.roots.result");
}

/// A host can keep the caller it was handed and answer — on **both** directions — after `handle`
/// has returned.
///
/// This is the `fs.*` blocker, as a test. `ForwarderHost::handle` lends a `&Caller` for the length
/// of one dispatch, and that is enough for every command whose answer is produced inside it. It is
/// not enough for `fs.writeFile`, whose bytes arrive as *later* binary frames and whose reply
/// context therefore has to outlive the borrow, nor for `FsManager` at all, which takes an owned
/// `Arc<dyn ReplyContext>` rather than a borrow.
///
/// Before `Caller` was `Clone` this test did not fail — it did not **compile**, which is the
/// strongest red available for a missing capability: `caller.clone()` reported
/// `the trait `Clone` is not implemented for `Caller``, and there was no other route to the binary
/// replier because that field is private. The two assertions below are what a compile-only fence
/// would still miss: that the retained copy answers the *same* caller (`targetUserId`), and that
/// its bulk half is wired to the same uplink rather than defaulted to a no-op.
#[tokio::test]
async fn a_host_can_own_its_caller_and_answer_after_handle_returned() {
    let h = harness("m-own", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(&h, "m-own", &key, session_list(), Some("u-owner"));
    wait_for_commands(&h.host, 1).await;

    // `handle` has returned; everything below happens on the *test's* stack, holding nothing the
    // forwarder lent it.
    let caller = h
        .host
        .retained()
        .into_iter()
        .next()
        .expect("a caller was retained");
    assert_eq!(caller.connection_id(), "relay:m-own:u-owner");
    caller.reply(list_result());
    caller.reply_binary(
        &BinaryFrameHeader {
            cols: None,
            content_type: Some("application/octet-stream".to_owned()),
            error: None,
            r#final: Some(true),
            machine_id: Some("m-own".to_owned()),
            request_id: "r-late".to_owned(),
            rows: None,
            seq: Some(0),
            session_id: None,
            truncated: None,
            r#type: "fs.readFile.chunk".to_owned(),
        },
        b"late bytes",
    );

    let recorded = h
        .relay
        .wait_for("both deferred replies", |r| r.frames().len() >= 2)
        .await;
    let frames = recorded.frames();
    assert_eq!(open_frame(&frames[0], &key)["type"], "session.list.result");
    assert_eq!(
        frames[0].target_user_id.as_deref(),
        Some("u-owner"),
        "the retained copy must answer the caller it was cloned from, not everybody"
    );
    let bulk = open_frame(&frames[1], &key);
    assert_eq!(bulk["type"], "binary.frame");
    assert_eq!(bulk["header"]["requestId"], "r-late");
    assert_eq!(
        bulk["payloadB64"],
        cadre_transport::base64_encode(b"late bytes"),
        "the retained copy's bulk half must reach the uplink, not a defaulted no-op"
    );
    assert_eq!(frames[1].target_user_id.as_deref(), Some("u-owner"));
}

// ---------------------------------------------------------------------------------------------
// #177: the uplink subscribes itself to the daemon
// ---------------------------------------------------------------------------------------------

/// `start()` takes the daemon's broadcast, and a broadcast event leaves the machine sealed.
///
/// **This is issue #177.** `on_daemon_event` was a public method left for a composition root to
/// drive, `cadred` never drove it, and the whole broadcast half of the uplink was dead in the
/// shipped daemon: no `status: spawned`, no `agent_text`, no `session.lifecycle` upsert. Only the
/// *reply* half — an `attach` replay, a `session.list.result` — travels the caller's own channel, so
/// the daemon looked alive from every angle a black-box probe could see, and `cadre spawn --machine`
/// exited 0 with nothing to show.
///
/// The assertion is deliberately in two halves. `broadcast()` returning `1` pins the wiring itself,
/// which is the thing that was missing; the sealed frame pins that the wiring reaches the wire, so
/// a `subscribe_events` that registered a handler doing nothing would not pass either.
#[tokio::test]
async fn the_uplink_subscribes_itself_to_the_daemons_broadcast() {
    let h = harness("m-broadcast", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let before = recorded.frames().len();

    let heard = h.host.broadcast(&DaemonEvent::SessionEvent(
        cadre_protocol::generated::SessionEvent {
            vendor_timestamp: None,
            event: cadre_protocol::generated::SessionEventEvent {
                data: Some(serde_json::json!({ "phase": "spawned" })),
                kind: cadre_protocol::generated::EventKind::Status,
            },
            request_id: None,
            seq: 1,
            session_id: "s-1".to_owned(),
            ts: "T".to_owned(),
            r#type: cadre_protocol::generated::SessionEvent::TYPE.to_owned(),
        },
    ));
    assert_eq!(
        heard, 1,
        "start() must have subscribed the uplink to the daemon's broadcast"
    );

    let recorded = h
        .relay
        .wait_for("the broadcast event on the wire", |r| {
            r.frames().len() > before
        })
        .await;
    let frame = &recorded.frames()[before];
    assert_eq!(frame.scope, FrameScope::Session);
    assert_eq!(frame.session_id.as_deref(), Some("s-1"));
    // Straight from the store the uplink and the archiver share, which is the key the grant for
    // `s-1` carries — see `tests/manager.rs` for the test that ties the two together.
    let session_key = h
        .keys
        .get("s-1")
        .expect("the uplink minted a key for the session it owns");
    let opened = open_frame(frame, &session_key);
    assert_eq!(opened["type"], "session.event");
    assert_eq!(opened["event"]["data"]["phase"], "spawned");
    assert_eq!(
        frame.target_user_id, None,
        "a broadcast goes to the session's room, not to one caller"
    );

    // ...and `stop()` hands it back, so a torn-down uplink is not still holding the daemon's
    // handler list open.
    h.forwarder.stop().await;
    assert_eq!(
        h.host.broadcast(&list_result()),
        0,
        "stop() must drop the subscription it took in start()"
    );
}

// ---------------------------------------------------------------------------------------------
// #183: the inbound path says what it discarded
// ---------------------------------------------------------------------------------------------

/// A session-scoped frame for a session this daemon holds no key for is **named**, not swallowed.
///
/// The whole of issue #183 is that this drop is indistinguishable from an agent that is thinking:
/// a user's `session.input` evaporates with empty stderr on the client and nothing in the daemon
/// log. The line has to carry the session id and the sender, because on one uplink those are the
/// only two things that separate "this user cannot reach the machine" from "the machine is down".
#[tokio::test]
async fn an_inbound_frame_for_an_unknown_session_is_reported() {
    let h = harness("m-drop-nokey", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let stranger = cadre_crypto::generate_symmetric_key();

    deliver_sealed(
        &h,
        "m-drop-nokey",
        "session",
        Some("s-gone"),
        &stranger,
        &serde_json::json!({ "type": "session.input", "sessionId": "s-gone", "text": "hi" })
            .to_string(),
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the no-session-key drop", |line| {
        line.contains("no-session-key")
    })
    .await;
    assert!(
        line.contains("s-gone"),
        "the line must name the session: {line}"
    );
    assert!(
        line.contains("u-a"),
        "the line must name the sender: {line}"
    );
    assert!(
        line.contains("session-scope"),
        "the line must name the scope: {line}"
    );
}

/// **The machine key opens a `session.attach` for a session this daemon has no key for.**
///
/// The far side of the deadlock recorded in `live_relay.rs`: a client that holds no session key
/// discards its own attach, and the attach is the request that would *cause* the grant, so waiting
/// cannot produce one. `relay_transport.rs` therefore falls back to the machine key for that one
/// command, and this is the daemon agreeing to open it.
///
/// The frame is still **session**-scoped and still carries its `sessionId` - only the sealing key
/// differs - so the relay routes and authorizes it exactly as before.
#[tokio::test]
async fn a_session_attach_sealed_under_the_machine_key_is_served() {
    let h = harness("m-attach-fallback", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    // `s-gone` is a session this daemon holds no key for, which is the case that deadlocked.
    deliver_sealed(
        &h,
        "m-attach-fallback",
        "session",
        Some("s-gone"),
        &key,
        &serde_json::json!({ "type": "session.attach", "sessionId": "s-gone", "fromSeq": 0 })
            .to_string(),
        Some("u-a"),
    );

    wait_until("the attach to reach the host", || {
        h.host
            .commands()
            .iter()
            .any(|command| matches!(command, ClientCommand::SessionAttach(_)))
    })
    .await;
}

/// **And nothing else.** The fallback must not become a way to drive a session with the machine key.
///
/// This is the check that keeps the widening to the one command that cannot be sealed any other
/// way. It cannot be enforced when the key is chosen, because the command is inside the ciphertext -
/// so the daemon opens the frame and only then refuses it.
#[tokio::test]
async fn a_session_command_that_is_not_attach_is_refused_under_the_machine_key() {
    let h = harness("m-attach-only", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver_sealed(
        &h,
        "m-attach-only",
        "session",
        Some("s-1"),
        &key,
        // Fully formed, or it is refused as `not-a-command` before ever reaching the guard - which
        // is a different drop and would leave this test asserting nothing about the fallback.
        &serde_json::json!({
            "type": "session.input",
            "sessionId": "s-1",
            "text": "hi",
            "userId": "u-a",
            "clientMsgId": "u-a-0"
        })
        .to_string(),
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the machine-key refusal", |line| {
        line.contains("machine-key-not-attach")
    })
    .await;
    assert!(
        line.contains("s-1"),
        "the line must name the session: {line}"
    );
    assert!(
        line.contains("u-a"),
        "the line must name the sender: {line}"
    );
}

/// A frame the daemon's own key will not open is named too — the shape a key rotation the sender
/// has not caught up with produces, and the one an attach race would produce.
#[tokio::test]
async fn an_inbound_frame_the_key_does_not_open_is_reported() {
    let h = harness("m-drop-unopenable", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    h.keys
        .get("s-1")
        .expect("the uplink minted a key for the session it owns");
    let wrong = cadre_crypto::generate_symmetric_key();

    deliver_sealed(
        &h,
        "m-drop-unopenable",
        "session",
        Some("s-1"),
        &wrong,
        &serde_json::json!({ "type": "session.input", "sessionId": "s-1", "text": "hi" })
            .to_string(),
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the unopenable drop", |line| {
        line.contains("unopenable")
    })
    .await;
    assert!(
        line.contains("s-1"),
        "the line must name the session: {line}"
    );
    assert!(
        line.contains("u-a"),
        "the line must name the sender: {line}"
    );
}

/// A payload that opens and is not a command names the **type** it carried, and nothing else from
/// inside it: that plaintext is a client's own traffic and the daemon log is not the place for it.
#[tokio::test]
async fn an_inbound_payload_that_is_not_a_command_is_reported() {
    let h = harness("m-drop-noncommand", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-drop-noncommand",
        &key,
        serde_json::json!({ "type": "session.from-the-future", "secret": "do-not-log-me" }),
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the not-a-command drop", |line| {
        line.contains("not-a-command")
    })
    .await;
    assert!(
        line.contains("session.from-the-future"),
        "the line must name the type: {line}"
    );
    assert!(
        !line.contains("do-not-log-me"),
        "the line must not paste the client's payload into the log: {line}"
    );
}

/// Plaintext that opens and is not JSON at all is reported, and is reported as such.
#[tokio::test]
async fn inbound_plaintext_that_is_not_json_is_reported() {
    let h = harness("m-drop-nonjson", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver_sealed(
        &h,
        "m-drop-nonjson",
        "machine",
        None,
        &key,
        "not json at all",
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the non-JSON drop", |line| {
        line.contains("not-a-command")
    })
    .await;
    assert!(
        line.contains("not JSON"),
        "the line must say where it failed: {line}"
    );
}

/// A session-scoped frame with no `sessionId` has no key to look up, and says so.
#[tokio::test]
async fn an_inbound_session_frame_without_a_session_id_is_reported() {
    let h = harness("m-drop-nosid", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let stranger = cadre_crypto::generate_symmetric_key();

    deliver_sealed(
        &h,
        "m-drop-nosid",
        "session",
        None,
        &stranger,
        &serde_json::json!({ "type": "daemon.info" }).to_string(),
        Some("u-a"),
    );

    wait_for_log(&h, "the missing-session-id drop", |line| {
        line.contains("missing-session-id")
    })
    .await;
}

/// A command from a sender this daemon refused at `client.hello` is **named**, and issue #187 is
/// why.
///
/// The sixth drop on this path, and the only one that *latches*: `refused` is set by an
/// incompatible hello and cleared by nothing but a compatible one, so every command that sender
/// sends disappears for the life of the daemon -- across reconnects, across fresh attaches, with
/// the session still reporting `running`. The mismatch event went out once, at hello, and #186
/// left this return bare, so the log had nothing to say about the twenty-fifth dropped
/// `session.input`.
#[tokio::test]
async fn a_command_from_a_refused_sender_is_reported() {
    let h = harness("m-drop-refused", vec![summary("s-1")], |options| {
        options.protocol_version = Some("0.1.0".to_owned());
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-drop-refused",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A","protocolVersion":"0.2.0"}),
        Some("u-a"),
    );
    deliver(&h, "m-drop-refused", &key, session_list(), Some("u-a"));

    let line = wait_for_log(&h, "the refused-sender drop", |line| {
        line.contains("refused-sender")
    })
    .await;
    assert!(
        line.contains("u-a"),
        "the line must name the sender: {line}"
    );
    assert!(
        h.host.commands().is_empty(),
        "the command must still be refused"
    );
}

/// Two refused senders are two lines, and a sender let back in and refused again is named twice.
///
/// The mark for this drop is keyed on the *sender*, not on the scope, because the line names one:
/// a scope-wide mark would let the first refused user's report stand for a second who is silently
/// losing every command. And it is cleared by the compatible hello that lifts the refusal, so a
/// report is suppressed only while the condition that caused it still holds — the invariant the
/// no-key mark already keeps. (Both raised by an independent review.)
#[tokio::test]
async fn each_refused_sender_is_named_and_a_re_refusal_is_named_again() {
    let h = harness("m-drop-refused-2", vec![summary("s-1")], |options| {
        options.protocol_version = Some("0.1.0".to_owned());
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let refuse = |user: &str| serde_json::json!({"type":"client.hello","userId":user,"name":user,"protocolVersion":"0.2.0"});
    let drops_for = |user: &str| {
        h.logs
            .lock()
            .expect("log mutex")
            .iter()
            .filter(|line| line.contains("refused-sender") && line.contains(user))
            .count()
    };

    deliver(&h, "m-drop-refused-2", &key, refuse("u-a"), Some("u-a"));
    deliver(&h, "m-drop-refused-2", &key, session_list(), Some("u-a"));
    wait_for_log(&h, "u-a's drop", |line| {
        line.contains("refused-sender") && line.contains("u-a")
    })
    .await;

    deliver(&h, "m-drop-refused-2", &key, refuse("u-b"), Some("u-b"));
    deliver(&h, "m-drop-refused-2", &key, session_list(), Some("u-b"));
    wait_for_log(&h, "u-b's drop", |line| {
        line.contains("refused-sender") && line.contains("u-b")
    })
    .await;
    assert_eq!(
        drops_for("u-a"),
        1,
        "u-b's drop must be its own line, not u-a's repeated"
    );

    // Let u-a back in, then refuse them again: the second refusal is news, not a repeat.
    deliver(
        &h,
        "m-drop-refused-2",
        &key,
        serde_json::json!({"type":"client.hello","userId":"u-a","name":"A","protocolVersion":"0.1.0"}),
        Some("u-a"),
    );
    deliver(&h, "m-drop-refused-2", &key, refuse("u-a"), Some("u-a"));
    deliver(&h, "m-drop-refused-2", &key, session_list(), Some("u-a"));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while drops_for("u-a") < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "a re-refused sender must be reported again rather than suppressed by the first mark"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// A frame addressed to **another machine** is reported too.
///
/// The one drop on this path that a first draft of the fix left silent, on the grounds that it
/// cannot happen over the relay. It can happen over a WebRTC channel — a peer addressing somebody
/// else's machine through this one — and "cannot happen" is precisely the class of event a log line
/// is for. (Raised by an independent review.)
#[tokio::test]
async fn an_inbound_frame_for_another_machine_is_reported() {
    let h = harness("m-mine", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    // Addressed to a machine that is not this one, and sealed under a key that *would* have opened
    // it — so the report cannot be the key check firing early.
    deliver(
        &h,
        "m-somebody-elses",
        &key,
        serde_json::json!({ "type": "session.list" }),
        Some("u-a"),
    );

    let line = wait_for_log(&h, "the wrong-machine drop", |line| {
        line.contains("wrong-machine")
    })
    .await;
    assert!(
        line.contains("m-somebody-elses"),
        "the line must name the machine: {line}"
    );
}

/// **The mark set is capped**, so a peer cannot grow the daemon's memory by naming session ids that
/// do not exist — a rate limiter keyed on attacker-chosen strings is remote-controlled allocation
/// introduced by a logging change. Full, it empties: the alternative, freezing, silences the next
/// genuine drop forever. (Raised by an independent review.)
/// The **observable** consequence of the cap, chosen so the test cannot pass without it: a mark set
/// that emptied reports a session it has already reported once more, and one that grew for ever
/// stays silent about it.
#[tokio::test]
async fn the_inbound_drop_marks_do_not_grow_without_bound() {
    let h = harness("m-drop-cap", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let stranger = cadre_crypto::generate_symmetric_key();
    let input = |session_id: &str| {
        serde_json::json!({ "type": "session.input", "sessionId": session_id, "text": "x" })
            .to_string()
    };
    let send = |session_id: &str| {
        deliver_sealed(
            &h,
            "m-drop-cap",
            "session",
            Some(session_id),
            &stranger,
            &input(session_id),
            Some("u-a"),
        );
    };

    send("s-first");
    wait_for_log(&h, "the first invented session's drop", |line| {
        line.contains("s-first")
    })
    .await;

    // More invented sessions than the cap, each one a fresh mark — memory a peer chose.
    for index in 0..600 {
        send(&format!("s-invented-{index}"));
    }
    wait_for_log(&h, "the last invented session's drop", |line| {
        line.contains("s-invented-599")
    })
    .await;

    send("s-first");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let repeated = h
            .logs
            .lock()
            .expect("log mutex")
            .iter()
            .filter(|line| line.contains("s-first"))
            .count();
        if repeated >= 2 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the mark set never emptied: 600 sessions' marks were all still held, so a peer \
             choosing session ids chooses this daemon's memory"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// **The rate limit, which is the other half of the fix.** A client sealing under a key this daemon
/// does not hold sends every frame into the same drop; a line per frame would be a log that grows
/// with the session's traffic — the defect the diagnostic would introduce.
///
/// The two reasons are asserted apart in the same run because they are different faults with
/// different answers: a mark shared between them would let a missing key silence an unopenable one.
#[tokio::test]
async fn repeated_inbound_drops_are_reported_once_per_scope_and_reason() {
    let h = harness("m-drop-once", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let stranger = cadre_crypto::generate_symmetric_key();
    let input = serde_json::json!({ "type": "session.input", "sessionId": "s-gone", "text": "hi" })
        .to_string();

    for _ in 0..5 {
        deliver_sealed(
            &h,
            "m-drop-once",
            "session",
            Some("s-gone"),
            &stranger,
            &input,
            Some("u-a"),
        );
    }
    // A frame for a session the daemon *does* hold a key for, sealed wrong: a second reason on a
    // second scope, and it must not be suppressed by the five above.
    deliver_sealed(
        &h,
        "m-drop-once",
        "session",
        Some("s-1"),
        &stranger,
        &serde_json::json!({ "type": "session.input", "sessionId": "s-1", "text": "hi" })
            .to_string(),
        Some("u-a"),
    );

    wait_for_log(&h, "the unopenable drop that follows the five", |line| {
        line.contains("unopenable")
    })
    .await;
    let lines = h.logs.lock().expect("log mutex").clone();
    let missing: Vec<&String> = lines
        .iter()
        .filter(|line| line.contains("no-session-key"))
        .collect();
    assert_eq!(
        missing.len(),
        1,
        "five frames into the same drop must log once, not five times: {missing:?}"
    );
}

// ---------------------------------------------------------------------------------------------
// #181: the answer to a spawn goes back to the client that asked
// ---------------------------------------------------------------------------------------------

fn spawn_command(request_id: Option<&str>) -> serde_json::Value {
    let mut command = serde_json::json!({
        "type": "session.spawn", "machineId": "cli", "vendor": "claude", "cwd": "C:/work",
        "args": {},
    });
    if let Some(request_id) = request_id {
        command["requestId"] = serde_json::json!(request_id);
    }
    command
}

fn created(session_id: &str, request_id: Option<&str>) -> DaemonEvent {
    DaemonEvent::SessionLifecycle(cadre_protocol::generated::SessionLifecycle {
        change: cadre_protocol::generated::SessionLifecycleChange::Created,
        request_id: request_id.map(str::to_owned),
        session_id: session_id.to_owned(),
        summary: summary(session_id),
        r#type: cadre_protocol::generated::SessionLifecycle::TYPE.to_owned(),
    })
}

/// `State::emit_error`'s shape: a refusal for a session that was never started, correlated only by
/// the spawn's `requestId`.
fn refusal(request_id: Option<&str>, message: &str) -> DaemonEvent {
    DaemonEvent::SessionEvent(cadre_protocol::generated::SessionEvent {
        vendor_timestamp: None,
        event: cadre_protocol::generated::SessionEventEvent {
            data: Some(serde_json::json!({ "message": message })),
            kind: cadre_protocol::generated::EventKind::Error,
        },
        request_id: request_id.map(str::to_owned),
        seq: -1,
        session_id: "s-never-started".to_owned(),
        ts: "T".to_owned(),
        r#type: cadre_protocol::generated::SessionEvent::TYPE.to_owned(),
    })
}

/// **Issue #181.** The client that sends `session.spawn` is not in the new session's room and
/// cannot join a room whose id it does not have; the lifecycle broadcast therefore never reaches
/// it, and every session-scoped command it sends afterwards is discarded by the relay in silence.
/// The uplink closes the loop by posting that one lifecycle back to the sender it was stamped with.
///
/// Three properties, and all three are load-bearing:
///
/// - it is **targeted** — a second copy broadcast to the room would reach everybody but the one
///   client that cannot hear the room;
/// - it is **machine-scoped** — the session key grant is published a moment earlier on the same
///   uplink and the client drops any frame whose key has not landed, which would lose exactly this
///   event; the machine key it has provably held since before it sent the spawn;
/// - the ordinary room broadcast still happens, so nothing that *was* working stops.
#[tokio::test]
async fn a_spawns_lifecycle_is_posted_back_to_the_client_that_asked_for_it() {
    let h = harness("m-spawn", vec![summary("s-new")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-spawn",
        &key,
        spawn_command(Some("spawn-abc")),
        Some("u-owner"),
    );
    wait_for_commands(&h.host, 1).await;

    h.host.broadcast(&created("s-new", Some("spawn-abc")));

    let recorded = h
        .relay
        .wait_for("both copies of the lifecycle", |r| {
            r.frames().len() >= before + 2
        })
        .await;
    let frames = recorded.frames();
    let mirrored = frames
        .iter()
        .find(|frame| frame.target_user_id.as_deref() == Some("u-owner"))
        .expect("the lifecycle must be posted back to the spawner");
    assert_eq!(
        mirrored.scope,
        FrameScope::Machine,
        "under the machine key, which the spawner already holds"
    );
    assert_eq!(mirrored.session_id, None);
    let event = open_frame(mirrored, &key);
    assert_eq!(event["type"], "session.lifecycle");
    assert_eq!(event["sessionId"], "s-new");
    assert_eq!(event["requestId"], "spawn-abc");

    // ...and the room still gets its broadcast, so every already-attached viewer is unaffected.
    assert!(
        frames
            .iter()
            .any(|frame| frame.target_user_id.is_none()
                && frame.session_id.as_deref() == Some("s-new")),
        "the ordinary session broadcast must survive"
    );
}

/// **The failure path.** A spawn the daemon refuses emits an error naming a session it never
/// started — so `owns_session` says no and, before this change, the refusal died inside the uplink
/// with nothing on the wire. The client then had no answer at all and could only wait out its own
/// deadline.
#[tokio::test]
async fn a_refused_spawn_reaches_the_client_that_asked_even_though_no_session_exists() {
    let h = harness("m-refuse", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-refuse",
        &key,
        spawn_command(Some("spawn-bad")),
        Some("u-owner"),
    );
    wait_for_commands(&h.host, 1).await;

    h.host.broadcast(&refusal(
        Some("spawn-bad"),
        "no adapter for vendor claude (id fake)",
    ));

    let recorded = h
        .relay
        .wait_for("the refusal", |r| r.frames().len() > before)
        .await;
    let frame = recorded.frames().into_iter().last().expect("a frame");
    assert_eq!(frame.target_user_id.as_deref(), Some("u-owner"));
    assert_eq!(frame.scope, FrameScope::Machine);
    let event = open_frame(&frame, &key);
    assert_eq!(event["type"], "session.event");
    assert_eq!(event["requestId"], "spawn-bad");
    assert_eq!(
        event["event"]["data"]["message"],
        "no adapter for vendor claude (id fake)"
    );
}

/// A **branch** (#1027) is answered as a spawn is, so a refused one reaches its requester too — found
/// by an independent review: `remember_spawn` used to read only `session.spawn`, and a branch's
/// answer died at the ownership gate exactly as an unremembered spawn's did.
#[tokio::test]
async fn a_refused_branch_reaches_the_client_that_asked() {
    let h = harness("m-branch", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-branch",
        &key,
        serde_json::json!({
            "type": "session.branch", "machineId": "cli", "requestId": "branch-1",
            "sourceSessionId": "s-src", "vendor": "codex",
        }),
        Some("u-owner"),
    );
    wait_for_commands(&h.host, 1).await;
    h.host.broadcast(&refusal(
        Some("branch-1"),
        "there is no such session on this machine",
    ));

    let recorded = h
        .relay
        .wait_for("the refusal", |r| r.frames().len() > before)
        .await;
    let frame = recorded.frames().into_iter().last().expect("a frame");
    assert_eq!(frame.target_user_id.as_deref(), Some("u-owner"));
    let event = open_frame(&frame, &key);
    assert_eq!(event["requestId"], "branch-1");
}

/// **Concurrent spawns.** Two clients, two requests, two lifecycles: each answer goes to the client
/// whose request it names, and neither learns the other's session id.
#[tokio::test]
async fn two_concurrent_spawns_are_answered_to_the_client_that_asked() {
    let h = harness("m-two", vec![summary("s-a"), summary("s-b")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-two",
        &key,
        spawn_command(Some("spawn-a")),
        Some("u-owner"),
    );
    deliver(
        &h,
        "m-two",
        &key,
        spawn_command(Some("spawn-b")),
        Some("u-second"),
    );
    wait_for_commands(&h.host, 2).await;

    // Answered out of order on purpose: the correlation must be the id, not the arrival order.
    h.host.broadcast(&created("s-b", Some("spawn-b")));
    h.host.broadcast(&created("s-a", Some("spawn-a")));

    let recorded = h
        .relay
        .wait_for("both answers", |r| {
            r.frames()
                .iter()
                .filter(|f| f.target_user_id.is_some())
                .count()
                >= 2
        })
        .await;
    let answers: Vec<(String, String)> = recorded
        .frames()
        .iter()
        .skip(before.min(recorded.frames().len()))
        .filter_map(|frame| {
            let target = frame.target_user_id.clone()?;
            let event = open_frame(frame, &key);
            Some((target, event["sessionId"].as_str()?.to_owned()))
        })
        .collect();
    assert!(
        answers.contains(&("u-second".to_owned(), "s-b".to_owned())),
        "u-second asked for spawn-b and must be told about s-b: {answers:?}"
    );
    assert!(
        answers.contains(&("u-owner".to_owned(), "s-a".to_owned())),
        "u-owner asked for spawn-a and must be told about s-a: {answers:?}"
    );
    assert!(
        !answers.contains(&("u-owner".to_owned(), "s-b".to_owned())),
        "and must not be told about somebody else's: {answers:?}"
    );
}

/// A `requestId` two different senders both claim is answered to **neither**. It is not reachable
/// by accident, and the wrong resolution posts one user's new session id to another.
#[tokio::test]
async fn a_request_id_two_senders_claim_is_answered_to_neither() {
    let h = harness("m-collide", vec![summary("s-x")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-collide",
        &key,
        spawn_command(Some("spawn-same")),
        Some("u-owner"),
    );
    deliver(
        &h,
        "m-collide",
        &key,
        spawn_command(Some("spawn-same")),
        Some("u-second"),
    );
    wait_for_commands(&h.host, 2).await;
    wait_for_log(&h, "the collision to be reported", |line| {
        line.contains("two clients spawned under one requestId")
    })
    .await;

    h.host.broadcast(&created("s-x", Some("spawn-same")));

    let recorded = h
        .relay
        .wait_for("the room broadcast", |r| r.frames().len() > before)
        .await;
    assert!(
        recorded
            .frames()
            .iter()
            .all(|frame| frame.target_user_id.is_none()),
        "no client may be told this session is theirs"
    );
}

/// A collided `requestId` stays refused: a *third* spawn under it does not get to claim the slot
/// and receive one of the first two's answers.
///
/// Deleting the entry rather than poisoning it would postpone the collision instead of refusing
/// it, which is the same cross-delivery one round later. (Raised by an independent review.)
#[tokio::test]
async fn a_collided_request_id_cannot_be_reclaimed_by_a_later_spawn() {
    let h = harness("m-reclaim", vec![summary("s-y")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(
        &h,
        "m-reclaim",
        &key,
        spawn_command(Some("spawn-same")),
        Some("u-owner"),
    );
    deliver(
        &h,
        "m-reclaim",
        &key,
        spawn_command(Some("spawn-same")),
        Some("u-second"),
    );
    wait_for_commands(&h.host, 2).await;
    wait_for_log(&h, "the collision to be reported", |line| {
        line.contains("two clients spawned under one requestId")
    })
    .await;

    // The third: same id again, from one of the two. It must not take the slot back.
    deliver(
        &h,
        "m-reclaim",
        &key,
        spawn_command(Some("spawn-same")),
        Some("u-owner"),
    );
    wait_for_commands(&h.host, 3).await;
    h.host.broadcast(&created("s-y", Some("spawn-same")));

    let recorded = h
        .relay
        .wait_for("the room broadcast", |r| r.frames().len() > before)
        .await;
    assert!(
        recorded
            .frames()
            .iter()
            .all(|frame| frame.target_user_id.is_none()),
        "a collided requestId must answer nobody, however many times it is re-sent"
    );
}

/// An **unstamped** spawn is exactly today's behaviour: nothing is remembered and nothing is
/// mirrored. A daemon is not entitled to invent a correlation its caller did not ask for.
#[tokio::test]
async fn a_spawn_with_no_request_id_is_not_answered_to_anyone_in_particular() {
    let h = harness("m-plain", vec![summary("s-p")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);
    let before = recorded.frames().len();

    deliver(&h, "m-plain", &key, spawn_command(None), Some("u-owner"));
    wait_for_commands(&h.host, 1).await;
    h.host.broadcast(&created("s-p", None));

    let recorded = h
        .relay
        .wait_for("the room broadcast", |r| r.frames().len() > before)
        .await;
    assert!(recorded
        .frames()
        .iter()
        .all(|frame| frame.target_user_id.is_none()));
}

/// One answer retires one request. A later lifecycle for the same session — `ended`, or a
/// re-announce — is an ordinary broadcast and is not posted to anybody in particular.
#[tokio::test]
async fn the_correlation_is_spent_by_the_first_answer() {
    let h = harness("m-once", vec![summary("s-o")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    deliver(
        &h,
        "m-once",
        &key,
        spawn_command(Some("spawn-once")),
        Some("u-owner"),
    );
    wait_for_commands(&h.host, 1).await;
    h.host.broadcast(&created("s-o", Some("spawn-once")));
    let recorded = h
        .relay
        .wait_for("the first answer", |r| {
            r.frames().iter().any(|f| f.target_user_id.is_some())
        })
        .await;
    let answered = recorded
        .frames()
        .iter()
        .filter(|f| f.target_user_id.is_some())
        .count();

    h.host.broadcast(&created("s-o", Some("spawn-once")));
    let recorded = h
        .relay
        .wait_for("the second broadcast", |r| {
            r.frames().len() > recorded.frames().len()
        })
        .await;
    assert_eq!(
        recorded
            .frames()
            .iter()
            .filter(|f| f.target_user_id.is_some())
            .count(),
        answered,
        "a second lifecycle for the same request must not be posted back again"
    );
}

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

async fn wait_for_commands(host: &std::sync::Arc<common::TestHost>, count: usize) {
    wait_until("commands to be dispatched", || {
        host.commands().len() >= count
    })
    .await;
}

/// Poll a condition to a deadline, and fail loudly rather than hang.
///
/// A bare `sleep` would either make the suite slow or make a real ordering bug look like a flake;
/// the panic message is what tells the two apart.
async fn wait_until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while !predicate() {
        if tokio::time::Instant::now() > deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

/// A `project.lifecycle` reaches the relay, even though it names no session.
///
/// The session-less arm of the gate in `on_daemon_event` used to admit `session.list.result` and
/// nothing else, on the reasoning that everything else machine-scoped is one caller's reply. Project
/// and worktree lifecycle are the exception that reasoning missed: they are broadcasts, and
/// `project.add`'s *only* answer is the `project.lifecycle{change: "added", requestId}` below. With
/// the gate as it was, a client that added a project over a relay heard nothing at all and gave up
/// at its own deadline — `project.add timeout: <path>`, reported from the spawn dialog.
///
/// Machine scope is asserted too, because that is what makes it openable: every viewer of the
/// machine holds the machine key, and a project list is already readable by any share role.
#[tokio::test]
async fn a_project_lifecycle_is_broadcast_even_though_it_names_no_session() {
    let h = harness("m-proj", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    h.forwarder
        .on_daemon_event(&DaemonEvent::ProjectLifecycle(ProjectLifecycle {
            change: ProjectLifecycleChange::Added,
            project: ProjectInfo {
                parent_project_id: None,
                default_ref: None,
                health: VcsHealth::Ok,
                machine_id: "m-proj".to_owned(),
                name: "cadre".to_owned(),
                path: "/repos/cadre".to_owned(),
                project_id: "p-1".to_owned(),
                vcs: VcsDescriptor {
                    capabilities: VcsCapabilities {
                        ahead_behind: true,
                        branches: true,
                        file_status: true,
                        isolation: VcsIsolation::Worktree,
                        merge: true,
                        needs_connection: false,
                        stage: true,
                    },
                    config: None,
                    kind: "git".to_owned(),
                    ref_kind: "branch".to_owned(),
                },
            },
            request_id: Some("r-add".to_owned()),
            r#type: ProjectLifecycle::TYPE.to_owned(),
        }));

    let recorded = h
        .relay
        .wait_for("the lifecycle broadcast", |r| !r.frames().is_empty())
        .await;
    let frame = &recorded.frames()[0];
    assert_eq!(
        frame.scope,
        FrameScope::Machine,
        "no session id, so the machine key opens it"
    );
    assert_eq!(frame.session_id, None);
    assert_eq!(
        frame.target_user_id, None,
        "a broadcast is addressed to nobody — every viewer of the machine needs it"
    );
    let opened = open_frame(frame, &key);
    assert_eq!(opened["type"], "project.lifecycle");
    assert_eq!(
        opened["requestId"], "r-add",
        "the correlation the client is waiting on"
    );
}

/// Prompt enhancement's settings, after a write, reach every relay viewer of the machine (#1001), so
/// a composer on another device shows or hides its Enhance action without re-reading.
#[tokio::test]
async fn a_prompt_enhancement_settings_change_is_broadcast_to_the_machine() {
    let h = harness("m-pe", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    h.forwarder
        .on_daemon_event(&DaemonEvent::MachinePromptEnhancementResult(
            cadre_protocol::generated::MachinePromptEnhancementResult {
                r#type: cadre_protocol::generated::MachinePromptEnhancementResult::TYPE.to_owned(),
                // The id of whichever surface the write came through, not necessarily this one's.
                machine_id: "the-other-binding".to_owned(),
                request_id: None,
                settings: cadre_protocol::generated::PromptEnhancementSettings {
                    enabled: true,
                    instruction: None,
                    model: Some("claude-sonnet-5".to_owned()),
                    vendor: Some(cadre_protocol::generated::Vendor::Claude),
                },
                version: "v1".to_owned(),
                ready: true,
                plan_review: None,
                idea_chat: None,
                blocked: None,
            },
        ));

    let recorded = h
        .relay
        .wait_for("the settings broadcast", |r| !r.frames().is_empty())
        .await;
    let frame = &recorded.frames()[0];
    assert_eq!(frame.scope, FrameScope::Machine);
    assert_eq!(frame.target_user_id, None);
    let opened = open_frame(frame, &key);
    assert_eq!(opened["type"], "machine.promptEnhancement.result");
    assert_eq!(opened["ready"], true);
    assert_eq!(
        opened["machineId"], "m-pe",
        "restamped with the id this binding's viewers know the machine by"
    );
}

// ---------------------------------------------------------------------------------------------
// Per-uplink attribution
// ---------------------------------------------------------------------------------------------

/// **A summary crossing an uplink must name *that* uplink's machine, not the daemon's.**
///
/// A daemon resolves one stamping identity at boot -- `bindings.first().machine_id`,
/// `crates/cadred/src/daemon.rs` -- while holding a binding per relay, and `read_bindings` sorts
/// those lexicographically by `bindingId`. So the id every `SessionSummary` carries belongs to
/// whichever binding happened to sort first, which on every *other* uplink is a machine that relay
/// has never heard of.
///
/// Measured on a real box rather than imagined. Its daemon reported:
///
/// ```text
/// STAMPED id  : cmt9n1b3b0009a1aomsxfr570
/// live uplinks:
///     38c4e776905d  cmt9n1b3b0009a1aomsxfr570  http://localhost:8880
///     d76b77dc8532  cmt2dhtsl0004a92h4oqgxumw  http://192.0.2.31:3000
/// ```
///
/// Uplinked to the second relay as `cmt2dhtsl...`, it stamped every summary `cmt9n1b3b...` -- the
/// first relay's machine -- and the sidebar drew a phantom host row holding all fifty of that box's
/// conversations, titled by the raw cuid because no roster could name it.
///
/// The registry row was right the whole time (`to_registry_session` uses this uplink's id), which is
/// what made the two disagree: the relay filed the session under the correct machine while the event
/// the client renders named the wrong one.
#[tokio::test]
async fn a_forwarded_session_list_names_this_uplinks_machine_not_the_daemons() {
    let h = harness("m-uplink", vec![], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    // `summary()` stamps `m-local` -- standing in for the daemon's global id, which here belongs to
    // a binding for an entirely different relay.
    h.forwarder
        .on_daemon_event(&DaemonEvent::SessionListResult(SessionListResult {
            r#type: SessionListResult::TYPE.to_owned(),
            sessions: vec![summary("s-1"), summary("s-2")],
        }));

    let recorded = h
        .relay
        .wait_for("the forwarded list", |r| !r.frames().is_empty())
        .await;
    let opened = open_frame(&recorded.frames()[0], &key);
    assert_eq!(opened["type"], "session.list.result");
    assert_eq!(
        opened["sessions"][0]["machineId"], "m-uplink",
        "the summary must name the uplink it crossed, not the daemon's own id",
    );
    assert_eq!(
        opened["sessions"][1]["machineId"], "m-uplink",
        "every row, not just the first"
    );
}

/// The same rule for the other carrier, which is the one a *live* session travels on.
///
/// `session.lifecycle` is how a spawn, a status change and an ending reach a viewer, so a fix that
/// covered only `session.list.result` would leave every row correct until it did something -- and
/// then move it to the phantom machine.
#[tokio::test]
async fn a_forwarded_lifecycle_names_this_uplinks_machine_too() {
    let h = harness("m-uplink", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the session grant", |r| {
            r.grants()
                .iter()
                .any(|g| g.scope == cadre_protocol::generated::FrameScope::Session)
        })
        .await;
    // Session-scoped, unlike the list: a lifecycle names a session, so it is sealed under that
    // session's key rather than the machine's.
    let grant = recorded
        .grants()
        .into_iter()
        .find(|g| g.scope == cadre_protocol::generated::FrameScope::Session)
        .expect("a session-scope grant was published");
    let key = common::open_grant(&grant, &h.rest.owner.secret_key).expect("the owner opens it");

    h.forwarder.on_daemon_event(&DaemonEvent::SessionLifecycle(
        cadre_protocol::generated::SessionLifecycle {
            change: cadre_protocol::generated::SessionLifecycleChange::Created,
            request_id: None,
            session_id: "s-1".to_owned(),
            summary: summary("s-1"),
            r#type: cadre_protocol::generated::SessionLifecycle::TYPE.to_owned(),
        },
    ));

    let recorded = h
        .relay
        .wait_for("the forwarded lifecycle", |r| !r.frames().is_empty())
        .await;
    let opened = open_frame(&recorded.frames()[0], &key);
    assert_eq!(opened["type"], "session.lifecycle");
    assert_eq!(opened["summary"]["machineId"], "m-uplink");
}

/// A session this uplink does not own is asked about on **every** event it produces - twice, from
/// `on_daemon_event` - because only a *yes* is cached. Answering through `list_sessions` built
/// every summary on the machine each time: on a machine with 1,556 sessions that held the daemon's
/// one delivery loop for seconds while a mirror's first attach replayed its events, and every reply
/// to every client waited behind it. The forwarder must ask the host's O(1) `owns_session`.
#[tokio::test]
async fn events_for_a_session_this_uplink_does_not_own_do_not_build_the_roster() {
    let h = harness("m-owns", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let before = h.host.list_calls.load(std::sync::atomic::Ordering::SeqCst);
    for seq in 0..50 {
        let event: DaemonEvent = serde_json::from_value(serde_json::json!({
            "type": "session.event",
            "sessionId": "someone-elses",
            "seq": seq,
            "ts": "2026-11-01T00:00:00.000Z",
            "event": { "kind": "assistant_text", "data": { "text": "x" } }
        }))
        .expect("a session event");
        h.forwarder.on_daemon_event(&event);
    }
    assert_eq!(
        h.host.list_calls.load(std::sync::atomic::Ordering::SeqCst) - before,
        0,
        "fifty events for a session this uplink does not own built the whole roster"
    );
}

/// #1122 / #1067 §3.2 option 1 over the relay: a remote client declaring a narrower
/// `supportedContributionKinds` list in `client.hello` loses only packages with unknown
/// contribution kinds (reported in `unreadable` with `unknown-contribution`) on both direct
/// replies and unsolicited roster broadcasts, while a newer remote client receives every package
/// and no unfiltered room broadcast leaks to the older peer.
#[tokio::test]
async fn relay_filters_plugin_roster_per_sender_for_replies_and_broadcasts() {
    let h = harness("m-plugins-compat", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let key = machine_key(&recorded, &h.rest.owner.secret_key);

    // Two remote clients say hello: `u-old` does not know `panelView`; `u-new` knows every kind.
    deliver(
        &h,
        "m-plugins-compat",
        &key,
        serde_json::json!({
            "type": "client.hello",
            "userId": "u-old",
            "name": "Old",
            "protocolVersion": cadre_transport::PROTOCOL_VERSION,
            "supportedContributionKinds": ["editor", "widget", "theme", "service"]
        }),
        Some("u-old"),
    );
    deliver(
        &h,
        "m-plugins-compat",
        &key,
        serde_json::json!({
            "type": "client.hello",
            "userId": "u-new",
            "name": "New",
            "protocolVersion": cadre_transport::PROTOCOL_VERSION,
            "supportedContributionKinds": cadre_protocol::plugin_roster::all_contribution_kinds()
        }),
        Some("u-new"),
    );
    // Let both hellos land by sending a benign command from each and waiting for dispatch.
    deliver(&h, "m-plugins-compat", &key, session_list(), Some("u-old"));
    deliver(&h, "m-plugins-compat", &key, session_list(), Some("u-new"));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while h.host.commands().len() < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for both peers' hellos and commands"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    let scope = serde_json::json!({ "min": "project", "max": "session" });
    let roster: DaemonEvent = serde_json::from_value(serde_json::json!({
        "type": "machine.plugins.result",
        "machineId": "m-plugins-compat",
        "revision": 3,
        "plugins": [
            {
                "manifest": {
                    "id": "cadre.editor-only",
                    "name": "Editor Only",
                    "version": "1.0.0",
                    "engines": { "cadre": ">=0.2.0" },
                    "permissions": [],
                    "contributions": [{
                        "kind": "editor",
                        "id": "ed",
                        "title": "Editor",
                        "scope": scope,
                        "entry": "frame/ed.html"
                    }]
                },
                "enabled": true,
                "source": "bundled"
            },
            {
                "manifest": {
                    "id": "cadre.git-panel",
                    "name": "Git Panel",
                    "version": "1.0.0",
                    "engines": { "cadre": ">=0.2.0" },
                    "permissions": ["panel"],
                    "contributions": [{
                        "kind": "panelView",
                        "id": "commit",
                        "title": "Commit",
                        "scope": scope,
                        "entry": "frame/commit.html"
                    }]
                },
                "enabled": true,
                "source": "bundled"
            }
        ]
    }))
    .expect("valid MachinePluginsResult");

    // 1. Direct reply path (`caller_for_relay_sender`).
    let old_caller = h.forwarder.caller_for_relay_sender(Some("u-old"));
    let new_caller = h.forwarder.caller_for_relay_sender(Some("u-new"));
    old_caller.reply(roster.clone());
    new_caller.reply(roster.clone());

    let recorded = h
        .relay
        .wait_for("both direct roster replies", |r| {
            r.frames()
                .iter()
                .filter(|f| {
                    open_frame(f, &key)["type"] == "machine.plugins.result"
                        && f.target_user_id.is_some()
                })
                .count()
                >= 2
        })
        .await;

    let reply_frames: Vec<_> = recorded
        .frames()
        .into_iter()
        .filter(|f| open_frame(f, &key)["type"] == "machine.plugins.result")
        .collect();
    let old_frame = reply_frames
        .iter()
        .find(|f| f.target_user_id.as_deref() == Some("u-old"))
        .expect("targeted reply to u-old");
    let old_opened = open_frame(old_frame, &key);
    assert_eq!(old_opened["plugins"].as_array().unwrap().len(), 1);
    assert_eq!(
        old_opened["plugins"][0]["manifest"]["id"],
        "cadre.editor-only"
    );
    assert_eq!(old_opened["unreadable"].as_array().unwrap().len(), 1);
    assert_eq!(old_opened["unreadable"][0]["pluginId"], "cadre.git-panel");
    assert_eq!(
        old_opened["unreadable"][0]["reason"],
        "unknown-contribution"
    );

    let new_frame = reply_frames
        .iter()
        .find(|f| f.target_user_id.as_deref() == Some("u-new"))
        .expect("targeted reply to u-new");
    let new_opened = open_frame(new_frame, &key);
    assert_eq!(new_opened["plugins"].as_array().unwrap().len(), 2);
    assert!(new_opened.get("unreadable").is_none());

    // 2. Unsolicited broadcast path (`on_daemon_event`): must fan out per-user targeted frames
    //    instead of leaking an unfiltered room broadcast (`target_user_id: None`) to `u-old`, while
    //    still delivering to `u-owner` (an authorized grantee that has not sent `client.hello`).
    let count_before = reply_frames.len();
    h.forwarder.on_daemon_event(&roster);
    let recorded = h
        .relay
        .wait_for("all per-user broadcast rosters", |r| {
            r.frames()
                .iter()
                .filter(|f| open_frame(f, &key)["type"] == "machine.plugins.result")
                .count()
                >= count_before + 3
        })
        .await;
    let bcast_frames: Vec<_> = recorded
        .frames()
        .into_iter()
        .filter(|f| open_frame(f, &key)["type"] == "machine.plugins.result")
        .skip(count_before)
        .collect();
    assert!(
        bcast_frames.iter().all(|f| f.target_user_id.is_some()),
        "must not send an unfiltered room broadcast when a restricted peer is connected"
    );
    let old_bcast = open_frame(
        bcast_frames
            .iter()
            .find(|f| f.target_user_id.as_deref() == Some("u-old"))
            .expect("targeted broadcast to u-old"),
        &key,
    );
    assert_eq!(old_bcast["plugins"].as_array().unwrap().len(), 1);
    assert_eq!(old_bcast["unreadable"][0]["pluginId"], "cadre.git-panel");
    let new_bcast = open_frame(
        bcast_frames
            .iter()
            .find(|f| f.target_user_id.as_deref() == Some("u-new"))
            .expect("targeted broadcast to u-new"),
        &key,
    );
    assert_eq!(new_bcast["plugins"].as_array().unwrap().len(), 2);
    assert!(new_bcast.get("unreadable").is_none());
    let owner_bcast = open_frame(
        bcast_frames
            .iter()
            .find(|f| f.target_user_id.as_deref() == Some("u-owner"))
            .expect("targeted broadcast to un-helloed authorized grantee u-owner"),
        &key,
    );
    assert_eq!(owner_bcast["plugins"].as_array().unwrap().len(), 2);
    assert!(owner_bcast.get("unreadable").is_none());
}
