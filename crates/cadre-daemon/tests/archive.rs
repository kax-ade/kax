//! `manager.archive.test.ts` — the daemon's half of encrypted archiving.
//!
//! Read `src/archive.rs`'s header first: everything here is an assertion about the key-epoch
//! invariant `cadre-archive` states, seen from the side that owns the key store.
//!
//! # Mutation log
//!
//! Every test below was watched failing against a deliberately broken implementation before being
//! trusted, because this repository has found seven false-greens in two days and two of them were
//! in Rust crates written during it. These four mutations were applied one at a time to the source
//! and the suite re-run; what went red is recorded verbatim, including the tests that did **not**.
//!
//! | mutation | tests that went red |
//! |---|---|
//! | `launch_archiver_for` not called from `start_managed` | all eight that need an archiver: `starts_an_archiver_for_a_spawned_session…`, `…under_the_same_id_when_a_discovered_conversation_is_awakened`, `publishes_the_owner_wrap…`, `finalizes_the_archiver…`, `finalizes_once…`, `rotates_the_active_archivers_key…`, and both `releases_grants_at_epoch_zero_when_the_{transcript,workspace}…` |
//! | the owner/workspace early return dropped its `allow_session_grants_at_epoch_zero` | `releases_grants_at_epoch_zero_when_the_workspace_cannot_be_named` |
//! | `finalize_archiver` not called from `stop` | `finalizes_the_archiver_when_the_session_is_stopped`, `finalizes_once_however_many_stops_arrive` |
//! | `handle_session_rotate_key` made a no-op | `rotates_the_active_archivers_key_and_tells_the_grant_hook` |
//!
//! `starts_an_archiver_under_the_same_id_when_a_discovered_conversation_is_awakened` is fenced by
//! the first mutation only, and that is worth stating: it asserts an *id*, and the id it asserts is
//! produced by the awaken path this crate already had. What it adds is that the archive follows the
//! conversation rather than being minted beside it.

mod common;

use std::sync::Arc;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, Deps, SessionKeyStore, SessionManager};
use cadre_protocol::generated::{
    ArchiveKeyWrapRecipientSchema, ClientCommand, SessionRotateKeyEvent, SessionSpawn,
    SessionTakeover, Vendor,
};
use common::archive::{
    FixedLocate, RecordingArchiveClient, RecordingRotations, TempDir, TestArchiveEnv,
};
use common::{ctx, quiet_ctx, spawn_args, Sink};

const T: &str = "2026-06-09T00:00:00.000Z";

struct Built {
    manager: SessionManager,
    /// The archive environment, when one was wired — so a test can assert on what it was *asked*.
    env: Option<Arc<TestArchiveEnv>>,
    client: Arc<RecordingArchiveClient>,
    keys: Arc<SessionKeyStore>,
    rotations: Arc<RecordingRotations>,
    locate: Arc<FixedLocate>,
    out: Sink,
    _dir: TempDir,
}

/// A manager wired for archiving, with an adapter registered under the id `resolve` defaults to.
fn build(with_archive: bool, workspace_known: bool, transcript: bool) -> Built {
    build_with(with_archive, workspace_known, transcript, None)
}

fn build_with(
    with_archive: bool,
    workspace_known: bool,
    transcript: bool,
    portable_history: Option<Arc<dyn cadre_archive::ProjectionSource>>,
) -> Built {
    let dir = TempDir::new("cadre-archive-manager");
    let path = dir.write("session.jsonl", b"");
    let adapter = FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_string(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    });
    let mut registry = AdapterRegistry::new();
    registry.register(adapter);
    let client = RecordingArchiveClient::shared();
    let keys = Arc::new(SessionKeyStore::new());
    let rotations = RecordingRotations::shared();
    let locate = if transcript {
        FixedLocate::at(path)
    } else {
        FixedLocate::missing()
    };
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1"]);
    deps.now = Arc::new(|| T.to_string());
    deps.session_key_store = Arc::clone(&keys);
    deps.on_session_key_rotated = Some(Arc::clone(&rotations) as Arc<_>);
    deps.locate_transcript = Some(Arc::clone(&locate) as Arc<_>);
    // One attempt: the retry window exists for Codex's late thread id, and waiting it out here
    // would make every "no transcript" test take three seconds.
    deps.archive_locate_attempts = 1;
    deps.portable_history = portable_history;
    let mut env = None;
    if with_archive {
        let wired = if workspace_known {
            TestArchiveEnv::new(Arc::clone(&client) as Arc<_>)
        } else {
            TestArchiveEnv::without_workspace(Arc::clone(&client) as Arc<_>)
        };
        env = Some(Arc::clone(&wired));
        deps.archive = Some(wired as Arc<_>);
    }
    let manager = SessionManager::new(deps);
    let out = Sink::new();
    let sink = out.clone();
    std::mem::forget(manager.on_event(move |event| sink.push(event)));
    Built {
        manager,
        env,
        client,
        keys,
        rotations,
        locate,
        out,
        _dir: dir,
    }
}

fn spawn(machine: &str) -> ClientCommand {
    ClientCommand::SessionSpawn(SessionSpawn {
        r#type: SessionSpawn::TYPE.to_string(),
        machine_id: machine.to_string(),
        vendor: Vendor::Claude,
        cwd: Some("/x".to_string()),
        args: spawn_args_for_claude(),
        conversation_id: None,
        request_id: None,
        target: None,
    })
}

/// The harness's default args pin `adapterId: "fake"`; these tests register `claude` instead, so
/// resolution goes through the vendor default — which is what a real `session.spawn` does.
fn spawn_args_for_claude() -> cadre_protocol::generated::SpawnArgs {
    let mut args = spawn_args();
    args.adapter_id = None;
    args
}

#[tokio::test]
async fn starts_an_archiver_for_a_spawned_session_when_archive_deps_exist() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    let creates = b.client.creates();
    assert_eq!(creates.len(), 1, "one archive per session");
    assert_eq!(creates[0].session_id, "s-1");
    assert_eq!(creates[0].machine_id.as_deref(), Some("m-1"));
    assert_eq!(creates[0].owner_user_id, "u-owner");
    assert_eq!(creates[0].workspace_id, "w-1");
    // Asked for the *session's* transcript, with the vendor session id the adapter knows (none, for
    // this double) — the lazy read the Codex case needs.
    assert_eq!(
        b.locate.asked(),
        vec![(Vendor::Claude, "s-1".to_string(), None)]
    );
    b.manager.stop_all().await;
}

/// **Whatever the client calls itself is what the archive is asked about.**
///
/// `session.spawn` carries a required `machineId` and nothing validates it (`ops.rs:311` copies it
/// straight into the stored summary), so both CLI spawn paths send the literal `"cli"`
/// (`cadre-cli/src/verbs/session_client.rs:596`, `run_wrapper.rs:468`) and the GUI defaults to
/// `"local"` (`controller.ts:2887`). This pins where that string ends up: not on a label, but in
/// `workspace_id_for`, which selects the tenancy the archive is filed under — and, through
/// `ArchiverInit.machine_id`, the identity the relay checks writer leases and key grants against.
///
/// It is dormant today rather than broken: `cadred` leaves `deps.archive` as `None`
/// (`crates/cadred/src/daemon.rs:316`), so nothing in the shipped daemon reaches this resolution at
/// all. That is exactly why it wants a test — the hazard is invisible until archiving is wired, and
/// then it is an authorization input sourced from an unvalidated client string.
///
/// Asserted as `["cli"]` rather than "not the daemon's id" so the day this changes, the test says
/// what it changed to.
#[tokio::test]
async fn the_archive_tenancy_is_resolved_from_the_name_the_client_sent() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("cli"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    let env = b
        .env
        .as_ref()
        .expect("this build wires an archive environment");
    assert_eq!(
        env.asked(),
        vec!["cli".to_string()],
        "the tenancy lookup got the client's claim"
    );
    // And it is what the relay is told the archive belongs to.
    assert_eq!(b.client.creates()[0].machine_id.as_deref(), Some("cli"));
    b.manager.stop_all().await;
}

/// The archiver publishes the epoch's wraps **before** advertising it, and the store is the one the
/// manager was handed rather than one the archiver minted.
#[tokio::test]
async fn publishes_the_owner_wrap_for_the_epoch_the_relay_established() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    let wraps = b.client.key_wraps();
    assert_eq!(wraps.len(), 1, "one recovery key configured, so one wrap");
    assert_eq!(wraps[0].0, "s-1");
    assert_eq!(wraps[0].1.recipient, ArchiveKeyWrapRecipientSchema::Owner);
    // A fresh archive is already at an epoch nothing has been written under, so no rotation and the
    // wrap belongs to epoch 0.
    assert_eq!(wraps[0].1.key_id, 0);
    assert!(
        b.keys.has_key_id("s-1"),
        "the epoch is known, so grants may flow"
    );
    assert!(
        b.keys.get("s-1").is_some(),
        "the manager's store holds the key the archiver seals with"
    );
    b.manager.stop_all().await;
}

#[tokio::test]
async fn spawns_without_archive_deps_without_failing() {
    let b = build(false, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    assert_eq!(
        b.manager
            .list_session_summaries()
            .iter()
            .map(|s| s.session_id.clone())
            .collect::<Vec<_>>(),
        vec!["s-1".to_string()]
    );
    assert!(b.client.creates().is_empty());
    assert!(b.out.errors().is_empty(), "{}", b.out.error_text());
    b.manager.stop_all().await;
}

#[tokio::test]
async fn finalizes_the_archiver_when_the_session_is_stopped() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;
    assert!(!b.client.creates().is_empty());

    b.manager.stop("s-1").await;

    assert_eq!(
        b.client.status_patches(),
        vec![(
            "s-1".to_string(),
            cadre_protocol::generated::ArchiveStatusSchema::Complete
        )]
    );
    // Point 4 of the module header: the key goes with the session, so a later resume arrives with a
    // fresh one and the archiver is forced to claim a new epoch.
    assert!(
        b.keys.get("s-1").is_none(),
        "the session key was dropped with the session"
    );
    b.manager.stop_all().await;
}

/// Awakening resumes the conversation **in place**, so the archive it starts belongs to the entry
/// already on the roster rather than to a fork beside it.
#[tokio::test]
async fn starts_an_archiver_under_the_same_id_when_a_discovered_conversation_is_awakened() {
    let b = build(true, true, true);
    let queue = cadre_daemon::testing::EventQueue::new();
    b.manager.adopt(
        "mirror-1",
        "m-1",
        Vendor::Claude,
        "/x",
        cadre_daemon::StartedAgent {
            session: Arc::new(common::ReadOnlyAgent::new(queue.clone())),
            events: queue.take_stream(),
        },
        Some("mirror-1".to_string()),
        None,
    );

    b.manager
        .handle(
            ClientCommand::SessionTakeover(SessionTakeover {
                r#type: SessionTakeover::TYPE.to_string(),
                session_id: "mirror-1".to_string(),
                user_id: "u-owner".to_string(),
                client_msg_id: "c-1".to_string(),
                force: false,
                kill: false,
            }),
            &quiet_ctx("c-1", Some(("u-owner", "Owner"))),
        )
        .await;
    b.manager.await_archiver_start("mirror-1").await;

    let creates = b.client.creates();
    assert_eq!(creates.len(), 1);
    assert_eq!(
        creates[0].session_id, "mirror-1",
        "the same session id, not a fork beside it"
    );
    assert_eq!(creates[0].machine_id.as_deref(), Some("m-1"));
    assert!(b
        .locate
        .asked()
        .contains(&(Vendor::Claude, "mirror-1".to_string(), None)));
    b.manager.stop_all().await;
}

#[tokio::test]
async fn rotates_only_the_current_archive_and_tells_the_grant_hook() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;
    let old_key = b.keys.get("s-1").expect("a started archiver minted a key");

    let wraps_before = b.client.key_wraps().len();
    let notifications_before = b.rotations.seen().len();
    b.manager
        .handle_session_rotate_key(&SessionRotateKeyEvent {
            r#type: SessionRotateKeyEvent::TYPE.to_string(),
            session_id: "s-1".to_string(),
            archive_id: "previous-archive".to_string(),
            new_key_id: 1.0,
        })
        .await;
    assert_eq!(b.keys.key_id_of("s-1"), 0);
    assert_eq!(b.keys.get("s-1").as_deref(), Some(old_key.as_str()));
    assert_eq!(b.client.key_wraps().len(), wraps_before);
    assert_eq!(b.rotations.seen().len(), notifications_before);

    b.manager
        .handle_session_rotate_key(&SessionRotateKeyEvent {
            r#type: SessionRotateKeyEvent::TYPE.to_string(),
            session_id: "s-1".to_string(),
            archive_id: "A1".to_string(),
            new_key_id: 1.0,
        })
        .await;

    let new_key = b.keys.get("s-1").expect("still keyed");
    assert_ne!(new_key, old_key, "a rotation mints a new K_s");
    assert_eq!(b.keys.key_id_of("s-1"), 1);
    // The wrap for the *new* epoch, published before the new key was adopted.
    let wraps = b.client.key_wraps();
    let last = wraps.last().expect("a wrap was published");
    assert_eq!(last.1.key_id, 1);
    assert_eq!(last.1.recipient, ArchiveKeyWrapRecipientSchema::Owner);
    // `start()` publishes once the epoch is established, so the rotation is the *last* notification
    // rather than the only one.
    assert_eq!(
        b.rotations.seen().last().cloned(),
        Some(("s-1".to_string(), new_key)),
        "the grant hook was told about the key that now seals"
    );
    b.manager.stop_all().await;
}

/// A rotate-key event for a session with no archiver is a no-op, not a key change.
///
/// The daemon never writes the epoch map itself; letting this path touch it would be a second party
/// deciding which epoch a grant belongs to.
#[tokio::test]
async fn ignores_a_rotation_for_a_session_with_no_archiver() {
    let b = build(false, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;
    b.keys.set_key_id("s-1", 0);

    b.manager
        .handle_session_rotate_key(&SessionRotateKeyEvent {
            r#type: SessionRotateKeyEvent::TYPE.to_string(),
            session_id: "s-1".to_string(),
            archive_id: "A1".to_string(),
            new_key_id: 7.0,
        })
        .await;

    assert_eq!(b.keys.key_id_of("s-1"), 0, "no archiver, so no epoch moved");
    b.manager.stop_all().await;
}

// ─────────────────────────────────────────── the epoch-0 grant release (point 3)

/// With no archive deps at all, nothing will ever claim an epoch — so 0 is the truth, and the
/// forwarder's `has_key_id` gate has to open or the session's grantees get nothing, forever.
#[tokio::test]
async fn releases_grants_at_epoch_zero_when_there_is_no_archive() {
    let b = build(false, true, true);
    // As the forwarder does when it is asked to publish a grant.
    let key = b.keys.ensure("s-1");
    assert!(!b.keys.has_key_id("s-1"), "held back before the spawn");

    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    // No yields needed: the release awaits the sink. That it *would* also pass with the sink
    // detached is recorded on `allow_session_grants_at_epoch_zero` — this asserts the release, not
    // its ordering.
    assert!(b.keys.has_key_id("s-1"));
    assert_eq!(b.keys.key_id_of("s-1"), 0);
    assert_eq!(b.rotations.seen(), vec![("s-1".to_string(), key)]);
    b.manager.stop_all().await;
}

#[tokio::test]
async fn releases_grants_at_epoch_zero_when_the_transcript_cannot_be_located() {
    let b = build(true, true, false);
    b.keys.ensure("s-1");

    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    assert!(b.client.creates().is_empty(), "no transcript, no archive");
    assert!(b.keys.has_key_id("s-1"), "…but the grants still flow");
    b.manager.stop_all().await;
}

#[tokio::test]
async fn releases_grants_at_epoch_zero_when_the_workspace_cannot_be_named() {
    let b = build(true, false, true);
    b.keys.ensure("s-1");

    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    assert!(b.client.creates().is_empty(), "no workspace, no archive");
    assert!(b.keys.has_key_id("s-1"));
    b.manager.stop_all().await;
}

/// A stopped session's archiver must not be finalized twice, and two concurrent stops must not both
/// patch the archive complete.
#[tokio::test]
async fn finalizes_once_however_many_stops_arrive() {
    let b = build(true, true, true);
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;

    let a = b.manager.clone();
    let c = b.manager.clone();
    tokio::join!(async move { a.stop("s-1").await }, async move {
        c.stop("s-1").await
    });

    assert_eq!(
        b.client.status_patches().len(),
        1,
        "one archive, one completion"
    );
    b.manager.stop_all().await;
}

/// Shutdown stops the flush timers and forgets the keys **without** a relay round trip.
#[tokio::test]
async fn shutdown_stops_archivers_without_finalizing_them() {
    let b = build(true, true, true);
    let replies = Sink::new();
    b.manager
        .handle(
            spawn("m-1"),
            &ctx("c-1", Some(("u-owner", "Owner")), &replies),
        )
        .await;
    b.manager.await_archiver_start("s-1").await;

    b.manager.stop_all().await;

    assert!(
        b.client.status_patches().is_empty(),
        "a daemon going down does not get to wait for the relay"
    );
    assert!(b.keys.get("s-1").is_none());
}

/// The portable-transcript builder the composition root hands the manager.
struct FixedProjection {
    asked: std::sync::Mutex<
        Vec<(
            std::path::PathBuf,
            cadre_protocol::generated::ArchiveVendorSchema,
            String,
            i64,
        )>,
    >,
}

const PROJECTION: &[u8] = br#"{"format":"cadre.portable-transcript","version":1}"#;

#[async_trait::async_trait]
impl cadre_archive::ProjectionSource for FixedProjection {
    async fn build(
        &self,
        transcript_path: &std::path::Path,
        vendor: cadre_protocol::generated::ArchiveVendorSchema,
        session_id: &str,
        revision: i64,
    ) -> cadre_archive::Result<Option<cadre_archive::BuiltProjection>> {
        self.asked.lock().unwrap().push((
            transcript_path.to_path_buf(),
            vendor,
            session_id.to_string(),
            revision,
        ));
        Ok(Some(cadre_archive::BuiltProjection {
            document: PROJECTION.to_vec(),
            covers_bytes: 0,
        }))
    }
}

/// **Stopping a session seals its portable transcript into the archive**, under the session's own
/// key, before the archive is marked complete — and the relay only ever sees ciphertext.
#[tokio::test]
async fn finalizing_seals_the_portable_transcript_under_the_session_key() {
    let source = Arc::new(FixedProjection {
        asked: std::sync::Mutex::new(Vec::new()),
    });
    let b = build_with(true, true, true, Some(Arc::clone(&source) as Arc<_>));
    b.manager
        .handle(spawn("m-1"), &quiet_ctx("c-1", Some(("u-owner", "Owner"))))
        .await;
    b.manager.await_archiver_start("s-1").await;
    let key = b
        .keys
        .get("s-1")
        .expect("the session key, before stop drops it");

    b.manager.stop("s-1").await;

    let asked = source.asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1, "one projection per finalize");
    assert_eq!(asked[0].0, b._dir.join("session.jsonl"));
    assert_eq!(
        asked[0].1,
        cadre_protocol::generated::ArchiveVendorSchema::Claude
    );
    assert_eq!((asked[0].2.as_str(), asked[0].3), ("s-1", 1));

    let projections = b.client.projections();
    assert_eq!(projections.len(), 1);
    let (session, revision, ciphertext, confirm) = &projections[0];
    assert_eq!((session.as_str(), *revision), ("s-1", 1));
    assert!(
        !ciphertext
            .windows(PROJECTION.len())
            .any(|w| w == PROJECTION),
        "the relay never receives the projection in the clear"
    );
    let opened = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
            nonce: confirm.nonce.clone(),
            ciphertext: cadre_crypto::b64_encode(ciphertext),
        },
        &key,
    )
    .expect("sealed with the session key");
    assert_eq!(cadre_crypto::b64_decode(&opened).expect("b64"), PROJECTION);
    assert_eq!(confirm.size, i64::try_from(PROJECTION.len()).unwrap());
    // Sealed before completion, so a complete archive's projection describes its chunks.
    assert_eq!(
        b.client.status_patches(),
        vec![(
            "s-1".to_string(),
            cadre_protocol::generated::ArchiveStatusSchema::Complete
        )]
    );
    b.manager.stop_all().await;
}

// ─────────────────────────────────────────── relay-held archive keys (#980)

type HeldOffer = Arc<std::sync::Mutex<Option<cadre_archive::RelayArchiveGrantee>>>;

fn grantee(relay: &cadre_crypto::SigningKeyPairB64) -> cadre_archive::RelayArchiveGrantee {
    cadre_archive::RelayArchiveGrantee {
        public_key: relay.public_key.clone(),
        workspace_id: "w-1".to_string(),
    }
}

/// A relay grantee the test can withdraw or offer while archivers run.
fn relay_offer(
    initial: Option<cadre_archive::RelayArchiveGrantee>,
) -> (HeldOffer, cadre_archive::RelayGranteeSource) {
    let held: HeldOffer = Arc::new(std::sync::Mutex::new(initial));
    let read = Arc::clone(&held);
    (held, Arc::new(move || read.lock().unwrap().clone()))
}

fn relay_wrap_epochs(client: &RecordingArchiveClient) -> Vec<i64> {
    client
        .key_wraps()
        .into_iter()
        .filter(|(_, wrap)| wrap.recipient == ArchiveKeyWrapRecipientSchema::Relay)
        .map(|(_, wrap)| wrap.key_id)
        .collect()
}

/// Spawn `s-1` on binding `b-1`, with the environment answering `source` for the relay grantee.
async fn spawn_on_binding(b: &Built, source: cadre_archive::RelayGranteeSource) {
    b.env.as_ref().expect("archive env").offer_relay(source);
    let mut on_binding = quiet_ctx("c-1", Some(("u-owner", "Owner")));
    on_binding.binding_id = Some("b-1".to_string());
    b.manager.handle(spawn("m-1"), &on_binding).await;
    b.manager.await_archiver_start("s-1").await;
}

/// The environment's relay grantee reaches the archiver, and a withdrawal on the binding rotates
/// that binding's archives — leaving the new epoch with no relay wrap. Another binding's withdrawal
/// touches nothing here.
#[tokio::test]
async fn a_withdrawn_relay_key_rotates_the_bindings_archives() {
    let b = build(true, true, true);
    let relay = cadre_crypto::generate_signing_key_pair();
    let (held, source) = relay_offer(Some(grantee(&relay)));
    spawn_on_binding(&b, source).await;
    assert_eq!(
        relay_wrap_epochs(&b.client),
        vec![0],
        "sealed to the relay at start"
    );
    let old_key = b.keys.get("s-1").expect("keyed");

    b.manager.refresh_archive_relay_wraps("b-2", true).await;
    assert!(
        b.client.rotations().is_empty(),
        "another binding's relay changed"
    );

    *held.lock().unwrap() = None;
    b.manager.refresh_archive_relay_wraps("b-1", true).await;

    assert_eq!(b.client.rotations(), vec!["s-1".to_string()]);
    assert_eq!(b.keys.key_id_of("s-1"), 1);
    assert_ne!(b.keys.get("s-1").expect("keyed"), old_key);
    assert_eq!(
        relay_wrap_epochs(&b.client),
        vec![0],
        "nothing sealed to a withdrawn relay key"
    );
    let last = b.client.key_wraps().last().cloned().expect("a wrap");
    assert_eq!(
        (last.1.key_id, last.1.recipient),
        (1, ArchiveKeyWrapRecipientSchema::Owner)
    );
    b.manager.stop_all().await;
}

/// A relay grantee offered after the archive started gets the current epoch, with no rotation.
#[tokio::test]
async fn a_newly_offered_relay_key_wraps_the_current_epoch() {
    let b = build(true, true, true);
    let relay = cadre_crypto::generate_signing_key_pair();
    let (held, source) = relay_offer(None);
    spawn_on_binding(&b, source).await;
    assert!(relay_wrap_epochs(&b.client).is_empty());

    *held.lock().unwrap() = Some(grantee(&relay));
    b.manager.refresh_archive_relay_wraps("b-1", false).await;

    assert!(b.client.rotations().is_empty(), "nothing rotates");
    assert_eq!(relay_wrap_epochs(&b.client), vec![0]);
    b.manager.stop_all().await;
}
