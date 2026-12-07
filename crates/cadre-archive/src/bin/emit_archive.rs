//! Emit an archive **written by the real `SessionArchiver`**, for the TypeScript to read.
//!
//! This is the Rust → TypeScript half of the archive fence, and the half that actually matters:
//! `tests/fork.rs` proves this crate can *read* a TypeScript-written archive, but a read-only
//! check only exercises one implementation's read path. A write-path divergence that both sides
//! would reject — a nonce of the wrong length, the inner base64 dropped, an epoch stamped onto
//! the wrong wrap — is invisible to it.
//!
//! So: drive a genuine `SessionArchiver` against an in-memory relay that behaves like the real
//! one (it stamps each chunk's `keyId` from its own current epoch and refuses a mismatched
//! `expectedKeyId` with a 409), across **two** epochs, and dump everything it produced.
//! `interop/verify-rust-archive.mjs` then feeds that to
//! `packages/daemon/src/archive/fork.ts` — the TypeScript production reader — and to
//! `@cadre/crypto` directly.
//!
//! Nothing here is a test double *of the archiver*. The sealing, the rotation, the wrap
//! publication and the ordering are all the shipped code; only the relay is fake.
//!
//! ```sh
//! cargo run -p cadre-archive --bin emit-archive -- target/rust-archive.json
//! ```

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_archive::archiver::{
    ArchiveClientLike, ArchiverDeps, ArchiverInit, ContentsQuery, SessionArchiver, TranscriptSource,
};
use cadre_archive::error::{ArchiveError, Result};
use cadre_crypto::generate_signing_key_pair;
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveCreateRequest, ArchiveInfo, ArchiveKeyWrapPostRequest,
    ArchiveKeyWrapRecipientSchema, ArchiveRotateKeyResponse, ArchiveStatusPatch,
    ArchiveStatusSchema, ArchiveVendorSchema, ChunkConfirmRequest, ChunkRegisterRequest,
    ChunkRegisterResponse, WriterLease,
};
use serde_json::json;

/// Two transcript deltas, one per epoch. Non-ASCII on purpose: the inner base64 would hide an
/// encoding mistake from a pure-ASCII fixture.
const DELTA_ONE: &str =
    "{\"type\":\"user\",\"uuid\":\"aaaaaaaa-1111-4111-8111-111111111111\",\"text\":\"hello\"}\n";
const DELTA_TWO: &str =
    "{\"type\":\"assistant\",\"uuid\":\"bbbbbbbb-2222-4222-8222-222222222222\",\"text\":\"hi ✨ 안녕\"}\n";

/// The bits of the relay's archive store this exercise needs.
#[derive(Default)]
struct RelayState {
    current_key_id: i64,
    chunk_count: i64,
    total_bytes: i64,
    wraps: Vec<serde_json::Value>,
    /// `putUrl → ciphertext`.
    objects: Vec<(String, Vec<u8>)>,
    /// One entry per confirmed chunk: `(index, keyId, nonce, size)`.
    confirmed: Vec<(i64, i64, String, i64)>,
}

struct FakeRelay {
    owner_public_key: String,
    state: Mutex<RelayState>,
}

impl FakeRelay {
    fn info(&self) -> ArchiveInfo {
        let state = self.state.lock().expect("relay state poisoned");
        ArchiveInfo {
            id: "A-interop".to_owned(),
            session_id: "S-interop".to_owned(),
            machine_id: Some("M-interop".to_owned()),
            workspace_id: "W".to_owned(),
            owner_user_id: "U".to_owned(),
            vendor: ArchiveVendorSchema::Claude,
            status: ArchiveStatusSchema::Active,
            archive_mode: None,
            current_key_id: state.current_key_id as f64,
            chunk_count: state.chunk_count as f64,
            total_bytes: state.total_bytes as f64,
            created_at: 0.0,
            updated_at: 0.0,
            owner_recovery_public_key: Some(self.owner_public_key.clone()),
            org_recovery_public_key: None,
            parent_session_id: None,
            projection_revision: None,
        }
    }
}

#[async_trait]
impl ArchiveClientLike for FakeRelay {
    async fn create_archive(&self, _body: ArchiveCreateRequest) -> Result<ArchiveInfo> {
        Ok(self.info())
    }

    async fn find_archive(&self, _session_id: &str) -> Result<Option<ArchiveInfo>> {
        // A fresh archive, so `start()` creates rather than resumes. The resume path would claim
        // an epoch *before* the first chunk; the case worth emitting is an epoch boundary
        // crossed mid-session, which is where a mispairing would actually be produced.
        Ok(None)
    }

    async fn get_archive_contents(
        &self,
        _session_id: &str,
        _options: ContentsQuery,
    ) -> Result<ArchiveContentsResponse> {
        Err(ArchiveError::message("not used by the emitter"))
    }

    async fn patch_status(
        &self,
        _session_id: &str,
        _body: ArchiveStatusPatch,
    ) -> Result<ArchiveInfo> {
        Ok(self.info())
    }

    async fn register_chunk(
        &self,
        _session_id: &str,
        body: ChunkRegisterRequest,
    ) -> Result<ChunkRegisterResponse> {
        let state = self.state.lock().expect("relay state poisoned");
        // The relay's actual guard: the epoch the daemon sealed for must be the epoch the
        // archive is on. Reproduced so the emitter cannot produce an archive the real relay
        // would have refused.
        if body.expected_key_id != Some(state.current_key_id) {
            return Err(ArchiveError::Http {
                status: 409,
                body: json!({ "error": "key epoch changed", "code": "key_epoch_changed" })
                    .to_string(),
            });
        }
        Ok(ChunkRegisterResponse {
            index: body.index as f64,
            key_id: state.current_key_id as f64,
            encoding: None,
            object_key: format!("o/{}", body.index),
            put_url: format!("https://objects.test/{}", body.index),
            put_headers: None,
            ttl_seconds: 300.0,
        })
    }

    async fn confirm_chunk(
        &self,
        _session_id: &str,
        index: i64,
        body: ChunkConfirmRequest,
    ) -> Result<()> {
        let mut state = self.state.lock().expect("relay state poisoned");
        let key_id = state.current_key_id;
        state.confirmed.push((index, key_id, body.nonce, body.size));
        state.chunk_count += 1;
        state.total_bytes += body.size;
        Ok(())
    }

    async fn post_key_wrap(
        &self,
        _session_id: &str,
        body: ArchiveKeyWrapPostRequest,
    ) -> Result<()> {
        let recipient = match body.recipient {
            ArchiveKeyWrapRecipientSchema::Owner => "owner",
            ArchiveKeyWrapRecipientSchema::Org => "org",
            ArchiveKeyWrapRecipientSchema::Relay => "relay",
        };
        let mut state = self.state.lock().expect("relay state poisoned");
        // **Upsert** per `(keyId, recipient)` — the relay's real behaviour, and the reason the
        // archiver must never publish twice at one epoch. Replayed faithfully here: if the
        // archiver ever did, the verifier would find a wrap that does not open its own chunks
        // rather than a fixture that quietly kept both.
        state.wraps.retain(|wrap| {
            wrap["keyId"].as_i64() != Some(body.key_id)
                || wrap["recipient"].as_str() != Some(recipient)
        });
        state.wraps.push(json!({
            "keyId": body.key_id,
            "recipient": recipient,
            "boxed": body.boxed,
            "nonce": body.nonce,
            "senderPublicKey": body.sender_public_key,
        }));
        Ok(())
    }

    async fn rotate_key_epoch(
        &self,
        _session_id: &str,
        _operation_id: Option<&str>,
        _lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse> {
        let mut state = self.state.lock().expect("relay state poisoned");
        state.current_key_id += 1;
        Ok(ArchiveRotateKeyResponse {
            new_key_id: state.current_key_id as f64,
        })
    }

    async fn put_object(&self, put_url: &str, ciphertext: &[u8]) -> Result<()> {
        self.state
            .lock()
            .expect("relay state poisoned")
            .objects
            .push((put_url.to_owned(), ciphertext.to_vec()));
        Ok(())
    }
}

/// A transcript that grows when the driver says so.
#[derive(Default)]
struct GrowingTranscript {
    bytes: Mutex<Vec<u8>>,
}

impl GrowingTranscript {
    fn append(&self, text: &str) {
        self.bytes
            .lock()
            .expect("transcript poisoned")
            .extend_from_slice(text.as_bytes());
    }

    fn len(&self) -> u64 {
        self.bytes.lock().expect("transcript poisoned").len() as u64
    }
}

#[async_trait]
impl TranscriptSource for GrowingTranscript {
    async fn stat_size(&self, _path: &std::path::Path) -> Result<u64> {
        Ok(self.len())
    }

    async fn read_bytes(&self, _path: &std::path::Path, from: u64, to: u64) -> Result<Vec<u8>> {
        let bytes = self.bytes.lock().expect("transcript poisoned");
        let from = usize::try_from(from).unwrap_or(usize::MAX).min(bytes.len());
        let to = usize::try_from(to).unwrap_or(usize::MAX).min(bytes.len());
        Ok(bytes[from..to].to_vec())
    }
}

#[tokio::main]
async fn main() {
    let Some(out_path) = std::env::args().nth(1) else {
        eprintln!("usage: emit-archive <out.json>");
        std::process::exit(2);
    };

    let owner = generate_signing_key_pair();
    let relay = Arc::new(FakeRelay {
        owner_public_key: owner.public_key.clone(),
        state: Mutex::new(RelayState::default()),
    });
    let transcript = Arc::new(GrowingTranscript::default());

    let archiver = SessionArchiver::new(
        ArchiverInit {
            session_id: "S-interop".to_owned(),
            machine_id: "M-interop".to_owned(),
            workspace_id: "W".to_owned(),
            owner_user_id: "U".to_owned(),
            vendor: ArchiveVendorSchema::Claude,
            transcript_path: "/interop/transcript.jsonl".into(),
            session_key: cadre_crypto::generate_symmetric_key(),
            parent_session_id: None,
        },
        ArchiverDeps {
            client: relay.clone(),
            writer_lease: None,
            session_key_store: None,
            on_session_key_rotated: None,
            transcript: transcript.clone(),
            now: Arc::new(|| 0),
            // The fixture relay names the key this binary generated, so it is the trusted one.
            trusted_recovery_keys: cadre_archive::TrustedRecoveryKeys {
                owner: Some(owner.public_key.clone()),
                org: None,
            },
            // The interop fence is about the raw chunks a TypeScript reader reassembles; a
            // projection is a separate object it never sees.
            projection: None,
            relay_grantee: None,
        },
    );

    archiver.start().await.expect("start");
    // Epoch 0's key is whatever `start()` published wraps for.
    let epoch0_key = archiver.session_key();

    transcript.append(DELTA_ONE);
    archiver.tick().await;

    // The relay rotates (an operator revoked a grantee, say) and tells this machine. The
    // archiver mints a new K_s, wraps it at the new epoch, and seals everything after this point
    // with it — while epoch 0's wrap, and therefore chunk 0, stays readable.
    relay
        .state
        .lock()
        .expect("relay state poisoned")
        .current_key_id = 1;
    archiver.rotate_key(1).await.expect("rotate");
    let epoch1_key = archiver.session_key();
    assert_ne!(epoch0_key, epoch1_key, "the rotation must mint a new key");

    transcript.append(DELTA_TWO);
    archiver.tick().await;
    archiver.finalize().await;

    let state = relay.state.lock().expect("relay state poisoned");
    assert_eq!(state.confirmed.len(), 2, "expected one chunk per epoch");
    let chunks: Vec<serde_json::Value> = state
        .confirmed
        .iter()
        .map(|(index, key_id, nonce, size)| {
            let (_, ciphertext) = state
                .objects
                .iter()
                .find(|(url, _)| url.ends_with(&format!("/{index}")))
                .expect("every confirmed chunk has an object");
            json!({
                "index": index,
                "keyId": key_id,
                "nonce": nonce,
                "size": size,
                "ciphertextB64": cadre_crypto::b64_encode(ciphertext),
            })
        })
        .collect();

    let artifact = json!({
        "meta": {
            "producedBy": "cadre-archive emit-archive",
            "note": "One session archive across two key epochs, written by the Rust SessionArchiver \
                     against an in-memory relay that stamps keyIds and enforces expectedKeyId.",
        },
        "sessionId": "S-interop",
        "owner": {
            "publicKeyB64": owner.public_key,
            "secretKeyB64": owner.secret_key,
        },
        // Emitted so the verifier can assert that each epoch's wrap opens to exactly the key the
        // archiver sealed that epoch's chunks with — the invariant, checked from the outside.
        "epochKeys": [
            { "keyId": 0, "sessionKeyB64": epoch0_key },
            { "keyId": 1, "sessionKeyB64": epoch1_key },
        ],
        "wraps": state.wraps,
        "chunks": chunks,
        "expectedJsonl": format!("{DELTA_ONE}{DELTA_TWO}"),
    });

    std::fs::write(
        &out_path,
        serde_json::to_string_pretty(&artifact).expect("serialise"),
    )
    .expect("write artifact");
    println!("wrote {out_path}");
}
