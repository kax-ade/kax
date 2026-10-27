//! The relay as a grantee in a trusted workspace (issue #980).
//!
//! `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md` §2. The relay offers itself on
//! `GET /machines/{id}/owner` as `relayGrantee`; the daemon seals to it only when the offer names
//! the workspace the binding was enrolled into, never lets a share event remove it, and rotates
//! every key when the offer disappears.
//!
//! Each test below was run red against the mutation named beside it:
//!
//! | test | mutation |
//! |---|---|
//! | `the_relay_is_sealed_every_key_when_it_offers_for_this_workspace` | `Grantees::iter` without the relay chain |
//! | `a_relay_offer_for_another_workspace_is_ignored` | the workspace comparison in `relay_grantee_of` removed |
//! | `a_binding_with_no_workspace_never_seals_to_the_relay` | the same |
//! | `a_withdrawn_relay_offer_rotates_every_key` | `RelayChange::Removed` made a no-op |
//! | `a_revocation_naming_the_relay_grantee_is_ignored` | `Grantees::revoke` clears the relay slot when named |
//! | `a_sharee_revocation_rotates_keys_to_the_relay_too` | `Grantees::iter` without the relay chain |
//! | `a_replaced_relay_key_rotates_every_key` | `RelayChange::Replaced` folded back into `Sealed` |
//! | `a_relay_grantee_offered_later_asks_for_archive_wraps_without_rotating` | the `Sealed` call in `apply_relay_wanted` removed |
//! | `archive_keys_follow_the_relay_grantee` | the connect-time `Sealed` call, then the `Removed` and `Replaced` calls in `apply_relay_wanted`, each removed in turn |

mod common;

use std::sync::Arc;
use std::time::Duration;

use cadre_crypto::{generate_signing_key_pair, SigningKeyPairB64};
use cadre_forwarder::RELAY_GRANTEE_USER_ID;
use cadre_protocol::generated::{FrameScope, KeyGrant};

use common::{harness_with_rest, open_grant, summary, Recorded, StubRest};

const RELAY_DEVICE: &str = "relay:0123456789abcdef";

fn owner_answer(rest: &StubRest, relay: Option<(&SigningKeyPairB64, &str)>) -> serde_json::Value {
    let mut answer = serde_json::json!({
        "userId": rest.owner_user_id,
        "publicKey": rest.owner.public_key,
        "displayName": "Owner",
    });
    if let Some((pair, workspace)) = relay {
        answer["relayGrantee"] = serde_json::json!({
            "userId": RELAY_GRANTEE_USER_ID,
            "deviceId": RELAY_DEVICE,
            "publicKey": pair.public_key,
            "workspaceId": workspace,
        });
    }
    answer
}

fn offer(rest: &Arc<StubRest>, relay: Option<(&SigningKeyPairB64, &str)>) {
    *rest.owner_answer.lock().expect("owner answer") = Some(owner_answer(rest, relay));
}

fn relay_grants(recorded: &Recorded) -> Vec<KeyGrant> {
    recorded
        .grants()
        .into_iter()
        .filter(|grant| grant.grantee_user_id == RELAY_GRANTEE_USER_ID)
        .collect()
}

fn latest(recorded: &Recorded, user: &str, scope: FrameScope, secret: &str) -> Option<String> {
    recorded
        .grants()
        .iter()
        .rev()
        .find(|grant| grant.grantee_user_id == user && grant.scope == scope)
        .and_then(|grant| open_grant(grant, secret))
}

#[tokio::test]
async fn the_relay_is_sealed_every_key_when_it_offers_for_this_workspace() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-held",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |options| options.workspace_id = Some("w-trusted".to_owned()),
    )
    .await;
    let recorded = h
        .relay
        .wait_for("a machine and a session grant for the relay", |r| {
            let grants = relay_grants(r);
            grants.iter().any(|g| g.scope == FrameScope::Machine)
                && grants.iter().any(|g| g.scope == FrameScope::Session)
        })
        .await;
    for grant in relay_grants(&recorded) {
        assert_eq!(grant.grantee_device_id.as_deref(), Some(RELAY_DEVICE));
        assert_eq!(
            grant.sender_public_key, h.machine.public_key,
            "a relay grant is sealed by the machine, so the relay can authenticate it"
        );
        let opened = open_grant(&grant, &relay.secret_key).expect("the relay key opens its grant");
        let owners = latest(&recorded, "u-owner", grant.scope, &h.rest.owner.secret_key);
        assert_eq!(
            Some(opened),
            owners,
            "the relay holds the key the owner holds"
        );
    }
}

#[tokio::test]
async fn a_relay_offer_for_another_workspace_is_ignored() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-other-ws",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-somebody-else"))),
        |options| options.workspace_id = Some("w-enrolled".to_owned()),
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the owner's session grant", |r| {
            r.grants()
                .iter()
                .any(|g| g.grantee_user_id == "u-owner" && g.scope == FrameScope::Session)
        })
        .await;
    assert!(
        relay_grants(&recorded).is_empty(),
        "a relay offering itself for a workspace this machine was not enrolled into was sealed to"
    );
    common::wait_for_log(&h, "the ignored-offer line", |line| {
        line.contains("ignored the relay's offer")
    })
    .await;
}

#[tokio::test]
async fn a_binding_with_no_workspace_never_seals_to_the_relay() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-no-ws",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |_| {},
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the owner's session grant", |r| {
            r.grants()
                .iter()
                .any(|g| g.grantee_user_id == "u-owner" && g.scope == FrameScope::Session)
        })
        .await;
    assert!(relay_grants(&recorded).is_empty());
}

#[tokio::test]
async fn a_withdrawn_relay_offer_rotates_every_key() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-withdrawn",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the relay's machine grant", |r| {
            relay_grants(r)
                .iter()
                .any(|g| g.scope == FrameScope::Machine)
        })
        .await;
    let held = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Machine,
        &relay.secret_key,
    )
    .expect("the relay holds the machine key");
    let relay_before = relay_grants(&recorded).len();

    offer(&h.rest, None);
    let recorded = h
        .relay
        .wait_for("a rotated machine key for the owner", |r| {
            latest(r, "u-owner", FrameScope::Machine, &h.rest.owner.secret_key)
                .is_some_and(|key| key != held)
        })
        .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let recorded = {
        let _ = recorded;
        h.relay.recorded()
    };
    assert_eq!(
        relay_grants(&recorded).len(),
        relay_before,
        "the relay was sealed a key after it stopped holding this machine's keys"
    );
    let owners = latest(
        &recorded,
        "u-owner",
        FrameScope::Session,
        &h.rest.owner.secret_key,
    )
    .expect("the owner holds a session key");
    let relays_session = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Session,
        &relay.secret_key,
    )
    .expect("the relay held the old session key");
    assert_ne!(owners, relays_session, "the session key was not rotated");
}

/// A `share.revoked` naming the relay's reserved id is not a revocation. It is checked through a
/// path that does **not** re-read the owner answer -- `republish_session_key` does, and would quietly
/// restore a relay grantee the revocation had wrongly dropped, hiding the bug.
#[tokio::test]
async fn a_revocation_naming_the_relay_grantee_is_ignored() {
    use cadre_protocol::generated::{DaemonEvent, SessionLifecycle, SessionLifecycleChange};
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-revoke",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |options| options.workspace_id = Some("w-trusted".to_owned()),
    )
    .await;
    h.relay
        .wait_for("the relay's machine grant", |r| {
            relay_grants(r)
                .iter()
                .any(|g| g.scope == FrameScope::Machine)
        })
        .await;
    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-relay-revoke", "userId": RELAY_GRANTEE_USER_ID }),
    );
    // `revoke_sharee` retracts the role unconditionally, so this is the moment it has run.
    let revoked = || {
        h.host
            .log
            .lock()
            .expect("log")
            .revoked_roles
            .iter()
            .any(|user| user == RELAY_GRANTEE_USER_ID)
    };
    for _ in 0..200 {
        if revoked() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Otherwise the new session below could be sealed before the revocation ran, and pass for that
    // reason rather than because the revocation was ignored.
    assert!(
        revoked(),
        "the share.revoked naming the relay grantee was never handled"
    );
    h.host
        .sessions
        .lock()
        .expect("sessions")
        .push(summary("s-2"));
    h.host
        .broadcast(&DaemonEvent::SessionLifecycle(SessionLifecycle {
            change: SessionLifecycleChange::Created,
            request_id: None,
            session_id: "s-2".to_owned(),
            summary: summary("s-2"),
            r#type: SessionLifecycle::TYPE.to_owned(),
        }));
    h.relay
        .wait_for("the owner's grant for the new session", |r| {
            r.grants()
                .iter()
                .any(|g| g.grantee_user_id == "u-owner" && g.session_id.as_deref() == Some("s-2"))
        })
        .await;
    // Waited for, not sampled beside the owner's: `publish_grant` seals to each grantee in turn and
    // the relay comes last (`Grantees::iter`), so its box is a separate frame that can land just
    // after the owner's -- which on Linux it reliably did, failing this test with the product
    // correct. A dropped relay grantee still fails it: nothing more is recorded, and the wait times
    // out on idleness.
    h.relay
        .wait_for(
            "the relay's grant for the new session -- if it never comes, a share.revoked naming \
             the relay's reserved id stopped the relay holding new keys",
            |r| {
                relay_grants(r)
                    .iter()
                    .any(|g| g.session_id.as_deref() == Some("s-2"))
            },
        )
        .await;
}

#[tokio::test]
async fn a_sharee_revocation_rotates_keys_to_the_relay_too() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-rotate",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |options| options.workspace_id = Some("w-trusted".to_owned()),
    )
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    let sharee = generate_signing_key_pair();
    h.relay.push(
        "share",
        serde_json::json!({
            "machineId": "m-relay-rotate", "userId": "u-sharee", "role": "collaborator",
            "publicKey": sharee.public_key, "displayName": "u-sharee",
        }),
    );
    let recorded = h
        .relay
        .wait_for("the sharee's machine grant", |r| {
            r.grants()
                .iter()
                .any(|g| g.grantee_user_id == "u-sharee" && g.scope == FrameScope::Machine)
        })
        .await;
    let old = latest(
        &recorded,
        "u-sharee",
        FrameScope::Machine,
        &sharee.secret_key,
    )
    .expect("the sharee holds the machine key");

    h.relay.push(
        "share.revoked",
        serde_json::json!({ "machineId": "m-relay-rotate", "userId": "u-sharee" }),
    );
    let recorded = h
        .relay
        .wait_for("a rotated machine key for the relay", |r| {
            latest(
                r,
                RELAY_GRANTEE_USER_ID,
                FrameScope::Machine,
                &relay.secret_key,
            )
            .is_some_and(|key| key != old)
        })
        .await;
    let relays = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Machine,
        &relay.secret_key,
    );
    let owners = latest(
        &recorded,
        "u-owner",
        FrameScope::Machine,
        &h.rest.owner.secret_key,
    );
    assert_eq!(
        relays, owners,
        "the relay can serve remaining readers the rotated key"
    );
}

/// Codex review of #980 PR 1, finding 1: a **replaced** relay key is how an operator retires a
/// compromised one, so the old key must open nothing sealed afterwards. Re-sealing the existing
/// scope keys to the new relay key would leave them unchanged, and the old key would keep reading
/// every frame. Mutation: `RelayChange::Replaced` folded back into `Sealed`.
#[tokio::test]
async fn a_replaced_relay_key_rotates_every_key() {
    let old_relay = generate_signing_key_pair();
    let new_relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-replaced",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&old_relay, "w-trusted"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the old relay key's machine and session grants", |r| {
            let grants = relay_grants(r);
            grants.iter().any(|g| g.scope == FrameScope::Machine)
                && grants.iter().any(|g| g.scope == FrameScope::Session)
        })
        .await;
    let old_machine = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Machine,
        &old_relay.secret_key,
    )
    .expect("the old relay key holds the machine key");
    let old_session = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Session,
        &old_relay.secret_key,
    )
    .expect("the old relay key holds the session key");

    offer(&h.rest, Some((&new_relay, "w-trusted")));
    let recorded = h
        .relay
        .wait_for("rotated keys sealed to the new relay key", |r| {
            latest(
                r,
                RELAY_GRANTEE_USER_ID,
                FrameScope::Machine,
                &new_relay.secret_key,
            )
            .is_some_and(|key| key != old_machine)
                && latest(
                    r,
                    RELAY_GRANTEE_USER_ID,
                    FrameScope::Session,
                    &new_relay.secret_key,
                )
                .is_some_and(|key| key != old_session)
        })
        .await;
    let owners_machine = latest(
        &recorded,
        "u-owner",
        FrameScope::Machine,
        &h.rest.owner.secret_key,
    );
    assert_ne!(
        owners_machine.as_deref(),
        Some(old_machine.as_str()),
        "the owner still uses the key the retired relay key holds"
    );
}

/// Design §7 / Codex finding 2: `/owner` conceals an owner with no live device, so a withdrawal made
/// then is read from `/relay-key`. An explicit "no key here" rotates; an outage changes nothing.
#[tokio::test]
async fn a_withdrawal_is_seen_even_when_the_owner_lookup_is_concealed() {
    use std::sync::atomic::Ordering;
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-concealed",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-trusted"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the relay's machine grant", |r| {
            relay_grants(r)
                .iter()
                .any(|g| g.scope == FrameScope::Machine)
        })
        .await;
    let held = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Machine,
        &relay.secret_key,
    )
    .expect("the relay holds the machine key");

    // The owner revokes their last device; then the relay key is withdrawn -- during an outage.
    h.rest.owner_concealed.store(true, Ordering::SeqCst);
    h.rest.relay_key_absent_status.store(503, Ordering::SeqCst);
    let before = h.relay.recorded().grants().len();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        h.relay.recorded().grants().len(),
        before,
        "an outage on /relay-key was read as a withdrawal and rotated"
    );

    // A bare 404 -- a proxy, or a relay too old for the route -- is not a withdrawal either.
    h.rest.relay_key_absent_status.store(404, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        h.relay.recorded().grants().len(),
        before,
        "a bare 404 on /relay-key was read as a withdrawal and rotated"
    );

    // The relay answers: it holds no key for this machine. The daemon rotates, and the relay is not
    // sealed the new key.
    h.rest.relay_key_absent_status.store(200, Ordering::SeqCst);
    common::wait_for_log(&h, "the withdrawal line", |line| {
        line.contains("/relay-key says the relay holds no key")
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let recorded = h.relay.recorded();
    let after: Vec<_> = recorded.grants()[before..].to_vec();
    assert!(
        after
            .iter()
            .all(|g| g.grantee_user_id != RELAY_GRANTEE_USER_ID),
        "the withdrawn relay key was sealed a rotated key"
    );
    let rotated = after
        .iter()
        .rev()
        .find(|g| g.scope == FrameScope::Machine && g.grantee_user_id == "u-owner")
        .and_then(|g| open_grant(g, &h.rest.owner.secret_key))
        .expect("the owner was sealed a rotated machine key");
    assert_ne!(rotated, held, "the machine key was not rotated");
}

/// Codex review of #980 PR 2, finding 2: with `/owner` concealed, a **replaced** relay key read from
/// `/relay-key` rotates every key and seals the new key, exactly as a replacement through `/owner`.
#[tokio::test]
async fn a_replacement_is_seen_even_when_the_owner_lookup_is_concealed() {
    use std::sync::atomic::Ordering;
    let old_relay = generate_signing_key_pair();
    let new_relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-concealed-replaced",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&old_relay, "w-trusted"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    let recorded = h
        .relay
        .wait_for("the old relay key's machine grant", |r| {
            relay_grants(r)
                .iter()
                .any(|g| g.scope == FrameScope::Machine)
        })
        .await;
    let held = latest(
        &recorded,
        RELAY_GRANTEE_USER_ID,
        FrameScope::Machine,
        &old_relay.secret_key,
    )
    .expect("the old relay key holds the machine key");

    *h.rest.relay_key_workspace.lock().expect("workspace") = "w-trusted".to_owned();
    *h.rest.relay_key.lock().expect("relay key") = Some(new_relay.public_key.clone());
    h.rest.owner_concealed.store(true, Ordering::SeqCst);
    let recorded = h
        .relay
        .wait_for("a rotated machine key sealed to the new relay key", |r| {
            latest(
                r,
                RELAY_GRANTEE_USER_ID,
                FrameScope::Machine,
                &new_relay.secret_key,
            )
            .is_some_and(|key| key != held)
        })
        .await;
    let owners = latest(
        &recorded,
        "u-owner",
        FrameScope::Machine,
        &h.rest.owner.secret_key,
    );
    assert_ne!(
        owners.as_deref(),
        Some(held.as_str()),
        "the retired relay key still holds the live key"
    );
}

/// Archive keys are the archiver's, so the forwarder hands each relay change to its host (#980,
/// design note 2026-10-26 addendum E): an offer asks for a relay wrap of the current epoch, a
/// replacement and a withdrawal ask for a rotation. `relay_archive_grantee` names the binding's
/// workspace, and nothing once the offer is gone.
#[tokio::test]
async fn archive_keys_follow_the_relay_grantee() {
    let first = generate_signing_key_pair();
    let second = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-archive",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&first, "w-trusted"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    let refreshes = |h: &common::Harness| {
        h.host
            .log
            .lock()
            .expect("log")
            .archive_relay_refreshes
            .clone()
    };
    let wait_until = |h: &common::Harness, want: Vec<bool>, what: &'static str| {
        let h_host = Arc::clone(&h.host);
        async move {
            for _ in 0..200 {
                if h_host.log.lock().expect("log").archive_relay_refreshes == want {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!(
                "timed out waiting for {what}: {:?}",
                h_host.log.lock().expect("log").archive_relay_refreshes
            );
        }
    };

    wait_until(&h, vec![false], "the archive wrap for a new relay grantee").await;
    let grantee = h
        .forwarder
        .relay_archive_grantee()
        .expect("a relay grantee");
    assert_eq!(grantee.public_key, first.public_key);
    assert_eq!(grantee.workspace_id, "w-trusted");

    offer(&h.rest, Some((&second, "w-trusted")));
    wait_until(
        &h,
        vec![false, true],
        "an archive rotation for a replaced relay key",
    )
    .await;
    assert_eq!(
        h.forwarder.relay_archive_grantee().map(|g| g.public_key),
        Some(second.public_key.clone())
    );

    offer(&h.rest, None);
    wait_until(
        &h,
        vec![false, true, true],
        "an archive rotation for a withdrawn relay key",
    )
    .await;
    assert_eq!(h.forwarder.relay_archive_grantee(), None);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        refreshes(&h),
        vec![false, true, true],
        "an unchanged offer asked again"
    );
}

/// A binding with no relay grantee never asks for an archive relay wrap.
#[tokio::test]
async fn no_relay_grantee_never_touches_archive_keys() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-archive-none",
        vec![summary("s-1")],
        |rest| offer(rest, Some((&relay, "w-elsewhere"))),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(h
        .host
        .log
        .lock()
        .expect("log")
        .archive_relay_refreshes
        .is_empty());
    assert_eq!(h.forwarder.relay_archive_grantee(), None);
}

/// A relay grantee offered while the uplink is up (not at connect) also asks for a wrap of the
/// current archive epochs, without a rotation.
#[tokio::test]
async fn a_relay_grantee_offered_later_asks_for_archive_wraps_without_rotating() {
    let relay = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-relay-archive-later",
        vec![summary("s-1")],
        |rest| offer(rest, None),
        |options| {
            options.workspace_id = Some("w-trusted".to_owned());
            options.grantee_refresh_interval = Some(Duration::from_millis(25));
        },
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(h
        .host
        .log
        .lock()
        .expect("log")
        .archive_relay_refreshes
        .is_empty());
    offer(&h.rest, Some((&relay, "w-trusted")));
    for _ in 0..200 {
        if !h
            .host
            .log
            .lock()
            .expect("log")
            .archive_relay_refreshes
            .is_empty()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        h.host.log.lock().expect("log").archive_relay_refreshes,
        vec![false]
    );
}
