//! Archive keys sealed to the relay grantee in a trusted workspace (issue #980; design note
//! `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md`, addendum B and E).
//!
//! # Mutation log
//!
//! Each guard was removed from `src/archiver.rs` and the named test was seen failing, then the
//! guard was put back.
//!
//! | mutation | test that went red |
//! |---|---|
//! | `post_relay_wrap` call dropped from `post_key_wraps` | `seals_each_epoch_to_the_offered_relay_grantee`, `a_rotation_seals_the_new_key_to_the_relay` |
//! | the workspace comparison in `relay_grantee_for` removed | `a_grantee_offered_for_another_workspace_is_not_sealed_to` |
//! | `post_relay_wrap` moved above the `posted == 0` check and counted | `a_relay_wrap_alone_does_not_satisfy_the_durability_precondition` |
//! | the relay-wrap error propagated with `?` | `a_relay_wrap_the_relay_refuses_does_not_fail_the_epoch` |
//! | `refresh_relay_wrap(true)` posting at the current epoch instead of rotating | `a_withdrawn_relay_key_rotates_the_archive_and_seals_nothing_to_the_relay`, `a_replaced_relay_key_rotates_and_seals_only_to_the_new_key` |
//! | `flush` sealing without first settling an owed relay rotation | `a_rotation_the_relay_could_not_take_is_retried_and_nothing_is_sealed_meanwhile`, `nothing_is_sealed_while_a_relay_rotation_is_owed` |
//! | the `relay_rotation` lock dropped before the claim | `concurrent_relay_rotations_claim_one_epoch_at_a_time` |
//! | `finalize` not stopping while a relay rotation is owed | `nothing_is_sealed_while_a_relay_rotation_is_owed` |

mod support;

use std::sync::{Arc, Mutex};

use cadre_archive::archiver::{ArchiverDeps, ArchiverInit, ArchiverStatus, SessionArchiver};
use cadre_archive::{RelayArchiveGrantee, RelayGranteeSource, TrustedRecoveryKeys};
use cadre_crypto::{
    box_open, convert_public_key, convert_secret_key, generate_signing_key_pair,
    generate_symmetric_key, Sealed, SigningKeyPairB64,
};
use cadre_protocol::generated::{ArchiveRotateKeyResponse, ArchiveVendorSchema};
use support::{archive_info, Call, Fail, MockClient, ZeroTranscript};

static OWNER: std::sync::LazyLock<SigningKeyPairB64> =
    std::sync::LazyLock::new(generate_signing_key_pair);

fn init(session_key: String) -> ArchiverInit {
    ArchiverInit {
        session_id: "S".to_owned(),
        machine_id: "M".to_owned(),
        workspace_id: "W".to_owned(),
        owner_user_id: "U".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        transcript_path: "/tmp/jsonl".into(),
        session_key,
        parent_session_id: None,
    }
}

/// A relay grantee the test can withdraw or replace while the archiver runs.
#[derive(Clone, Default)]
struct Offer(Arc<Mutex<Option<RelayArchiveGrantee>>>);

impl Offer {
    fn of(relay: &SigningKeyPairB64, workspace_id: &str) -> Self {
        let offer = Self::default();
        offer.set(Some(relay), workspace_id);
        offer
    }

    fn set(&self, relay: Option<&SigningKeyPairB64>, workspace_id: &str) {
        *self.0.lock().unwrap() = relay.map(|relay| RelayArchiveGrantee {
            public_key: relay.public_key.clone(),
            workspace_id: workspace_id.to_owned(),
        });
    }

    fn source(&self) -> RelayGranteeSource {
        let offer = self.clone();
        Arc::new(move || offer.0.lock().unwrap().clone())
    }
}

fn deps(client: Arc<MockClient>, relay: Option<RelayGranteeSource>) -> ArchiverDeps {
    ArchiverDeps {
        client,
        writer_lease: None,
        session_key_store: None,
        on_session_key_rotated: None,
        transcript: ZeroTranscript::new(0),
        now: Arc::new(|| 7),
        trusted_recovery_keys: TrustedRecoveryKeys {
            owner: Some(OWNER.public_key.clone()),
            org: None,
        },
        projection: None,
        relay_grantee: relay,
    }
}

/// `(recipient, keyId, body)` for every wrap posted, in order.
fn wraps(client: &MockClient) -> Vec<(String, i64, serde_json::Value)> {
    client
        .calls_named("postKeyWrap")
        .into_iter()
        .map(|call| {
            let Call::PostKeyWrap(_, body) = call else {
                unreachable!()
            };
            (
                body["recipient"].as_str().unwrap().to_owned(),
                body["keyId"].as_i64().unwrap(),
                body,
            )
        })
        .collect()
}

fn relay_wraps(client: &MockClient) -> Vec<(i64, serde_json::Value)> {
    wraps(client)
        .into_iter()
        .filter(|(recipient, _, _)| recipient == "relay")
        .map(|(_, key_id, body)| (key_id, body))
        .collect()
}

/// What a wrap opens to with `recipient`'s secret key, against the sender the wrap names.
fn opens(body: &serde_json::Value, recipient: &SigningKeyPairB64) -> Option<String> {
    let sender = convert_public_key(body["senderPublicKey"].as_str()?)?;
    let secret = convert_secret_key(&recipient.secret_key).ok()?;
    box_open(
        &Sealed {
            nonce: body["nonce"].as_str()?.to_owned(),
            ciphertext: body["boxed"].as_str()?.to_owned(),
        },
        &sender,
        &secret,
    )
}

fn fresh_archive(client: &MockClient) {
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
    });
}

#[tokio::test]
async fn seals_each_epoch_to_the_offered_relay_grantee() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    let key = generate_symmetric_key();
    let archiver = SessionArchiver::new(
        init(key.clone()),
        deps(client.clone(), Some(Offer::of(&relay, "W").source())),
    );

    archiver.start().await.expect("start");

    let relayed = relay_wraps(&client);
    assert_eq!(relayed.len(), 1, "{:?}", wraps(&client));
    assert_eq!(relayed[0].0, 0);
    assert_eq!(opens(&relayed[0].1, &relay), Some(key.clone()));
    // Sealed to the relay and to nobody else.
    assert_eq!(opens(&relayed[0].1, &OWNER), None);
    // The owner wrap still lands, first: the relay is an extra holder, not a replacement.
    assert_eq!(wraps(&client)[0].0, "owner");
}

/// No relay key means no relay seal: a binding whose forwarder holds no relay grantee (an untrusted
/// workspace, or a relay without `CADRE_RELAY_GRANT_KEY`) posts exactly what it posted before #980.
#[tokio::test]
async fn no_relay_grantee_means_no_relay_wrap() {
    for relay in [None, Some(Offer::default().source())] {
        let client = MockClient::new();
        fresh_archive(&client);
        let archiver =
            SessionArchiver::new(init(generate_symmetric_key()), deps(client.clone(), relay));
        archiver.start().await.expect("start");
        assert!(relay_wraps(&client).is_empty(), "{:?}", wraps(&client));
        assert_eq!(
            client.count("postKeyWrap"),
            1,
            "the owner wrap, and only that"
        );
    }
}

#[tokio::test]
async fn a_grantee_offered_for_another_workspace_is_not_sealed_to() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    let archiver = SessionArchiver::new(
        init(generate_symmetric_key()),
        deps(client.clone(), Some(Offer::of(&relay, "W-other").source())),
    );
    archiver.start().await.expect("start");
    assert!(relay_wraps(&client).is_empty(), "{:?}", wraps(&client));
}

/// The relay serves keys; it does not make an archive recoverable. With no recovery key to wrap to,
/// the archiver still refuses to store ciphertext — and seals nothing to the relay either.
#[tokio::test]
async fn a_relay_wrap_alone_does_not_satisfy_the_durability_precondition() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(archive_info(None));
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init(generate_symmetric_key()),
        deps(client.clone(), Some(Offer::of(&relay, "W").source())),
    );
    assert!(archiver.start().await.is_err());
    assert_eq!(
        archiver.state().unwrap().status,
        ArchiverStatus::Failed,
        "a relay wrap must not stand in for a recovery key"
    );
    assert_eq!(client.count("postKeyWrap"), 0, "{:?}", wraps(&client));
}

#[tokio::test]
async fn a_relay_wrap_the_relay_refuses_does_not_fail_the_epoch() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        // The owner wrap lands; the relay's copy is refused (an untrusted workspace, say).
        s.post_key_wrap
            .once_ok(())
            .once_err(Fail::Http(403, r#"{"error":"forbidden"}"#.to_owned()));
    });
    let archiver = SessionArchiver::new(
        init(generate_symmetric_key()),
        deps(client.clone(), Some(Offer::of(&relay, "W").source())),
    );
    archiver
        .start()
        .await
        .expect("a refused relay wrap is not fatal");
    assert_eq!(archiver.state().unwrap().status, ArchiverStatus::Active);
    assert_eq!(relay_wraps(&client).len(), 1, "it was attempted");
}

#[tokio::test]
async fn a_rotation_seals_the_new_key_to_the_relay() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    let old = generate_symmetric_key();
    let archiver = SessionArchiver::new(
        init(old.clone()),
        deps(client.clone(), Some(Offer::of(&relay, "W").source())),
    );
    archiver.start().await.expect("start");
    archiver.rotate_key(1).await.expect("rotate");

    let relayed = relay_wraps(&client);
    assert_eq!(
        relayed
            .iter()
            .map(|(key_id, _)| *key_id)
            .collect::<Vec<_>>(),
        vec![0, 1]
    );
    let new = archiver.session_key();
    assert_ne!(new, old);
    assert_eq!(opens(&relayed[1].1, &relay), Some(new));
}

/// A relay grantee offered after the archive started: its wrap of the *current* epoch is posted,
/// and nothing rotates.
#[tokio::test]
async fn a_newly_offered_relay_key_is_given_the_current_epoch_without_a_rotation() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    let offer = Offer::default();
    let key = generate_symmetric_key();
    let archiver = SessionArchiver::new(
        init(key.clone()),
        deps(client.clone(), Some(offer.source())),
    );
    archiver.start().await.expect("start");
    assert!(relay_wraps(&client).is_empty());

    offer.set(Some(&relay), "W");
    archiver.refresh_relay_wrap(false).await.expect("refresh");

    assert_eq!(client.count("rotateKeyEpoch"), 0);
    let relayed = relay_wraps(&client);
    assert_eq!(relayed.len(), 1);
    assert_eq!(relayed[0].0, 0);
    assert_eq!(opens(&relayed[0].1, &relay), Some(key.clone()));
    assert_eq!(archiver.session_key(), key);
}

#[tokio::test]
async fn a_withdrawn_relay_key_rotates_the_archive_and_seals_nothing_to_the_relay() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    client.script(|s| {
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
    });
    let offer = Offer::of(&relay, "W");
    let old = generate_symmetric_key();
    let archiver = SessionArchiver::new(
        init(old.clone()),
        deps(client.clone(), Some(offer.source())),
    );
    archiver.start().await.expect("start");

    offer.set(None, "W");
    archiver.refresh_relay_wrap(true).await.expect("rotate");

    assert_eq!(client.count("rotateKeyEpoch"), 1);
    let Call::RotateKeyEpoch(_, operation_id, _) = &client.calls_named("rotateKeyEpoch")[0] else {
        unreachable!()
    };
    assert_eq!(operation_id.as_deref(), Some("relay-key-S-7"));
    assert_eq!(archiver.state().unwrap().key_id, 1);
    assert_ne!(archiver.session_key(), old, "K_s rotated");
    let at_one: Vec<_> = wraps(&client)
        .into_iter()
        .filter(|(_, key_id, _)| *key_id == 1)
        .map(|(recipient, _, _)| recipient)
        .collect();
    assert_eq!(
        at_one,
        vec!["owner".to_owned()],
        "no relay wrap after a withdrawal"
    );
}

#[tokio::test]
async fn a_replaced_relay_key_rotates_and_seals_only_to_the_new_key() {
    let retired = generate_signing_key_pair();
    let current = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    client.script(|s| {
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
    });
    let offer = Offer::of(&retired, "W");
    let archiver = SessionArchiver::new(
        init(generate_symmetric_key()),
        deps(client.clone(), Some(offer.source())),
    );
    archiver.start().await.expect("start");

    offer.set(Some(&current), "W");
    archiver.refresh_relay_wrap(true).await.expect("rotate");

    let relayed = relay_wraps(&client);
    let (key_id, body) = relayed.last().unwrap();
    assert_eq!(*key_id, 1);
    let key = archiver.session_key();
    assert_eq!(opens(body, &current), Some(key));
    assert_eq!(
        opens(body, &retired),
        None,
        "the retired key opens nothing new"
    );
}

#[tokio::test]
async fn an_archiver_that_is_not_active_does_not_rotate_for_the_relay() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_err(Fail::Http(403, "{}".to_owned()));
    });
    let archiver = SessionArchiver::new(init(generate_symmetric_key()), deps(client.clone(), None));
    archiver
        .start()
        .await
        .expect("a disabled archive is not an error");
    archiver.refresh_relay_wrap(true).await.expect("no-op");
    assert_eq!(client.count("rotateKeyEpoch"), 0);
}

/// A rotation owed to a relay key change survives a relay that cannot be reached: nothing is sealed
/// under the retired key meanwhile, and the next flush claims the epoch with the **same** operation
/// id, then seals under the new key.
#[tokio::test]
async fn a_rotation_the_relay_could_not_take_is_retried_and_nothing_is_sealed_meanwhile() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    let transcript = support::FakeTranscript::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        // Both attempts of the first claim fail; the retry on the next flush lands.
        s.rotate_key_epoch
            .once_err(Fail::Message("relay unreachable".to_owned()))
            .once_err(Fail::Message("relay unreachable".to_owned()))
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
        s.register_chunk.always_ok(support::register_response(0, 1));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    let offer = Offer::of(&relay, "W");
    let mut d = deps(client.clone(), Some(offer.source()));
    d.transcript = transcript.clone();
    let old = generate_symmetric_key();
    let archiver = SessionArchiver::new(init(old.clone()), d);
    archiver.start().await.expect("start");

    offer.set(None, "W");
    assert!(archiver.refresh_relay_wrap(true).await.is_err());
    assert_eq!(archiver.session_key(), old, "nothing was installed");

    // While the rotation is owed, a flush retries it first -- and here it lands, so the chunk is
    // sealed under the new key at the new epoch.
    transcript.set(vec![1u8; 64]);
    archiver.tick().await;
    let claims: Vec<_> = client
        .calls_named("rotateKeyEpoch")
        .into_iter()
        .map(|call| {
            let Call::RotateKeyEpoch(_, operation_id, _) = call else {
                unreachable!()
            };
            operation_id
        })
        .collect();
    assert_eq!(claims.len(), 3);
    assert!(claims.iter().all(|id| id == &claims[0]), "{claims:?}");
    assert_eq!(archiver.state().unwrap().key_id, 1);
    assert_ne!(archiver.session_key(), old);
    let Call::RegisterChunk(_, body) = &client.calls_named("registerChunk")[0] else {
        unreachable!()
    };
    assert_eq!(
        body["expectedKeyId"], 1,
        "sealed only after the rotation landed"
    );
}

/// The same, with the relay still unreachable at the flush: nothing is registered at all.
#[tokio::test]
async fn nothing_is_sealed_while_a_relay_rotation_is_owed() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    let transcript = support::FakeTranscript::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.rotate_key_epoch
            .always_err(Fail::Message("relay unreachable".to_owned()));
        s.register_chunk.always_ok(support::register_response(0, 0));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
        s.patch_status.always_ok(archive_info(None));
    });
    let offer = Offer::of(&relay, "W");
    let mut d = deps(client.clone(), Some(offer.source()));
    d.transcript = transcript.clone();
    let archiver = SessionArchiver::new(init(generate_symmetric_key()), d);
    archiver.start().await.expect("start");
    offer.set(None, "W");
    let _ = archiver.refresh_relay_wrap(true).await;

    transcript.set(vec![1u8; 64]);
    archiver.tick().await;
    archiver.finalize().await;
    assert_eq!(
        client.count("registerChunk"),
        0,
        "sealed under a retired key"
    );
    assert_eq!(
        client.count("patchStatus"),
        0,
        "marked complete with history unsealed"
    );
}

/// Two relay changes in a row, the first still in flight: one claim at a time, so no epoch is
/// claimed that nothing wraps.
#[tokio::test]
async fn concurrent_relay_rotations_claim_one_epoch_at_a_time() {
    let relay = generate_signing_key_pair();
    let client = MockClient::new();
    fresh_archive(&client);
    client.script(|s| {
        s.rotate_key_epoch
            .once_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 })
            .once_ok(ArchiveRotateKeyResponse { new_key_id: 2.0 });
    });
    let gate = support::Gate::new();
    client.gate(|g| g.rotate_key_epoch = Some(gate.clone()));
    let offer = Offer::of(&relay, "W");
    let archiver = SessionArchiver::new(
        init(generate_symmetric_key()),
        deps(client.clone(), Some(offer.source())),
    );
    archiver.start().await.expect("start");

    let first = {
        let archiver = Arc::clone(&archiver);
        tokio::spawn(async move { archiver.refresh_relay_wrap(true).await })
    };
    gate.wait_entered().await;
    let second = {
        let archiver = Arc::clone(&archiver);
        tokio::spawn(async move { archiver.refresh_relay_wrap(true).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(
        client.count("rotateKeyEpoch"),
        1,
        "a second claim raced the first"
    );
    client.gate(|g| g.rotate_key_epoch = None);
    gate.release_ok();
    first.await.unwrap().expect("first rotation");
    second.await.unwrap().expect("second rotation");

    // Every epoch claimed has its owner wrap.
    let owner_epochs: Vec<i64> = wraps(&client)
        .into_iter()
        .filter(|(recipient, _, _)| recipient == "owner")
        .map(|(_, key_id, _)| key_id)
        .collect();
    assert_eq!(owner_epochs, vec![0, 1, 2]);
}
