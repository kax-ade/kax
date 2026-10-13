//! The portable CADRE transcript an archiver seals at finalize, beside the raw chunks.
//!
//! See `SessionArchiver::seal_projection`. Every assertion below is about one of three claims: the
//! projection is sealed exactly as a chunk is (same key, same epoch rule, never plaintext on the
//! wire); it never costs the raw archive anything (an older relay, a vendor with no reader); and a
//! confirmed revision is never overwritten.

mod support;

use std::sync::Arc;

use cadre_archive::archiver::{ArchiverDeps, ArchiverInit, ArchiverStatus, SessionArchiver};
use cadre_crypto::{
    b64_decode, b64_encode, generate_signing_key_pair, generate_symmetric_key, secretbox_open,
    Sealed,
};
use cadre_protocol::generated::{ArchiveRotateKeyResponse, ArchiveVendorSchema};
use serde_json::json;
use support::{archive_info, projection_register_response, Call, Fail, FakeTranscript, MockClient};

static OWNER: std::sync::LazyLock<cadre_crypto::SigningKeyPairB64> =
    std::sync::LazyLock::new(generate_signing_key_pair);

fn init() -> ArchiverInit {
    ArchiverInit {
        session_id: "S".to_owned(),
        machine_id: "M".to_owned(),
        workspace_id: "W".to_owned(),
        owner_user_id: "U".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        transcript_path: "/tmp/jsonl".into(),
        session_key: generate_symmetric_key(),
        parent_session_id: None,
    }
}

fn deps(client: Arc<MockClient>, source: Arc<StubProjection>) -> ArchiverDeps {
    ArchiverDeps {
        client,
        writer_lease: None,
        session_key_store: None,
        on_session_key_rotated: None,
        transcript: FakeTranscript::new(),
        now: Arc::new(|| 0),
        trusted_recovery_keys: cadre_archive::TrustedRecoveryKeys {
            owner: Some(OWNER.public_key.clone()),
            org: None,
        },
        projection: Some(source),
    }
}

/// A builder answering with a fixed document stamped with the revision it was asked for.
struct StubProjection {
    asked: std::sync::Mutex<Vec<i64>>,
    /// `false` models a vendor with no history reader.
    available: bool,
}

impl StubProjection {
    fn new(available: bool) -> Arc<Self> {
        Arc::new(Self {
            asked: std::sync::Mutex::new(Vec::new()),
            available,
        })
    }

    fn document(revision: i64) -> Vec<u8> {
        format!(r#"{{"format":"cadre.portable-transcript","version":1,"revision":{revision}}}"#)
            .into_bytes()
    }

    fn asked(&self) -> Vec<i64> {
        self.asked.lock().expect("asked").clone()
    }
}

#[async_trait::async_trait]
impl cadre_archive::ProjectionSource for StubProjection {
    async fn build(
        &self,
        _transcript_path: &std::path::Path,
        _vendor: ArchiveVendorSchema,
        _session_id: &str,
        revision: i64,
    ) -> cadre_archive::Result<Option<Vec<u8>>> {
        self.asked.lock().expect("asked").push(revision);
        Ok(self.available.then(|| Self::document(revision)))
    }
}

/// Finalize seals the portable transcript **beside** the raw chunks: register, PUT, confirm, under
/// the archive's epoch, sealed with the very key the chunks use — and before `complete`.
#[tokio::test]
async fn finalize_seals_the_portable_transcript_with_the_session_key_before_completing() {
    let client = MockClient::new();
    let source = StubProjection::new(true);
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_projection
            .always_ok(projection_register_response(1, 0));
        s.put_object.always_ok(());
        s.confirm_projection.always_ok(());
        s.patch_status.always_ok(archive_info(None));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), source.clone()));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(source.asked(), vec![1]);
    let Call::RegisterProjection(_, register) = &client.calls_named("registerProjection")[0] else {
        unreachable!()
    };
    assert_eq!(*register, json!({ "revision": 1, "expectedKeyId": 0 }));
    let Call::PutObject(url, ciphertext) = &client.calls_named("putObject")[0] else {
        unreachable!()
    };
    assert_eq!(url, "https://objects.test/projection/1");
    let Call::ConfirmProjection(_, revision, confirm) = &client.calls_named("confirmProjection")[0]
    else {
        unreachable!()
    };
    assert_eq!(*revision, 1);
    let document = StubProjection::document(1);
    assert_eq!(confirm["size"], document.len());
    assert_eq!(confirm["expectedKeyId"], 0);
    assert!(
        !ciphertext
            .windows(document.len())
            .any(|w| w == document.as_slice()),
        "the relay's object store never receives the projection in the clear"
    );
    // The same mechanism as a chunk: `secretbox(b64(bytes), K_s)`.
    let opened = secretbox_open(
        &Sealed {
            nonce: confirm["nonce"].as_str().expect("nonce").to_owned(),
            ciphertext: b64_encode(ciphertext),
        },
        &archiver.session_key(),
    )
    .expect("opens with the session key");
    assert_eq!(b64_decode(&opened).expect("b64"), document);

    assert!(client.order_of("registerProjection") < client.order_of("putObject"));
    assert!(client.order_of("putObject") < client.order_of("confirmProjection"));
    assert!(client.order_of("confirmProjection") < client.order_of("patchStatus"));
    assert_eq!(
        archiver.state().map(|s| s.status),
        Some(ArchiverStatus::Complete)
    );
}

/// A resumed archive seals the **next** revision, for the epoch this run claimed.
#[tokio::test]
async fn a_resumed_archive_seals_the_next_projection_revision() {
    let client = MockClient::new();
    let source = StubProjection::new(true);
    let mut info = archive_info(Some(OWNER.public_key.clone()));
    info.projection_revision = Some(2);
    client.script(|s| {
        s.find_archive.always_ok(Some(info));
        s.post_key_wrap.always_ok(());
        s.rotate_key_epoch
            .always_ok(ArchiveRotateKeyResponse { new_key_id: 1.0 });
        s.register_projection
            .always_ok(projection_register_response(3, 1));
        s.put_object.always_ok(());
        s.confirm_projection.always_ok(());
        s.patch_status.always_ok(archive_info(None));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), source.clone()));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(source.asked(), vec![3]);
    let Call::RegisterProjection(_, register) = &client.calls_named("registerProjection")[0] else {
        unreachable!()
    };
    assert_eq!(*register, json!({ "revision": 3, "expectedKeyId": 1 }));
}

/// A relay that predates portable history has no projection routes and answers 404. The archive
/// still completes exactly as before: the raw transcript *is* the archive.
#[tokio::test]
async fn an_older_relay_without_projection_routes_still_completes_the_archive() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_projection
            .always_err(Fail::Http(404, r#"{"error":"not found"}"#.to_owned()));
        s.patch_status.always_ok(archive_info(None));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), StubProjection::new(true)));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(
        client.count("putObject"),
        0,
        "nothing uploaded without a slot"
    );
    assert_eq!(client.count("patchStatus"), 1);
    assert_eq!(
        archiver.state().map(|s| s.status),
        Some(ArchiverStatus::Complete)
    );
}

/// A vendor with no history reader gets no projection — not one guessed through another vendor's
/// parser — and the relay is not asked for a slot nothing will fill.
#[tokio::test]
async fn no_projection_is_registered_when_the_vendor_has_no_reader() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.patch_status.always_ok(archive_info(None));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), StubProjection::new(false)));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(client.count("registerProjection"), 0);
    assert_eq!(
        archiver.state().map(|s| s.status),
        Some(ArchiverStatus::Complete)
    );
}

/// A predecessor confirmed the revision this run picked after it read the manifest. That one is
/// left alone, and the projection is rebuilt once at the next revision.
#[tokio::test]
async fn an_already_confirmed_revision_is_rebuilt_at_the_next_one() {
    let client = MockClient::new();
    let source = StubProjection::new(true);
    let mut moved = archive_info(Some(OWNER.public_key.clone()));
    moved.projection_revision = Some(1);
    client.script(|s| {
        s.find_archive.once_ok(None).always_ok(Some(moved));
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_projection
            .once_err(Fail::conflict("projection_already_confirmed"))
            .always_ok(projection_register_response(2, 0));
        s.put_object.always_ok(());
        s.confirm_projection.always_ok(());
        s.patch_status.always_ok(archive_info(None));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), source.clone()));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(source.asked(), vec![1, 2]);
    let Call::ConfirmProjection(_, revision, _) = &client.calls_named("confirmProjection")[0]
    else {
        unreachable!()
    };
    assert_eq!(*revision, 2);
    assert_eq!(client.count("confirmProjection"), 1);
}

/// A fenced identity is terminal on this path as on the chunk path: no `complete` is patched.
#[tokio::test]
async fn a_fenced_projection_upload_is_terminal() {
    let client = MockClient::new();
    client.script(|s| {
        s.find_archive.always_ok(None);
        s.create_archive
            .always_ok(archive_info(Some(OWNER.public_key.clone())));
        s.post_key_wrap.always_ok(());
        s.register_projection
            .always_err(Fail::conflict("identity_fenced"));
    });
    let archiver = SessionArchiver::new(init(), deps(client.clone(), StubProjection::new(true)));
    archiver.start().await.expect("start");
    archiver.finalize().await;

    assert_eq!(client.count("patchStatus"), 0);
    assert_eq!(
        archiver.state().map(|s| s.status),
        Some(ArchiverStatus::Fenced)
    );
}
