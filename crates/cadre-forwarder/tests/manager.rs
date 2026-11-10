//! The forwarder against a **real `SessionManager`**: binding isolation, and the re-entrancy the
//! daemon's ownership model is built around.
//!
//! # Why these two are one file
//!
//! Both are properties of the *seam*, not of either side, and neither is observable with a stubbed
//! host. `tests/uplink.rs` hands the forwarder a recording host, so it can prove what the forwarder
//! sends but not that the daemon survives being called back into from inside its own broadcast.
//!
//! # The re-entrancy, spelled out
//!
//! `SessionManager::on_event` delivers to its handlers, and this crate's handler
//! (`on_daemon_event`) calls `list_session_summaries_for` — straight back into the manager — to
//! decide whether it owns the session and to build the registry snapshot. `cadre-daemon`'s `lib.rs`
//! names this caller when it explains why state mutation pushes onto an outbox and delivery happens
//! *after* the guard is dropped: a re-entrant `std::sync::Mutex` lock is a **deadlock**, not a
//! visible bug. So the failure mode this test guards is a hang, and the assertion is a bounded wait
//! whose expiry is a panic rather than a silent skip.
//!
//! # Every test here was watched failing first
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `a_lifecycle_change_is_upserted_from_inside_the_managers_own_broadcast` | `Inner::with_state` in **`cadre-daemon`** delivers while still holding the state lock | the test binary hangs — killed at 120 s. The deadlock is real, and this is the test that meets it |
//! | `two_bindings_over_one_manager_advertise_only_their_own_sessions` | `ManagerHost::list_sessions` uses `list_session_summaries()` instead of the per-binding one | the second binding's hello carries the first binding's session |
//! | `an_unstamped_spawn_claiming_the_owner_is_refused_and_stamped_roles_are_unchanged` | the pre-#1005 code: unstamped frames dispatched **and** `caller_for(None)` answering with the hello's declared identity | the impostor's `/unstamped` session is spawned |

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions, ManualTimers};
use cadre_daemon::{AdapterRegistry, Deps, SessionManager};
use cadre_forwarder::host::ForwarderHost;
use cadre_forwarder::ManagerHost;
use cadre_protocol::generated::{ClientCommand, SessionSpawn, SpawnArgs, Vendor};

use common::{deliver, harness, harness_with_rest, machine_key};

/// A manager with one `fake` adapter and deterministic session ids.
fn manager(session_ids: &[&'static str]) -> SessionManager {
    let mut registry = AdapterRegistry::new();
    registry.register(FakeAdapter::new(FakeAdapterOptions {
        id: "fake".to_string(),
        vendor: Some(Vendor::Claude),
        keep_open: true,
        ..FakeAdapterOptions::default()
    }));
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(session_ids);
    deps.timers = ManualTimers::new();
    deps.now = Arc::new(|| "2026-06-09T00:00:00.000Z".to_string());
    SessionManager::new(deps)
}

fn spawn(cwd: &str) -> serde_json::Value {
    serde_json::to_value(ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            profile_id: None,
            permission_mode: None,
            adapter_id: Some("fake".to_owned()),
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: None,
            rows: None,
            extra: std::collections::BTreeMap::new(),
        },
        conversation_id: None,
        cwd: Some(cwd.to_owned()),
        machine_id: "m".to_owned(),
        request_id: None,
        target: None,
        r#type: SessionSpawn::TYPE.to_owned(),
        vendor: Vendor::Claude,
    }))
    .expect("a spawn serializes")
}

/// A session created inside the manager reaches the relay as a registry upsert — which requires the
/// forwarder to call back into the manager from inside the manager's own event delivery.
///
/// **Measured**: with `cadre-daemon`'s `Inner::with_state` changed to deliver while still holding
/// the state lock, this test hangs and has to be killed (120 s, no output). That is the failure this
/// exists to catch, and it is worth being precise about its shape — the hang happens inside
/// `manager.handle`, *before* the bounded `wait_for` below, so what a CI run sees is a stuck test
/// binary rather than a panic. Naming the test after the path it exercises is therefore the whole
/// diagnostic: a hang here means the daemon's outbox discipline was broken, and nothing else.
#[tokio::test]
async fn a_lifecycle_change_is_upserted_from_inside_the_managers_own_broadcast() {
    let manager = manager(&["s-1"]);
    let host = Arc::new(ManagerHost::new(manager.clone(), "b1"));
    let h = harness("m-reentrant", vec![], |options| {
        options.host = Arc::clone(&host) as Arc<dyn ForwarderHost>;
    })
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    // **Nothing subscribes the uplink here, and that is the assertion.** `start()` took the
    // daemon's broadcast through `ForwarderHost::subscribe_events` — see issue #177, where it did
    // not, and a composition root that was supposed to do it by hand never did. Re-adding a manual
    // `manager.on_event(…)` line here would make this test pass with the subscription deleted
    // again.
    manager
        .handle(
            serde_json::from_value(spawn("/w")).expect("a spawn decodes"),
            &cadre_daemon::ReplyContext {
                connection_id: "local".to_owned(),
                identity: None,
                binding_id: Some("b1".to_owned()),
                local: false,
                reply: Arc::new(|_| {}),
            },
        )
        .await;

    let recorded = h
        .relay
        .wait_for("the registry upsert for the spawned session", |r| {
            !r.uplinks("uplink.session.upsert").is_empty()
        })
        .await;
    let upserts = recorded.uplinks("uplink.session.upsert");
    assert_eq!(upserts[0]["session"]["sessionId"], "s-1");
    assert_eq!(upserts[0]["session"]["machineId"], "m-reentrant");

    // ...and the meta really is sealed under the key the grant carried, so the re-entrant path
    // produced a usable snapshot rather than merely a well-shaped one.
    let key = h
        .keys
        .get("s-1")
        .expect("the forwarder minted a session key while inside the broadcast");
    let sealed: serde_json::Value = serde_json::from_str(
        upserts[0]["session"]["encryptedMeta"]
            .as_str()
            .expect("a string"),
    )
    .expect("encryptedMeta is JSON");
    let plain = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
            nonce: sealed["nonce"].as_str().expect("a nonce").to_owned(),
            ciphertext: sealed["ciphertext"]
                .as_str()
                .expect("a ciphertext")
                .to_owned(),
        },
        &key,
    )
    .expect("the session key opens its own meta");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&plain).expect("JSON"),
        serde_json::json!({ "vendor": "claude", "cwd": "/w" })
    );

    manager.stop_all().await;
}

/// Two uplinks over one manager advertise only their own binding's sessions, and a session spawned
/// through one is tagged with that one.
///
/// A daemon runs one forwarder per relay binding. Without the scoping, every binding's registry
/// would list every session on the machine — so a viewer authorised for one workspace's binding
/// would see, and could attach to, sessions belonging to another's.
#[tokio::test]
async fn two_bindings_over_one_manager_advertise_only_their_own_sessions() {
    let manager = manager(&["s-b1", "s-b2"]);
    let host1 = Arc::new(ManagerHost::new(manager.clone(), "binding-1"));
    let h1 = harness("m-b1", vec![], |options| {
        options.host = Arc::clone(&host1) as Arc<dyn ForwarderHost>;
    })
    .await;
    let host2 = Arc::new(ManagerHost::new(manager.clone(), "binding-2"));
    let h2 = harness("m-b2", vec![], |options| {
        options.host = Arc::clone(&host2) as Arc<dyn ForwarderHost>;
        options.binding_id = "binding-2".to_owned();
    })
    .await;
    let r1 = h1.relay.wait_for("hello", |r| r.hello().is_some()).await;
    let r2 = h2.relay.wait_for("hello", |r| r.hello().is_some()).await;
    let key1 = machine_key(&r1, &h1.rest.owner.secret_key);
    let key2 = machine_key(&r2, &h2.rest.owner.secret_key);

    // Both uplinks subscribed themselves in `start()`; each then filters the shared broadcast down
    // to its own binding's sessions, which is what the two `wait_for`s below are separating.

    // A spawn arriving over uplink 1 must be tagged `binding-1` — the forwarder stamps its own
    // binding on every caller it mints, which is what `list_session_summaries_for` then reads.
    deliver(&h1, "m-b1", &key1, spawn("/b1"), Some("u-owner"));
    let recorded1 = h1
        .relay
        .wait_for("binding-1's upsert", |r| {
            !r.uplinks("uplink.session.upsert").is_empty()
        })
        .await;
    assert_eq!(
        recorded1.uplinks("uplink.session.upsert")[0]["session"]["sessionId"],
        "s-b1"
    );

    deliver(&h2, "m-b2", &key2, spawn("/b2"), Some("u-owner"));
    let recorded2 = h2
        .relay
        .wait_for("binding-2's upsert", |r| {
            !r.uplinks("uplink.session.upsert").is_empty()
        })
        .await;
    let upserts2: Vec<String> = recorded2
        .uplinks("uplink.session.upsert")
        .iter()
        .map(|u| {
            u["session"]["sessionId"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    assert_eq!(
        upserts2,
        vec!["s-b2".to_owned()],
        "binding-2 never advertises binding-1's session"
    );

    // The first uplink saw its own session and nothing of the second's, even though both spawns
    // travelled through the same manager and the same broadcast.
    let upserts1: Vec<String> = h1
        .relay
        .recorded()
        .uplinks("uplink.session.upsert")
        .iter()
        .map(|u| {
            u["session"]["sessionId"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    assert_eq!(upserts1, vec!["s-b1".to_owned()]);

    assert_eq!(
        manager.list_session_summaries_for("binding-1").len(),
        1,
        "the manager agrees about who owns what"
    );
    assert_eq!(manager.list_session_summaries_for("binding-2").len(), 1);

    manager.stop_all().await;
}

/// **#1005, against the real spawn gate.** An unstamped frame whose `client.hello` claims the
/// machine owner's id may not spawn; stamped callers keep exactly their share role.
///
/// The frames are dispatched strictly in order (`dispatch_frame` is awaited per frame), so once the
/// owner's spawn — delivered last — has been upserted, every earlier spawn has been answered too,
/// and the set of sessions that exist is the whole verdict.
#[tokio::test]
async fn an_unstamped_spawn_claiming_the_owner_is_refused_and_stamped_roles_are_unchanged() {
    use cadre_protocol::generated::ShareRole;

    let manager = manager(&["s-1", "s-2", "s-3", "s-4"]);
    let host = Arc::new(ManagerHost::new(manager.clone(), "binding-1"));
    let viewer = cadre_crypto::generate_signing_key_pair();
    let mate = cadre_crypto::generate_signing_key_pair();
    let h = harness_with_rest(
        "m-stamp",
        vec![],
        |rest| {
            rest.share(
                "u-viewer",
                &viewer.public_key,
                "m-stamp",
                ShareRole::Observer,
            );
            rest.share(
                "u-mate",
                &mate.public_key,
                "m-stamp",
                ShareRole::Collaborator,
            );
        },
        |options| {
            options.host = Arc::clone(&host) as Arc<dyn ForwarderHost>;
        },
    )
    .await;
    let recorded = h.relay.wait_for("hello", |r| r.hello().is_some()).await;
    // Shares mean several machine-scope grants; any one the owner can open is the machine key.
    let key = recorded
        .grants()
        .into_iter()
        .filter(|grant| grant.scope == cadre_protocol::generated::FrameScope::Machine)
        .find_map(|grant| common::open_grant(&grant, &h.rest.owner.secret_key))
        .expect("the owner can open a machine grant");
    let owner = h.rest.owner_user_id.clone();
    assert_eq!(
        manager.machine_role_for(&owner),
        Some(cadre_protocol::generated::Role::Owner),
        "the relay named the owner before any frame arrived"
    );

    let hello = |user: &str| serde_json::json!({"type":"client.hello","userId":user,"name":user});
    // The impostor: no relay stamp, and a hello naming the owner.
    deliver(&h, "m-stamp", &key, hello(&owner), None);
    deliver(&h, "m-stamp", &key, spawn("/unstamped"), None);
    // Stamped callers, one per role.
    deliver(&h, "m-stamp", &key, hello("u-viewer"), Some("u-viewer"));
    deliver(&h, "m-stamp", &key, spawn("/viewer"), Some("u-viewer"));
    deliver(&h, "m-stamp", &key, hello("u-mate"), Some("u-mate"));
    deliver(&h, "m-stamp", &key, spawn("/mate"), Some("u-mate"));
    deliver(&h, "m-stamp", &key, hello(&owner), Some(&owner));
    deliver(&h, "m-stamp", &key, spawn("/owner"), Some(&owner));

    h.relay
        .wait_for("the owner's spawn to be upserted", |r| {
            r.uplinks("uplink.session.upsert").len() >= 2
        })
        .await;
    let mut cwds: Vec<String> = manager
        .list_session_summaries_for("binding-1")
        .into_iter()
        .map(|summary| summary.cwd)
        .collect();
    cwds.sort();
    assert_eq!(
        cwds,
        vec!["/mate".to_owned(), "/owner".to_owned()],
        "only the stamped collaborator and the stamped owner may spawn"
    );

    manager.stop_all().await;
}
