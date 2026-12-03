//! Key grants: the low-order guard, who receives them, and which epoch they name.
//!
//! # Every test here was watched failing first
//!
//! The mutation each test was run against; every one produced a red run before the fix was put
//! back. Recorded because this repository has found six false-greens in a day, one of them in a
//! crate commissioned during it.
//!
//! | test | mutation | observed |
//! |---|---|---|
//! | `a_low_order_grantee_key_is_refused_rather_than_sealed_to` | `convert_public_key(...)?` → `.unwrap_or_else(\|\| the raw key)` | red |
//! | `a_low_order_grantee_key_gets_no_grant_and_the_others_still_do` | the same mutation, seen through the uplink | red |
//! | `the_owner_receives_a_machine_and_a_session_grant_it_can_open` | the grant sealed to the machine's own public key | red |
//! | `a_session_grant_carries_the_key_stores_epoch` | `key_id: Some(0)` hard-coded | red |
//! | `deferred_session_grants_are_held_until_the_epoch_is_known` | the `defer_session_grants` guard disabled | red |
//! | `a_rotated_key_reaches_current_sharees_and_not_a_withdrawn_one` | `refresh_grantees` uses `admit` instead of `replace_shares` | red |
//! | `a_revoked_share_stops_receiving_keys_from_the_next_reconnect` | the reconnect calls `sync_shares` (the TypeScript's own code path) | red |
//! | `a_revoked_share_stops_receiving_keys_from_the_next_reconnect` (the role half) | `refresh_grantees` drops the grantee and skips `revoke_default_role` | red |
//! | `a_pushed_revocation_stops_the_keys_and_the_role_without_a_reconnect` | the `share.revoked` arm made a no-op (as it was before #148) | red |
//! | `a_pushed_revocation_stops_the_keys_and_the_role_without_a_reconnect` | the role retracted but `Grantees::revoke` skipped | red |
//! | `a_revocation_naming_the_owner_is_ignored` | both owner guards removed | red |
//! | `both_of_an_owners_devices_can_open_the_grant_sealed_for_it` | `Grantees` back to one key per user (`iter` yields `devices[0]` only) | red |
//! | `both_of_a_sharees_devices_receive_a_key_they_can_open` | the same | red |
//! | `a_device_the_owner_enrols_while_the_daemon_is_idle_is_sealed_to_by_the_poll` | the `spawn_grantee_refresh` call deleted from `start` | red |
//! | `an_unchanged_directory_republishes_nothing_across_repeated_polls` | `set_owner` back to returning `true` unconditionally | red |
//! | `an_unchanged_directory_republishes_nothing_across_repeated_polls` (the positive control) | the poll interval widened past the test's own sleep, so no poll runs | red |
//!
//! The two `#[test]`s at the bottom need no relay and no runtime, which is deliberate: the guard is
//! the one property that must be checkable without any of this crate's machinery working.
//!
//! # A `wait_for` must name the same set its assertion does
//!
//! Three tests here waited on `grants().len() > before`, or on *any* grant for a session, and then
//! asserted that **two** particular grantees were both present. Grants go out one `uplink` at a
//! time, so the wait was satisfied by the first of them and the assertion then read a batch that
//! was still arriving — `left: ["u-active"], right: ["u-active", "u-owner"]`. That failed on macOS
//! deterministically and on other platforms about one run in three, which is the worst of both: red
//! for whoever is on the wrong machine, and a flake nobody can reproduce for everyone else. If an
//! assertion names a set, the wait has to name it too.

mod common;

use cadre_crypto::{b64_encode, generate_signing_key_pair};
use cadre_forwarder::grants::{seal_key_to, GrantScope, GranteeDevice};
use cadre_protocol::generated::{
    DaemonEvent, FrameScope, KeyGrant, SessionLifecycle, SessionLifecycleChange, ShareRole,
};

use common::{harness, harness_with_rest, open_grant, open_meta, summary};

/// Every grant addressed to `user`, keyed by the device it names.
fn grants_by_device(grants: &[KeyGrant], user: &str, scope: FrameScope) -> Vec<(String, KeyGrant)> {
    grants
        .iter()
        .filter(|grant| grant.grantee_user_id == user && grant.scope == scope)
        .map(|grant| {
            (
                grant.grantee_device_id.clone().unwrap_or_default(),
                grant.clone(),
            )
        })
        .collect()
}

/// The owner is a grantee from the first connect, for both scopes, and the keys really open.
///
/// The `encryptedMeta` assertion is the end of the chain rather than a bonus: it proves the key in
/// the *grant* is the key the *hello* sealed with, which is the only thing that makes a registry
/// snapshot readable by anyone.
#[tokio::test]
async fn the_owner_receives_a_machine_and_a_session_grant_it_can_open() {
    let h = harness("m-relay", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    let grants = recorded.grants();
    let mut scopes: Vec<FrameScope> = grants.iter().map(|grant| grant.scope).collect();
    scopes.sort_by_key(|scope| format!("{scope:?}"));
    assert_eq!(scopes, vec![FrameScope::Machine, FrameScope::Session]);

    let session_grant = grants
        .iter()
        .find(|grant| grant.scope == FrameScope::Session)
        .expect("a session grant");
    assert_eq!(session_grant.session_id.as_deref(), Some("s-1"));
    assert_eq!(session_grant.grantee_user_id, "u-owner");
    assert_eq!(
        session_grant.sender_public_key, h.machine.public_key,
        "a grant is sealed by the machine identity, so a grantee can authenticate the sender"
    );

    let session_key = open_grant(session_grant, &h.rest.owner.secret_key)
        .expect("the owner can open the session grant");
    let hello = recorded.hello().expect("a hello");
    let sessions: Vec<cadre_protocol::generated::RegistrySession> =
        serde_json::from_value(hello["sessions"].clone()).expect("sessions decode");
    assert_eq!(sessions.len(), 1);
    assert_eq!(
        open_meta(&sessions[0], &session_key),
        serde_json::json!({ "vendor": "claude", "cwd": "C:/work" }),
        "the key the grant carried is the key the snapshot was sealed with"
    );
}

/// **Issue #180, end to end: one human, two machines, and both can decrypt.**
///
/// Every `cadre login` mints a fresh device keypair, so the owner signed in on a laptop and a
/// desktop holds two unrelated private keys. The relay now serves both on
/// `GET /machines/{id}/owner`; this asserts what the daemon does with them — one box **per device**,
/// each stamped with the device it is addressed to, and each openable by that device's own secret
/// key and no other.
///
/// The assertions are in the order the bug travelled. With one key per user there is only *one*
/// grant, so `grants.len() == 2` fails first; hand it two boxes without the stamp and the
/// `granteeDeviceId` assertion fails; hand it two stamps sealed to the same key and the cross-open
/// negative fails.
#[tokio::test]
async fn both_of_an_owners_devices_can_open_the_grant_sealed_for_it() {
    let desktop = generate_signing_key_pair();
    let desktop_key = desktop.public_key.clone();
    let h = harness_with_rest(
        "m-devices",
        vec![summary("s-1")],
        move |rest| {
            *rest.owner_second_device.lock().expect("owner device mutex") =
                Some(("d-desktop".to_owned(), desktop_key));
        },
        |_| {},
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let grants = recorded.grants();

    for scope in [FrameScope::Machine, FrameScope::Session] {
        let addressed = grants_by_device(&grants, "u-owner", scope);
        let devices: Vec<&str> = addressed.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            devices,
            vec!["d-first", "d-desktop"],
            "a {scope:?} key must be sealed once per live device of the owner, each stamped with \
             the device it is addressed to. One box reaches whichever machine signed in first and \
             leaves the other unable to decrypt anything -- issue #180."
        );

        // Each device opens the box addressed to *it*, with its own secret key.
        let (_, first_grant) = &addressed[0];
        let (_, desktop_grant) = &addressed[1];
        let by_laptop = open_grant(first_grant, &h.rest.owner.secret_key)
            .expect("the first device opens the grant stamped with its id");
        let by_desktop = open_grant(desktop_grant, &desktop.secret_key).unwrap_or_else(|| {
            panic!(
                "the owner's second device could not open the {scope:?} grant addressed to it -- \
                 which is exactly #180's symptom: box_open fails and every command it sends is \
                 dropped"
            )
        });
        assert_eq!(
            by_laptop, by_desktop,
            "both devices must recover the same scope key"
        );

        // The negative half: the two boxes really are distinct, so the two assertions above are
        // not passing on one grant that happens to be readable by both.
        assert!(
            open_grant(first_grant, &desktop.secret_key).is_none(),
            "the desktop opened the first device's {scope:?} grant, so the boxes are not per-device"
        );
        assert!(
            open_grant(desktop_grant, &h.rest.owner.secret_key).is_none(),
            "the first device opened the desktop's {scope:?} grant"
        );
    }
}

/// The same for a **sharee** admitted by a live `share` push, which is the other half of the fan-out
/// PR #182 widened.
///
/// A different code path from the owner's: `admit_sharee` publishes the machine key and every
/// session key it currently holds, per device, rather than going through `publish_grant`.
#[tokio::test]
async fn both_of_a_sharees_devices_receive_a_key_they_can_open() {
    let laptop = generate_signing_key_pair();
    let desktop = generate_signing_key_pair();
    let h = harness("m-share-devices", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-share-devices", "userId": "u-two", "role": "collaborator",
            // `publicKey` stays the oldest device, for a daemon that predates `devices`.
            "publicKey": laptop.public_key, "displayName": "Two Machines",
            "devices": [
                {"deviceId": "d-laptop", "publicKey": laptop.public_key},
                {"deviceId": "d-desktop", "publicKey": desktop.public_key},
            ],
        }),
    );

    let recorded = h
        .relay
        .wait_for("both of the sharee's session grants", |r| {
            grants_by_device(&r.grants(), "u-two", FrameScope::Session).len() >= 2
        })
        .await;
    let grants = recorded.grants();

    for scope in [FrameScope::Machine, FrameScope::Session] {
        let addressed = grants_by_device(&grants, "u-two", scope);
        let devices: Vec<&str> = addressed.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            devices,
            vec!["d-laptop", "d-desktop"],
            "one {scope:?} box per live device"
        );
        assert!(
            open_grant(&addressed[0].1, &laptop.secret_key).is_some(),
            "the laptop opens the grant stamped d-laptop"
        );
        assert!(
            open_grant(&addressed[1].1, &desktop.secret_key).is_some(),
            "the sharee's second machine opens the grant stamped d-desktop"
        );
    }
}

/// A device the owner enrols **while the daemon is running** is sealed to at the next republish.
///
/// `GET /machines/{id}/owner` is a pull -- the relay has no event for "the owner signed in on
/// another machine" -- so an owner set read once at `start` and never again goes stale in both
/// directions: the new machine is never sealed to, and a revoked one keeps being sealed to. Since
/// one human signing in on a second machine is exactly what #180 is about, that would have left the
/// ordinary case broken until the daemon happened to reconnect.
///
/// Mutation-checked by deleting the owner re-read from `refresh_grantees`: the desktop's grant
/// never appears and this times out.
#[tokio::test]
async fn a_device_the_owner_enrols_while_running_is_sealed_to_at_the_next_republish() {
    let desktop = generate_signing_key_pair();
    let h = harness("m-late-device", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    // The human signs in on a second machine. The relay's directory answer changes; nothing is
    // pushed, because there is no event for it.
    *h.rest
        .owner_second_device
        .lock()
        .expect("owner device mutex") = Some(("d-desktop".to_owned(), desktop.public_key.clone()));

    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(1));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;

    let recorded = h
        .relay
        .wait_for("a grant for the newly enrolled device", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.grantee_device_id.as_deref() == Some("d-desktop"))
        })
        .await;
    let grant = recorded
        .grants()
        .into_iter()
        .rfind(|grant| grant.grantee_device_id.as_deref() == Some("d-desktop"))
        .expect("a grant for the new device");
    assert_eq!(
        open_grant(&grant, &desktop.secret_key).as_deref(),
        Some(rotated.as_str()),
        "the newly enrolled machine must be able to open the rotated key"
    );
}

/// A device the owner enrols while the daemon is **idle** is sealed to, with nothing else happening.
///
/// The sibling above needs a `republish_session_key` to carry the owner re-read; this one gives the
/// forwarder nothing to do at all, which is the state a real daemon is in almost all of the time.
/// Every caller of `refresh_grantees` used to ride something else — a connect, or a key rotation —
/// so "the human signed in on their laptop" was noticed only by coincidence. `GET
/// /machines/{id}/owner` is a pull and the relay has no event for it, so nothing else was going to.
///
/// Both scopes are asserted because the machine key alone is what the bug actually looked like from
/// the other side: the new device lists the roster over the relay and can open nothing in it, which
/// `relay_transport.rs`'s `report_unopenable` notes is indistinguishable from an offline machine.
///
/// Mutation-checked by deleting the `spawn_grantee_refresh` call from `start`: no grant for
/// `d-desktop` ever appears and this times out.
#[tokio::test]
async fn a_device_the_owner_enrols_while_the_daemon_is_idle_is_sealed_to_by_the_poll() {
    let desktop = generate_signing_key_pair();
    let h = harness("m-idle-device", vec![summary("s-1")], |options| {
        options.grantee_refresh_interval = Some(std::time::Duration::from_millis(25));
    })
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    // The human signs in on a second machine. Nothing is pushed and nothing else is called: no
    // rotation, no reconnect, no `republish_session_key`. Only the poll can find this.
    *h.rest
        .owner_second_device
        .lock()
        .expect("owner device mutex") = Some(("d-desktop".to_owned(), desktop.public_key.clone()));

    let recorded = h
        .relay
        .wait_for("a grant for the device enrolled while idle", |r| {
            r.grants().iter().any(|grant| {
                grant.grantee_device_id.as_deref() == Some("d-desktop")
                    && grant.scope == FrameScope::Session
            })
        })
        .await;

    for scope in [FrameScope::Machine, FrameScope::Session] {
        let grant = recorded
            .grants()
            .into_iter()
            .rfind(|grant| {
                grant.grantee_device_id.as_deref() == Some("d-desktop") && grant.scope == scope
            })
            .unwrap_or_else(|| panic!("a {scope:?} grant for the newly enrolled device"));
        assert!(
            open_grant(&grant, &desktop.secret_key).is_some(),
            "the newly enrolled machine must open the {scope:?} grant"
        );
    }
}

/// An unmoved directory publishes nothing, however many times the poll runs.
///
/// The other half of the poll being correct, and the one a "just republish every tick" fix would
/// fail: `set_owner` and `replace_shares` report a change only when there is one, so a daemon
/// nobody is touching does not re-seal every key to every grantee once a minute — traffic
/// proportional to sessions × devices, forever, on every machine.
#[tokio::test]
async fn an_unchanged_directory_republishes_nothing_across_repeated_polls() {
    let h = harness("m-idle-quiet", vec![summary("s-1")], |options| {
        options.grantee_refresh_interval = Some(std::time::Duration::from_millis(10));
    })
    .await;
    let settled = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let baseline = settled.grants().len();
    let owner_reads = || {
        h.rest
            .requests
            .lock()
            .expect("requests mutex")
            .iter()
            .filter(|request| request.url.contains("/owner"))
            .count()
    };
    let reads_before = owner_reads();

    // Comfortably more than one interval, so several polls have certainly run.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    // **The positive control, and the assertion below is worthless without it.** A negative test
    // whose mechanism never ran passes for the wrong reason: an independent review turned this
    // interval from 10ms into 10s — so that no poll could occur inside the sleep at all — and the
    // grant count assertion still passed. Proving the poll *did* run is what makes "and published
    // nothing" mean anything.
    assert!(
        owner_reads() > reads_before,
        "the poll must actually have re-read the directory, or the assertion below proves nothing \
         (before: {reads_before}, after: {})",
        owner_reads()
    );
    assert_eq!(
        h.relay.recorded().grants().len(),
        baseline,
        "an idle poll must publish no further grants"
    );
}

/// A relay that says nothing about devices still gets exactly one grant per grantee, unstamped.
///
/// The compatibility floor in the direction the fix could quietly break: a daemon that only sealed
/// to `devices` would seal to nobody at all against a relay that predates #180, and every existing
/// deployment would go dark. `granteeDeviceId` is **omitted** rather than sent empty, because the
/// schema's minimum length is 1 and the relay reads an absent member as the legacy `""` row.
#[tokio::test]
async fn a_relay_that_serves_no_device_set_still_gets_one_unstamped_grant() {
    let h = harness("m-legacy-directory", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let grants = recorded.grants();

    for scope in [FrameScope::Machine, FrameScope::Session] {
        let addressed: Vec<&KeyGrant> = grants
            .iter()
            .filter(|grant| grant.grantee_user_id == "u-owner" && grant.scope == scope)
            .collect();
        assert_eq!(addressed.len(), 1, "one grantee, one box: {addressed:?}");
        assert_eq!(
            addressed[0].grantee_device_id, None,
            "an unstamped grant is the legacy row; sending it empty would be a different row"
        );
        assert!(
            open_grant(addressed[0], &h.rest.owner.secret_key).is_some(),
            "and it is still sealed to the key the directory named"
        );
    }
}

/// A session grant names the epoch the key store holds, not a constant.
///
/// This is `cadre-archive`'s invariant from the other side: the relay keys its grant table on
/// `keyId`, so a rotation must *add* a grant rather than overwrite the one that still opens the
/// older chunks. A hard-coded `0` here would make every rotation overwrite the previous wrap.
#[tokio::test]
async fn a_session_grant_carries_the_key_stores_epoch() {
    let h = harness("m-epoch", vec![], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.keys.ensure("s-rotated");
    h.keys.set_key_id("s-rotated", 7);
    h.host
        .sessions
        .lock()
        .expect("sessions")
        .push(summary("s-rotated"));
    h.forwarder.republish_session_key("s-rotated", None).await;

    let recorded = h
        .relay
        .wait_for("a grant for the rotated session", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.session_id.as_deref() == Some("s-rotated"))
        })
        .await;
    let grant = recorded
        .grants()
        .into_iter()
        .find(|grant| grant.session_id.as_deref() == Some("s-rotated"))
        .expect("a grant");
    assert_eq!(
        grant.key_id,
        Some(7),
        "the grant must name the epoch the key belongs to"
    );

    // ...and a machine grant is epoch 0 and stays there: there is no machine archive to rotate.
    let machine_grant = recorded
        .grants()
        .into_iter()
        .find(|grant| grant.scope == FrameScope::Machine)
        .expect("a machine grant");
    assert_eq!(machine_grant.key_id, Some(0));
}

/// With archiving configured, a session key is not published until its epoch is known.
///
/// A resumed archive claims a *fresh* epoch. Publishing at the default 0 would tell every grantee
/// that the new key belongs to the epoch the old key sealed — a wrap that opens nothing, written
/// over one that opened everything, with no error anywhere.
#[tokio::test]
async fn deferred_session_grants_are_held_until_the_epoch_is_known() {
    let h = harness("m-defer", vec![summary("s-deferred")], |options| {
        options.defer_session_grants = true;
    })
    .await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    assert!(
        recorded
            .grants()
            .iter()
            .all(|grant| grant.scope == FrameScope::Machine),
        "no session grant may be published before the archiver has claimed an epoch: {:?}",
        recorded.grants()
    );
    // The machine key is unaffected — it is not archived, so there is nothing to defer.
    assert!(recorded
        .grants()
        .iter()
        .any(|grant| grant.scope == FrameScope::Machine));

    // The archiver claims one, and the hold is released.
    h.keys.set_key_id("s-deferred", 3);
    h.forwarder.republish_session_key("s-deferred", None).await;
    let recorded = h
        .relay
        .wait_for("the released session grant", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.scope == FrameScope::Session)
        })
        .await;
    let grant = recorded
        .grants()
        .into_iter()
        .find(|grant| grant.scope == FrameScope::Session)
        .expect("a session grant");
    assert_eq!(grant.key_id, Some(3));
}

/// A rotation reaches the machine's *current* grantees, and a withdrawn share is not one.
///
/// The live `share` push only ever adds, so a republish that trusted the cached set would keep
/// handing new session keys to a user whose access was revoked — the relay would store them, and
/// the revoked user's client would open every chunk written after the revocation.
#[tokio::test]
async fn a_rotated_key_reaches_current_sharees_and_not_a_withdrawn_one() {
    let withdrawn = generate_signing_key_pair();
    let active = generate_signing_key_pair();
    let h = harness("m-shares", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    // A sharee admitted by a live push, as the relay does when a share is created.
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-shares", "userId": "u-withdrawn", "role": "collaborator",
            "publicKey": withdrawn.public_key, "displayName": "Withdrawn",
        }),
    );
    // **Both scopes, not the first grant that mentions them.** `admit_sharee` publishes the machine
    // grant to each device and *then* loops the session keys publishing one per session, so the two
    // arrive as separate records with the machine first. Waiting for *any* grant for this user
    // therefore returned between those two loops, and the assertion below read a partial result as a
    // complete one: it passed on Windows and failed on Linux, in isolation, with `[Machine]`. The
    // first Linux run of this workspace found it, because CI's Rust job is windows-only.
    //
    // Not a product gap being papered over — both publishes are unconditional in that one function —
    // and a session grant that genuinely never arrived would still fail here rather than pass: the
    // wait is bounded by idleness and prints everything it did record. The label names both scopes so
    // that failure says which one was missing. (Label raised by an independent review.)
    let recorded = h
        .relay
        .wait_for(
            "both the machine and session grants for the pushed sharee",
            |r| {
                let scopes: Vec<cadre_protocol::generated::FrameScope> = r
                    .grants()
                    .iter()
                    .filter(|grant| grant.grantee_user_id == "u-withdrawn")
                    .map(|grant| grant.scope)
                    .collect();
                scopes.contains(&FrameScope::Machine) && scopes.contains(&FrameScope::Session)
            },
        )
        .await;
    let pushed: Vec<cadre_protocol::generated::FrameScope> = recorded
        .grants()
        .iter()
        .filter(|grant| grant.grantee_user_id == "u-withdrawn")
        .map(|grant| grant.scope)
        .collect();
    assert!(
        pushed.contains(&FrameScope::Machine) && pushed.contains(&FrameScope::Session),
        "a newly admitted sharee is handed every key this machine currently holds: {pushed:?}"
    );
    assert!(
        h.host
            .log
            .lock()
            .expect("log")
            .roles
            .contains(&("u-withdrawn".to_owned(), ShareRole::Collaborator)),
        "admitting a sharee pushes their machine-level role to the daemon"
    );

    // The relay's share list now names someone else: the first share was revoked.
    h.rest.shares.lock().expect("shares").clear();
    h.rest.share(
        "u-active",
        &active.public_key,
        "m-shares",
        ShareRole::Observer,
    );

    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(1));
    let before = h.relay.recorded().grants().len();
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;

    let recorded = h
        .relay
        .wait_for("the rotated session grants", |r| {
            let grants = r.grants();
            let fresh: Vec<&str> = grants[before.min(grants.len())..]
                .iter()
                .filter(|grant| grant.scope == FrameScope::Session)
                .map(|grant| grant.grantee_user_id.as_str())
                .collect();
            fresh.contains(&"u-active") && fresh.contains(&"u-owner")
        })
        .await;
    let mut republished: Vec<String> = recorded.grants()[before..]
        .iter()
        .filter(|grant| grant.scope == FrameScope::Session)
        .map(|grant| grant.grantee_user_id.clone())
        .collect();
    republished.sort();
    assert_eq!(
        republished,
        vec!["u-active".to_owned(), "u-owner".to_owned()]
    );
}

/// A share revoked at the relay stops receiving keys from the next reconnect.
///
/// **This is a defect in `forwarder.ts` that the port fixes**, not a behaviour transcribed from it.
/// The TypeScript's connect handler calls `syncShares()`, which walks the list through
/// `admitSharee` — and `admitSharee` only ever grows the grantee map. The one function that prunes
/// is reachable only from `republishSessionKey`. So a user whose share was revoked stays a grantee
/// indefinitely, and the key for a session created *after* the revocation is sealed to them, posted
/// to the relay, stored, and delivered to their room. Nothing errors.
///
/// The reconnect is the mechanism and the limit both: the relay pushes `share` when access is
/// granted and has no event for access withdrawn, so a daemon that never reconnects cannot learn
/// about a revocation at all.
#[tokio::test]
async fn a_revoked_share_stops_receiving_keys_from_the_next_reconnect() {
    let sharee = generate_signing_key_pair();
    let h = harness("m-revoked", vec![summary("s-1")], |_| {}).await;
    h.rest.share(
        "u-revoked",
        &sharee.public_key,
        "m-revoked",
        ShareRole::Collaborator,
    );
    // The first connect predates the share, so admit them the way a live push does.
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-revoked", "userId": "u-revoked", "role": "collaborator",
            "publicKey": sharee.public_key, "displayName": "Revoked",
        }),
    );
    // Admission publishes machine and session grants separately. Both must arrive before the
    // baseline, or the in-flight session grant looks like a post-revocation leak.
    h.relay
        .wait_for("both of the sharee's grants", |r| {
            let grants = r.grants();
            grants.iter().any(|grant| {
                grant.grantee_user_id == "u-revoked" && grant.scope == FrameScope::Machine
            }) && grants.iter().any(|grant| {
                grant.grantee_user_id == "u-revoked"
                    && grant.scope == FrameScope::Session
                    && grant.session_id.as_deref() == Some("s-1")
            })
        })
        .await;

    // Access withdrawn at the relay, and the uplink drops — a daemon restart, a relay redeploy, a
    // blip. Any of them is a reconnect.
    h.rest.shares.lock().expect("shares").clear();
    let before = h.relay.recorded().grants().len();
    h.relay.cut();

    // The reconnect republishes everything. `wait_for` on a *second* hello is what makes the
    // negative below a real count rather than a race: the republish has demonstrably happened.
    let recorded = h
        .relay
        .wait_for("the reconnect's hello", |r| {
            r.uplinks("uplink.hello").len() >= 2
        })
        .await;
    let all = recorded.grants();
    let republished = &all[before..];
    assert!(
        !republished.is_empty(),
        "a reconnect republishes the machine and session keys"
    );
    assert!(
        republished
            .iter()
            .all(|grant| grant.grantee_user_id != "u-revoked"),
        "a revoked share must receive nothing: {:?}",
        republished
            .iter()
            .map(|g| g.grantee_user_id.clone())
            .collect::<Vec<_>>()
    );
    assert!(
        republished
            .iter()
            .any(|grant| grant.grantee_user_id == "u-owner"),
        "...and the owner still does, or the assertion above passes for the wrong reason"
    );
    // **And their role goes with their keys.** Reconciliation that dropped a grantee and left their
    // machine-level role behind is the half-fix issue #103 was filed about: the relay's push is what
    // covers a revocation while connected, and this list is the only thing that covers one that fired
    // while the uplink was down.
    assert!(
        h.host
            .log
            .lock()
            .expect("log")
            .revoked_roles
            .contains(&"u-revoked".to_owned()),
        "the reconnect pruned the key map and left the role: {:?}",
        h.host.log.lock().expect("log").revoked_roles
    );
}

/// **A `share.revoked` push stops the keys immediately, without waiting for a reconnect.**
///
/// This is the residual half of issue #148's S1, and it was recorded there as needing a relay-side
/// change. The relay has since made it: `internal/relay/orgbus.go` and `machines.go`'s
/// `announceDerivedRole` emit `share.revoked` into the machine's uplink room — re-derived, so it fires
/// only when the user holds *nothing* here any more. Until this test's handler existed nothing on
/// this side consumed the frame, and `orgbus.go` said so in as many words (*"`share.revoked` has no
/// consumer yet"*). So a share withdrawn while the uplink stayed up was enforced by nobody, and the
/// key for every session created afterwards was sealed to the revoked user for as long as the daemon
/// stayed connected — which for a long-lived uplink is forever.
///
/// Two halves are asserted because a fix with one of them is the half-fix issue #103 was filed
/// about: no further key is sealed to them, **and** their machine-level role is retracted.
#[tokio::test]
async fn a_pushed_revocation_stops_the_keys_and_the_role_without_a_reconnect() {
    let sharee = generate_signing_key_pair();
    let h = harness("m-revoke-live", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-revoke-live", "userId": "u-sharee", "role": "collaborator",
            "publicKey": sharee.public_key, "displayName": "Sharee",
        }),
    );
    h.relay
        .wait_for("the sharee's grants", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.grantee_user_id == "u-sharee")
        })
        .await;

    // Access withdrawn at the relay, announced on the live uplink. No reconnect, and — note — the
    // REST share list is never touched, so nothing but this event can be what stops the keys.
    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-revoke-live", "userId": "u-sharee" }),
    );
    // A second push behind it, whose effect *is* recorded, is the ordering barrier: the relay events
    // are dispatched by one sequential loop, so seeing the canary's grant proves the revocation ahead
    // of it has already been applied. (Waiting on the host log directly would not: `wait_for`
    // re-tests only when the relay stub records something, and a revocation records nothing.)
    let canary = generate_signing_key_pair();
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-revoke-live", "userId": "u-canary", "role": "collaborator",
            "publicKey": canary.public_key, "displayName": "Canary",
        }),
    );
    h.relay
        .wait_for("the canary's grants", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.grantee_user_id == "u-canary")
        })
        .await;
    assert!(
        h.host
            .log
            .lock()
            .expect("log")
            .revoked_roles
            .contains(&"u-sharee".to_owned()),
        "the revocation reached the daemon's role table"
    );

    // **The session S1 names: one created *after* the revocation.** Its key is minted here and
    // published to the machine's current grantees, with no share list re-read anywhere in the path.
    h.host
        .sessions
        .lock()
        .expect("sessions")
        .push(summary("s-2"));
    let before = h.relay.recorded().grants().len();
    h.host
        .broadcast(&DaemonEvent::SessionLifecycle(SessionLifecycle {
            change: SessionLifecycleChange::Created,
            request_id: None,
            session_id: "s-2".to_owned(),
            summary: summary("s-2"),
            r#type: SessionLifecycle::TYPE.to_owned(),
        }));
    let recorded = h
        .relay
        .wait_for("the new session's grants", |r| {
            let grants = r.grants();
            let sealed: Vec<&str> = grants[before.min(grants.len())..]
                .iter()
                .filter(|grant| grant.session_id.as_deref() == Some("s-2"))
                .map(|grant| grant.grantee_user_id.as_str())
                .collect();
            sealed.contains(&"u-owner") && sealed.contains(&"u-canary")
        })
        .await;
    let sealed: Vec<String> = recorded.grants()[before..]
        .iter()
        .filter(|grant| grant.session_id.as_deref() == Some("s-2"))
        .map(|grant| grant.grantee_user_id.clone())
        .collect();
    assert!(
        sealed.contains(&"u-owner".to_owned()) && sealed.contains(&"u-canary".to_owned()),
        "the owner and a current sharee must both be sealed to, or the assertion below passes for \
         the wrong reason: {sealed:?}"
    );
    assert!(
        !sealed.contains(&"u-sharee".to_owned()),
        "the key for a session created after the revocation was sealed to the revoked user: \
         {sealed:?}"
    );
}

/// The owner is never revocable, whatever the relay says.
///
/// Their entitlement comes from ownership rather than from a share, so honouring a `share.revoked`
/// naming them — a relay bug, or a spoofed frame — would lock the machine's own user out of every
/// session on it, with no way back short of a restart.
#[tokio::test]
async fn a_revocation_naming_the_owner_is_ignored() {
    let h = harness("m-revoke-owner", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-revoke-owner", "userId": "u-owner" }),
    );
    let rotated = cadre_crypto::generate_symmetric_key();
    let before = h.relay.recorded().grants().len();
    h.keys.rotate("s-1", &rotated, Some(1));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    let recorded = h
        .relay
        .wait_for("the rotated session grants", |r| {
            let grants = r.grants();
            grants[before.min(grants.len())..]
                .iter()
                .any(|grant| grant.grantee_user_id == "u-owner")
        })
        .await;
    assert!(
        recorded.grants()[before..]
            .iter()
            .any(|grant| grant.grantee_user_id == "u-owner"),
        "the machine owner was revoked by a frame naming them"
    );
    assert!(
        !h.host
            .log
            .lock()
            .expect("log")
            .revoked_roles
            .contains(&"u-owner".to_owned()),
        "the owner's role was retracted"
    );
}

/// A grantee whose registered key cannot carry a secret gets **no grant**, and the rest still do.
///
/// The eight small-order points are the whole reason `convert_public_key` returns an `Option`. A
/// grant sealed to one of them uses a shared secret that is the identity element — a fixed,
/// publicly derivable key — so the session key would cross the relay effectively in clear, and
/// nothing would say so.
#[tokio::test]
async fn a_low_order_grantee_key_gets_no_grant_and_the_others_still_do() {
    let h = harness("m-loworder", vec![], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let before = h.relay.recorded().grants().len();

    // The order-1 point (the identity element) in ed25519 compressed form: `y = 1`.
    let mut identity_point = [0u8; 32];
    identity_point[0] = 1;
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-loworder", "userId": "u-hostile", "role": "collaborator",
            "publicKey": b64_encode(&identity_point), "displayName": "Hostile",
        }),
    );

    let good = generate_signing_key_pair();
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-loworder", "userId": "u-good", "role": "collaborator",
            "publicKey": good.public_key, "displayName": "Good",
        }),
    );

    let recorded = h
        .relay
        .wait_for("the good sharee's grant", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.grantee_user_id == "u-good")
        })
        .await;
    assert!(
        recorded.grants()[before..]
            .iter()
            .all(|grant| grant.grantee_user_id != "u-hostile"),
        "a low-order key must never be sealed to: {:?}",
        recorded.grants()
    );
    assert!(
        h.logs
            .lock()
            .expect("logs")
            .iter()
            .any(|line| line.contains("u-hostile")),
        "the refusal is logged; a silent one is indistinguishable from a relay that lost the grant"
    );
    // ...and one refusal does not cost the machine its other grantees.
    assert!(recorded
        .grants()
        .iter()
        .any(|grant| grant.grantee_user_id == "u-good"));
}

/// The guard itself, with no relay, no runtime and no forwarder in the way.
///
/// The three ed25519 `y` encodings whose curve25519 image cannot carry a secret, each with both
/// sign bits — because the sign bit is discarded by the birational map, so a caller cannot use it
/// to smuggle a refused point past a check that only looked at the low bytes:
///
/// | `y` | Montgomery `u` | order |
/// |---|---|---|
/// | `1` | ∞ (the identity) | 1 |
/// | `p - 1` | `0` | 2 |
/// | `0` | `1` | 4 |
///
/// The order-8 pair is **not** listed, and that omission is deliberate rather than laziness: the
/// published small-order vectors are *X25519 public keys* (Montgomery `u`), not ed25519 encodings,
/// so pasting them here would test a different function than the one this crate calls.
/// `cadre-crypto`'s own golden vectors cover `is_low_order` over the full set; what this test owns
/// is that **this crate consults it at all**.
///
/// The refusals below are the guard, not a property of base64: the all-`0xff` encoding — which
/// looks like the same kind of degenerate input — converts *successfully* (`y ≡ 18`), and is
/// asserted here so the test cannot be read as "anything odd-looking is rejected".
#[test]
fn a_low_order_grantee_key_is_refused_rather_than_sealed_to() {
    let machine = generate_signing_key_pair();
    let key = cadre_crypto::generate_symmetric_key();

    let mut order_1 = [0u8; 32];
    order_1[0] = 1;
    let order_4 = [0u8; 32];
    let mut order_2 = [0xffu8; 32];
    order_2[0] = 0xec;
    order_2[31] = 0x7f;

    for (name, point) in [
        ("order 1 (y=1)", order_1),
        ("order 2 (y=p-1)", order_2),
        ("order 4 (y=0)", order_4),
    ] {
        for (variant, mut encoded) in [("", point), (" with the sign bit set", point)] {
            if !variant.is_empty() {
                encoded[31] |= 0x80;
            }
            assert!(
                seal_key_to(&key, &b64_encode(&encoded), &machine.secret_key).is_none(),
                "{name}{variant}: a small-order grantee key must be refused, not sealed to"
            );
        }
    }

    // Malformed and wrong-length keys take the same path, so a caller has one branch to handle.
    assert!(seal_key_to(&key, "not base64!!", &machine.secret_key).is_none());
    assert!(seal_key_to(&key, &b64_encode(&[0u8; 31]), &machine.secret_key).is_none());
    // ...and two keys that are *not* low order still seal, or every assertion above would pass
    // vacuously against a function that refused everything.
    let grantee = generate_signing_key_pair();
    assert!(seal_key_to(&key, &grantee.public_key, &machine.secret_key).is_some());
    assert!(
        seal_key_to(&key, &b64_encode(&[0xffu8; 32]), &machine.secret_key).is_some(),
        "the all-0xff encoding reduces to y = 18 and is a usable key; the guard is about order,          not about how strange the bytes look"
    );
}

/// `build_grant` refuses at the same point `seal_key_to` does, so no caller can publish a grant
/// whose seal was skipped.
#[test]
fn building_a_grant_refuses_a_key_that_cannot_be_sealed_to() {
    let machine = generate_signing_key_pair();
    let mut identity_point = [0u8; 32];
    identity_point[0] = 1;
    assert!(cadre_forwarder::grants::build_grant(
        "m-1",
        &machine.public_key,
        &machine.secret_key,
        "u-hostile",
        &GranteeDevice {
            device_id: Some("d-hostile".to_owned()),
            public_key: b64_encode(&identity_point),
        },
        &GrantScope::Machine,
        &cadre_crypto::generate_symmetric_key(),
    )
    .is_none());
}

// ---------------------------------------------------------------------------------------------
// Issue #870: a revocation rotates what the revoked user already holds
// ---------------------------------------------------------------------------------------------

/// Share `user` live and wait until they hold a machine grant; answers the keypair.
async fn share_live(
    h: &common::Harness,
    machine_id: &str,
    user: &str,
) -> cadre_crypto::SigningKeyPairB64 {
    let pair = generate_signing_key_pair();
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": machine_id, "userId": user, "role": "collaborator",
            "publicKey": pair.public_key, "displayName": user,
        }),
    );
    h.relay
        .wait_for("the sharee's machine grant", |r| {
            r.grants()
                .iter()
                .any(|grant| grant.grantee_user_id == user && grant.scope == FrameScope::Machine)
        })
        .await;
    pair
}

/// The key in the latest grant for `user` at `scope` (and session), opened with their secret key.
fn latest_key(
    recorded: &common::Recorded,
    user: &str,
    scope: FrameScope,
    session: Option<&str>,
    secret: &str,
) -> Option<String> {
    recorded
        .grants()
        .iter()
        .rev()
        .find(|grant| {
            grant.grantee_user_id == user
                && grant.scope == scope
                && grant.session_id.as_deref() == session
        })
        .and_then(|grant| open_grant(grant, secret))
}

/// **Exploit case.** A revoked sharee held the machine key and every session key; without rotation
/// those keys kept opening everything the machine said afterwards, through any path the frames
/// still reached them by. After the revocation the machine and session keys are new, the grantees
/// who remain receive them, the revoked user receives nothing, and what the machine seals next does
/// not open under the keys the revoked user holds.
#[tokio::test]
async fn a_revocation_rotates_every_key_the_revoked_user_held() {
    let h = harness("m-rotate", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let sharee = share_live(&h, "m-rotate", "u-sharee").await;
    let canary = share_live(&h, "m-rotate", "u-canary").await;
    let recorded = h.relay.recorded();
    let old_machine = latest_key(
        &recorded,
        "u-sharee",
        FrameScope::Machine,
        None,
        &sharee.secret_key,
    )
    .expect("the sharee holds the machine key");
    let old_session = latest_key(
        &recorded,
        "u-sharee",
        FrameScope::Session,
        Some("s-1"),
        &sharee.secret_key,
    )
    .expect("the sharee holds the session key");
    let before = recorded.grants().len();

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-rotate", "userId": "u-sharee" }),
    );
    let fresh_for = |r: &common::Recorded, user: &str, scope: FrameScope| {
        r.grants()[before.min(r.grants().len())..]
            .iter()
            .any(|grant| grant.grantee_user_id == user && grant.scope == scope)
    };
    let recorded = h
        .relay
        .wait_for("the rotated grants for both remaining grantees", |r| {
            ["u-owner", "u-canary"].iter().all(|user| {
                fresh_for(r, user, FrameScope::Machine) && fresh_for(r, user, FrameScope::Session)
            })
        })
        .await;
    let after = &recorded.grants()[before..];
    assert!(
        after
            .iter()
            .all(|grant| grant.grantee_user_id != "u-sharee"),
        "the revoked user was sealed a rotated key"
    );
    let new_machine = latest_key(
        &recorded,
        "u-canary",
        FrameScope::Machine,
        None,
        &canary.secret_key,
    )
    .expect("the canary can open the rotated machine key");
    let new_session = latest_key(
        &recorded,
        "u-canary",
        FrameScope::Session,
        Some("s-1"),
        &canary.secret_key,
    )
    .expect("the canary can open the rotated session key");
    assert_ne!(new_machine, old_machine, "the machine key was not rotated");
    assert_ne!(new_session, old_session, "the session key was not rotated");
    assert_eq!(
        latest_key(
            &recorded,
            "u-owner",
            FrameScope::Machine,
            None,
            &h.rest.owner.secret_key
        ),
        Some(new_machine.clone()),
        "the owner holds the same rotated machine key"
    );

    // What the machine seals next: a reply on the machine scope and an event on the session scope.
    let frames_before = recorded.frames().len();
    *h.host.echo.lock().expect("echo") = Some(DaemonEvent::SessionListResult(
        cadre_protocol::generated::SessionListResult {
            r#type: cadre_protocol::generated::SessionListResult::TYPE.to_owned(),
            sessions: vec![summary("s-1")],
        },
    ));
    common::deliver(
        &h,
        "m-rotate",
        &new_machine,
        serde_json::json!({ "type": "session.list" }),
        Some("u-canary"),
    );
    h.host
        .broadcast(&DaemonEvent::SessionLifecycle(SessionLifecycle {
            change: SessionLifecycleChange::Created,
            request_id: None,
            session_id: "s-1".to_owned(),
            summary: summary("s-1"),
            r#type: SessionLifecycle::TYPE.to_owned(),
        }));
    let recorded = h
        .relay
        .wait_for(
            "a machine frame and a session frame after the rotation",
            |r| {
                let frames = &r.frames()[frames_before.min(r.frames().len())..];
                frames.iter().any(|f| f.scope == FrameScope::Machine)
                    && frames.iter().any(|f| f.scope == FrameScope::Session)
            },
        )
        .await;
    for frame in &recorded.frames()[frames_before..] {
        let sealed = cadre_crypto::Sealed {
            nonce: frame.nonce.clone(),
            ciphertext: frame.ciphertext.clone(),
        };
        let (old, new) = match frame.scope {
            FrameScope::Machine => (&old_machine, &new_machine),
            FrameScope::Session => (&old_session, &new_session),
        };
        assert!(
            cadre_crypto::secretbox_open(&sealed, old).is_none(),
            "a {:?} frame sealed after the revocation opens under the revoked user's key",
            frame.scope
        );
        let plain = cadre_crypto::secretbox_open(&sealed, new).unwrap_or_else(|| {
            panic!(
                "a {:?} frame did not open under the rotated key",
                frame.scope
            )
        });
        if frame.scope == FrameScope::Machine {
            let event: serde_json::Value = serde_json::from_str(&plain).expect("machine reply");
            assert_eq!(event["type"], "session.list.result");
            assert_eq!(event["sessions"][0]["machineId"], "m-rotate");
        }
    }
}

/// **Guard case.** A grantee's command sealed before its rotated grant arrived is still accepted
/// for the grace period -- a revocation of somebody else must not swallow it -- and a revocation
/// naming a user who never held a key rotates nothing.
#[tokio::test]
async fn a_rotation_still_accepts_a_command_under_the_retired_key_and_skips_keyless_users() {
    let h = harness("m-grace", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let old_machine = common::machine_key(&recorded, &h.rest.owner.secret_key);

    // A user who holds nothing here: no rotation. The canary share behind it is the barrier.
    let before = h.relay.recorded().grants().len();
    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-grace", "userId": "u-stranger" }),
    );
    share_live(&h, "m-grace", "u-sharee").await;
    let recorded = h.relay.recorded();
    assert!(
        recorded.grants()[before..]
            .iter()
            .all(|grant| grant.grantee_user_id == "u-sharee"),
        "revoking a user with no keys re-sealed keys to others"
    );

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-grace", "userId": "u-sharee" }),
    );
    let before = recorded.grants().len();
    h.relay
        .wait_for("the rotated owner grant", |r| {
            r.grants()[before.min(r.grants().len())..]
                .iter()
                .any(|grant| {
                    grant.grantee_user_id == "u-owner" && grant.scope == FrameScope::Machine
                })
        })
        .await;

    common::deliver(
        &h,
        "m-grace",
        &old_machine,
        serde_json::json!({ "type": "session.list" }),
        Some("u-owner"),
    );
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while !h.host.commands().iter().any(|command| {
        matches!(
            command,
            cadre_protocol::generated::ClientCommand::SessionList(_)
        )
    }) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "a command sealed under the retired machine key was refused during the grace period"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

/// **Exploit case** (independent review of #870). A revoked user's frame is not dispatched at all,
/// whatever key it is sealed under and whichever path it arrived by -- including one the relay routed
/// before its room re-check ran, and one under a key still in its retirement grace. Before the fix a
/// read such as `session.attach` or `session.list` from them still reached the daemon, since a
/// retracted role blocks writes only, and could re-create the attachment the relay had just retired.
#[tokio::test]
async fn nothing_from_a_revoked_user_is_dispatched() {
    let h = harness("m-deaf", vec![summary("s-1")], |_| {}).await;
    let recorded = h
        .relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let old_machine = common::machine_key(&recorded, &h.rest.owner.secret_key);
    share_live(&h, "m-deaf", "u-sharee").await;
    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-deaf", "userId": "u-sharee" }),
    );
    let before = h.relay.recorded().grants().len();
    let recorded = h
        .relay
        .wait_for("the rotated owner grant", |r| {
            r.grants()[before.min(r.grants().len())..]
                .iter()
                .any(|grant| {
                    grant.grantee_user_id == "u-owner" && grant.scope == FrameScope::Machine
                })
        })
        .await;
    let new_machine = latest_key(
        &recorded,
        "u-owner",
        FrameScope::Machine,
        None,
        &h.rest.owner.secret_key,
    )
    .expect("the owner opens the rotated key");

    // The revoked user, under the retired key and under the new one; then the owner as the barrier.
    for key in [&old_machine, &new_machine] {
        common::deliver(
            &h,
            "m-deaf",
            key,
            serde_json::json!({ "type": "session.list" }),
            Some("u-sharee"),
        );
    }
    common::deliver(
        &h,
        "m-deaf",
        &new_machine,
        serde_json::json!({ "type": "session.list" }),
        Some("u-owner"),
    );
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while h.host.connection_ids().is_empty() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the owner's command never arrived"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let dispatched = h.host.connection_ids();
    assert!(
        dispatched.iter().all(|id| !id.contains("u-sharee")),
        "a revoked user's frame was dispatched: {dispatched:?}"
    );
}
