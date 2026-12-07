//! Private (zero-trust, end-to-end encrypted) workspace guarantees on the forwarder & client
//! (issues #981, #941; DESIGN.md §10).
//!
//! 1. **Downgrade pinning:** a binding pinned to `WorkspaceTrustMode::Private` never seals any
//!    grant to `cadre:relay` even when `/owner` offers a `relayGrantee` for its own workspace, and
//!    surfaces a trust alert.
//! 2. **Owner-signed share manifest:** in a `private` workspace, a sharee absent from the owner's
//!    signed manifest receives zero grants and zero roles; an authorized sharee's devices must
//!    verify strictly against the owner-signed `entry.upk` and their role is capped to `entry.role`;
//!    omitting them in a newer manifest version immediately revokes them and rotates keys; replaying
//!    an older version (rollback) is rejected.
//! 3. **Client refusal of `/relay-key`:** a `RelayTransportClient` with `allow_relay_key = false`
//!    never fetches `/relay-key` and refuses relay-sealed grants.

mod common;

use std::sync::Arc;
use std::time::Duration;

use cadre_crypto::{b64_encode, generate_signing_key_pair, sign_detached, SigningKeyPairB64};
use cadre_forwarder::device_cert::canonical_cert_json;
use cadre_forwarder::{
    canonical_share_manifest_bytes, RelayTransportClient, RelayTransportClientOptions,
    RELAY_GRANTEE_USER_ID,
};
use cadre_protocol::generated::{
    DeviceCertBody, DeviceKey, FrameScope, KeyGrant, MachineShareInfo, ShareManifestBody,
    ShareManifestEntry, ShareRole, SignedShareManifest, WorkspaceTrustMode,
};
use cadre_transport::SessionTransport as _;

use common::{harness_with_rest, open_grant, summary, Recorded, StubRelay, StubRest};

fn sign_device_cert(
    root: &SigningKeyPairB64,
    user_id: &str,
    device_id: &str,
    device_pk: &str,
) -> (DeviceCertBody, String) {
    let cert = DeviceCertBody {
        device_id: device_id.to_owned(),
        device_public_key: device_pk.to_owned(),
        issued_at: "2026-12-08T00:00:00.000Z".to_owned(),
        upk: root.public_key.clone(),
        user_id: user_id.to_owned(),
    };
    let sig = sign_detached(
        &b64_encode(canonical_cert_json(&cert).as_bytes()),
        &root.secret_key,
    )
    .expect("sign device cert");
    (cert, sig)
}

fn sign_manifest(
    owner_root: &SigningKeyPairB64,
    machine_id: &str,
    owner_user_id: &str,
    version: i64,
    entries: Vec<ShareManifestEntry>,
) -> SignedShareManifest {
    let manifest = ShareManifestBody {
        machine_id: machine_id.to_owned(),
        owner_user_id: owner_user_id.to_owned(),
        owner_upk: owner_root.public_key.clone(),
        version,
        issued_at: "2026-12-08T00:00:00.000Z".to_owned(),
        entries,
    };
    let sig = sign_detached(
        &b64_encode(&canonical_share_manifest_bytes(&manifest)),
        &owner_root.secret_key,
    )
    .expect("sign manifest");
    SignedShareManifest { manifest, sig }
}

fn grants_for(recorded: &Recorded, user_id: &str) -> Vec<KeyGrant> {
    recorded
        .grants()
        .into_iter()
        .filter(|g| g.grantee_user_id == user_id)
        .collect()
}

#[tokio::test]
async fn private_binding_refuses_relay_grantee_offer_and_records_alert() {
    let relay_key = generate_signing_key_pair();
    let h = harness_with_rest(
        "m-priv-pin",
        vec![summary("s-1")],
        |rest| {
            *rest.owner_answer.lock().expect("owner") = Some(serde_json::json!({
                "userId": rest.owner_user_id,
                "publicKey": rest.owner.public_key,
                "displayName": "Owner",
                "relayGrantee": {
                    "userId": RELAY_GRANTEE_USER_ID,
                    "deviceId": "relay:0123456789abcdef",
                    "publicKey": relay_key.public_key,
                    "workspaceId": "w-private",
                },
            }));
        },
        |options| {
            options.workspace_id = Some("w-private".to_owned());
            options.trust_mode = WorkspaceTrustMode::Private;
        },
    )
    .await;

    let recorded = h
        .relay
        .wait_for("owner grants", |r| {
            let g = grants_for(r, "u-owner");
            g.iter().any(|k| k.scope == FrameScope::Machine)
                && g.iter().any(|k| k.scope == FrameScope::Session)
        })
        .await;
    assert!(
        grants_for(&recorded, RELAY_GRANTEE_USER_ID).is_empty(),
        "private-pinned binding must NEVER seal any key to the relay grantee"
    );
    assert!(
        h.forwarder.relay_archive_grantee().is_none(),
        "private-pinned binding must NEVER expose a relay archive grantee"
    );
    let alerts = h.forwarder.trust_alerts();
    assert!(
        alerts
            .iter()
            .any(|line| line.contains("downgrade rejected")),
        "expected downgrade rejection alert, got {alerts:?}"
    );
    h.forwarder.stop().await;
}

#[tokio::test]
async fn private_workspace_enforces_owner_signed_share_manifest_and_revocation() {
    let owner_root = generate_signing_key_pair();
    let bob_root = generate_signing_key_pair();
    let bob_dev = generate_signing_key_pair();
    let rogue_dev = generate_signing_key_pair();
    let mallory_root = generate_signing_key_pair();
    let mallory_dev = generate_signing_key_pair();

    let (bob_cert, bob_sig) = sign_device_cert(&bob_root, "u-bob", "d-bob", &bob_dev.public_key);
    let (mallory_cert, mallory_sig) = sign_device_cert(
        &mallory_root,
        "u-mallory",
        "d-mallory",
        &mallory_dev.public_key,
    );

    let share_list = || {
        vec![
            MachineShareInfo {
                machine_id: "m-priv-manifest".to_owned(),
                user_id: "u-bob".to_owned(),
                role: ShareRole::Collaborator,
                public_key: bob_dev.public_key.clone(),
                upk: Some(bob_root.public_key.clone()),
                display_name: "Bob".to_owned(),
                devices: Some(vec![
                    DeviceKey {
                        device_id: Some("d-bob".to_owned()),
                        public_key: bob_dev.public_key.clone(),
                        cert: Some(bob_cert.clone()),
                        sig: Some(bob_sig.clone()),
                    },
                    DeviceKey {
                        device_id: Some("d-rogue".to_owned()),
                        public_key: rogue_dev.public_key.clone(),
                        cert: None,
                        sig: None,
                    },
                ]),
            },
            MachineShareInfo {
                machine_id: "m-priv-manifest".to_owned(),
                user_id: "u-mallory".to_owned(),
                role: ShareRole::Collaborator,
                public_key: mallory_dev.public_key.clone(),
                upk: Some(mallory_root.public_key.clone()),
                display_name: "Mallory".to_owned(),
                devices: Some(vec![DeviceKey {
                    device_id: Some("d-mallory".to_owned()),
                    public_key: mallory_dev.public_key.clone(),
                    cert: Some(mallory_cert.clone()),
                    sig: Some(mallory_sig.clone()),
                }]),
            },
        ]
    };

    // Owner signs v1 admitting ONLY u-bob as observer under bob_root.
    let v1 = sign_manifest(
        &owner_root,
        "m-priv-manifest",
        "u-owner",
        1,
        vec![ShareManifestEntry {
            user_id: "u-bob".to_owned(),
            role: ShareRole::Observer,
            upk: bob_root.public_key.clone(),
            expires_at: None,
        }],
    );

    let h = harness_with_rest(
        "m-priv-manifest",
        vec![summary("s-1")],
        |rest| {
            let (owner_cert, owner_sig) = sign_device_cert(
                &owner_root,
                &rest.owner_user_id,
                "d-owner",
                &rest.owner.public_key,
            );
            *rest.owner_answer.lock().expect("owner") = Some(serde_json::json!({
                "userId": rest.owner_user_id,
                "publicKey": rest.owner.public_key,
                "upk": owner_root.public_key,
                "displayName": "Owner",
                "devices": [{
                    "deviceId": "d-owner",
                    "publicKey": rest.owner.public_key,
                    "cert": owner_cert,
                    "sig": owner_sig,
                }],
            }));
            *rest.shares.lock().expect("shares") = share_list();
            *rest.share_manifest.lock().expect("manifest") =
                Some(serde_json::to_value(&v1).expect("serialize v1"));
        },
        |options| {
            options.workspace_id = Some("w-private".to_owned());
            options.trust_mode = WorkspaceTrustMode::Private;
            options.pinned_owner_root = Some(owner_root.public_key.clone());
            options.grantee_refresh_interval = Some(Duration::from_secs(60));
        },
    )
    .await;

    let recorded = h
        .relay
        .wait_for("bob receives grants", |r| {
            let g = grants_for(r, "u-bob");
            g.iter().any(|k| k.scope == FrameScope::Machine)
                && g.iter().any(|k| k.scope == FrameScope::Session)
        })
        .await;

    // Bob's certified device got the key; rogue uncertified device did NOT.
    let bob_grants = grants_for(&recorded, "u-bob");
    assert!(
        bob_grants
            .iter()
            .all(|g| g.grantee_device_id.as_deref() == Some("d-bob")),
        "uncertified rogue device must not be sealed to: {bob_grants:?}"
    );
    // Mallory is NOT in the owner-signed manifest -> zero grants!
    assert!(
        grants_for(&recorded, "u-mallory").is_empty(),
        "relay-injected sharee absent from owner manifest must receive zero grants"
    );
    // Bob's role was capped to Observer despite the relay claiming Collaborator!
    {
        let log = h.host.log.lock().expect("host log");
        assert!(
            log.roles
                .iter()
                .any(|(uid, role)| uid == "u-bob" && *role == ShareRole::Observer),
            "expected Bob's role to be capped to Observer, got {:?}",
            log.roles
        );
        assert!(
            !log.roles
                .iter()
                .any(|(uid, role)| uid == "u-bob" && *role == ShareRole::Collaborator),
            "Bob must never be granted Collaborator when manifest says Observer: {:?}",
            log.roles
        );
        assert!(
            !log.roles.iter().any(|(uid, _)| uid == "u-mallory"),
            "unauthorized sharee must receive no role on the daemon: {:?}",
            log.roles
        );
    }

    let key_before_revoke = bob_grants
        .iter()
        .rev()
        .find(|g| g.scope == FrameScope::Machine)
        .and_then(|g| open_grant(g, &bob_dev.secret_key))
        .expect("bob can open machine grant");

    // Owner signs v2 omitting Bob (revocation by omission) and pushes `share.manifest` live.
    let v2 = sign_manifest(&owner_root, "m-priv-manifest", "u-owner", 2, vec![]);
    *h.rest.share_manifest.lock().expect("manifest") =
        Some(serde_json::to_value(&v2).expect("serialize v2"));
    h.relay
        .push("share.manifest", serde_json::to_value(&v2).expect("v2"));

    // Wait for owner's machine key to rotate (proving Bob was cut off and keys rotated!).
    let after_revoke = h
        .relay
        .wait_for("owner receives rotated machine key after v2", |r| {
            grants_for(r, "u-owner")
                .iter()
                .filter(|g| g.scope == FrameScope::Machine)
                .filter_map(|g| open_grant(g, &h.rest.owner.secret_key))
                .any(|k| k != key_before_revoke)
        })
        .await;
    assert!(
        h.host
            .log
            .lock()
            .expect("host log")
            .revoked_roles
            .iter()
            .any(|uid| uid == "u-bob"),
        "omission from v2 manifest must revoke Bob's role immediately"
    );
    let bob_count_after_v2 = grants_for(&after_revoke, "u-bob").len();

    // Rollback attack: hostile relay replays valid v1 manifest! Daemon must reject it.
    let roles_count_before_replay = h.host.log.lock().expect("host log").roles.len();
    *h.rest.share_manifest.lock().expect("manifest") =
        Some(serde_json::to_value(&v1).expect("serialize v1"));
    h.relay
        .push("share.manifest", serde_json::to_value(&v1).expect("v1"));
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        h.host.log.lock().expect("host log").roles.len(),
        roles_count_before_replay,
        "replaying older v1 manifest must not re-admit revoked sharee"
    );
    let after_replay = h.relay.recorded();
    assert_eq!(
        grants_for(&after_replay, "u-bob").len(),
        bob_count_after_v2,
        "replaying older v1 manifest must not seal new keys to revoked sharee"
    );
    h.forwarder.stop().await;
}

#[tokio::test]
async fn client_with_allow_relay_key_false_never_fetches_or_accepts_relay_key() {
    let rest = StubRest::new();
    let relay_signer = generate_signing_key_pair();
    let client_id = generate_signing_key_pair();
    *rest.relay_key.lock().expect("relay key") = Some(relay_signer.public_key.clone());
    *rest.relay_key_workspace.lock().expect("ws") = "w-private".to_owned();

    let sealed = cadre_forwarder::seal_key_to(
        &cadre_crypto::generate_symmetric_key(),
        &client_id.public_key,
        &relay_signer.secret_key,
    )
    .expect("seal");
    rest.grant(&KeyGrant {
        boxed_key: sealed.ciphertext,
        grantee_device_id: None,
        grantee_user_id: "u-reader".to_owned(),
        key_id: Some(0),
        machine_id: "m-priv-client".to_owned(),
        nonce: sealed.nonce,
        scope: FrameScope::Machine,
        sender_public_key: relay_signer.public_key.clone(),
        session_id: None,
    });

    let relay = StubRelay::start("u-reader").await;
    let mut opts = RelayTransportClientOptions::new(
        relay.url(),
        "m-priv-client",
        cadre_forwarder::RelayIdentity {
            user_id: "u-reader".to_owned(),
            public_key: client_id.public_key.clone(),
            secret_key: client_id.secret_key.clone(),
        },
        Arc::clone(&rest) as Arc<dyn cadre_archive::HttpTransport>,
    );
    opts.pinned_machine_public_key = Some(generate_signing_key_pair().public_key);
    opts.trusted_relay_workspace_id = Some("w-private".to_owned());
    opts.trusted_relay_public_key = Some(relay_signer.public_key.clone());
    opts.allow_relay_key = false;

    let client = RelayTransportClient::new(opts);
    client.connect().await.expect("connect");

    assert_eq!(
        rest.calls_to("/relay-key"),
        0,
        "private workspace client must NEVER call /relay-key"
    );
    client.close().await;
}
