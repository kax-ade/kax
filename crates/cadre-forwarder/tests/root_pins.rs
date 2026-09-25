//! Issue #924: the daemon seals scope keys only to device keys the account root certified, checked
//! against a root **this machine pinned**, not one the relay reports today.
//!
//! | case | red without |
//! |---|---|
//! | `a_relay_injected_sharee_device_receives_no_grant` | sharee admission (`admit_share`) |
//! | `a_strict_sharee_pin_refuses_an_uncertified_device_even_alone` | the sticky strictness of a first-use pin |
//! | `a_legitimate_new_device_of_the_same_sharee_is_accepted` | (guards against over-refusal) |
//! | `a_changed_sharee_root_is_refused_and_reported` | the sharee pin |
//! | `a_legacy_binding_pins_the_owner_root_on_first_use_and_refuses_a_changed_one` | the owner first-use pin |
//! | `a_legacy_binding_refuses_a_relay_that_swaps_in_another_owner` | keying the owner's pin per binding, not per reported id |
//! | `a_first_use_pin_survives_a_restart` | the file store |
//! | `a_share_naming_the_owner_is_ignored` | refusing owner-named shares |
//! | `an_uncertified_push_for_a_strict_sharee_defers_to_the_share_list` | re-reading the list instead of applying a refused push |
//! | `a_relay_that_moves_the_owner_cannot_then_share_to_the_real_owner` | pinning the owner's root by user id too |
//! | `turning_strict_prunes_a_held_uncertified_device_even_if_the_refresh_fails` | pruning on a refused push |
//! | `a_reported_owner_id_is_not_pinned_without_a_certificate` | binding an owner id only on a verified certificate |

mod common;

use cadre_crypto::{b64_encode, generate_signing_key_pair, sign_detached, SigningKeyPairB64};
use cadre_forwarder::device_cert::canonical_cert_json;
use cadre_forwarder::{FileRootPins, RootPinStore};
use cadre_protocol::generated::{DeviceCertBody, FrameScope, KeyGrant};
use common::{harness, harness_with_rest, summary, wait_for_log, Harness};
use serde_json::{json, Value};
use std::sync::Arc;

/// A device row whose certificate `root` genuinely signed, for `user_id`'s device `id` holding
/// `device`'s key.
fn certified(
    root: &SigningKeyPairB64,
    user_id: &str,
    id: &str,
    device: &SigningKeyPairB64,
) -> Value {
    let cert = DeviceCertBody {
        user_id: user_id.into(),
        device_id: id.into(),
        device_public_key: device.public_key.clone(),
        upk: root.public_key.clone(),
        issued_at: "2026-09-25T12:00:00.000Z".into(),
    };
    let sig = sign_detached(
        &b64_encode(canonical_cert_json(&cert).as_bytes()),
        &root.secret_key,
    )
    .expect("sign");
    json!({
        "deviceId": id, "publicKey": device.public_key,
        "cert": serde_json::to_value(&cert).expect("a cert serializes"), "sig": sig,
    })
}

fn uncertified(id: &str, device: &SigningKeyPairB64) -> Value {
    json!({ "deviceId": id, "publicKey": device.public_key })
}

fn share_push(
    h: &Harness,
    machine_id: &str,
    root: Option<&SigningKeyPairB64>,
    devices: Vec<Value>,
) {
    let first_key = devices
        .first()
        .and_then(|d| d.get("publicKey"))
        .cloned()
        .unwrap_or(Value::String(String::new()));
    let mut share = json!({
        "machineId": machine_id, "userId": "u-two", "role": "collaborator",
        "publicKey": first_key, "displayName": "Two", "devices": devices,
    });
    if let Some(root) = root {
        share["upk"] = Value::String(root.public_key.clone());
    }
    // Listed as well as pushed, as a real relay does: a republish re-reads `GET /shares`, and a
    // sharee missing from it is a revocation.
    *h.rest.shares.lock().expect("shares mutex") =
        vec![serde_json::from_value(share.clone()).expect("a share parses")];
    h.relay.push("share", share);
}

fn grants_to(grants: &[KeyGrant], device_id: &str) -> Vec<KeyGrant> {
    grants
        .iter()
        .filter(|grant| grant.grantee_device_id.as_deref() == Some(device_id))
        .cloned()
        .collect()
}

/// Rotate `s-1` and republish it, so every grantee the map holds is sealed the new key, then wait
/// until `witness` has it. A device that was *not* sealed to by then is not in the map: the
/// republish walks the whole map in one pass under the sealing lock.
async fn rotate_and_wait(h: &Harness, witness: &str) {
    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(7));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    h.relay
        .wait_for("the rotated key reaching the witness device", |r| {
            r.grants().iter().any(|grant| {
                grant.grantee_device_id.as_deref() == Some(witness)
                    && grant.scope == FrameScope::Session
                    && grant.key_id == Some(7)
            })
        })
        .await;
    // The whole pass went out on one socket; give the stub a moment to record the rest of it.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
}

/// **The attack the issue names.** A relay adds rows to a sharee's device list: one with no
/// certificate, and one carrying a genuine certificate beside a key the relay holds. Neither may be
/// sealed to; the sharee's real, certified device still is.
#[tokio::test]
async fn a_relay_injected_sharee_device_receives_no_grant() {
    let root = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness("m-inject", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    let genuine = certified(&root, "u-two", "d-laptop", &laptop);
    let mut swapped = genuine.clone();
    swapped["deviceId"] = json!("d-swap");
    swapped["publicKey"] = json!(relay_key.public_key);
    share_push(
        &h,
        "m-inject",
        Some(&root),
        vec![genuine, uncertified("d-evil", &relay_key), swapped],
    );
    // Sealed to without any rotation: a new sharee's first push, deferred to the list because part
    // of it was refused, still ends with their genuine device holding the current keys.
    h.relay
        .wait_for(
            "the genuine device's machine grant, with no rotation",
            |r| {
                grants_to(&r.grants(), "d-laptop")
                    .iter()
                    .any(|grant| grant.scope == FrameScope::Machine)
            },
        )
        .await;
    rotate_and_wait(&h, "d-laptop").await;

    let grants = h.relay.recorded().grants();
    assert!(
        grants_to(&grants, "d-evil").is_empty(),
        "an uncertified injected device was sealed to"
    );
    assert!(
        grants_to(&grants, "d-swap").is_empty(),
        "a key beside another device's certificate was sealed to"
    );
    assert!(
        h.forwarder
            .trust_alerts()
            .iter()
            .any(|line| line.contains("refusing to seal") && line.contains("d-evil")),
        "the refusal must reach the owner: {:?}",
        h.forwarder.trust_alerts()
    );
}

/// **Omission cannot downgrade a pin.** Once a sharee's device has verified against the pinned
/// root, the pin is strict: a later answer that leaves the certified rows out and lists only an
/// uncertified key is refused, rather than read as "this account certifies nothing yet".
#[tokio::test]
async fn a_strict_sharee_pin_refuses_an_uncertified_device_even_alone() {
    let root = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness("m-omit", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    share_push(
        &h,
        "m-omit",
        Some(&root),
        vec![certified(&root, "u-two", "d-laptop", &laptop)],
    );
    h.relay
        .wait_for("the sharee's certified device sealed to", |r| {
            !grants_to(&r.grants(), "d-laptop").is_empty()
        })
        .await;

    // The relay now lists only a key it holds, and no certificate anywhere in the answer.
    share_push(
        &h,
        "m-omit",
        Some(&root),
        vec![uncertified("d-evil", &relay_key)],
    );
    wait_for_log(&h, "the refusal", |line| {
        line.contains("refusing to seal") && line.contains("d-evil")
    })
    .await;
    rotate_and_wait_owner(&h).await;
    assert!(
        grants_to(&h.relay.recorded().grants(), "d-evil").is_empty(),
        "an uncertified key was sealed to after the account had shown a certified device"
    );
}

/// The fix must not over-refuse: a second device the sharee enrols, certified by the same root, is
/// sealed to like the first.
#[tokio::test]
async fn a_legitimate_new_device_of_the_same_sharee_is_accepted() {
    let root = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let desktop = generate_signing_key_pair();
    let h = harness("m-new-device", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    share_push(
        &h,
        "m-new-device",
        Some(&root),
        vec![certified(&root, "u-two", "d-laptop", &laptop)],
    );
    h.relay
        .wait_for("the first device sealed to", |r| {
            !grants_to(&r.grants(), "d-laptop").is_empty()
        })
        .await;
    share_push(
        &h,
        "m-new-device",
        Some(&root),
        vec![
            certified(&root, "u-two", "d-laptop", &laptop),
            certified(&root, "u-two", "d-desktop", &desktop),
        ],
    );
    let recorded = h
        .relay
        .wait_for("the new device sealed to", |r| {
            grants_to(&r.grants(), "d-desktop")
                .iter()
                .any(|grant| grant.scope == FrameScope::Session)
        })
        .await;
    for grant in grants_to(&recorded.grants(), "d-desktop") {
        assert!(common::open_grant(&grant, &desktop.secret_key).is_some());
    }
    assert!(
        h.forwarder.trust_alerts().is_empty(),
        "{:?}",
        h.forwarder.trust_alerts()
    );
}

/// A relay that swaps the sharee's root -- and serves a device genuinely certified by the new one --
/// is refused, logged and reported, because the pin is the first root this machine saw.
#[tokio::test]
async fn a_changed_sharee_root_is_refused_and_reported() {
    let root = generate_signing_key_pair();
    let substitute = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness("m-root-swap", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    share_push(
        &h,
        "m-root-swap",
        Some(&root),
        vec![certified(&root, "u-two", "d-laptop", &laptop)],
    );
    h.relay
        .wait_for("the genuine device sealed to", |r| {
            !grants_to(&r.grants(), "d-laptop").is_empty()
        })
        .await;

    share_push(
        &h,
        "m-root-swap",
        Some(&substitute),
        vec![
            certified(&root, "u-two", "d-laptop", &laptop),
            certified(&substitute, "u-two", "d-relay", &relay_key),
        ],
    );
    wait_for_log(&h, "the root mismatch", |line| {
        line.contains("sharee root") && line.contains("not the one this machine pinned")
    })
    .await;
    rotate_and_wait(&h, "d-laptop").await;

    assert!(
        grants_to(&h.relay.recorded().grants(), "d-relay").is_empty(),
        "a device certified by a substituted root was sealed to"
    );
    let alerts = h.forwarder.trust_alerts();
    assert!(
        alerts
            .iter()
            .any(|line| line.contains("not the one this machine pinned")),
        "{alerts:?}"
    );
    // Key material never reaches the owner's screen.
    for line in &alerts {
        assert!(
            !line.contains(&root.public_key) && !line.contains(&substitute.public_key),
            "{line}"
        );
    }
}

fn owner_answer(owner: &SigningKeyPairB64, root: &SigningKeyPairB64, devices: Vec<Value>) -> Value {
    json!({
        "userId": "u-owner", "publicKey": owner.public_key, "devices": devices,
        "displayName": "Owner", "upk": root.public_key,
    })
}

/// **The owner half.** A binding paired before enrolment pinning has no pin, and used to verify
/// certificates against whatever root the relay reported on each read -- so the relay chose both
/// the root and the device it certified. Now the first reported root is pinned, and a later one is
/// refused.
#[tokio::test]
async fn a_legacy_binding_pins_the_owner_root_on_first_use_and_refuses_a_changed_one() {
    let root = generate_signing_key_pair();
    let substitute = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let owner_device = Arc::new(std::sync::Mutex::new(None::<SigningKeyPairB64>));
    let slot = Arc::clone(&owner_device);
    let h = harness_with_rest(
        "m-legacy",
        vec![summary("s-1")],
        move |rest| {
            *slot.lock().expect("slot") = Some(rest.owner.clone());
            *rest.owner_answer.lock().expect("owner answer") = Some(owner_answer(
                &rest.owner,
                &root,
                vec![certified(&root, "u-owner", "d-first", &rest.owner)],
            ));
        },
        // Legacy: nothing pinned at enrolment.
        |options| assert!(options.pinned_owner_root.is_none()),
    )
    .await;
    h.relay
        .wait_for("the owner's first grant", |r| {
            !grants_to(&r.grants(), "d-first").is_empty()
        })
        .await;

    let owner = owner_device
        .lock()
        .expect("slot")
        .clone()
        .expect("owner key");
    *h.rest.owner_answer.lock().expect("owner answer") = Some(owner_answer(
        &owner,
        &substitute,
        vec![
            certified(&substitute, "u-owner", "d-first", &owner),
            certified(&substitute, "u-owner", "d-relay", &relay_key),
        ],
    ));
    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(7));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    wait_for_log(&h, "the owner root mismatch", |line| {
        line.contains("owner root") && line.contains("not the one this machine pinned")
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let grants = h.relay.recorded().grants();
    assert!(
        grants_to(&grants, "d-relay").is_empty(),
        "a device certified by a substituted owner root was sealed to"
    );
    assert!(
        !h.forwarder.trust_alerts().is_empty(),
        "the owner must be told their root changed"
    );
}

/// A relay cannot dodge the owner's first-use pin by reporting a *different owner* -- an account it
/// controls, whose own root genuinely certifies a device it holds. The owner's pin is per binding,
/// so the new account's root is a mismatch rather than a fresh first use.
#[tokio::test]
async fn a_legacy_binding_refuses_a_relay_that_swaps_in_another_owner() {
    let root = generate_signing_key_pair();
    let relay_root = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-owner-swap",
        vec![summary("s-1")],
        |rest| {
            *rest.owner_answer.lock().expect("owner answer") = Some(owner_answer(
                &rest.owner,
                &root,
                vec![certified(&root, "u-owner", "d-first", &rest.owner)],
            ));
        },
        |_| {},
    )
    .await;
    h.relay
        .wait_for("the owner's first grant", |r| {
            !grants_to(&r.grants(), "d-first").is_empty()
        })
        .await;

    *h.rest.owner_answer.lock().expect("owner answer") = Some(json!({
        "userId": "u-relay", "publicKey": relay_key.public_key, "displayName": "Owner",
        "upk": relay_root.public_key,
        "devices": [certified(&relay_root, "u-relay", "d-relay", &relay_key)],
    }));
    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(7));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    wait_for_log(&h, "the owner root mismatch", |line| {
        line.contains("owner root") && line.contains("not the one this machine pinned")
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(
        grants_to(&h.relay.recorded().grants(), "d-relay").is_empty(),
        "a relay-substituted owner account was sealed to"
    );
}

/// A first-use pin is only worth anything if a restart does not forget it: otherwise the relay
/// simply waits for the next one. Two forwarders over one pin file stand in for two daemon runs.
#[tokio::test]
async fn a_first_use_pin_survives_a_restart() {
    let dir = common::TempDir::new_public("root-pins");
    let path = dir.0.join("root_pins").join("binding-1.json");
    let root = generate_signing_key_pair();
    let substitute = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();

    {
        let pins = Arc::new(FileRootPins::new(&path));
        let h = harness("m-restart", vec![summary("s-1")], |options| {
            options.root_pins = Some(pins as Arc<dyn RootPinStore>);
        })
        .await;
        h.relay
            .wait_for("the hello snapshot", |r| r.hello().is_some())
            .await;
        share_push(
            &h,
            "m-restart",
            Some(&root),
            vec![certified(&root, "u-two", "d-laptop", &laptop)],
        );
        h.relay
            .wait_for("the sharee sealed to", |r| {
                !grants_to(&r.grants(), "d-laptop").is_empty()
            })
            .await;
        h.forwarder.stop().await;
    }
    // Read from the file itself: every store in this process shares one memory, so asking a new
    // one would not prove anything reached disk.
    let written: std::collections::BTreeMap<String, cadre_forwarder::device_cert::PinnedRoot> =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("the pin file exists"))
            .expect("the pin file parses");
    let pin = written.get("u-two").expect("the pin was written to disk");
    assert_eq!(pin.root, root.public_key);
    assert!(
        pin.strict,
        "a pin a device verified against is recorded as strict"
    );

    let pins = Arc::new(FileRootPins::new(&path));
    let h = harness("m-restart", vec![summary("s-1")], |options| {
        options.root_pins = Some(pins as Arc<dyn RootPinStore>);
    })
    .await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    share_push(
        &h,
        "m-restart",
        Some(&substitute),
        vec![certified(&substitute, "u-two", "d-relay", &relay_key)],
    );
    wait_for_log(&h, "the mismatch after a restart", |line| {
        line.contains("not the one this machine pinned")
    })
    .await;
    rotate_and_wait_owner(&h).await;
    assert!(grants_to(&h.relay.recorded().grants(), "d-relay").is_empty());
}

/// [`rotate_and_wait`] for a harness whose owner answer names no device id: wait on the owner's
/// grant by user instead.
async fn rotate_and_wait_owner(h: &Harness) {
    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(7));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    h.relay
        .wait_for("the rotated key reaching the owner", |r| {
            r.grants().iter().any(|grant| {
                grant.grantee_user_id == "u-owner"
                    && grant.scope == FrameScope::Session
                    && grant.key_id == Some(7)
            })
        })
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
}

/// A share naming the machine's **owner** is never applied: it would replace the owner's grantee
/// entry with devices checked against a sharee pin instead of the owner's.
#[tokio::test]
async fn a_share_naming_the_owner_is_ignored() {
    let relay_root = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness("m-owner-share", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;

    h.relay.push(
        "share",
        json!({
            "machineId": "m-owner-share", "userId": "u-owner", "role": "collaborator",
            "publicKey": relay_key.public_key, "displayName": "Owner",
            "upk": relay_root.public_key,
            "devices": [certified(&relay_root, "u-owner", "d-relay", &relay_key)],
        }),
    );
    wait_for_log(&h, "the owner-named share being ignored", |line| {
        line.contains("names this machine's owner")
    })
    .await;
    rotate_and_wait_owner(&h).await;
    assert!(
        grants_to(&h.relay.recorded().grants(), "d-relay").is_empty(),
        "a share naming the owner put a relay-chosen device in the owner's place"
    );
}

/// An **honest** push can carry no certificates: the relay's workspace-membership fan-out does not
/// forward them. Against a strict pin that looks like a refusal, and applying it would strip the
/// sharee's genuine devices until the next poll. So a refused push is not applied; the share list,
/// which does carry certificates, is re-read at once and the refusal clears.
#[tokio::test]
async fn an_uncertified_push_for_a_strict_sharee_defers_to_the_share_list() {
    let root = generate_signing_key_pair();
    let laptop = generate_signing_key_pair();
    let h = harness("m-org-push", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    // Pinned and strict, with the certified device in the list as well as the push.
    share_push(
        &h,
        "m-org-push",
        Some(&root),
        vec![certified(&root, "u-two", "d-laptop", &laptop)],
    );
    h.relay
        .wait_for("the sharee sealed to", |r| {
            !grants_to(&r.grants(), "d-laptop").is_empty()
        })
        .await;

    // The org fan-out's shape: the same device, no certificate, no root. Pushed only -- the list
    // still says what the relay store says.
    h.relay.push(
        "share",
        json!({
            "machineId": "m-org-push", "userId": "u-two", "role": "observer",
            "publicKey": laptop.public_key, "displayName": "Two",
            "devices": [uncertified("d-laptop", &laptop)],
        }),
    );
    wait_for_log(&h, "the push being refused", |line| {
        line.contains("refusing to seal") && line.contains("d-laptop")
    })
    .await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while !h.forwarder.trust_alerts().is_empty() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the refusal of an honest push never cleared: {:?}",
            h.forwarder.trust_alerts()
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    rotate_and_wait(&h, "d-laptop").await;
}

/// A relay that reports a different owner for a while, and then sends a share naming the *real*
/// owner with a root it chose, gets nothing: the real owner's root is pinned under their id too, so
/// the share is a mismatch rather than a first use.
#[tokio::test]
async fn a_relay_that_moves_the_owner_cannot_then_share_to_the_real_owner() {
    let root = generate_signing_key_pair();
    let relay_root = generate_signing_key_pair();
    let relay_key = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-owner-move",
        vec![summary("s-1")],
        |rest| {
            *rest.owner_answer.lock().expect("owner answer") = Some(owner_answer(
                &rest.owner,
                &root,
                vec![certified(&root, "u-owner", "d-first", &rest.owner)],
            ));
        },
        |_| {},
    )
    .await;
    h.relay
        .wait_for("the owner's first grant", |r| {
            !grants_to(&r.grants(), "d-first").is_empty()
        })
        .await;

    // The relay moves the machine to an account it controls...
    *h.rest.owner_answer.lock().expect("owner answer") = Some(json!({
        "userId": "u-relay", "publicKey": relay_key.public_key, "displayName": "Owner",
        "upk": relay_root.public_key,
        "devices": [certified(&relay_root, "u-relay", "d-relay-owner", &relay_key)],
    }));
    rotate_and_wait_any(&h).await;
    // ...then shares it with the real owner, under a root of its own.
    h.relay.push(
        "share",
        json!({
            "machineId": "m-owner-move", "userId": "u-owner", "role": "collaborator",
            "publicKey": relay_key.public_key, "displayName": "Owner",
            "upk": relay_root.public_key,
            "devices": [certified(&relay_root, "u-owner", "d-relay", &relay_key)],
        }),
    );
    wait_for_log(
        &h,
        "the share being refused against the owner's id pin",
        |line| line.contains("sharee root") && line.contains("not the one this machine pinned"),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let grants = h.relay.recorded().grants();
    assert!(
        grants_to(&grants, "d-relay").is_empty(),
        "the real owner's id was trusted on first use"
    );
    assert!(grants_to(&grants, "d-relay-owner").is_empty());
}

/// Rotate `s-1` and give the pass a moment, without a witness device.
async fn rotate_and_wait_any(h: &Harness) {
    let rotated = cadre_crypto::generate_symmetric_key();
    h.keys.rotate("s-1", &rotated, Some(9));
    h.forwarder
        .republish_session_key("s-1", Some(&rotated))
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
}

/// An uncertified device admitted while the account had shown no certified one is pruned the
/// moment a push proves the account certifies -- not left for a refresh that may fail.
#[tokio::test]
async fn turning_strict_prunes_a_held_uncertified_device_even_if_the_refresh_fails() {
    let root = generate_signing_key_pair();
    let legacy = generate_signing_key_pair();
    let fresh = generate_signing_key_pair();
    let h = harness("m-prune", vec![summary("s-1")], |_| {}).await;
    h.relay
        .wait_for("the hello snapshot", |r| r.hello().is_some())
        .await;
    // Pinned, not strict: the only device is uncertified, and admitted under the migration rule.
    share_push(
        &h,
        "m-prune",
        Some(&root),
        vec![uncertified("d-legacy", &legacy)],
    );
    h.relay
        .wait_for("the legacy device sealed to", |r| {
            !grants_to(&r.grants(), "d-legacy").is_empty()
        })
        .await;

    // The share list stops answering, so the deferred refresh cannot correct anything.
    h.rest
        .serves_shares
        .store(false, std::sync::atomic::Ordering::SeqCst);
    share_push(
        &h,
        "m-prune",
        Some(&root),
        vec![
            certified(&root, "u-two", "d-fresh", &fresh),
            uncertified("d-legacy", &legacy),
        ],
    );
    wait_for_log(&h, "the legacy device refused", |line| {
        line.contains("refusing to seal") && line.contains("d-legacy")
    })
    .await;
    let before = grants_to(&h.relay.recorded().grants(), "d-legacy").len();
    rotate_and_wait_owner(&h).await;
    assert_eq!(
        grants_to(&h.relay.recorded().grants(), "d-legacy").len(),
        before,
        "a device refused once the account proved it certifies still received a new key"
    );
}

/// The owner's root is public, so a relay reporting some *other* id beside it proves nothing about
/// that id. Pinning it would tie that account to the wrong root for good and refuse its own genuine
/// devices; only a certificate naming the id binds it.
#[tokio::test]
async fn a_reported_owner_id_is_not_pinned_without_a_certificate() {
    let root = generate_signing_key_pair();
    let other_root = generate_signing_key_pair();
    let other_device = generate_signing_key_pair();
    let stray = generate_signing_key_pair();
    let first = Arc::new(std::sync::Mutex::new(None::<Value>));
    let slot = Arc::clone(&first);
    let h = harness_with_rest(
        "m-owner-id",
        vec![summary("s-1")],
        move |rest| {
            let answer = owner_answer(
                &rest.owner,
                &root,
                vec![certified(&root, "u-owner", "d-first", &rest.owner)],
            );
            *slot.lock().expect("slot") = Some(answer.clone());
            *rest.owner_answer.lock().expect("owner answer") = Some(answer);
        },
        |_| {},
    )
    .await;
    h.relay
        .wait_for("the owner's first grant", |r| {
            !grants_to(&r.grants(), "d-first").is_empty()
        })
        .await;
    let genuine = first.lock().expect("slot").clone().expect("answer");

    // The relay names another account as owner, beside the real owner's root and no certificate.
    let mut stray_answer = genuine.clone();
    stray_answer["userId"] = json!("u-other");
    stray_answer["devices"] = json!([uncertified("d-stray", &stray)]);
    *h.rest.owner_answer.lock().expect("owner answer") = Some(stray_answer);
    rotate_and_wait_any(&h).await;
    *h.rest.owner_answer.lock().expect("owner answer") = Some(genuine);
    rotate_and_wait_any(&h).await;

    // That account is later shared the machine, under its own root and a device it certified.
    *h.rest.shares.lock().expect("shares mutex") = Vec::new();
    let share = json!({
        "machineId": "m-owner-id", "userId": "u-other", "role": "collaborator",
        "publicKey": other_device.public_key, "displayName": "Other",
        "upk": other_root.public_key,
        "devices": [certified(&other_root, "u-other", "d-other", &other_device)],
    });
    *h.rest.shares.lock().expect("shares mutex") =
        vec![serde_json::from_value(share.clone()).expect("a share parses")];
    h.relay.push("share", share);
    h.relay
        .wait_for("the other account's genuine device sealed to", |r| {
            !grants_to(&r.grants(), "d-other").is_empty()
        })
        .await;
}
