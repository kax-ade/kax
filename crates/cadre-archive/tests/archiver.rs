//! Port of `packages/daemon/src/archive/archiver.test.ts`.
//!
//! These are not "tests for the Rust code" — they are the TypeScript specification, restated.
//! Where the vitest suite asserts a *call body*, the assertion here is against the serialised
//! JSON rather than the Rust struct, which is strictly stronger: it catches a lease field that
//! serialises as `null` where the TypeScript omits it, and the relay's zod schemas do not treat
//! those alike.
//!
//! # Mutation log
//!
//! A test that is green on arrival has proved nothing. Each guard below was removed from
//! `src/archiver.rs`, `cargo test -p cadre-archive --test archiver` was run, and the named test
//! was seen **failing**; the mutation was then reverted. Recorded here so the next person can
//! reproduce it rather than trust it.
//!
//! | mutation applied to `src/archiver.rs` | test that went red |
//! |---|---|
//! | `if resumed` → `if resumed && archive.chunk_count > 0.0` | `claims_a_new_epoch_even_when_the_manifest_shows_no_chunks` |
//! | `state.key_id = wrap_key_id` moved *above* `post_key_wraps` | `advertises_the_epoch_only_after_its_wraps_exist` |
//! | the `key_op` guard dropped from `flush` | `does_not_seal_a_queued_flush_after_a_failed_rotation` |
//! | `key_epoch_changed` arm removed (falls through to the generic 409) | `re_seals_instead_of_uploading_when_the_epoch_moved` |
//! | `chunk_already_confirmed` arm removed | `resyncs_counters_after_a_lost_confirmation` |
//! | `generate_symmetric_key()` → reuse the current key in `rotate_key` | `rotates_k_s_leaving_earlier_chunks_readable` |
//! | `new_key_id <= state.key_id` echo guard removed | `ignores_the_rotate_echo_for_an_epoch_it_claimed_itself` |
//! | the `posted == 0` check dropped from `post_key_wraps` | `refuses_an_epoch_that_no_recovery_key_could_open` |
//! | `post_key_wrap` reporting `Ok(true)` for an unconvertible key | `refuses_an_epoch_whose_only_recovery_key_cannot_be_sealed_to` |
//! | the unconvertible-key skip made a hard `Err` | `archives_when_one_of_two_recovery_keys_is_unusable` |
//! | the `posted == 0` check moved *above* the org branch | `archives_when_only_the_org_recovery_key_is_usable` |
//! | `trusts` answering `true` for any relay-named key (#881) | `does_not_seal_the_session_key_to_a_relay_substituted_owner_key`, `does_not_seal_to_a_substituted_owner_key_when_resuming`, `skips_an_untrusted_org_key_and_still_wraps_to_the_pinned_owner`, `with_only_the_owner_pinned_no_org_key_is_sealed_to`, `trusts_no_recovery_key_by_default` |
//!
//! Two of these did **not** fail on the first attempt and the tests were strengthened until they
//! did, which is the whole reason for running the exercise:
//!
//! * removing the `key_epoch_changed` arm left every call-count assertion true, because the
//!   generic path also declines to upload and re-seals next tick. The difference is that it
//!   *counts a failure* — five rotations in a row would then mark the archive failed. The test
//!   now asserts `consecutive_failures == 0`.
//! * removing `chunk_already_confirmed` was caught only after the test began asserting the
//!   resynced `(last_offset, next_index)` rather than just the next register call.
//!
//! One mutation is knowingly **not** covered: deleting `await_in_flight_flush()` from `finalize`
//! changes nothing observable, because `flush()`'s own coalescing already waits for an in-flight
//! pass. The call is kept to mirror the TypeScript's ordering one-for-one; it is documented as
//! subsumed rather than pretended to be fenced.

mod support;

use std::sync::Arc;

use cadre_archive::archiver::{
    ArchiverDeps, ArchiverInit, ArchiverStatus, SessionArchiver, FLUSH_SIZE_THRESHOLD,
    MAX_CONSECUTIVE_FAILURES,
};
use cadre_archive::fence::{publish_writer_lease, revoke_writer_lease};
use cadre_archive::key_store::SessionKeyStore;
use cadre_crypto::{
    b64_encode, generate_signing_key_pair, generate_symmetric_key, secretbox_open, Sealed,
};
use cadre_protocol::generated::{ArchiveRotateKeyResponse, ArchiveVendorSchema, WriterLease};
use serde_json::json;
use support::{
    archive_info, register_response, Call, Fail, FakeTranscript, Gate, MockClient, RotationLog,
    ZeroTranscript,
};

fn init(session_id: &str, machine_id: &str, session_key: String) -> ArchiverInit {
    ArchiverInit {
        session_id: session_id.to_owned(),
        machine_id: machine_id.to_owned(),
        workspace_id: "W".to_owned(),
        owner_user_id: "U".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        transcript_path: "/tmp/jsonl".into(),
        session_key,
        parent_session_id: None,
    }
}

fn deps(
    client: Arc<MockClient>,
    transcript: Arc<dyn cadre_archive::archiver::TranscriptSource>,
) -> ArchiverDeps {
    ArchiverDeps {
        client,
        writer_lease: None,
        session_key_store: None,
        on_session_key_rotated: None,
        transcript,
        now: Arc::new(|| 0),
        trusted_recovery_keys: trusted(),
        projection: None,
        relay_grantee: None,
    }
}

/// The recovery keys every test's relay names, fixed so [`deps`] can pin them (#881). Generated
/// once per test binary: a real keypair, because the archiver converts the key to seal to it.
static OWNER: std::sync::LazyLock<cadre_crypto::SigningKeyPairB64> =
    std::sync::LazyLock::new(generate_signing_key_pair);
static ORG: std::sync::LazyLock<cadre_crypto::SigningKeyPairB64> =
    std::sync::LazyLock::new(generate_signing_key_pair);

/// This machine's trust: the owner root and the org key above.
fn trusted() -> cadre_archive::TrustedRecoveryKeys {
    cadre_archive::TrustedRecoveryKeys {
        owner: Some(OWNER.public_key.clone()),
        org: Some(ORG.public_key.clone()),
    }
}

/// `deps` with its trust replaced: for a test whose relay names a key the default pins do not.
fn trusting(mut deps: ArchiverDeps, owner: Option<&str>, org: Option<&str>) -> ArchiverDeps {
    deps.trusted_recovery_keys = cadre_archive::TrustedRecoveryKeys {
        owner: owner.map(str::to_owned),
        org: org.map(str::to_owned),
    };
    deps
}

/// The owner recovery keypair the relay names in these tests.
fn owner_key() -> cadre_crypto::SigningKeyPairB64 {
    OWNER.clone()
}

/// The org recovery keypair the relay names in these tests.
fn org_key() -> cadre_crypto::SigningKeyPairB64 {
    ORG.clone()
}

/// The register body a lease-less daemon sends. Pre-F1 bodies had exactly these two fields, and
/// the relay's schema distinguishes an absent `writerId` from a null one.
fn register_body(index: i64, expected_key_id: i64) -> serde_json::Value {
    json!({ "index": index, "expectedKeyId": expected_key_id })
}

#[tokio::test]
async fn creates_an_archive_and_posts_the_owner_key_wrap() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key.clone())));
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    archiver.start().await.expect("start");

    let Call::CreateArchive(body) = &client.calls_named("createArchive")[0] else {
        unreachable!()
    };
    assert_eq!(body["sessionId"], "S");
    assert_eq!(body["machineId"], "M");
    assert_eq!(body["vendor"], "claude");
    // A fresh archive is created without a parent; the field must be *absent*, not null.
    assert!(body.get("parentSessionId").is_none(), "{body}");

    let Call::PostKeyWrap(_, wrap) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(wrap["recipient"], "owner");
    archiver.stop();
}

/// #881: a relay that names **its own** key as the owner's recovery key gets no wrap of K_s. The
/// pinned owner root is the only owner key sealed to, so with no other trusted recipient the epoch
/// has no usable wrap and the archive is refused rather than written under the relay's key.
#[tokio::test]
async fn does_not_seal_the_session_key_to_a_relay_substituted_owner_key() {
    let client = MockClient::new();
    let relay_key = generate_signing_key_pair();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(relay_key.public_key.clone())));
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    let err = archiver
        .start()
        .await
        .expect_err("an untrusted owner key must not be archived to");
    assert!(
        err.to_string().contains("none this machine trusts"),
        "{err}"
    );
    assert_eq!(
        client.count("postKeyWrap"),
        0,
        "K_s was sealed to the relay's key"
    );
    assert_eq!(client.count("registerChunk"), 0);
    archiver.stop();
}

/// #881, the org half: an org recovery key this machine does not trust is skipped, while the pinned
/// owner root is still sealed to — one untrusted recipient must not stop archiving for the other.
#[tokio::test]
async fn skips_an_untrusted_org_key_and_still_wraps_to_the_pinned_owner() {
    let client = MockClient::new();
    let mut info = archive_info(Some(owner_key().public_key));
    info.org_recovery_public_key = Some(generate_signing_key_pair().public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    archiver.start().await.expect("start");
    let recipients: Vec<String> = client
        .calls_named("postKeyWrap")
        .into_iter()
        .map(|call| {
            let Call::PostKeyWrap(_, wrap) = call else {
                unreachable!()
            };
            wrap["recipient"].as_str().unwrap().to_owned()
        })
        .collect();
    assert_eq!(recipients, ["owner"]);
    archiver.stop();
}

/// The configuration a daemon actually has today: the owner root pinned, no org key trusted. A
/// valid org key the relay names is then not sealed to, whatever it is.
#[tokio::test]
async fn with_only_the_owner_pinned_no_org_key_is_sealed_to() {
    let client = MockClient::new();
    let mut info = archive_info(Some(owner_key().public_key));
    info.org_recovery_public_key = Some(org_key().public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        trusting(
            deps(client.clone(), ZeroTranscript::new(0)),
            Some(&OWNER.public_key),
            None,
        ),
    );

    archiver.start().await.expect("start");
    assert_eq!(client.count("postKeyWrap"), 1);
    let Call::PostKeyWrap(_, wrap) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(wrap["recipient"], "owner");
    archiver.stop();
}

/// The resume path claims a new epoch and wraps for it from the manifest `find_archive` returns;
/// a substituted owner key there is refused exactly as on creation.
#[tokio::test]
async fn does_not_seal_to_a_substituted_owner_key_when_resuming() {
    let client = MockClient::new();
    let mut info = archive_info(Some(generate_signing_key_pair().public_key));
    info.current_key_id = 2.0;
    info.chunk_count = 3.0;
    info.total_bytes = 4096.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 3.0 });
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    assert!(archiver.start().await.is_err());
    assert_eq!(client.count("postKeyWrap"), 0);
    archiver.stop();
}

/// With nothing pinned — the default — no relay-named key is trusted, so nothing is sealed.
#[tokio::test]
async fn trusts_no_recovery_key_by_default() {
    let client = MockClient::new();
    let mut info = archive_info(Some(owner_key().public_key));
    info.org_recovery_public_key = Some(org_key().public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let mut unpinned = deps(client.clone(), ZeroTranscript::new(0));
    unpinned.trusted_recovery_keys = cadre_archive::TrustedRecoveryKeys::default();
    let archiver = SessionArchiver::new(init("S", "M", generate_symmetric_key()), unpinned);

    assert!(archiver.start().await.is_err());
    assert_eq!(client.count("postKeyWrap"), 0);
    archiver.stop();
}

/// The durability precondition: an epoch with no wrap is refused rather than archived.
///
/// Not a hypothetical input. An owner who never provisioned recovery has a NULL
/// `recoveryPublicKey`, and `recoveryMode` defaults to `none` so there is no org key either — two
/// such users existed on the dev relay when this was written. The old code posted **zero** wraps
/// and returned `Ok(())`, so the chunks uploaded, the manifest looked healthy, and nothing could
/// ever open them. The plaintext only ever existed on a daemon that is eventually wiped, so the
/// loss is silent, total and unrepairable.
///
/// Refusing here is safe for the session: `cadre-daemon`'s `archive.rs` de-registers the archiver,
/// prints the failure and calls `allow_session_grants_at_epoch_zero`, so the conversation runs on
/// with no archive rather than dying.
#[tokio::test]
async fn refuses_an_epoch_that_no_recovery_key_could_open() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        // Neither an owner nor an org recovery key: nothing to seal K_s to.
        s.create_archive.always_ok(archive_info(None));
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    let started = archiver.start().await;

    assert!(
        started.is_err(),
        "an archive with no recovery key must fail rather than store unopenable ciphertext"
    );
    assert_eq!(
        archiver.state().expect("state").status,
        ArchiverStatus::Failed
    );
    assert_eq!(
        client.count("postKeyWrap"),
        0,
        "there was nothing to seal to"
    );

    // The real damage was never the missing wrap, it was the chunks that followed it.
    archiver.tick().await;
    assert_eq!(client.count("registerChunk"), 0);
    assert_eq!(client.count("putObject"), 0);
}

/// The same refusal when a key is *present but unusable*, which is a separate path to zero wraps.
///
/// `post_key_wrap` returns early for a recipient key that will not convert to Curve25519 — a
/// malformed or small-order point — and that early return is deliberate: one bad key must not take
/// down archiving for a session whose *other* recovery key is good. But when it is the only key,
/// the outcome is byte-identical to having none, and counting keys rather than wraps would miss it.
#[tokio::test]
async fn refuses_an_epoch_whose_only_recovery_key_cannot_be_sealed_to() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some("not-a-public-key".to_owned())));
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        trusting(
            deps(client.clone(), ZeroTranscript::new(4096)),
            Some("not-a-public-key"),
            None,
        ),
    );

    let started = archiver.start().await;

    assert!(
        started.is_err(),
        "a key that cannot be sealed to is not a wrap recipient"
    );
    assert_eq!(client.count("postKeyWrap"), 0);
    archiver.tick().await;
    assert_eq!(client.count("registerChunk"), 0);
}

/// The precondition is "at least one", not "all": a good owner key carries the epoch even though
/// the org key beside it is unusable. Without this the fix above would be a denial of service on
/// every workspace that ever stored a malformed org key.
#[tokio::test]
async fn archives_when_one_of_two_recovery_keys_is_unusable() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.org_recovery_public_key = Some("not-a-public-key".to_owned());
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        trusting(
            deps(client.clone(), ZeroTranscript::new(0)),
            Some(&OWNER.public_key),
            Some("not-a-public-key"),
        ),
    );

    archiver.start().await.expect("start");

    assert_eq!(client.count("postKeyWrap"), 1);
    let Call::PostKeyWrap(_, wrap) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(wrap["recipient"], "owner");
    archiver.stop();
}

/// The org key alone carries the epoch, with the owner's key present but unusable.
///
/// The reverse order of the test above, and it fences a different regression. The owner is
/// evaluated first, so anything that let the owner's `false` decide the outcome — an `else if`
/// between the two branches, a `return` where the skip is, or simply forgetting `posted +=` on the
/// org arm — would refuse a fully recoverable org-managed archive. Every other test here keeps a
/// usable owner key, so all of them would stay green while that regression shipped.
///
/// An *unusable* owner rather than an absent one, deliberately: absent skips the branch entirely
/// and so never exercises the `false` return at all.
#[tokio::test]
async fn archives_when_only_the_org_recovery_key_is_usable() {
    let client = MockClient::new();
    let org = org_key();
    let mut info = archive_info(Some("not-a-public-key".to_owned()));
    info.org_recovery_public_key = Some(org.public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        trusting(
            deps(client.clone(), ZeroTranscript::new(0)),
            Some("not-a-public-key"),
            Some(&ORG.public_key),
        ),
    );

    archiver
        .start()
        .await
        .expect("an org key is a durable recipient on its own");

    assert_eq!(client.count("postKeyWrap"), 1);
    let Call::PostKeyWrap(_, wrap) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(wrap["recipient"], "org");
    archiver.stop();
}

#[tokio::test]
async fn includes_parent_session_id_for_a_forked_archive() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
    });
    let mut archiver_init = init("S-child", "M", generate_symmetric_key());
    archiver_init.parent_session_id = Some("S-parent".to_owned());
    let archiver =
        SessionArchiver::new(archiver_init, deps(client.clone(), ZeroTranscript::new(0)));

    archiver.start().await.expect("start");

    let Call::CreateArchive(body) = &client.calls_named("createArchive")[0] else {
        unreachable!()
    };
    assert_eq!(body["sessionId"], "S-child");
    assert_eq!(body["parentSessionId"], "S-parent");
    archiver.stop();
}

#[tokio::test]
async fn disables_itself_when_create_returns_412() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_err(Fail::Http(412, "session owner has no recovery key".into()));
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    archiver
        .start()
        .await
        .expect("a refused archive is not an error");
    archiver.finalize().await;

    assert_eq!(client.count("registerChunk"), 0);
    assert_eq!(
        archiver.state().map(|state| state.status),
        Some(ArchiverStatus::Disabled)
    );
}

#[tokio::test]
async fn flushes_a_delta_in_register_put_confirm_order() {
    let client = MockClient::new();
    let owner = owner_key();
    let transcript = FakeTranscript::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 0));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript.clone()),
    );
    archiver.start().await.expect("start");

    let bytes = vec![7u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()];
    transcript.set(bytes.clone());
    archiver.poke_on_size(Some(transcript.size())).await;

    let Call::RegisterChunk(_, body) = &client.calls_named("registerChunk")[0] else {
        unreachable!()
    };
    assert_eq!(*body, register_body(0, 0));
    assert!(matches!(
        &client.calls_named("putObject")[0],
        Call::PutObject(url, _) if url == "http://m/0"
    ));
    let Call::ConfirmChunk(_, index, confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    assert_eq!(*index, 0);
    assert_eq!(confirm["size"], bytes.len());

    // Ordering falls out of the single call log.
    assert!(client.order_of("registerChunk") < client.order_of("putObject"));
    assert!(client.order_of("putObject") < client.order_of("confirmChunk"));

    // Offset advanced, so a second poke at the same size does nothing.
    archiver.poke_on_size(Some(transcript.size())).await;
    assert_eq!(client.count("registerChunk"), 1);
    archiver.stop();
}

/// The headline invariant test: after a rotation, chunk N still opens with the key wrapped at
/// epoch N and chunk N+1 does **not**.
#[tokio::test]
async fn rotates_k_s_leaving_earlier_chunks_readable() {
    let client = MockClient::new();
    let owner = owner_key();
    let org = org_key();
    let transcript = FakeTranscript::new();
    let mut info = archive_info(Some(owner.public_key));
    info.org_recovery_public_key = Some(org.public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
        s.register_chunk
            .once_ok(register_response(0, 0))
            .once_ok(register_response(1, 1));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });

    let old_key = generate_symmetric_key();
    let key_store = Arc::new(SessionKeyStore::new());
    key_store.set("S", &old_key).expect("fresh key");
    let rotations = RotationLog::new();
    let mut d = deps(client.clone(), transcript.clone());
    d.session_key_store = Some(key_store.clone());
    d.on_session_key_rotated = Some(rotations.clone());
    let archiver = SessionArchiver::new(init("S", "M", old_key.clone()), d);

    archiver.start().await.expect("start");

    let first = vec![1u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()];
    transcript.set(first.clone());
    archiver.poke_on_size(Some(transcript.size())).await;

    let Call::PutObject(_, first_cipher) = &client.calls_named("putObject")[0] else {
        unreachable!()
    };
    let Call::ConfirmChunk(_, _, first_confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    let first_nonce = first_confirm["nonce"].as_str().unwrap().to_owned();
    assert_eq!(
        secretbox_open(
            &Sealed {
                nonce: first_nonce.clone(),
                ciphertext: b64_encode(first_cipher),
            },
            &old_key,
        ),
        Some(b64_encode(&first)),
    );

    archiver.rotate_key(1).await.expect("rotate");
    let new_key = key_store.get("S").expect("rotated key");
    assert_ne!(new_key, old_key);
    // `start()` publishes once the epoch is established, so the rotation is the *last*
    // notification rather than the only one.
    assert_eq!(rotations.last(), Some(("S".to_owned(), new_key.clone())));

    let wraps: Vec<_> = client
        .calls_named("postKeyWrap")
        .into_iter()
        .map(|call| {
            let Call::PostKeyWrap(_, body) = call else {
                unreachable!()
            };
            (
                body["recipient"].as_str().unwrap().to_owned(),
                body["keyId"].as_i64().unwrap(),
            )
        })
        .collect();
    assert!(wraps.contains(&("owner".to_owned(), 1)), "{wraps:?}");
    assert!(wraps.contains(&("org".to_owned(), 1)), "{wraps:?}");

    let second = vec![2u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()];
    let mut combined = first.clone();
    combined.extend_from_slice(&second);
    transcript.set(combined);
    archiver.poke_on_size(Some(transcript.size())).await;

    let registers: Vec<_> = client
        .calls_named("registerChunk")
        .into_iter()
        .map(|call| {
            let Call::RegisterChunk(_, body) = call else {
                unreachable!()
            };
            body
        })
        .collect();
    assert_eq!(registers[0], register_body(0, 0));
    assert_eq!(registers[1], register_body(1, 1));

    let Call::PutObject(_, second_cipher) = &client.calls_named("putObject")[1] else {
        unreachable!()
    };
    let Call::ConfirmChunk(_, _, second_confirm) = &client.calls_named("confirmChunk")[1] else {
        unreachable!()
    };
    let second_nonce = second_confirm["nonce"].as_str().unwrap().to_owned();
    let sealed_second = Sealed {
        nonce: second_nonce,
        ciphertext: b64_encode(second_cipher),
    };
    // The old key must NOT open the new chunk — that is what makes the per-epoch wrap load
    // bearing rather than decorative.
    assert_eq!(secretbox_open(&sealed_second, &old_key), None);
    assert_eq!(
        secretbox_open(&sealed_second, &new_key),
        Some(b64_encode(&second))
    );
    archiver.stop();
}

#[tokio::test]
async fn waits_for_an_in_flight_flush_before_patching_complete() {
    let client = MockClient::new();
    let owner = owner_key();
    let put_gate = Gate::new();
    let transcript = FakeTranscript::new();
    transcript.set(vec![3u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()]);
    let size = transcript.size();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 0));
        s.confirm_chunk.always_ok(());
        s.put_object.always_ok(());
        s.patch_status
            .always_ok(archive_info(Some(owner.public_key)));
    });
    client.gate(|g| g.put_object = Some(put_gate.clone()));

    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript.clone()),
    );
    archiver.start().await.expect("start");

    let ticking = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.tick().await })
    };
    put_gate.wait_entered().await;

    let finalizing = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.finalize().await })
    };
    // Give `finalize` every chance to run ahead of the flush it must wait for.
    tokio::task::yield_now().await;
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert_eq!(client.count("patchStatus"), 0);

    put_gate.release_ok();
    ticking.await.expect("tick task");
    finalizing.await.expect("finalize task");

    let Call::PatchStatus(_, patch) = &client.calls_named("patchStatus")[0] else {
        unreachable!()
    };
    assert_eq!(*patch, json!({ "status": "complete" }));
    assert_eq!(client.count("confirmChunk"), 1);
    assert!(client.order_of("confirmChunk") < client.order_of("patchStatus"));
    let _ = size;
}

#[tokio::test]
async fn resumes_from_manifest_counters() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.chunk_count = 3.0;
    info.total_bytes = 4096.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.post_key_wrap.always_ok(());
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    archiver.start().await.expect("start");
    archiver.poke_on_size(Some(4096)).await;

    assert_eq!(client.count("createArchive"), 0);
    // The transcript is exactly as long as what the manifest already holds, so nothing to send.
    assert_eq!(client.count("registerChunk"), 0);
    archiver.stop();
}

#[tokio::test]
async fn posts_wraps_at_the_archives_own_epoch_for_a_fresh_archive() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.org_recovery_public_key = Some(org_key().public_key);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    archiver.start().await.expect("start");

    // A fresh archive's epoch has nothing under it, so rotating would burn an epoch for nothing.
    assert_eq!(client.count("rotateKeyEpoch"), 0);
    for call in client.calls_named("postKeyWrap") {
        let Call::PostKeyWrap(_, body) = call else {
            unreachable!()
        };
        assert_eq!(body["keyId"], 0);
    }
    assert_eq!(client.count("postKeyWrap"), 2);
    archiver.stop();
}

/// K_s lives only in memory, so a daemon restart mints a fresh one. Writing that key's wrap over
/// the existing epoch would destroy the only way to decrypt the chunks already archived.
#[tokio::test]
async fn claims_a_new_epoch_when_resuming() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 2.0;
    info.chunk_count = 3.0;
    info.total_bytes = 4096.0;
    info.org_recovery_public_key = Some(org_key().public_key);
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 3.0 });
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    archiver.start().await.expect("start");

    let Call::RotateKeyEpoch(_, operation_id, _) = &client.calls_named("rotateKeyEpoch")[0] else {
        unreachable!()
    };
    assert!(
        operation_id.as_deref().unwrap().starts_with("resume-S-"),
        "{operation_id:?}"
    );
    assert_eq!(client.count("postKeyWrap"), 2);
    for call in client.calls_named("postKeyWrap") {
        let Call::PostKeyWrap(_, body) = call else {
            unreachable!()
        };
        assert_eq!(body["keyId"], 3);
    }
    archiver.stop();
}

/// A resume with **no** confirmed chunks still rotates. `chunkCount` counts confirmed chunks
/// only, so a predecessor that uploaded one and died before confirming is invisible here — and
/// its late confirmation would land under a wrap we had already overwritten.
#[tokio::test]
async fn claims_a_new_epoch_even_when_the_manifest_shows_no_chunks() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 4.0;
    info.chunk_count = 0.0;
    info.total_bytes = 0.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 5.0 });
        s.post_key_wrap.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(0)),
    );

    archiver.start().await.expect("start");

    assert_eq!(client.count("rotateKeyEpoch"), 1);
    let Call::PostKeyWrap(_, body) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(body["keyId"], 5);
    archiver.stop();
}

/// Claiming an epoch makes the relay emit `session.rotate-key` back to this machine. Handling
/// that echo while `start()` is still publishing would race two rotations, and the epoch could
/// end up wrapping a different key than the one sealing chunks.
#[tokio::test]
async fn ignores_the_rotate_echo_for_an_epoch_it_claimed_itself() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.chunk_count = 1.0;
    let rotate_gate = Gate::new();
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 1));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    client.gate(|g| g.rotate_key_epoch = Some(rotate_gate.clone()));

    let key = generate_symmetric_key();
    let key_store = Arc::new(SessionKeyStore::new());
    key_store.set("S", &key).expect("fresh key");
    let transcript = FakeTranscript::new();
    transcript.set(vec![1, 2, 3, 4]);
    let mut d = deps(client.clone(), transcript);
    d.session_key_store = Some(key_store.clone());
    let archiver = SessionArchiver::new(init("S", "M", key), d);

    let starting = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.start().await })
    };
    rotate_gate.wait_entered().await;
    // Arrives while the claim is still in flight.
    let echo = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.rotate_key(1).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    rotate_gate.release_ok();
    starting.await.expect("start task").expect("start");
    echo.await.expect("echo task").expect("echo");

    // Exactly one wrap, at the epoch we claimed — the echo must not publish a second.
    let key_ids: Vec<i64> = client
        .calls_named("postKeyWrap")
        .into_iter()
        .map(|call| {
            let Call::PostKeyWrap(_, body) = call else {
                unreachable!()
            };
            body["keyId"].as_i64().unwrap()
        })
        .collect();
    assert_eq!(key_ids, vec![1]);

    archiver.tick().await;
    let Call::PutObject(_, cipher) = &client.calls_named("putObject")[0] else {
        unreachable!()
    };
    let Call::ConfirmChunk(_, _, confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    // The key sealing chunks is still the key wrapped at that epoch.
    assert_eq!(
        secretbox_open(
            &Sealed {
                nonce: confirm["nonce"].as_str().unwrap().to_owned(),
                ciphertext: b64_encode(cipher),
            },
            &key_store.get("S").unwrap(),
        ),
        Some(b64_encode(&[1u8, 2, 3, 4])),
    );
    archiver.stop();
}

#[tokio::test]
async fn resyncs_counters_after_a_lost_confirmation() {
    let client = MockClient::new();
    let owner = owner_key();
    let info = archive_info(Some(owner.public_key));
    let mut resynced = info.clone();
    resynced.chunk_count = 1.0;
    resynced.total_bytes = 4.0;
    client.script(|s| {
        s.find_archive.once_ok(None).always_ok(Some(resynced));
        s.create_archive.always_ok(info);
        s.post_key_wrap.always_ok(());
        s.register_chunk
            .once_ok(register_response(0, 0))
            .once_err(Fail::conflict("chunk_already_confirmed"))
            .once_ok(register_response(1, 0));
        s.put_object.always_ok(());
        // The relay recorded the chunk; only the response was lost.
        s.confirm_chunk
            .once_err(Fail::Message("socket hang up".into()))
            .always_ok(());
    });
    let transcript = ZeroTranscript::new(4);
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript.clone()),
    );

    archiver.start().await.expect("start");
    archiver.tick().await; // registers + uploads index 0, confirm reply lost
    archiver.tick().await; // hits 409 already-confirmed, resyncs rather than looping

    // The counters came from the manifest, not from a local guess: offset 4, next index 1.
    let state = archiver.state().expect("state");
    assert_eq!((state.last_offset, state.next_index), (4, 1));

    transcript.set_size(8);
    archiver.tick().await;

    // Archiving continued past the lost confirmation instead of retrying index 0 forever.
    let registers = client.calls_named("registerChunk");
    let Call::RegisterChunk(_, last) = registers.last().unwrap() else {
        unreachable!()
    };
    assert_eq!(*last, register_body(1, 0));
    archiver.stop();
}

#[tokio::test]
async fn re_seals_instead_of_uploading_when_the_epoch_moved() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk
            .once_err(Fail::conflict("key_epoch_changed"))
            .once_ok(register_response(0, 1));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    let transcript = FakeTranscript::new();
    transcript.set(vec![5, 6, 7, 8]);
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript),
    );

    archiver.start().await.expect("start");
    archiver.tick().await;

    // Nothing uploaded under the stale epoch, and the offset did not advance...
    assert_eq!(client.count("putObject"), 0);
    assert_eq!(client.count("confirmChunk"), 0);
    // ...and crucially this is **not** counted as a flush failure. A rotation is expected
    // traffic; counting it would mark the archive failed after five of them, and an archive
    // whose owner rotates keys often would stop archiving for that reason alone.
    assert_eq!(
        archiver.state().map(|state| state.consecutive_failures),
        Some(0)
    );

    // ...so the same delta is re-sealed and uploaded on the next tick.
    archiver.tick().await;
    let registers = client.calls_named("registerChunk");
    let Call::RegisterChunk(_, second) = &registers[1] else {
        unreachable!()
    };
    assert_eq!(*second, register_body(0, 0));
    assert_eq!(client.count("putObject"), 1);
    let Call::ConfirmChunk(_, _, confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    assert_eq!(confirm["size"], 4);
    archiver.stop();
}

/// The relay has already advanced the epoch by the time the rotation fails, so a flush queued
/// while it was in flight must not go on to seal with the old key: it would register under an
/// epoch whose wraps never landed.
#[tokio::test]
async fn does_not_seal_a_queued_flush_after_a_failed_rotation() {
    let client = MockClient::new();
    let owner = owner_key();
    let wrap_gate = Gate::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 0));
    });
    // start()'s wrap succeeds (call 0); the rotation's wrap (call 1) hangs, then fails.
    client.gate(|g| g.post_key_wrap_nth = Some((1, wrap_gate.clone())));

    let transcript = FakeTranscript::new();
    transcript.set(vec![9, 9, 9, 9]);
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript),
    );
    archiver.start().await.expect("start");

    let rotating = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.rotate_key(1).await })
    };
    wrap_gate.wait_entered().await;
    let flushing = {
        let archiver = archiver.clone();
        tokio::spawn(async move { archiver.tick().await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    wrap_gate.release_err(Fail::Http(500, "wrap failed".into()));

    assert!(rotating.await.expect("rotate task").is_err());
    flushing.await.expect("flush task");

    assert_eq!(client.count("registerChunk"), 0);
    assert_eq!(client.count("putObject"), 0);
    assert_eq!(
        archiver.state().map(|state| state.status),
        Some(ArchiverStatus::Failed)
    );
}

#[tokio::test]
async fn retries_the_epoch_claim_once_with_the_same_operation_id() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 2.0;
    info.chunk_count = 1.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.post_key_wrap.always_ok(());
        s.rotate_key_epoch
            .once_err(Fail::Http(503, "unavailable".into()))
            .once_ok(ArchiveRotateKeyResponse { new_key_id: 3.0 });
    });
    let mut d = deps(client.clone(), ZeroTranscript::new(0));
    d.now = Arc::new(|| 1234);
    let archiver = SessionArchiver::new(init("S", "M", generate_symmetric_key()), d);

    archiver.start().await.expect("start");

    // Same operation id both times, so the relay cannot burn two epochs.
    let ids: Vec<Option<String>> = client
        .calls_named("rotateKeyEpoch")
        .into_iter()
        .map(|call| {
            let Call::RotateKeyEpoch(_, id, _) = call else {
                unreachable!()
            };
            id
        })
        .collect();
    assert_eq!(
        ids,
        vec![
            Some("resume-S-1234".to_owned()),
            Some("resume-S-1234".to_owned())
        ]
    );
    let Call::PostKeyWrap(_, body) = &client.calls_named("postKeyWrap")[0] else {
        unreachable!()
    };
    assert_eq!(body["keyId"], 3);
    archiver.stop();
}

#[tokio::test]
async fn does_not_retry_the_epoch_claim_when_the_relay_refuses_it() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 1.0;
    info.chunk_count = 1.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_err(Fail::Http(403, "forbidden".into()));
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(8)),
    );

    archiver.start().await.expect("start");
    archiver.tick().await;

    assert_eq!(client.count("rotateKeyEpoch"), 1);
    assert_eq!(client.count("postKeyWrap"), 0);
    assert_eq!(client.count("registerChunk"), 0);
    archiver.stop();
}

/// Never clobber a wrap we cannot safely replace, and never write chunks that no wrapped key
/// can open.
#[tokio::test]
async fn does_not_archive_at_all_when_claiming_a_new_epoch_fails() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 1.0;
    info.chunk_count = 2.0;
    info.total_bytes = 100.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_err(Fail::Http(500, "boom".into()));
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    archiver.start().await.expect("start");
    archiver.poke_on_size(Some(4096)).await;

    assert_eq!(client.count("postKeyWrap"), 0);
    assert_eq!(client.count("registerChunk"), 0);
    assert_eq!(
        archiver.state().map(|state| state.status),
        Some(ArchiverStatus::Disabled)
    );
    archiver.stop();
}

/// The epoch is only advertised once its wraps exist: a wrap failure during `start` leaves the
/// archiver failed rather than sealing into an epoch with no wrap.
#[tokio::test]
async fn advertises_the_epoch_only_after_its_wraps_exist() {
    let client = MockClient::new();
    let owner = owner_key();
    let mut info = archive_info(Some(owner.public_key));
    info.current_key_id = 7.0;
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 8.0 });
        s.post_key_wrap
            .always_err(Fail::Http(500, "wrap store down".into()));
    });
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4096)),
    );

    let started = archiver.start().await;

    assert!(started.is_err(), "a failed wrap must not be swallowed");
    let state = archiver.state().expect("state");
    assert_eq!(state.status, ArchiverStatus::Failed);
    // Still the epoch the manifest reported, *not* the one whose wraps failed: anything that
    // read `key_id` and sealed with it would produce an unreadable chunk.
    assert_eq!(state.key_id, 7);

    archiver.tick().await;
    assert_eq!(client.count("registerChunk"), 0);
}

#[tokio::test]
async fn transitions_to_failed_after_max_consecutive_failures() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_err(Fail::Http(500, "boom".into()));
        s.patch_status
            .always_ok(archive_info(Some(owner.public_key)));
    });
    let transcript = FakeTranscript::new();
    transcript.set(vec![1u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()]);
    let size = transcript.size();
    let archiver = SessionArchiver::new(
        init("S", "M", generate_symmetric_key()),
        deps(client.clone(), transcript),
    );
    archiver.start().await.expect("start");

    for _ in 0..MAX_CONSECUTIVE_FAILURES {
        archiver.poke_on_size(Some(size)).await;
    }

    let Call::PatchStatus(_, patch) = &client.calls_named("patchStatus")[0] else {
        unreachable!()
    };
    assert_eq!(*patch, json!({ "status": "failed" }));
    archiver.stop();
}

/// Chunk boundaries are byte offsets, not line boundaries. The archiver must never parse the
/// transcript, and the reassembled bytes must be identical to the file.
#[tokio::test]
async fn archives_arbitrary_byte_splits_without_parsing_json_lines() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_chunk
            .once_ok(register_response(0, 0))
            .once_ok(register_response(1, 0));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
        // `finalize` completes the archive once the tail is in.
        s.patch_status
            .always_ok(archive_info(Some(owner.public_key)));
    });

    let session_key = generate_symmetric_key();
    let mut bytes = vec![120u8; usize::try_from(FLUSH_SIZE_THRESHOLD).unwrap()];
    bytes.extend_from_slice(br#"{"role":"user","content":"x"}"#);
    bytes.push(b'\n');
    let transcript = FakeTranscript::new();
    transcript.set(bytes.clone());
    // The first flush sees only the prefix; the tail arrives afterwards.
    transcript.set_size(FLUSH_SIZE_THRESHOLD);

    let archiver = SessionArchiver::new(
        init("S", "M", session_key.clone()),
        deps(client.clone(), transcript.clone()),
    );
    archiver.start().await.expect("start");
    archiver.poke_on_size(Some(FLUSH_SIZE_THRESHOLD)).await;
    transcript.set_size(bytes.len() as u64);
    archiver.finalize().await;

    let puts = client.calls_named("putObject");
    let confirms = client.calls_named("confirmChunk");
    assert_eq!(puts.len(), 2, "the delta split across two chunks");
    let mut reassembled = Vec::new();
    for (put, confirm) in puts.iter().zip(confirms.iter()) {
        let (Call::PutObject(_, cipher), Call::ConfirmChunk(_, _, body)) = (put, confirm) else {
            unreachable!()
        };
        let opened = secretbox_open(
            &Sealed {
                nonce: body["nonce"].as_str().unwrap().to_owned(),
                ciphertext: b64_encode(cipher),
            },
            &session_key,
        )
        .expect("chunk opens with the session key");
        reassembled.extend_from_slice(&cadre_crypto::b64_decode(&opened).unwrap());
    }
    assert_eq!(reassembled, bytes);
}

/// The real transcript reader, on a real file.
///
/// The short-read case is the one that matters: the size came from a `stat` that is already
/// stale by the time the read happens, so asking for more bytes than exist must return what is
/// there rather than erroring or zero-padding. A zero-padded delta would be archived — sealed,
/// uploaded and confirmed — and the padding would be indistinguishable from transcript content
/// on restore.
#[tokio::test]
async fn the_filesystem_transcript_source_returns_short_reads_verbatim() {
    use cadre_archive::archiver::{FsTranscriptSource, TranscriptSource as _};

    let path = std::env::temp_dir().join(format!("cadre-transcript-{}.jsonl", std::process::id()));
    std::fs::write(&path, b"abcdefghij").expect("write");
    let source = FsTranscriptSource;

    assert_eq!(source.stat_size(&path).await.expect("stat"), 10);
    assert_eq!(
        source.read_bytes(&path, 3, 7).await.expect("read"),
        b"defg".to_vec()
    );
    // Past the end: what exists, not an error and not padding.
    assert_eq!(
        source.read_bytes(&path, 6, 100).await.expect("read"),
        b"ghij".to_vec()
    );
    // An empty range never opens the file at all.
    assert!(source
        .read_bytes(&path, 4, 4)
        .await
        .expect("read")
        .is_empty());
    std::fs::remove_file(&path).ok();
}

// ── F1: the writer lease ─────────────────────────────────────────────────────────────────

fn lease() -> WriterLease {
    WriterLease {
        fence_epoch: 4,
        writer_id: "w-self".to_owned(),
    }
}

#[tokio::test]
async fn presents_the_lease_on_every_archive_mutating_call() {
    let client = MockClient::new();
    let owner = owner_key();
    let info = archive_info(Some(owner.public_key));
    client.script(|s| {
        s.find_archive.always_ok(Some(info.clone())); // resumed, so it also rotates
        s.post_key_wrap.always_ok(());
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
        s.register_chunk.always_ok(register_response(0, 1));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
        s.patch_status.always_ok(info);
    });
    publish_writer_lease("M-lease", lease());
    let archiver = SessionArchiver::new(
        init("S", "M-lease", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4)),
    );

    archiver.start().await.expect("start");
    archiver.finalize().await;
    revoke_writer_lease("M-lease");

    let Call::RotateKeyEpoch(_, _, rotate_lease) = &client.calls_named("rotateKeyEpoch")[0] else {
        unreachable!()
    };
    assert_eq!(rotate_lease.as_ref(), Some(&lease()));
    for name in ["postKeyWrap", "registerChunk", "patchStatus"] {
        for call in client.calls_named(name) {
            let body = match call {
                Call::PostKeyWrap(_, body)
                | Call::RegisterChunk(_, body)
                | Call::PatchStatus(_, body) => body,
                _ => unreachable!(),
            };
            assert_eq!(body["fenceEpoch"], 4, "{name} carried no fence epoch");
            assert_eq!(body["writerId"], "w-self", "{name} carried no writer id");
        }
    }
    let Call::ConfirmChunk(_, _, confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    assert_eq!(confirm["fenceEpoch"], 4);
    assert_eq!(confirm["writerId"], "w-self");
}

#[tokio::test]
async fn presents_nothing_when_no_lease_was_claimed() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 0));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    let archiver = SessionArchiver::new(
        init("S", "M-nolease", generate_symmetric_key()),
        deps(client.clone(), ZeroTranscript::new(4)),
    );

    archiver.start().await.expect("start");
    archiver.tick().await;

    let Call::RegisterChunk(_, body) = &client.calls_named("registerChunk")[0] else {
        unreachable!()
    };
    // Byte-identical to a pre-F1 daemon's body: the fields are absent, not null.
    assert_eq!(*body, register_body(0, 0));
    archiver.stop();
}

#[tokio::test]
async fn stops_archiving_for_good_when_the_relay_fences_the_identity() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk
            .always_err(Fail::conflict("identity_fenced"));
    });
    let mut d = deps(client.clone(), ZeroTranscript::new(4));
    d.writer_lease = Some(Arc::new(|| Some(lease())));
    let archiver = SessionArchiver::new(init("S", "M-fenced", generate_symmetric_key()), d);

    archiver.start().await.expect("start");
    archiver.tick().await;

    assert_eq!(client.count("registerChunk"), 1);
    // Terminal, not retryable: no upload, no confirmation, and crucially no status patch —
    // that write is fenced too, and would report *the survivor's* archive as failed.
    assert_eq!(client.count("putObject"), 0);
    assert_eq!(client.count("patchStatus"), 0);

    archiver.tick().await;
    archiver.finalize().await;
    assert_eq!(client.count("registerChunk"), 1);
    assert_eq!(client.count("patchStatus"), 0);
    assert_eq!(
        archiver.state().map(|state| state.status),
        Some(ArchiverStatus::Fenced)
    );
}

#[tokio::test]
async fn retries_instead_of_stopping_while_its_lease_is_not_established() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        let register = &mut s.register_chunk;
        for _ in 0..(MAX_CONSECUTIVE_FAILURES + 1) {
            register.once_err(Fail::conflict("lease_not_established"));
        }
        register.always_ok(register_response(0, 0));
        s.put_object.always_ok(());
        s.confirm_chunk.always_ok(());
    });
    let mut d = deps(client.clone(), ZeroTranscript::new(4));
    d.writer_lease = Some(Arc::new(|| Some(lease())));
    let archiver = SessionArchiver::new(init("S", "M-pending", generate_symmetric_key()), d);

    archiver.start().await.expect("start");
    // More refusals than MAX_CONSECUTIVE_FAILURES: a slow start must not mark the archive
    // failed, because these are not flush failures.
    for _ in 0..(MAX_CONSECUTIVE_FAILURES + 1) {
        archiver.tick().await;
    }
    assert_eq!(client.count("patchStatus"), 0);
    assert_eq!(client.count("putObject"), 0);

    // Once the claim lands, the same delta is sealed and archived from the same offset.
    archiver.tick().await;
    assert_eq!(client.count("putObject"), 1);
    let Call::ConfirmChunk(_, _, confirm) = &client.calls_named("confirmChunk")[0] else {
        unreachable!()
    };
    assert_eq!(confirm["fenceEpoch"], 4);
    archiver.stop();
}

#[tokio::test]
async fn a_fenced_confirmation_is_terminal_too() {
    let client = MockClient::new();
    let owner = owner_key();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(owner.public_key)));
        s.post_key_wrap.always_ok(());
        s.register_chunk.always_ok(register_response(0, 0));
        s.put_object.always_ok(());
        s.confirm_chunk
            .once_err(Fail::conflict("identity_fenced"))
            .always_ok(());
    });
    let mut d = deps(client.clone(), ZeroTranscript::new(4));
    d.writer_lease = Some(Arc::new(|| Some(lease())));
    let archiver = SessionArchiver::new(init("S", "M-fenced-confirm", generate_symmetric_key()), d);

    archiver.start().await.expect("start");
    archiver.tick().await;
    // The writer has lost the identity, and its offset never advanced, so retrying would
    // re-register the same index forever.
    archiver.tick().await;
    archiver.finalize().await;

    assert_eq!(client.count("registerChunk"), 1);
    assert_eq!(client.count("patchStatus"), 0);
}
