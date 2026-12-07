//! Port of `packages/daemon/src/archive/fork.test.ts`, **plus** the TypeScript → Rust half of
//! the archive fence.
//!
//! # Why the golden-vector test at the bottom is the important one
//!
//! Everything else in this file is Rust sealing something and Rust opening it again. That is
//! self-consistent by construction and proves nothing about whether this port can read an
//! archive the TypeScript daemon wrote — which is the only archive that exists in production
//! today.
//!
//! `reads_the_frozen_typescript_two_epoch_archive` closes that: it takes the two-epoch archive
//! frozen in `packages/crypto/src/vectors/golden-vectors.ts` — written by the TypeScript, tied
//! to recorded seeds, and asserted by `packages/crypto`'s own suite — and reads it through this
//! crate's [`download_and_decrypt`]. The fixture is parsed out of the TypeScript source at
//! compile time by `cadre-crypto`'s `vectors` module; there is no transcribed copy here that
//! could drift.
//!
//! One adaptation, stated plainly: the fixture's wraps are tagged `owner`, and
//! `download_and_decrypt` only consumes `grant` material. They are re-tagged as grants for the
//! test. The *cryptography is identical* — both are `box(sessionKey → recipient curve pubkey)`
//! from an ephemeral ed25519 sender, and the daemon opens a grant with exactly the operation the
//! owner performs on a recovery wrap — so what is being fenced (framing, epoch→key selection,
//! chunk ordering, the double base64) is untouched. What is *not* fenced by it is the relay's
//! choice of which material to return, which is not this crate's code.

use std::sync::Arc;

use cadre_archive::error::Result;
use cadre_archive::fork::download_and_decrypt;
use cadre_archive::http::{HttpRequest, HttpResponse, HttpTransport};
use cadre_crypto::{
    b64_decode, b64_encode, box_seal, convert_public_key, convert_secret_key,
    generate_signing_key_pair, generate_symmetric_key, secretbox_seal,
};
use cadre_protocol::generated::{
    ArchiveChunkEntry, ArchiveContentsResponse, ArchiveInfo, ArchiveStatusSchema,
    ArchiveUnwrapGrant, ArchiveUnwrapMaterial, ArchiveVendorSchema, SessionForkEvent,
};

mod support;
use support::MapTransport;

/// A transport whose every response is a failure, for the "chunk fetch failed" case.
struct FailingTransport(u16);

#[async_trait::async_trait]
impl HttpTransport for FailingTransport {
    async fn send(&self, _request: HttpRequest) -> Result<HttpResponse> {
        Ok(HttpResponse {
            status: self.0,
            body: Vec::new(),
        })
    }
}

fn contents(
    chunks: Vec<ArchiveChunkEntry>,
    unwraps: Vec<ArchiveUnwrapMaterial>,
    current_key_id: f64,
) -> ArchiveContentsResponse {
    ArchiveContentsResponse {
        archive: ArchiveInfo {
            id: "a-1".to_owned(),
            session_id: "s-old".to_owned(),
            machine_id: None,
            workspace_id: "w-1".to_owned(),
            owner_user_id: "u-1".to_owned(),
            vendor: ArchiveVendorSchema::Claude,
            status: ArchiveStatusSchema::Complete,
            archive_mode: None,
            current_key_id,
            chunk_count: chunks.len() as f64,
            total_bytes: 0.0,
            created_at: 0.0,
            updated_at: 0.0,
            owner_recovery_public_key: None,
            org_recovery_public_key: None,
            parent_session_id: None,
            projection_revision: None,
        },
        chunks,
        unwraps,
        url_ttl_seconds: 60.0,
        projection: None,
    }
}

fn grant(
    boxed: String,
    nonce: String,
    sender_public_key: String,
    key_id: f64,
) -> ArchiveUnwrapMaterial {
    ArchiveUnwrapMaterial::ArchiveUnwrapGrant(ArchiveUnwrapGrant {
        boxed,
        nonce,
        sender_public_key,
        key_id,
        kind: ArchiveUnwrapGrant::KIND.to_owned(),
    })
}

fn chunk(index: f64, key_id: f64, nonce: String, size: f64, get_url: &str) -> ArchiveChunkEntry {
    ArchiveChunkEntry {
        index,
        key_id,
        encoding: None,
        sha256: None,
        nonce,
        size,
        get_url: get_url.to_owned(),
    }
}

#[tokio::test]
async fn opens_a_grant_and_concatenates_chunks_in_archive_order() {
    let machine = generate_signing_key_pair();
    let sender = generate_signing_key_pair();
    let session_key = generate_symmetric_key();
    let wrap = box_seal(
        &session_key,
        &convert_public_key(&machine.public_key).unwrap(),
        &convert_secret_key(&sender.secret_key).unwrap(),
    )
    .unwrap();

    let first = b"{\"one\":1}\n";
    let second = b"{\"two\":2}\n";
    let sealed_first = secretbox_seal(&b64_encode(first), &session_key).unwrap();
    let sealed_second = secretbox_seal(&b64_encode(second), &session_key).unwrap();

    let transport = MapTransport::new();
    transport.put(
        "https://archive.test/first",
        200,
        b64_decode(&sealed_first.ciphertext).unwrap(),
    );
    transport.put(
        "https://archive.test/second",
        200,
        b64_decode(&sealed_second.ciphertext).unwrap(),
    );

    // Deliberately out of order in the response: the reader has to sort.
    let bytes = download_and_decrypt(
        &contents(
            vec![
                chunk(
                    1.0,
                    0.0,
                    sealed_second.nonce,
                    10.0,
                    "https://archive.test/second",
                ),
                chunk(
                    0.0,
                    0.0,
                    sealed_first.nonce,
                    10.0,
                    "https://archive.test/first",
                ),
            ],
            vec![grant(wrap.ciphertext, wrap.nonce, sender.public_key, 0.0)],
            0.0,
        ),
        &machine.secret_key,
        transport.as_ref(),
    )
    .await
    .expect("decrypt");

    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        "{\"one\":1}\n{\"two\":2}\n"
    );
    assert_eq!(transport.request_count(), 2);
}

#[tokio::test]
async fn opens_one_grant_unwrap_per_key_epoch() {
    let machine = generate_signing_key_pair();
    let sender0 = generate_signing_key_pair();
    let sender1 = generate_signing_key_pair();
    let key0 = generate_symmetric_key();
    let key1 = generate_symmetric_key();
    let machine_curve = convert_public_key(&machine.public_key).unwrap();
    let grant0 = box_seal(
        &key0,
        &machine_curve,
        &convert_secret_key(&sender0.secret_key).unwrap(),
    )
    .unwrap();
    let grant1 = box_seal(
        &key1,
        &machine_curve,
        &convert_secret_key(&sender1.secret_key).unwrap(),
    )
    .unwrap();

    let old = b"{\"old\":true}\n";
    let new = b"{\"new\":true}\n";
    let sealed_old = secretbox_seal(&b64_encode(old), &key0).unwrap();
    let sealed_new = secretbox_seal(&b64_encode(new), &key1).unwrap();

    let transport = MapTransport::new();
    transport.put(
        "https://archive.test/old",
        200,
        b64_decode(&sealed_old.ciphertext).unwrap(),
    );
    transport.put(
        "https://archive.test/new",
        200,
        b64_decode(&sealed_new.ciphertext).unwrap(),
    );

    let bytes = download_and_decrypt(
        &contents(
            vec![
                chunk(1.0, 1.0, sealed_new.nonce, 13.0, "https://archive.test/new"),
                chunk(0.0, 0.0, sealed_old.nonce, 13.0, "https://archive.test/old"),
            ],
            vec![
                grant(grant1.ciphertext, grant1.nonce, sender1.public_key, 1.0),
                grant(grant0.ciphertext, grant0.nonce, sender0.public_key, 0.0),
            ],
            1.0,
        ),
        &machine.secret_key,
        transport.as_ref(),
    )
    .await
    .expect("decrypt");

    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        "{\"old\":true}\n{\"new\":true}\n"
    );
}

#[tokio::test]
async fn fails_cleanly_when_a_chunk_fetch_fails() {
    let machine = generate_signing_key_pair();
    let sender = generate_signing_key_pair();
    let wrap = box_seal(
        &generate_symmetric_key(),
        &convert_public_key(&machine.public_key).unwrap(),
        &convert_secret_key(&sender.secret_key).unwrap(),
    )
    .unwrap();

    let err = download_and_decrypt(
        &contents(
            vec![chunk(
                0.0,
                0.0,
                "nonce".to_owned(),
                1.0,
                "https://archive.test/down",
            )],
            vec![grant(wrap.ciphertext, wrap.nonce, sender.public_key, 0.0)],
            0.0,
        ),
        &machine.secret_key,
        &FailingTransport(503),
    )
    .await
    .expect_err("503");

    assert_eq!(err.to_string(), "chunk 0:0 returned 503");
}

#[tokio::test]
async fn requires_a_grant_unwrap() {
    let err = download_and_decrypt(
        &contents(Vec::new(), Vec::new(), 0.0),
        "machine-secret",
        MapTransport::new().as_ref(),
    )
    .await
    .expect_err("no grant");
    assert_eq!(err.to_string(), "daemon fork requires a grant unwrap");
}

/// A chunk whose epoch has no grant is an error, never a silent gap in the transcript.
#[tokio::test]
async fn refuses_a_chunk_whose_epoch_has_no_grant() {
    let machine = generate_signing_key_pair();
    let sender = generate_signing_key_pair();
    let key = generate_symmetric_key();
    let wrap = box_seal(
        &key,
        &convert_public_key(&machine.public_key).unwrap(),
        &convert_secret_key(&sender.secret_key).unwrap(),
    )
    .unwrap();
    let sealed = secretbox_seal(&b64_encode(b"x"), &key).unwrap();
    let transport = MapTransport::new();
    transport.put(
        "https://archive.test/c",
        200,
        b64_decode(&sealed.ciphertext).unwrap(),
    );

    let err = download_and_decrypt(
        &contents(
            vec![chunk(0.0, 9.0, sealed.nonce, 1.0, "https://archive.test/c")],
            vec![grant(wrap.ciphertext, wrap.nonce, sender.public_key, 0.0)],
            9.0,
        ),
        &machine.secret_key,
        transport.as_ref(),
    )
    .await
    .expect_err("missing epoch");

    assert_eq!(err.to_string(), "chunk 9:0 has no grant unwrap");
}

// ── TypeScript → Rust ────────────────────────────────────────────────────────────────────

/// Build the fixture's two-epoch archive as an `ArchiveContentsResponse`.
///
/// `epoch_key_ids` lets a test lie about which epoch each wrap belongs to, which is how the
/// invariant is shown to be load-bearing rather than incidental.
fn golden_contents(
    fixture: &cadre_crypto::vectors::ArchiveFixture,
    transport: &MapTransport,
    epoch_key_ids: &[f64],
) -> ArchiveContentsResponse {
    let mut chunks = Vec::new();
    let mut unwraps = Vec::new();
    for (position, epoch) in fixture.epochs.iter().enumerate() {
        let wrap_key_id = epoch_key_ids[position];
        unwraps.push(grant(
            epoch.wrap.boxed.clone(),
            epoch.wrap.nonce.clone(),
            epoch.wrap.sender_public_key.clone(),
            wrap_key_id,
        ));
        for entry in &epoch.chunks {
            let url = format!("https://archive.test/{}/{}", epoch.key_id, entry.index);
            transport.put(&url, 200, b64_decode(&entry.ciphertext).unwrap());
            chunks.push(chunk(
                entry.index as f64,
                f64::from(epoch.key_id),
                entry.nonce.clone(),
                entry.delta_utf8.len() as f64,
                &url,
            ));
        }
    }
    contents(
        chunks,
        unwraps,
        f64::from(fixture.epochs.last().unwrap().key_id),
    )
}

/// **TS → Rust.** A two-epoch archive written by the TypeScript, read by this crate.
#[tokio::test]
async fn reads_the_frozen_typescript_two_epoch_archive() {
    let vectors = cadre_crypto::vectors::golden_vectors();
    let fixture = &vectors.archive;
    assert!(
        fixture.epochs.len() >= 2,
        "the fixture must span more than one epoch or this proves nothing about epochs"
    );

    let transport = MapTransport::new();
    let key_ids: Vec<f64> = fixture
        .epochs
        .iter()
        .map(|epoch| f64::from(epoch.key_id))
        .collect();
    let response = golden_contents(fixture, &transport, &key_ids);

    let bytes = download_and_decrypt(&response, &fixture.owner.secret_key_b64, transport.as_ref())
        .await
        .expect("the Rust reader opens a TypeScript-written archive");

    assert_eq!(
        String::from_utf8(bytes).expect("utf-8 transcript"),
        fixture.expected_jsonl,
    );
}

/// The same fixture with the two epochs' wraps swapped must **fail**.
///
/// Without this, the test above would pass even if the reader ignored `keyId` and tried every
/// key — and a reader that did that would happily "restore" an archive whose epochs and keys had
/// been mispaired, which is the failure the whole subsystem is arranged to prevent.
#[tokio::test]
async fn mispairing_the_epochs_makes_the_frozen_archive_unreadable() {
    let vectors = cadre_crypto::vectors::golden_vectors();
    let fixture = &vectors.archive;
    let transport = MapTransport::new();
    // Epoch 0's key advertised as epoch 1's and vice versa.
    let swapped: Vec<f64> = fixture
        .epochs
        .iter()
        .rev()
        .map(|epoch| f64::from(epoch.key_id))
        .collect();
    let response = golden_contents(fixture, &transport, &swapped);

    let err = download_and_decrypt(&response, &fixture.owner.secret_key_b64, transport.as_ref())
        .await
        .expect_err("a mispaired epoch must not decrypt");

    assert!(
        err.to_string().contains("decryption failed"),
        "expected a decryption failure, got {err}"
    );
}

/// The double base64 is a format detail, not an accident: what is sealed is the *text*
/// `b64(delta)`, so a reader that skipped the inner decode would produce base64 text where the
/// CLI expects JSONL.
#[tokio::test]
async fn the_chunk_plaintext_is_the_base64_text_of_the_delta() {
    let vectors = cadre_crypto::vectors::golden_vectors();
    let epoch = &vectors.archive.epochs[0];
    let entry = &epoch.chunks[0];
    let opened = cadre_crypto::secretbox_open(
        &cadre_crypto::Sealed {
            nonce: entry.nonce.clone(),
            ciphertext: entry.ciphertext.clone(),
        },
        &epoch.session_key_b64,
    )
    .expect("the fixture chunk opens");
    // The sealed plaintext is base64 text…
    assert_eq!(opened, b64_encode(entry.delta_utf8.as_bytes()));
    // …whose decode is the transcript delta.
    assert_eq!(
        String::from_utf8(b64_decode(&opened).unwrap()).unwrap(),
        entry.delta_utf8
    );
}

// ── restore_fork_transcript ──────────────────────────────────────────────────────────────

/// One recorded `getArchiveContents` call: `(sessionId, grantMachineId, grantSessionId)`.
type ContentsCall = (String, Option<String>, Option<String>);

/// A relay that returns one canned contents response.
struct StubForkClient {
    contents: ArchiveContentsResponse,
    seen: std::sync::Mutex<Vec<ContentsCall>>,
}

#[async_trait::async_trait]
impl cadre_archive::fork::ForkArchiveClient for StubForkClient {
    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: cadre_archive::archiver::ContentsQuery,
    ) -> Result<ArchiveContentsResponse> {
        self.seen.lock().unwrap().push((
            session_id.to_owned(),
            options.grant_machine_id,
            options.grant_session_id,
        ));
        Ok(self.contents.clone())
    }
}

fn fork_event(vendor: ArchiveVendorSchema, cwd: Option<&str>) -> SessionForkEvent {
    SessionForkEvent {
        r#type: SessionForkEvent::TYPE.to_owned(),
        archive_session_id: "s-old".to_owned(),
        new_session_id: "s-new".to_owned(),
        parent_session_id: "s-old".to_owned(),
        workspace_id: "w-1".to_owned(),
        vendor,
        cwd: cwd.map(ToOwned::to_owned),
        requested_by: Some("u-owner".to_owned()),
    }
}

#[tokio::test]
async fn restores_forks_to_the_paths_their_clis_will_find() {
    let machine = generate_signing_key_pair();
    let sender = generate_signing_key_pair();
    let session_key = generate_symmetric_key();
    let wrap = box_seal(
        &session_key,
        &convert_public_key(&machine.public_key).unwrap(),
        &convert_secret_key(&sender.secret_key).unwrap(),
    )
    .unwrap();
    let delta = b"{\"resumed\":true}\n";
    let sealed = secretbox_seal(&b64_encode(delta), &session_key).unwrap();
    let transport = MapTransport::new();
    transport.put(
        "https://archive.test/c0",
        200,
        b64_decode(&sealed.ciphertext).unwrap(),
    );

    let projects_root = std::env::temp_dir().join(format!("cadre-fork-{}", std::process::id()));
    let client = Arc::new(StubForkClient {
        contents: contents(
            vec![chunk(
                0.0,
                0.0,
                sealed.nonce,
                17.0,
                "https://archive.test/c0",
            )],
            vec![grant(wrap.ciphertext, wrap.nonce, sender.public_key, 0.0)],
            0.0,
        ),
        seen: std::sync::Mutex::new(Vec::new()),
    });
    let deps = cadre_archive::fork::ForkDeps {
        client: client.clone(),
        machine_id: Some("m-1".to_owned()),
        machine_secret_key: machine.secret_key.clone(),
        transport: transport.clone(),
        now: None,
        claude_paths: cadre_archive::paths::ClaudePathOptions {
            projects_root: Some(projects_root.clone()),
        },
        codex_paths: cadre_archive::paths::CodexPathOptions::default(),
    };

    let path = cadre_archive::fork::restore_fork_transcript(
        &fork_event(ArchiveVendorSchema::Claude, Some("/home/dev/proj")),
        &deps,
    )
    .await
    .expect("restore");

    assert_eq!(
        path,
        projects_root.join("-home-dev-proj").join("s-new.jsonl")
    );
    assert_eq!(std::fs::read(&path).unwrap(), delta);
    // The relay is asked to mint a grant scoped to *this* machine and the new session.
    assert_eq!(
        client.seen.lock().unwrap()[0],
        (
            "s-old".to_owned(),
            Some("m-1".to_owned()),
            Some("s-new".to_owned())
        )
    );

    let sessions_root = tempfile::tempdir().expect("Codex sessions root");
    let mut contents = client.contents.clone();
    contents.archive.vendor = ArchiveVendorSchema::Codex;
    let deps = cadre_archive::fork::ForkDeps {
        client: Arc::new(StubForkClient {
            contents,
            seen: std::sync::Mutex::new(Vec::new()),
        }),
        now: Some(time::macros::utc_datetime!(2026-06-26 01:02:03.004).into()),
        codex_paths: cadre_archive::paths::CodexPathOptions {
            sessions_root: Some(sessions_root.path().to_owned()),
        },
        ..deps
    };
    let path = cadre_archive::fork::restore_fork_transcript(
        &fork_event(ArchiveVendorSchema::Codex, Some("/home/dev/proj")),
        &deps,
    )
    .await
    .expect("restore");
    assert_eq!(
        path,
        sessions_root
            .path()
            .join("2026/06/26/rollout-2026-06-26T01-02-03-004Z-s-new.jsonl")
    );
    assert_eq!(std::fs::read(&path).unwrap(), delta);
}

#[tokio::test]
async fn refuses_a_fork_with_no_cwd_or_a_vendor_mismatch() {
    let client = Arc::new(StubForkClient {
        contents: contents(Vec::new(), Vec::new(), 0.0), // vendor: claude
        seen: std::sync::Mutex::new(Vec::new()),
    });
    let deps = cadre_archive::fork::ForkDeps {
        client,
        machine_id: None,
        machine_secret_key: generate_signing_key_pair().secret_key,
        transport: MapTransport::new(),
        now: None,
        claude_paths: Default::default(),
        codex_paths: Default::default(),
    };

    let no_cwd = cadre_archive::fork::restore_fork_transcript(
        &fork_event(ArchiveVendorSchema::Claude, None),
        &deps,
    )
    .await
    .expect_err("no cwd");
    assert_eq!(no_cwd.to_string(), "fork restore requires cwd");

    // An empty string is `!event.cwd` in the TypeScript, not a valid path.
    let empty_cwd = cadre_archive::fork::restore_fork_transcript(
        &fork_event(ArchiveVendorSchema::Claude, Some("")),
        &deps,
    )
    .await
    .expect_err("empty cwd");
    assert_eq!(empty_cwd.to_string(), "fork restore requires cwd");

    // Checked before any decryption: a correct transcript in the wrong layout is a bug that
    // only shows up as "resume did nothing".
    let mismatch = cadre_archive::fork::restore_fork_transcript(
        &fork_event(ArchiveVendorSchema::Codex, Some("/x")),
        &deps,
    )
    .await
    .expect_err("vendor mismatch");
    assert_eq!(mismatch.to_string(), "fork archive vendor mismatch");
}

/// `Arc<MapTransport>` needs to reach `&dyn HttpTransport`; this is the coercion the tests use.
fn _coerces(transport: Arc<MapTransport>) -> Arc<dyn HttpTransport> {
    transport
}

// ── Chunk fetches overlap ─────────────────────────────────────────────────────────────────────

/// A transport that holds each request open long enough for the others to arrive, and records how
/// many were ever in flight at once.
///
/// The peak is what the test asserts on rather than elapsed time: a wall-clock assertion on a
/// loaded machine is the flake this repo has been bitten by before, whereas "were two requests ever
/// open together" is a fact about the code under test and nothing else.
struct ConcurrencyProbe {
    bodies: std::collections::HashMap<String, Vec<u8>>,
    /// Each URL's position in archive order, which sets how long its request is held open.
    order: std::collections::HashMap<String, usize>,
    in_flight: std::sync::atomic::AtomicUsize,
    peak: std::sync::atomic::AtomicUsize,
}

impl ConcurrencyProbe {
    fn new(
        bodies: std::collections::HashMap<String, Vec<u8>>,
        order: std::collections::HashMap<String, usize>,
    ) -> Self {
        Self {
            bodies,
            order,
            in_flight: std::sync::atomic::AtomicUsize::new(0),
            peak: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    fn peak(&self) -> usize {
        self.peak.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl HttpTransport for ConcurrencyProbe {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        use std::sync::atomic::Ordering::SeqCst;
        let now = self.in_flight.fetch_add(1, SeqCst) + 1;
        self.peak.fetch_max(now, SeqCst);
        // **Deliberately fastest-last.** A uniform delay is not enough: under `start_paused` every
        // sleep of the same length resolves in one go and in poll order, so the results come back
        // sorted whether the reader preserved the order or not — measured, by mutating `buffered`
        // to `buffer_unordered` and watching this test still pass. Draining the *last* chunk first
        // makes completion order the reverse of archive order, so only a reader that re-imposes the
        // order survives.
        let position = self.order.get(&request.url).copied().unwrap_or(0);
        let millis = 10 * u64::try_from(self.order.len() - position).unwrap_or(1);
        tokio::time::sleep(std::time::Duration::from_millis(millis)).await;
        self.in_flight.fetch_sub(1, SeqCst);
        Ok(HttpResponse {
            status: 200,
            body: self.bodies.get(&request.url).cloned().unwrap_or_default(),
        })
    }
}

/// **new.** The chunk fetches overlap, and the transcript still concatenates in archive order.
///
/// Both halves matter and they pull against each other: `buffer_unordered` would pass the first
/// assertion and fail the second, and the sequential loop this replaced would pass the second and
/// fail the first.
#[tokio::test(start_paused = true)]
async fn chunk_fetches_overlap_and_still_concatenate_in_order() {
    let machine = generate_signing_key_pair();
    let sender = generate_signing_key_pair();
    let session_key = generate_symmetric_key();
    let wrap = box_seal(
        &session_key,
        &convert_public_key(&machine.public_key).unwrap(),
        &convert_secret_key(&sender.secret_key).unwrap(),
    )
    .unwrap();

    // Six chunks, so the count sits above 1 and below `CHUNK_CONCURRENCY` — the peak is then the
    // chunk count itself, and the assertion does not encode the limit's current value.
    const CHUNKS: usize = 6;
    let mut bodies = std::collections::HashMap::new();
    let mut order = std::collections::HashMap::new();
    let mut entries = Vec::new();
    let mut expected = String::new();
    for index in 0..CHUNKS {
        let line = format!("{{\"n\":{index}}}\n");
        expected.push_str(&line);
        let sealed = secretbox_seal(&b64_encode(line.as_bytes()), &session_key).unwrap();
        let url = format!("https://archive.test/c{index}");
        bodies.insert(url.clone(), b64_decode(&sealed.ciphertext).unwrap());
        order.insert(url.clone(), index);
        entries.push(chunk(
            index as f64,
            0.0,
            sealed.nonce,
            line.len() as f64,
            &url,
        ));
    }
    // Reversed, so passing the order assertion cannot be an accident of the input order.
    entries.reverse();

    let transport = ConcurrencyProbe::new(bodies, order);
    let bytes = download_and_decrypt(
        &contents(
            entries,
            vec![grant(wrap.ciphertext, wrap.nonce, sender.public_key, 0.0)],
            0.0,
        ),
        &machine.secret_key,
        &transport,
    )
    .await
    .expect("decrypt");

    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        expected,
        "chunks must concatenate in archive order however they were fetched"
    );
    assert_eq!(
        transport.peak(),
        CHUNKS,
        "every chunk fetch should have been in flight at once; a sequential reader peaks at 1"
    );
}

#[tokio::test]
async fn downloads_pure_raw_archive_without_unwrap_material_and_verifies_sha256() {
    use cadre_protocol::generated::{ArchiveChunkEncodingSchema, ArchiveModeSchema};

    let machine = generate_signing_key_pair();
    let line = b"{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"raw fork\"}]}}\n";
    let digest = cadre_crypto::sha256_hex(line);
    let url = "https://archive.test/raw-0";

    let mut archive = contents(
        vec![ArchiveChunkEntry {
            index: 0.0,
            key_id: 0.0,
            encoding: Some(ArchiveChunkEncodingSchema::Raw),
            sha256: Some(digest),
            nonce: String::new(),
            size: line.len() as f64,
            get_url: url.to_owned(),
        }],
        vec![],
        0.0,
    );
    archive.archive.archive_mode = Some(ArchiveModeSchema::Raw);

    let transport = MapTransport::new();
    transport.put(url, 200, line.to_vec());

    let out = download_and_decrypt(&archive, &machine.secret_key, transport.as_ref())
        .await
        .expect("raw fork download should succeed without unwrap material");
    assert_eq!(out, line);
}

#[tokio::test]
async fn rejects_tampered_chunk_with_sha256_mismatch() {
    use cadre_protocol::generated::{ArchiveChunkEncodingSchema, ArchiveModeSchema};

    let machine = generate_signing_key_pair();
    let expected = b"{\"ok\":true}\n";
    let tampered = b"{\"ok\":false}\n";
    let url = "https://archive.test/raw-tampered";

    let mut archive = contents(
        vec![ArchiveChunkEntry {
            index: 0.0,
            key_id: 0.0,
            encoding: Some(ArchiveChunkEncodingSchema::Raw),
            sha256: Some(cadre_crypto::sha256_hex(expected)),
            nonce: String::new(),
            size: expected.len() as f64,
            get_url: url.to_owned(),
        }],
        vec![],
        0.0,
    );
    archive.archive.archive_mode = Some(ArchiveModeSchema::Raw);

    let transport = MapTransport::new();
    transport.put(url, 200, tampered.to_vec());

    let err = download_and_decrypt(&archive, &machine.secret_key, transport.as_ref())
        .await
        .expect_err("tampered chunk must fail SHA-256 verification");
    assert!(
        err.to_string().contains("digest mismatch"),
        "unexpected error: {err}"
    );
}

#[tokio::test]
async fn refuses_raw_chunk_missing_sha256_digest() {
    use cadre_protocol::generated::{ArchiveChunkEncodingSchema, ArchiveModeSchema};

    let machine = generate_signing_key_pair();
    let line = b"{\"ok\":true}\n";
    let url = "https://archive.test/raw-nodigest";

    let mut archive = contents(
        vec![ArchiveChunkEntry {
            index: 0.0,
            key_id: 0.0,
            encoding: Some(ArchiveChunkEncodingSchema::Raw),
            sha256: None,
            nonce: String::new(),
            size: line.len() as f64,
            get_url: url.to_owned(),
        }],
        vec![],
        0.0,
    );
    archive.archive.archive_mode = Some(ArchiveModeSchema::Raw);

    let transport = MapTransport::new();
    transport.put(url, 200, line.to_vec());

    let err = download_and_decrypt(&archive, &machine.secret_key, transport.as_ref())
        .await
        .expect_err("raw chunk without sha256 must fail closed");
    assert!(
        err.to_string().contains("missing required sha256 digest"),
        "unexpected error: {err}"
    );
}
