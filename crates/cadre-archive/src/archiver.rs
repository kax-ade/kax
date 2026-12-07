//! `SessionArchiver` — one live session's transcript, sealed and shipped to the relay.
//!
//! Port of `archive/archiver.ts`. Read [the crate docs](crate) first: everything below is in
//! service of the key-epoch invariant stated there.
//!
//! # Shape
//!
//! ```text
//!   transcript file ──stat/read delta──▶ secretbox(b64(delta), K_s) ──▶ register ─▶ PUT ─▶ confirm
//!                                              ▲                          │
//!                                              │                    relay stamps keyId
//!                                        K_s @ epoch N                     │
//!                                              │                     409 key_epoch_changed
//!                                              └───── rotate: new K_s, wrap it at epoch N+1
//! ```
//!
//! Three pieces of concurrency control, each for a different failure:
//!
//! - **`key_op`** (a fair `tokio::sync::Mutex`) serialises *claiming an epoch, publishing its
//!   wraps, and sealing a chunk*. Without it, a rotation still awaiting `post_key_wraps` has not
//!   yet installed the new session key, so an overlapping flush reads the previous one and can
//!   register it under the new epoch — chunks sealed with one key, that epoch wrapping another.
//!   That is the invariant breaking, and it breaks silently.
//! - **`current_flush`** coalesces concurrent flushes: a second caller awaits the in-flight one
//!   and returns, rather than queueing a redundant pass. This is what lets `finalize` know that
//!   "the last chunk is durable" before it patches the archive complete.
//! - **`state`** is a plain `std::sync::Mutex` never held across an await. The archiver mutates
//!   it at await boundaries exactly where the TypeScript's single-threaded event loop does.
//!
//! # Rust-specific choices
//!
//! - `start` takes `&Arc<Self>` because the flush timer is a spawned task, and a task holding a
//!   `Weak<Self>` is what lets a dropped archiver stop ticking without a shutdown handshake.
//!   The TypeScript gets this free from `setInterval` capturing `this` in a GC'd heap.
//! - Every `keyId`/counter from `cadre-protocol` is `f64`, because the JSON Schema artifact says
//!   `number` and the port refuses to be stricter than the protocol. They are narrowed to `i64`
//!   at the boundary here, where the comparison `newKeyId <= state.keyId` actually happens —
//!   comparing epochs as floats would be correct today and a landmine the day one exceeds 2^53.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use async_trait::async_trait;
use cadre_crypto::{
    b64_decode, b64_encode, box_seal, convert_public_key, convert_secret_key,
    generate_signing_key_pair, generate_symmetric_key, secretbox_seal, sha256_hex,
};
use cadre_protocol::generated::{
    ArchiveChunkEncodingSchema, ArchiveContentsResponse, ArchiveCreateRequest, ArchiveInfo,
    ArchiveKeyWrapPostRequest, ArchiveKeyWrapRecipientSchema, ArchiveModeSchema,
    ArchiveRotateKeyResponse, ArchiveStatusPatch, ArchiveStatusSchema, ArchiveVendorSchema,
    ChunkConfirmRequest, ChunkRegisterRequest, ChunkRegisterResponse, ProjectionConfirmRequest,
    ProjectionRegisterRequest, ProjectionRegisterResponse, WriterLease,
};
use tokio::sync::watch;

use crate::error::{ArchiveError, Result};
use crate::fence::writer_lease_for;
use crate::key_store::SessionKeyStore;

/// How often an active archiver flushes on its own.
pub const FLUSH_PERIOD_MS: u64 = 10_000;
/// Transcript growth that triggers a flush before the timer would.
pub const FLUSH_SIZE_THRESHOLD: u64 = 256 * 1024;
/// Consecutive flush failures after which the archive is marked failed.
pub const MAX_CONSECUTIVE_FAILURES: u32 = 5;

/// Selectors for the fork-grant variant of `GET /archives/:id/contents`.
#[derive(Debug, Default, Clone)]
pub struct ContentsQuery {
    /// Ask the relay to mint a grant for this machine.
    pub grant_machine_id: Option<String>,
    /// …scoped to this new session.
    pub grant_session_id: Option<String>,
}

/// The relay archive API, as the archiver needs it.
///
/// A trait rather than the concrete [`crate::client::ArchiveClient`] for the same reason the
/// TypeScript has `ArchiveClientLike`: every interesting behaviour in this file is a *response
/// pattern* (a 409 with a particular code, a lost confirmation, a rotation landing mid-flush),
/// and those are only testable by writing the responses.
#[async_trait]
pub trait ArchiveClientLike: Send + Sync {
    /// `POST /archives`.
    async fn create_archive(&self, body: ArchiveCreateRequest) -> Result<ArchiveInfo>;
    /// `GET /archives/:sessionId`; `Ok(None)` on 404.
    async fn find_archive(&self, session_id: &str) -> Result<Option<ArchiveInfo>>;
    /// `GET /archives/:sessionId/contents`.
    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: ContentsQuery,
    ) -> Result<ArchiveContentsResponse>;
    /// `PATCH /archives/:sessionId`.
    async fn patch_status(&self, session_id: &str, body: ArchiveStatusPatch)
        -> Result<ArchiveInfo>;
    /// `POST /archives/:sessionId/chunks`.
    async fn register_chunk(
        &self,
        session_id: &str,
        body: ChunkRegisterRequest,
    ) -> Result<ChunkRegisterResponse>;
    /// `PUT /archives/:sessionId/chunks/:index`.
    async fn confirm_chunk(
        &self,
        session_id: &str,
        index: i64,
        body: ChunkConfirmRequest,
    ) -> Result<()>;
    /// `POST /archives/:sessionId/keywraps`.
    async fn post_key_wrap(&self, session_id: &str, body: ArchiveKeyWrapPostRequest) -> Result<()>;
    /// `POST /archives/:sessionId/rotate-key`.
    async fn rotate_key_epoch(
        &self,
        session_id: &str,
        operation_id: Option<&str>,
        lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse>;
    /// `POST /archives/:sessionId/rotate-key` with an explicit reason (`resume`, `revocation`,
    /// `relay-key`, etc.). Defaults to [`Self::rotate_key_epoch`] so existing test doubles keep
    /// compiling unchanged.
    async fn rotate_key_epoch_with_reason(
        &self,
        session_id: &str,
        reason: &str,
        operation_id: Option<&str>,
        lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse> {
        let _ = reason;
        self.rotate_key_epoch(session_id, operation_id, lease).await
    }
    /// `PUT <presigned>`.
    async fn put_object(&self, put_url: &str, ciphertext: &[u8]) -> Result<()>;
    /// `PUT <presigned>` with optional extra headers (e.g. SSE headers from registration, #169 §D Q2).
    async fn put_object_with_headers(
        &self,
        put_url: &str,
        payload: &[u8],
        extra_headers: Option<&std::collections::BTreeMap<String, String>>,
    ) -> Result<()> {
        let _ = extra_headers;
        self.put_object(put_url, payload).await
    }

    /// `POST /archives/:sessionId/projections` — claim a portable-transcript revision's slot.
    ///
    /// Defaulted to the answer a relay that predates portable history gives (404), so every
    /// existing implementation keeps compiling and *behaves* like an older relay: the archiver
    /// treats that as "no projection this time" and archives the raw transcript exactly as before.
    async fn register_projection(
        &self,
        session_id: &str,
        body: ProjectionRegisterRequest,
    ) -> Result<ProjectionRegisterResponse> {
        let _ = (session_id, body);
        Err(projections_unsupported())
    }

    /// `PUT /archives/:sessionId/projections/:revision`. Defaulted as
    /// [`Self::register_projection`] is.
    async fn confirm_projection(
        &self,
        session_id: &str,
        revision: i64,
        body: ProjectionConfirmRequest,
    ) -> Result<()> {
        let _ = (session_id, revision, body);
        Err(projections_unsupported())
    }
}

/// What a relay without the projection routes answers: its mux has no such path.
fn projections_unsupported() -> ArchiveError {
    ArchiveError::Http {
        status: 404,
        body: r#"{"error":"not found"}"#.to_owned(),
    }
}

/// Builds the portable CADRE transcript for an archive — the reconstructed, provider-independent
/// history sealed beside the raw transcript (`packages/protocol/src/portable-history.ts`).
///
/// A trait because the builder is the vendor history readers (`cadre_adapter::portable`), and this
/// crate depends on no adapter: the composition root that already holds both injects it.
#[async_trait]
pub trait ProjectionSource: Send + Sync {
    /// The serialized `PortableTranscript` for `transcript_path` at `revision`, or `Ok(None)` when
    /// this vendor has no history reader — the archive is then sealed with its raw transcript only,
    /// never with a projection guessed through another vendor's parser.
    async fn build(
        &self,
        transcript_path: &Path,
        vendor: ArchiveVendorSchema,
        session_id: &str,
        revision: i64,
    ) -> Result<Option<BuiltProjection>>;
}

/// A serialized projection and how much raw transcript it was built from.
///
/// The second field is what the relay stores as `coversBytes`, and it is why this is not a bare
/// `Vec<u8>`: a resumed session appends raw history *after* an earlier revision was sealed, so a
/// reader needs to be able to tell a projection that still covers the archive from one that predates
/// the turns it is being shown. See `ArchiveProjectionEntry.coversBytes`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuiltProjection {
    /// The serialized `PortableTranscript`.
    pub document: Vec<u8>,
    /// Bytes of the vendor transcript the document was reconstructed from.
    pub covers_bytes: i64,
}

/// Reads the transcript file. Injected so tests can drive growth without a filesystem.
#[async_trait]
pub trait TranscriptSource: Send + Sync {
    /// Current size in bytes.
    async fn stat_size(&self, path: &Path) -> Result<u64>;
    /// Bytes in `[from, to)`, possibly short if the file shrank between the two calls.
    async fn read_bytes(&self, path: &Path, from: u64, to: u64) -> Result<Vec<u8>>;
}

/// The real filesystem.
#[derive(Debug, Default, Clone, Copy)]
pub struct FsTranscriptSource;

#[async_trait]
impl TranscriptSource for FsTranscriptSource {
    async fn stat_size(&self, path: &Path) -> Result<u64> {
        Ok(tokio::fs::metadata(path).await?.len())
    }

    async fn read_bytes(&self, path: &Path, from: u64, to: u64) -> Result<Vec<u8>> {
        use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
        let length = to.saturating_sub(from);
        if length == 0 {
            return Ok(Vec::new());
        }
        let mut file = tokio::fs::File::open(path).await?;
        file.seek(std::io::SeekFrom::Start(from)).await?;
        // A *short* read is normal and must be returned as-is rather than retried: the writer
        // is appending concurrently, and the size we were given is already stale. The offset
        // only advances by what was actually read, so the tail arrives next tick.
        let mut buffer = vec![0u8; usize::try_from(length).unwrap_or(usize::MAX)];
        let read = file.read(&mut buffer).await?;
        buffer.truncate(read);
        Ok(buffer)
    }
}

/// Notified when a session's key changes, so grants can be republished.
///
/// Called **outside** the key lock, deliberately: it is an external callback, and awaiting it
/// while holding the lock would deadlock the moment it re-entered the archiver.
#[async_trait]
pub trait KeyRotationSink: Send + Sync {
    /// The session now seals with `new_key`.
    async fn session_key_rotated(&self, session_id: &str, new_key: &str);
}

/// `() => number` — injected so tests can pin the resume `operationId`.
pub type NowFn = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Pin-on-first-use verifier for a workspace's org recovery public key (#881 / #169 §A):
/// `(workspace_id, advertised_org_public_key) -> trusted`.
pub type OrgKeyTofuFn = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

/// The recovery keys this machine trusts **independently of the relay** (#881).
///
/// The relay's `ArchiveInfo` names the owner and org recovery keys each session key is sealed to,
/// and a relay that could substitute its own would be handed every archived session key. So the
/// archiver seals only to a relay-named key that **equals** the one here, and skips (and logs)
/// anything else. `None` trusts nothing for that recipient, which is the default: an archive with
/// no trusted recipient fails the durability precondition in `post_key_wraps` and is not started,
/// rather than written under a key the relay chose.
///
/// - `owner` is the owner root this machine pinned at pairing — the same pin the forwarder checks
///   device certificates against (`Binding::owner_recovery_public_key`).
/// - `org` has **no trust anchor yet**: nothing signs an org recovery key, and nothing pins one. It
///   stays `None` until one exists (signed by a trusted party, or pinned on first use with an
///   alert on change) — a precondition for server-side archives returning (#169).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrustedRecoveryKeys {
    /// The pinned owner recovery root, base64 ed25519 public key.
    pub owner: Option<String>,
    /// A trusted org recovery key, base64 ed25519 public key. See the type docs.
    pub org: Option<String>,
}

impl TrustedRecoveryKeys {
    /// Whether `named` — the key the relay's manifest names for `recipient` — is the trusted one:
    /// the same text, or the same decoded bytes (so two encodings of one key agree). Admission is
    /// only about *which* key; whether it can be sealed to is still `post_key_wrap`'s question.
    fn admits(&self, recipient: ArchiveKeyWrapRecipientSchema, named: &str) -> bool {
        let pinned = match recipient {
            ArchiveKeyWrapRecipientSchema::Owner => self.owner.as_deref(),
            ArchiveKeyWrapRecipientSchema::Org => self.org.as_deref(),
            // The relay is never a *recovery* key. Its wrap is sealed to the grantee the forwarder
            // accepted (see [`RelayArchiveGrantee`]), not to anything named in `ArchiveInfo`.
            ArchiveKeyWrapRecipientSchema::Relay => None,
        };
        let Some(pinned) = pinned.map(str::trim).filter(|pinned| !pinned.is_empty()) else {
            return false;
        };
        let named = named.trim();
        pinned == named
            || matches!(
                (cadre_crypto::b64_decode(pinned), cadre_crypto::b64_decode(named)),
                (Ok(pinned), Ok(named)) if !pinned.is_empty() && pinned == named
            )
    }
}

/// The relay grantee an archive key may be sealed to (issue #980, design note 2026-10-26,
/// addendum B).
///
/// Comes from the forwarder's accepted relay grantee — offered on `GET /machines/{id}/owner` **for
/// the workspace this binding was enrolled into** — never from `ArchiveInfo` or any other relay
/// answer, for #881's reason: a relay that could name its own key here would be handed every
/// archive key in an untrusted workspace too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayArchiveGrantee {
    /// The relay's ed25519 grant public key, base64.
    pub public_key: String,
    /// The workspace the relay's offer named, which the forwarder already matched to the binding.
    pub workspace_id: String,
}

/// Reads the relay grantee **now**. A function rather than a value because the forwarder's grantee
/// changes at runtime: withdrawn, replaced, or offered for the first time after a reconnect.
pub type RelayGranteeSource = Arc<dyn Fn() -> Option<RelayArchiveGrantee> + Send + Sync>;

/// Everything the archiver needs from its environment.
pub struct ArchiverDeps {
    /// The relay.
    pub client: Arc<dyn ArchiveClientLike>,
    /// F1: the writer lease presented on every archive-mutating call. Defaults to the lease this
    /// machine's forwarder published ([`crate::fence::writer_lease_for`]); `None` means
    /// "present no lease", which is what a daemon that never reached the relay does.
    pub writer_lease: Option<Arc<dyn Fn() -> Option<WriterLease> + Send + Sync>>,
    /// Shared registry of live session keys.
    pub session_key_store: Option<Arc<SessionKeyStore>>,
    /// Grant republication hook.
    pub on_session_key_rotated: Option<Arc<dyn KeyRotationSink>>,
    /// Transcript reader.
    pub transcript: Arc<dyn TranscriptSource>,
    /// Clock, in epoch milliseconds.
    pub now: NowFn,
    /// The only recovery keys a session key may be sealed to. See [`TrustedRecoveryKeys`].
    pub trusted_recovery_keys: TrustedRecoveryKeys,
    /// Builds the portable transcript sealed at finalize. `None` archives the raw transcript only,
    /// which is exactly what every archive written before portable history contains.
    pub projection: Option<Arc<dyn ProjectionSource>>,
    /// The relay grantee each epoch's key is also sealed to, in a trusted workspace (#980). `None`,
    /// or a source answering `None`, seals nothing to the relay — today's behaviour.
    pub relay_grantee: Option<RelayGranteeSource>,
}

/// Immutable identity of the session being archived.
#[derive(Debug, Clone)]
pub struct ArchiverInit {
    /// Session id, also the archive's key on the relay.
    pub session_id: String,
    /// Machine identity whose writer lease this archiver presents.
    pub machine_id: String,
    /// Workspace the archive belongs to.
    pub workspace_id: String,
    /// Owner, whose recovery key wraps K_s.
    pub owner_user_id: String,
    /// `claude` or `codex`.
    pub vendor: ArchiveVendorSchema,
    /// Path to the JSONL transcript.
    pub transcript_path: PathBuf,
    /// K_s at construction. Mutates on rotation, so it lives in [`SessionArchiver`], not here.
    pub session_key: String,
    /// Set when this session was forked from another archive.
    pub parent_session_id: Option<String>,
}

/// Lifecycle of one archiver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiverStatus {
    /// Flushing normally.
    Active,
    /// The relay refused to archive this session (403/412). Not an error; grants still flow.
    Disabled,
    /// Too many consecutive failures, or a rotation whose wraps could not be published.
    Failed,
    /// `finalize` succeeded.
    Complete,
    /// F1: another writer holds this machine identity's lease. **Terminal.**
    Fenced,
}

/// Mutable archiver state.
#[derive(Debug, Clone)]
pub struct ArchiverState {
    /// The relay's manifest, absent when archiving is disabled.
    pub archive: Option<ArchiveInfo>,
    /// Bytes of the transcript already archived.
    pub last_offset: u64,
    /// Index the next chunk will register under.
    pub next_index: i64,
    /// The key epoch this archiver is sealing for — *and* the epoch whose wraps it has
    /// published when in encrypted mode.
    pub key_id: i64,
    /// The latest epoch for which recovery key wraps have actually been posted (`None` while
    /// operating in `raw` mode, #169 §0 / §4.3).
    pub wrapped_key_id: Option<i64>,
    /// Consecutive flush failures.
    pub consecutive_failures: u32,
    /// Lifecycle.
    pub status: ArchiverStatus,
}

/// Archives one session's transcript.
pub struct SessionArchiver {
    init: ArchiverInit,
    /// K_s. Separated from [`ArchiverInit`] because rotation replaces it, and it is only ever
    /// read or written while `key_op` is held.
    session_key: Mutex<String>,
    deps: ArchiverDeps,
    state: Mutex<Option<ArchiverState>>,
    /// See the module header. Fair, so a flush queued behind a rotation runs after it, not
    /// before some later caller.
    key_op: tokio::sync::Mutex<()>,
    /// `Some` while a flush is in flight; the channel fires when it finishes.
    current_flush: Mutex<Option<watch::Receiver<bool>>>,
    /// F1: so a permanently unclaimed lease is reported once, not every tick and not never.
    reported_unestablished_lease: AtomicBool,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// A rotation owed to a withdrawn or replaced relay key (#980): `Some(operation id)` until the
    /// fresh epoch is claimed and installed. Held across the whole claim-and-install, so two relay
    /// changes cannot claim two epochs at once and leave the earlier one without wraps; and while
    /// it is `Some`, nothing is sealed, because the current key is one the retired relay key holds.
    relay_rotation: tokio::sync::Mutex<Option<String>>,
    /// Optional TOFU pin verifier for workspace org recovery keys (#881 / #169 §A).
    org_key_tofu: std::sync::OnceLock<OrgKeyTofuFn>,
}

impl SessionArchiver {
    /// Build an archiver. Nothing happens until [`SessionArchiver::start`].
    #[must_use]
    pub fn new(init: ArchiverInit, deps: ArchiverDeps) -> Arc<Self> {
        Arc::new(Self {
            session_key: Mutex::new(init.session_key.clone()),
            init,
            deps,
            state: Mutex::new(None),
            key_op: tokio::sync::Mutex::new(()),
            current_flush: Mutex::new(None),
            reported_unestablished_lease: AtomicBool::new(false),
            timer: Mutex::new(None),
            relay_rotation: tokio::sync::Mutex::new(None),
            org_key_tofu: std::sync::OnceLock::new(),
        })
    }

    /// Install a pin-on-first-use verifier for workspace org recovery keys (#881 / #169 §A).
    /// Call before [`Self::start`]; subsequent calls are ignored.
    pub fn set_org_key_tofu(&self, tofu: OrgKeyTofuFn) {
        let _ = self.org_key_tofu.set(tofu);
    }

    /// Current state, cloned. Mostly for tests and status reporting.
    #[must_use]
    pub fn state(&self) -> Option<ArchiverState> {
        self.state.lock().expect("archiver state poisoned").clone()
    }

    /// The session key currently sealing chunks.
    #[must_use]
    pub fn session_key(&self) -> String {
        self.session_key
            .lock()
            .expect("archiver session key poisoned")
            .clone()
    }

    /// Find or create the archive, establish a key epoch that wraps *this* process's key, and
    /// begin flushing.
    ///
    /// The epoch handling is the whole point:
    ///
    /// - A **fresh** archive is already at an epoch nothing has been written under, so its wraps
    ///   are published at `archive.currentKeyId` with no rotation.
    /// - A **resumed** archive always claims a new epoch, because K_s is memory-only: this
    ///   process holds a freshly minted key, and publishing it over the existing epoch would
    ///   upsert away the only wrap that opens the chunks already there.
    ///
    /// "Always", not "when there are chunks": `chunkCount` counts *confirmed* chunks, so a
    /// predecessor that uploaded a chunk and died before confirming it is invisible here, and its
    /// late confirmation would land under a wrap we had already overwritten.
    ///
    /// # Errors
    /// If the relay is unreachable, or if the wraps for the established epoch cannot be
    /// published — that one leaves the archiver `failed` rather than writing chunks no key can
    /// open. A 403/412 is *not* an error: archiving is disabled and grants are released.
    pub async fn start(self: &Arc<Self>) -> Result<()> {
        if self
            .state
            .lock()
            .expect("archiver state poisoned")
            .is_some()
        {
            return Ok(());
        }

        let found = self.deps.client.find_archive(&self.init.session_id).await;
        let (archive, resumed) = match found {
            Ok(Some(existing)) => (existing, true),
            Ok(None) => match self
                .deps
                .client
                .create_archive(self.create_archive_body())
                .await
            {
                Ok(created) => (created, false),
                Err(err) => return self.start_refused(err).await,
            },
            Err(err) => return self.start_refused(err).await,
        };

        self.set_state(Some(ArchiverState {
            last_offset: f64_to_u64(archive.total_bytes),
            next_index: f64_to_i64(archive.chunk_count),
            key_id: f64_to_i64(archive.current_key_id),
            wrapped_key_id: None,
            archive: Some(archive.clone()),
            consecutive_failures: 0,
            status: ArchiverStatus::Active,
        }));

        let established = self.establish_epoch(&archive, resumed).await?;
        if !established {
            // Archiving is off for this session; let its grants flow at epoch 0.
            self.allow_grants_without_archive().await;
            return Ok(());
        }

        // The forwarder holds session grants back until the epoch is known, so publish now that
        // it is. Without this a resumed session's grantees get no grant at all.
        if let Some(sink) = &self.deps.on_session_key_rotated {
            sink.session_key_rotated(&self.init.session_id, &self.session_key())
                .await;
        }

        self.spawn_timer();
        Ok(())
    }

    /// The `runExclusive` block of `start()`, lifted out so the `?` inside it releases the key
    /// lock the same way the TypeScript's `throw` does.
    ///
    /// Returns `false` when the epoch could not be claimed — archiving is disabled but the
    /// session continues.
    async fn establish_epoch(&self, archive: &ArchiveInfo, resumed: bool) -> Result<bool> {
        let _guard = self.key_op.lock().await;

        let mut wrap_key_id = f64_to_i64(archive.current_key_id);
        if resumed {
            // One id for both attempts: the relay applies it at most once, so a retry after a
            // lost response returns the same epoch rather than burning another.
            let operation_id = format!("resume-{}-{}", self.init.session_id, (self.deps.now)());
            match self.claim_epoch(&operation_id).await {
                Ok(response) => wrap_key_id = f64_to_i64(response.new_key_id),
                Err(_) => {
                    // Better to archive nothing than to write chunks no wrapped key can open.
                    self.set_state(Some(Self::disabled_state()));
                    return Ok(false);
                }
            }
        }

        let is_raw = archive.archive_mode == Some(ArchiveModeSchema::Raw);
        if !is_raw {
            let session_key = self.session_key();
            if let Err(err) = self
                .post_key_wraps(archive, &session_key, wrap_key_id)
                .await
            {
                // The epoch is claimed but has no usable wraps. Fail before releasing the lock so a
                // flush queued behind us cannot seal into it.
                self.set_status(ArchiverStatus::Failed);
                return Err(err);
            }
        }

        // Advertised only once its wraps exist (or immediately in raw mode). Anything that reads
        // `state.key_id` — the register call's `expectedKeyId`, the grant stamp — is now safe to trust.
        self.with_state(|state| {
            state.key_id = wrap_key_id;
            state.wrapped_key_id = (!is_raw).then_some(wrap_key_id);
        });
        if let Some(store) = &self.deps.session_key_store {
            store.set_key_id(&self.init.session_id, wrap_key_id);
        }
        Ok(true)
    }

    /// `start()`'s error path: 403/412 disable archiving, everything else propagates.
    async fn start_refused(&self, err: ArchiveError) -> Result<()> {
        if matches!(err.http_status(), Some(403 | 412)) {
            self.set_state(Some(Self::disabled_state()));
            self.allow_grants_without_archive().await;
            return Ok(());
        }
        Err(err)
    }

    /// Stop the periodic flush. Idempotent; does not touch status.
    pub fn stop(&self) {
        if let Some(handle) = self.timer.lock().expect("archiver timer poisoned").take() {
            handle.abort();
        }
    }

    /// Flush what is left and mark the archive complete.
    ///
    /// A failed status patch deliberately leaves the archive `active`: a future daemon run can
    /// resume and finalize it, whereas recording `failed` would be a lie about durable data.
    pub async fn finalize(&self) {
        self.stop();
        // Mirrors the TypeScript's `if (this.currentFlush !== undefined) await this.currentFlush`.
        // Currently *subsumed* by `flush`'s own coalescing, which also waits for an in-flight
        // pass — no test can tell the two apart, and the mutation log in `tests/archiver.rs` says
        // so rather than pretending otherwise. Kept because the two functions' orderings are
        // independent, and a future change to the coalescing would silently make this the only
        // thing stopping `finalize` from patching `complete` over a flush still in flight.
        self.await_in_flight_flush().await;
        if self.status() != Some(ArchiverStatus::Active) {
            return;
        }
        self.flush().await;
        if self.status() != Some(ArchiverStatus::Active) {
            return;
        }
        // A rotation still owed to a relay key change means the last flush sealed nothing, so the
        // archive is not whole and the projection would go under a retired key. Left `active`, for
        // the reason a failed status patch is: a later run resumes it under a fresh epoch.
        if self.relay_rotation.lock().await.is_some() {
            return;
        }
        // The portable transcript is sealed *after* the last raw chunk is durable and *before* the
        // archive is marked complete, so a complete archive's projection describes the history its
        // chunks hold. Never fatal: the raw transcript is the archive, and the projection is a
        // rendering of it that a reader can do without.
        if let Err(err) = self.seal_projection().await {
            if err.http_status() == Some(409)
                && err.error_code().as_deref() == Some("identity_fenced")
            {
                // A verdict about who the writer is, not a projection failure: terminal here as on
                // the chunk path, and the status patch below would be fenced too.
                self.fence_out();
                return;
            }
            eprintln!(
                "[cadred:archive] {}: the portable transcript was not sealed ({err}); the raw \
                 transcript is archived and is what a reader falls back to",
                self.init.session_id
            );
        }
        let patch = ArchiveStatusPatch {
            status: ArchiveStatusSchema::Complete,
            fence_epoch: self.current_lease().map(|l| l.fence_epoch),
            writer_id: self.current_lease().map(|l| l.writer_id),
        };
        if self
            .deps
            .client
            .patch_status(&self.init.session_id, patch)
            .await
            .is_ok()
        {
            self.set_status(ArchiverStatus::Complete);
        }
    }

    /// Flush early if the transcript has grown past [`FLUSH_SIZE_THRESHOLD`].
    ///
    /// `current_size` is the size the caller already knows (the forwarder watches the file), so
    /// the common case costs no `stat`.
    pub async fn poke_on_size(&self, current_size: Option<u64>) {
        if self.status() != Some(ArchiverStatus::Active) {
            return;
        }
        let size = match current_size {
            Some(size) => size,
            None => match self
                .deps
                .transcript
                .stat_size(&self.init.transcript_path)
                .await
            {
                Ok(size) => size,
                // The TypeScript lets this reject and the caller swallows it. Treating an
                // unstattable transcript as "no growth" keeps the poke path infallible, and the
                // periodic flush will surface the same failure through `handle_flush_error`.
                Err(_) => return,
            },
        };
        let last_offset = self.state().map_or(0, |state| state.last_offset);
        if size.saturating_sub(last_offset) < FLUSH_SIZE_THRESHOLD {
            return;
        }
        self.tick().await;
    }

    /// One flush pass.
    pub async fn tick(&self) {
        self.flush().await;
    }

    /// Adopt a key epoch for the current archive after claiming it through the archive client.
    ///
    /// # Errors
    /// See [`Self::rotate_key_for_archive`].
    pub async fn rotate_key(&self, new_key_id: i64) -> Result<()> {
        self.install_key_epoch(new_key_id, None).await
    }

    /// Adopt the epoch from a rotation event for the active archive with this persisted ID.
    ///
    /// The identity and epoch are checked under the key lock so an event for a previous archive
    /// or an echo of an already installed epoch cannot publish wraps.
    ///
    /// # Errors
    /// If the new epoch's wraps cannot be published. The archiver is stopped and marked failed:
    /// the relay has *already* moved, so every future chunk would be stamped with an epoch whose
    /// wraps are missing.
    pub async fn rotate_key_for_archive(&self, archive_id: &str, new_key_id: i64) -> Result<()> {
        self.install_key_epoch(new_key_id, Some(archive_id)).await
    }

    /// Claim a fresh archive epoch and rotate `K_s` after a sharee revocation (#870 / #169 §A).
    ///
    /// Unlike [`Self::rotate_key`], this claims the new epoch on the relay first (with
    /// `reason: "revocation"`) so a revoked grantee's prior epoch key cannot open any subsequent
    /// archived chunks. Returns `Ok(true)` when a new epoch was claimed and installed, or
    /// `Ok(false)` when the archiver is not active (so the caller falls back to rotating the live
    /// session key directly).
    ///
    /// # Errors
    /// If claiming the epoch fails or posting wraps for the new epoch fails.
    pub async fn rotate_for_revocation(&self) -> Result<bool> {
        let Some(state) = self.state() else {
            return Ok(false);
        };
        if state.status != ArchiverStatus::Active {
            return Ok(false);
        }
        let op_id = format!("revocation-{}-{}", self.init.session_id, (self.deps.now)());
        let response = self.claim_epoch_with_reason(&op_id, "revocation").await?;
        let new_key_id = f64_to_i64(response.new_key_id);
        self.install_key_epoch(new_key_id, None).await?;
        Ok(true)
    }

    async fn install_key_epoch(
        &self,
        new_key_id: i64,
        expected_archive_id: Option<&str>,
    ) -> Result<()> {
        let rotated = {
            let _guard = self.key_op.lock().await;
            let Some(state) = self.state() else {
                return Ok(());
            };
            if state.status != ArchiverStatus::Active || new_key_id <= state.key_id {
                return Ok(());
            }
            if expected_archive_id.is_some_and(|id| {
                state.archive.as_ref().map(|archive| archive.id.as_str()) != Some(id)
            }) {
                return Ok(());
            }
            let archive = state
                .archive
                .ok_or_else(|| ArchiveError::message("rotate on an archiver with no archive"))?;
            let new_session_key = generate_symmetric_key();
            let is_raw = archive.archive_mode == Some(ArchiveModeSchema::Raw);
            if !is_raw {
                if let Err(err) = self
                    .post_key_wraps(&archive, &new_session_key, new_key_id)
                    .await
                {
                    // Stop rather than upload ciphertext that no recovery key can open.
                    self.stop();
                    self.set_status(ArchiverStatus::Failed);
                    return Err(err);
                }
            }
            if let Some(store) = &self.deps.session_key_store {
                store.rotate(&self.init.session_id, &new_session_key, Some(new_key_id));
            }
            self.with_state(|state| {
                state.key_id = new_key_id;
                state.wrapped_key_id = (!is_raw).then_some(new_key_id);
            });
            *self
                .session_key
                .lock()
                .expect("archiver session key poisoned") = new_session_key.clone();
            new_session_key
        };

        // Deliberately outside the lock: an external callback awaited while holding it would
        // deadlock the moment it re-entered the archiver.
        if let Some(sink) = &self.deps.on_session_key_rotated {
            sink.session_key_rotated(&self.init.session_id, &rotated)
                .await;
        }
        Ok(())
    }

    /// The relay grantee changed (#980, design note 2026-10-26 addendum E).
    ///
    /// - `rotate == false` — a relay grantee was newly offered: post its wrap of the **current**
    ///   K_s at the current epoch. Nothing rotates; the chunks already written stay where they are.
    /// - `rotate == true` — the relay's key was withdrawn or replaced: claim a fresh epoch and move
    ///   to a new K_s, whose wraps go to the recovery keys and to whatever relay grantee is offered
    ///   *now* (none after a withdrawal). The retired relay key then opens nothing sealed from here
    ///   on, which is the reason a replacement rotates at all.
    ///
    /// A no-op on an archiver that is not active.
    ///
    /// # Errors
    /// When the rotation's epoch cannot be claimed, or its wraps cannot be published — the second
    /// leaves the archiver failed, exactly as [`Self::rotate_key`] does.
    pub async fn refresh_relay_wrap(&self, rotate: bool) -> Result<()> {
        if self.status() != Some(ArchiverStatus::Active) {
            return Ok(());
        }
        if rotate {
            let mut pending = self.relay_rotation.lock().await;
            // One id until the rotation lands, as on resume: a retry after a lost response returns
            // the epoch the first attempt created rather than burning another. A second relay
            // change while one is still owed reuses it -- the install wraps to whatever grantee is
            // offered *then*, so one fresh epoch answers both.
            if pending.is_none() {
                *pending = Some(format!(
                    "relay-key-{}-{}",
                    self.init.session_id,
                    (self.deps.now)()
                ));
            }
            return self.finish_relay_rotation(&mut pending).await;
        }
        let _guard = self.key_op.lock().await;
        let Some(state) = self.state() else {
            return Ok(());
        };
        let Some(archive) = state.archive else {
            return Ok(());
        };
        if state.status != ArchiverStatus::Active {
            return Ok(());
        }
        let session_key = self.session_key();
        self.post_relay_wrap(&archive, &session_key, state.key_id)
            .await;
        Ok(())
    }

    /// Claim and install the rotation `pending` names, clearing it once it has landed (or once the
    /// archiver has failed, when there is nothing left to rotate). A claim that fails leaves it
    /// owed: [`Self::flush`] retries it, and seals nothing until it lands.
    async fn finish_relay_rotation(&self, pending: &mut Option<String>) -> Result<()> {
        let Some(operation_id) = pending.clone() else {
            return Ok(());
        };
        if self.status() != Some(ArchiverStatus::Active) {
            *pending = None;
            return Ok(());
        }
        let response = self.claim_epoch(&operation_id).await?;
        // The relay also echoes `session.rotate-key`; whichever lands first rotates and the other
        // is the `new_key_id <= state.key_id` no-op.
        let installed = self.rotate_key(f64_to_i64(response.new_key_id)).await;
        *pending = None;
        installed
    }

    /// Whether a relay-driven rotation is still owed after one more attempt at it. See
    /// [`Self::relay_rotation`](SessionArchiver).
    async fn relay_rotation_owed(&self) -> bool {
        let mut pending = self.relay_rotation.lock().await;
        if pending.is_some() {
            if let Err(err) = self.finish_relay_rotation(&mut pending).await {
                eprintln!(
                    "[archiver] {}: the rotation owed to a relay key change has not landed ({err}); \
                     nothing is sealed until it does",
                    self.init.session_id
                );
            }
        }
        pending.is_some()
    }

    /// Seal the portable transcript as the next revision and upload it beside the raw chunks.
    ///
    /// Returns the revision confirmed, or `Ok(None)` when there was nothing to seal: no
    /// [`ArchiverDeps::projection`], an archiver that is not active, or a vendor with no history
    /// reader.
    ///
    /// # The same key, under the same rule
    ///
    /// The document is sealed exactly as a chunk is — `secretbox(b64(bytes), K_s)` — and under the
    /// same key lock, with `expectedKeyId` on register and the relay-stamped epoch echoed on
    /// confirm. So the crate's invariant holds for it unchanged: the key that sealed it is the key
    /// wrapped at `(archiveId, keyId, recipient)`, and the relay, which stamps that `keyId`, only
    /// ever holds ciphertext. Building the document is *outside* the lock — it reads and resolves
    /// the whole transcript, and a rotation must not wait for that.
    ///
    /// # Revisions
    ///
    /// One past the archive's `projectionRevision`. If that revision turns out to be confirmed
    /// already (a predecessor process finalized after this one read the manifest), the manifest is
    /// re-read and the document rebuilt once at the next revision: a confirmed revision is
    /// immutable, and overwriting it is not something this side gets to decide.
    ///
    /// # Errors
    /// Whatever the relay or the builder answered. A relay without the projection routes answers
    /// 404, and the caller ([`Self::finalize`]) logs and carries on.
    pub async fn seal_projection(&self) -> Result<Option<i64>> {
        let Some(source) = self.deps.projection.clone() else {
            return Ok(None);
        };
        let mut retried = false;
        loop {
            let Some(state) = self.state() else {
                return Ok(None);
            };
            if state.status != ArchiverStatus::Active {
                return Ok(None);
            }
            let revision = state
                .archive
                .as_ref()
                .and_then(|archive| archive.projection_revision)
                .unwrap_or(0)
                .max(0)
                + 1;
            let Some(built) = source
                .build(
                    &self.init.transcript_path,
                    self.init.vendor,
                    &self.init.session_id,
                    revision,
                )
                .await?
            else {
                return Ok(None);
            };
            if built.document.is_empty() {
                return Ok(None);
            }
            match self
                .upload_projection(revision, &built.document, built.covers_bytes)
                .await
            {
                Err(err)
                    if !retried
                        && err.http_status() == Some(409)
                        && err.error_code().as_deref() == Some("projection_already_confirmed") =>
                {
                    retried = true;
                    if let Ok(Some(archive)) =
                        self.deps.client.find_archive(&self.init.session_id).await
                    {
                        let confirmed = archive.projection_revision.unwrap_or(revision);
                        self.with_state(|state| {
                            if let Some(held) = state.archive.as_mut() {
                                held.projection_revision = Some(confirmed.max(revision));
                            }
                        });
                    } else {
                        self.with_state(|state| {
                            if let Some(held) = state.archive.as_mut() {
                                held.projection_revision = Some(revision);
                            }
                        });
                    }
                }
                other => return other.map(Some),
            }
        }
    }

    /// Seal, register, PUT, confirm — the chunk sequence, for one projection revision.
    ///
    /// `covers_bytes` rides on the register call, which is where the relay stores it and hands it
    /// back; a reader compares it against the archive's chunk sizes to see whether a resumed session
    /// has appended history this revision does not hold.
    async fn upload_projection(
        &self,
        revision: i64,
        document: &[u8],
        covers_bytes: i64,
    ) -> Result<i64> {
        let _guard = self.key_op.lock().await;
        let Some(state) = self.state() else {
            return Err(ArchiveError::message(
                "projection sealed with no archiver state",
            ));
        };
        if state.status != ArchiverStatus::Active {
            return Err(ArchiveError::message(
                "the archiver stopped before its projection was sealed",
            ));
        }
        let lease = self.current_lease();
        let registered = self
            .deps
            .client
            .register_projection(
                &self.init.session_id,
                ProjectionRegisterRequest {
                    revision,
                    // Zero is "nothing known", which the relay reports as an *absent* coverage
                    // rather than as an empty one -- see `projectionCovers`.
                    covers_bytes: (covers_bytes > 0).then_some(covers_bytes),
                    expected_key_id: Some(state.key_id),
                    fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                    writer_id: lease.as_ref().map(|l| l.writer_id.clone()),
                },
            )
            .await?;
        let encoding = registered
            .encoding
            .unwrap_or(ArchiveChunkEncodingSchema::Sealed);
        Self::refuse_raw_downgrade(&state, encoding)?;
        let registered_key_id = f64_to_i64(registered.key_id);
        let (payload_bytes, nonce, digest) = if encoding == ArchiveChunkEncodingSchema::Raw {
            (document.to_vec(), String::new(), sha256_hex(document))
        } else {
            self.ensure_wraps_for_epoch(&state, registered_key_id)
                .await?;
            let sealed = secretbox_seal(&b64_encode(document), &self.session_key())?;
            let cipher_bytes = b64_decode(&sealed.ciphertext)?;
            let digest = sha256_hex(&cipher_bytes);
            (cipher_bytes, sealed.nonce, digest)
        };
        self.deps
            .client
            .put_object_with_headers(
                &registered.put_url,
                &payload_bytes,
                registered.put_headers.as_ref(),
            )
            .await?;
        self.deps
            .client
            .confirm_projection(
                &self.init.session_id,
                revision,
                ProjectionConfirmRequest {
                    nonce,
                    size: i64::try_from(document.len()).unwrap_or(i64::MAX),
                    expected_key_id: Some(registered_key_id),
                    encoding: Some(encoding),
                    sha256: Some(digest),
                    fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                    writer_id: lease.map(|l| l.writer_id),
                },
            )
            .await?;
        self.with_state(|state| {
            if let Some(archive) = state.archive.as_mut() {
                archive.projection_revision = Some(revision);
            }
        });
        Ok(revision)
    }

    // ── internals ────────────────────────────────────────────────────────────────────────

    fn spawn_timer(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let handle = tokio::spawn(async move {
            let mut interval =
                tokio::time::interval(std::time::Duration::from_millis(FLUSH_PERIOD_MS));
            // The first tick of a tokio interval fires immediately; `setInterval` waits a full
            // period. Burn it, or every archiver would flush a zero-length delta at startup.
            interval.tick().await;
            loop {
                interval.tick().await;
                // `Weak`, so a dropped archiver ends the task instead of keeping itself alive
                // forever through the timer that was supposed to serve it.
                let Some(archiver) = Weak::upgrade(&weak) else {
                    return;
                };
                archiver.tick().await;
            }
        });
        if let Some(previous) = self
            .timer
            .lock()
            .expect("archiver timer poisoned")
            .replace(handle)
        {
            previous.abort();
        }
    }

    fn create_archive_body(&self) -> ArchiveCreateRequest {
        ArchiveCreateRequest {
            session_id: self.init.session_id.clone(),
            machine_id: Some(self.init.machine_id.clone()),
            workspace_id: self.init.workspace_id.clone(),
            owner_user_id: self.init.owner_user_id.clone(),
            vendor: self.init.vendor,
            parent_session_id: self.init.parent_session_id.clone(),
        }
    }

    /// F1: the lease proving this process is the writer for its machine identity.
    ///
    /// `None` before the forwarder has claimed one (or on a daemon whose uplink never came up),
    /// which the relay tolerates until some daemon does — the request bodies then omit the
    /// fields entirely, which is byte-identical to a pre-F1 daemon's.
    fn current_lease(&self) -> Option<WriterLease> {
        match &self.deps.writer_lease {
            Some(source) => source(),
            None => writer_lease_for(&self.init.machine_id),
        }
    }

    /// Claims a fresh key epoch, retrying once.
    ///
    /// Safe to retry because `operation_id` makes the relay apply the rotation at most once, so
    /// the retry either lands the original rotation or returns the epoch it already created.
    /// A 4xx is a decision, not a blip, and is never retried — the relay refusing twice would
    /// burn nothing but would delay the disable path that follows.
    async fn claim_epoch(&self, operation_id: &str) -> Result<ArchiveRotateKeyResponse> {
        self.claim_epoch_with_reason(operation_id, "resume").await
    }

    async fn claim_epoch_with_reason(
        &self,
        operation_id: &str,
        reason: &str,
    ) -> Result<ArchiveRotateKeyResponse> {
        match self.rotate_with_reason(operation_id, reason).await {
            Ok(response) => Ok(response),
            Err(err) if matches!(err.http_status(), Some(status) if status < 500) => Err(err),
            Err(_) => self.rotate_with_reason(operation_id, reason).await,
        }
    }

    async fn rotate_with_reason(
        &self,
        operation_id: &str,
        reason: &str,
    ) -> Result<ArchiveRotateKeyResponse> {
        let lease = self.current_lease();
        self.deps
            .client
            .rotate_key_epoch_with_reason(
                &self.init.session_id,
                reason,
                Some(operation_id),
                lease.as_ref(),
            )
            .await
    }

    /// Enforce the one-way encryption invariant locally (#169 §4.2): once an archive is known to
    /// be encrypted (or has already posted sealed wraps), refuse any registration response that
    /// asks the daemon to upload plaintext (`raw`).
    fn refuse_raw_downgrade(
        state: &ArchiverState,
        encoding: ArchiveChunkEncodingSchema,
    ) -> Result<()> {
        if encoding != ArchiveChunkEncodingSchema::Raw {
            return Ok(());
        }
        let already_encrypted = state.wrapped_key_id.is_some()
            || state
                .archive
                .as_ref()
                .is_some_and(|a| a.archive_mode != Some(ArchiveModeSchema::Raw));
        if already_encrypted {
            return Err(ArchiveError::message(
                "refusing raw plaintext upload for an encrypted archive",
            ));
        }
        Ok(())
    }

    /// Ensure recovery wraps exist for `key_id` before sealing a chunk or projection. Needed when
    /// a workspace flips `raw -> encrypted` mid-session (#169 §4.3) so sealed chunks are never
    /// uploaded without wraps.
    async fn ensure_wraps_for_epoch(&self, state: &ArchiverState, key_id: i64) -> Result<()> {
        if state.wrapped_key_id == Some(key_id) {
            return Ok(());
        }
        let archive = match self.deps.client.find_archive(&self.init.session_id).await? {
            Some(latest) => latest,
            None => state
                .archive
                .clone()
                .ok_or_else(|| ArchiveError::message("missing archive info for key wrap"))?,
        };
        self.post_key_wraps(&archive, &self.session_key(), key_id)
            .await?;
        self.with_state(|s| {
            s.archive = Some(archive);
            s.wrapped_key_id = Some(key_id);
        });
        Ok(())
    }

    /// Archiving is off for this session, so no epoch will ever be claimed. Pin epoch 0 and
    /// publish, or the forwarder would withhold this session's grants forever.
    async fn allow_grants_without_archive(&self) {
        if let Some(store) = &self.deps.session_key_store {
            if !store.has_key_id(&self.init.session_id) {
                store.set_key_id(&self.init.session_id, 0);
            }
        }
        if let Some(sink) = &self.deps.on_session_key_rotated {
            sink.session_key_rotated(&self.init.session_id, &self.session_key())
                .await;
        }
    }

    /// Re-reads offset/index from the relay's manifest after a lost confirmation.
    async fn resync_counters(&self) {
        if self.state().is_none() {
            return;
        }
        let Ok(Some(archive)) = self.deps.client.find_archive(&self.init.session_id).await else {
            return;
        };
        self.with_state(|state| {
            state.last_offset = f64_to_u64(archive.total_bytes);
            state.next_index = f64_to_i64(archive.chunk_count);
        });
    }

    /// Publish K_s wrapped to every recovery key the archive carries, at `key_id`.
    ///
    /// A *posting failure* is not rolled back: the org wrap failing after the owner wrap landed
    /// still leaves the epoch usable (the owner can recover), and the caller treats it as a failure
    /// anyway. The order matters only in that the owner — who can always recover — is served first.
    ///
    /// That is narrower than the "both wraps or neither" this comment used to claim, and the
    /// difference is the point of the section below: a recipient whose key cannot be sealed to at
    /// all is *skipped* rather than fatal, so one wrap landing beside one skip is a success.
    ///
    /// # The durability precondition
    ///
    /// **At least one wrap must actually be posted, or this fails.** It is the complement of the
    /// epoch invariant in [the crate docs](crate): that one says a chunk must be sealed with the
    /// key wrapped at its `(archiveId, keyId, recipient)`, and this one says such a wrap has to
    /// exist at all.
    ///
    /// Both callers already say so in their comments — "the epoch is claimed but has no usable
    /// wraps", "stop rather than upload ciphertext that no recovery key can open" — but until this
    /// counter existed the function returned `Ok(())` on exactly that input, so neither guard could
    /// fire. An owner who never provisioned recovery has a NULL `recoveryPublicKey`, and
    /// `recoveryMode` defaults to `none`, so both keys absent is a reachable state rather than a
    /// theoretical one; the result was chunks that uploaded successfully and can never be opened.
    ///
    /// Counting *posted wraps* rather than *present keys* is deliberate: [`Self::post_key_wrap`]
    /// declines a recipient key that will not convert to Curve25519, so a single malformed key is
    /// indistinguishable in outcome from no key at all.
    async fn post_key_wraps(
        &self,
        archive: &ArchiveInfo,
        session_key: &str,
        key_id: i64,
    ) -> Result<()> {
        let mut posted = 0_usize;
        let owner = archive
            .owner_recovery_public_key
            .as_deref()
            .filter(|key| self.trusts(archive, ArchiveKeyWrapRecipientSchema::Owner, key));
        let org = archive
            .org_recovery_public_key
            .as_deref()
            .filter(|key| self.trusts(archive, ArchiveKeyWrapRecipientSchema::Org, key));
        if let Some(owner) = owner {
            posted += usize::from(
                self.post_key_wrap(
                    owner,
                    ArchiveKeyWrapRecipientSchema::Owner,
                    session_key,
                    key_id,
                )
                .await?,
            );
        }
        if let Some(org) = org {
            posted += usize::from(
                self.post_key_wrap(org, ArchiveKeyWrapRecipientSchema::Org, session_key, key_id)
                    .await?,
            );
        }
        if posted == 0 {
            // "no usable" rather than "no": a present-but-unconvertible key reaches here too, and
            // an operator reading this line needs to know whether to look for missing recovery
            // configuration or for malformed key material.
            return Err(ArchiveError::message(format!(
                "archive {} epoch {key_id} has no usable recovery key to wrap K_s to (none \
                 configured, none this machine trusts, or none that can be sealed to); refusing to \
                 store ciphertext nothing can open",
                archive.id
            )));
        }
        // After the precondition, and outside it: the relay wrap is an extra way to *serve* the key
        // to an authorised reader, never a way to *recover* it, so it neither satisfies the
        // precondition nor fails the epoch.
        self.post_relay_wrap(archive, session_key, key_id).await;
        Ok(())
    }

    /// Seal K_s at `key_id` to the relay grantee, when there is one for this archive's workspace
    /// (#980, design note 2026-10-26 addendum B). Best effort: a failure is logged and skipped.
    ///
    /// Answers whether a wrap was posted, for [`Self::refresh_relay_wrap`].
    async fn post_relay_wrap(&self, archive: &ArchiveInfo, session_key: &str, key_id: i64) -> bool {
        let Some(grantee) = self.relay_grantee_for(archive) else {
            return false;
        };
        match self
            .post_key_wrap(
                &grantee.public_key,
                ArchiveKeyWrapRecipientSchema::Relay,
                session_key,
                key_id,
            )
            .await
        {
            Ok(posted) => {
                if !posted {
                    eprintln!(
                        "[archiver] archive {}: the relay grant key cannot be sealed to; epoch \
                         {key_id} is not relay-held",
                        archive.id
                    );
                }
                posted
            }
            Err(err) => {
                eprintln!(
                    "[archiver] archive {}: could not deposit the relay's copy of epoch {key_id} \
                     ({err}); readers are still served by the owner and org wraps and their grants",
                    archive.id
                );
                false
            }
        }
    }

    /// The relay grantee for this archive, or `None`. The offer must name the archive's workspace
    /// *and* the one this archiver was started for: the forwarder already matched it to the binding,
    /// and an archive filed in another workspace must not be sealed to a relay trusted only here.
    fn relay_grantee_for(&self, archive: &ArchiveInfo) -> Option<RelayArchiveGrantee> {
        let grantee = (self.deps.relay_grantee.as_ref()?)()?;
        if grantee.workspace_id != archive.workspace_id
            || grantee.workspace_id != self.init.workspace_id
        {
            eprintln!(
                "[archiver] archive {}: not sealing to the relay, whose offer names another \
                 workspace than the archive's",
                archive.id
            );
            return None;
        }
        Some(grantee)
    }

    /// Whether the relay-named `key` for `recipient` is one [`TrustedRecoveryKeys`] admits, logging
    /// the refusal when it is not. Never seals: that is the caller's, for an admitted key only.
    fn trusts(
        &self,
        archive: &ArchiveInfo,
        recipient: ArchiveKeyWrapRecipientSchema,
        key: &str,
    ) -> bool {
        if self.deps.trusted_recovery_keys.admits(recipient, key) {
            return true;
        }
        if recipient == ArchiveKeyWrapRecipientSchema::Org
            && self.deps.trusted_recovery_keys.org.is_none()
        {
            if let Some(tofu) = self.org_key_tofu.get() {
                if tofu(&archive.workspace_id, key) {
                    return true;
                }
            }
        }
        let who = match recipient {
            ArchiveKeyWrapRecipientSchema::Owner => "owner",
            ArchiveKeyWrapRecipientSchema::Org => "org",
            ArchiveKeyWrapRecipientSchema::Relay => "relay",
        };
        eprintln!(
            "[archiver] archive {}: not sealing the session key to the {who} recovery key the relay \
             named, because it is not the one this machine trusts (#881)",
            archive.id
        );
        false
    }

    /// Seal K_s to one recipient's ed25519 recovery key and post the wrap.
    ///
    /// Answers **whether a wrap was posted**, which is what lets [`Self::post_key_wraps`] enforce
    /// the durability precondition without re-deriving why a recipient was declined.
    ///
    /// An *unconvertible* recipient key is skipped, matching the TypeScript's
    /// `if (recipientCurve === null) return`. That is not laziness: the key came from the relay,
    /// a small-order or malformed point cannot be sealed to at all, and failing here would take
    /// down archiving for a session whose *other* recovery key is perfectly good. What changes is
    /// that the skip is now *reported* rather than silent, so being the only recipient is no longer
    /// mistaken for success.
    ///
    /// The sender key is ephemeral and thrown away after one wrap. Reusing a per-daemon key
    /// would let anyone holding one epoch's wrap correlate every other epoch it sealed.
    async fn post_key_wrap(
        &self,
        recipient_public_key: &str,
        recipient: ArchiveKeyWrapRecipientSchema,
        session_key: &str,
        key_id: i64,
    ) -> Result<bool> {
        let Some(recipient_curve) = convert_public_key(recipient_public_key) else {
            return Ok(false);
        };
        let eph = generate_signing_key_pair();
        let sealed = box_seal(
            session_key,
            &recipient_curve,
            &convert_secret_key(&eph.secret_key)?,
        )?;
        let lease = self.current_lease();
        self.deps
            .client
            .post_key_wrap(
                &self.init.session_id,
                ArchiveKeyWrapPostRequest {
                    key_id,
                    recipient,
                    boxed: sealed.ciphertext,
                    nonce: sealed.nonce,
                    sender_public_key: eph.public_key,
                    fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                    writer_id: lease.map(|l| l.writer_id),
                },
            )
            .await?;
        Ok(true)
    }

    /// Wait for an in-flight flush without starting one.
    async fn await_in_flight_flush(&self) {
        let existing = self
            .current_flush
            .lock()
            .expect("archiver flush slot poisoned")
            .clone();
        if let Some(mut rx) = existing {
            while !*rx.borrow_and_update() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }

    /// Coalescing flush.
    ///
    /// A second caller awaits the in-flight pass and returns rather than queueing another —
    /// that is what makes `finalize`'s "the last chunk is durable" claim true, and it stops a
    /// busy transcript from building a queue of flushes that each find nothing to do.
    async fn flush(&self) {
        enum Slot {
            Wait(watch::Receiver<bool>),
            Own(watch::Sender<bool>),
        }
        // Claimed under one lock so two callers cannot both become owners. The TypeScript gets
        // this from its event loop: its check-and-assign has no await between the two halves.
        let slot = {
            let mut guard = self
                .current_flush
                .lock()
                .expect("archiver flush slot poisoned");
            match guard.as_ref() {
                Some(rx) => Slot::Wait(rx.clone()),
                None => {
                    let (tx, rx) = watch::channel(false);
                    *guard = Some(rx);
                    Slot::Own(tx)
                }
            }
        };
        let done = match slot {
            Slot::Wait(mut rx) => {
                while !*rx.borrow_and_update() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
                return;
            }
            Slot::Own(tx) => tx,
        };

        // The status check happens *after* claiming the slot, where the TypeScript does it
        // before. The difference is one concurrent caller briefly waiting on a flush that turns
        // out to be a no-op; making it match exactly would mean holding the slot lock across the
        // state lock for no behavioural gain.
        // A rotation owed to a relay key change comes first, and while it is owed nothing is sealed:
        // the current key is one the retired relay key holds (#980, design note addendum E).
        if self.status() == Some(ArchiverStatus::Active) && !self.relay_rotation_owed().await {
            // Sealing shares the key lock with rotation: a chunk must be sealed with the key
            // that is wrapped at the epoch it will be registered under. The check above is only
            // a fast path — it goes stale while queued, since a rotation ahead of us can fail
            // and stop archiving. `flush_once` re-reads the status when it actually runs.
            let _guard = self.key_op.lock().await;
            self.flush_once().await;
        }

        *self
            .current_flush
            .lock()
            .expect("archiver flush slot poisoned") = None;
        let _ = done.send(true);
    }

    async fn flush_once(&self) {
        if let Err(err) = self.flush_inner().await {
            self.handle_flush_error(&err).await;
        }
    }

    /// Seal, register, upload, confirm — in that order, and never a different one.
    ///
    /// Registration comes first because the relay stamps the chunk's `keyId` there: uploading
    /// before registering would produce an object whose epoch nobody had agreed on. Confirmation
    /// comes last because it is what makes the chunk count toward `chunkCount`, and a confirmed
    /// chunk with no object behind it is an archive that fails to restore.
    async fn flush_inner(&self) -> Result<()> {
        let Some(state) = self.state() else {
            return Ok(());
        };
        if state.status != ArchiverStatus::Active {
            return Ok(());
        }

        let size = self
            .deps
            .transcript
            .stat_size(&self.init.transcript_path)
            .await?;
        if size <= state.last_offset {
            return Ok(());
        }

        let from = state.last_offset;
        let delta = self
            .deps
            .transcript
            .read_bytes(&self.init.transcript_path, from, size)
            .await?;
        if delta.is_empty() {
            return Ok(());
        }

        let index = state.next_index;
        let lease = self.current_lease();

        let registered = match self
            .deps
            .client
            .register_chunk(
                &self.init.session_id,
                ChunkRegisterRequest {
                    index,
                    expected_key_id: Some(state.key_id),
                    fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                    writer_id: lease.as_ref().map(|l| l.writer_id.clone()),
                },
            )
            .await
        {
            Ok(registered) => registered,
            Err(err) => {
                if err.http_status() == Some(409) {
                    match err.error_code().as_deref() {
                        Some("identity_fenced") => {
                            self.fence_out();
                            return Ok(());
                        }
                        Some("lease_not_established") => {
                            // Our uplink has not claimed the lease yet (just started, or
                            // partitioned). Drop this delta, leave the offset alone and
                            // retry next tick — the same shape as a rotation landing
                            // mid-flush, and explicitly not a failure.
                            self.report_unestablished_lease();
                            return Ok(());
                        }
                        Some("key_epoch_changed") => {
                            // The archive rotated between sealing and registering. Leave
                            // `last_offset` alone: the next tick re-seals the same delta under the
                            // new key. Expected during rotation, so not a failure.
                            return Ok(());
                        }
                        Some("chunk_already_confirmed") => {
                            // A previous attempt's confirmation landed but its response was
                            // lost, so our counters are behind. Re-read them from the manifest;
                            // retrying this index forever would stall archiving for the rest of
                            // the session.
                            self.resync_counters().await;
                            return Ok(());
                        }
                        _ => {}
                    }
                }
                return Err(err);
            }
        };

        let encoding = registered
            .encoding
            .unwrap_or(ArchiveChunkEncodingSchema::Sealed);
        Self::refuse_raw_downgrade(&state, encoding)?;
        let registered_key_id = f64_to_i64(registered.key_id);
        let (payload_bytes, nonce, digest) = if encoding == ArchiveChunkEncodingSchema::Raw {
            (delta.clone(), String::new(), sha256_hex(&delta))
        } else {
            // If the workspace flipped `raw -> encrypted` mid-session (#169 §4.3), ensure key
            // wraps exist for this epoch before uploading sealed ciphertext.
            self.ensure_wraps_for_epoch(&state, registered_key_id)
                .await?;
            // `secretbox(b64(delta))`, not `secretbox(delta)`. The plaintext inside the box is the
            // base64 *text* of the delta, because that is what the TypeScript seals and what every
            // archive already in object storage contains. See `fork::download_and_decrypt` for the
            // matching decode.
            let sealed = secretbox_seal(&b64_encode(&delta), &self.session_key())?;
            let cipher_bytes = b64_decode(&sealed.ciphertext)?;
            let digest = sha256_hex(&cipher_bytes);
            (cipher_bytes, sealed.nonce, digest)
        };

        self.deps
            .client
            .put_object_with_headers(
                &registered.put_url,
                &payload_bytes,
                registered.put_headers.as_ref(),
            )
            .await?;
        self.deps
            .client
            .confirm_chunk(
                &self.init.session_id,
                index,
                ChunkConfirmRequest {
                    nonce,
                    size: i64::try_from(delta.len()).unwrap_or(i64::MAX),
                    // The epoch the *relay* stamped, not the one we expected. They agree — the
                    // register would have 409'd otherwise — but sending the relay's own value
                    // back is what makes the confirm check meaningful rather than circular.
                    expected_key_id: Some(registered_key_id),
                    encoding: Some(encoding),
                    sha256: Some(digest),
                    fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                    writer_id: lease.map(|l| l.writer_id),
                },
            )
            .await?;

        self.with_state(|state| {
            state.last_offset = from + delta.len() as u64;
            state.next_index = index + 1;
            state.consecutive_failures = 0;
        });
        Ok(())
    }

    /// Classify a flush failure.
    ///
    /// Lease verdicts are decisions about *who the writer is*, not flush failures, so they are
    /// classified before `consecutive_failures` moves: counting an unestablished lease would
    /// mark the archive failed after five ticks of an ordinary slow start.
    async fn handle_flush_error(&self, err: &ArchiveError) {
        if self.status() != Some(ArchiverStatus::Active) {
            return;
        }
        if err.http_status() == Some(409) {
            match err.error_code().as_deref() {
                Some("identity_fenced") => {
                    self.fence_out();
                    return;
                }
                Some("lease_not_established") => {
                    self.report_unestablished_lease();
                    return;
                }
                _ => {}
            }
        }
        let failures = {
            let mut guard = self.state.lock().expect("archiver state poisoned");
            let Some(state) = guard.as_mut() else {
                return;
            };
            state.consecutive_failures += 1;
            state.consecutive_failures
        };
        if err.http_status() == Some(403) {
            self.set_status(ArchiverStatus::Disabled);
            return;
        }
        if failures >= MAX_CONSECUTIVE_FAILURES {
            self.set_status(ArchiverStatus::Failed);
            let lease = self.current_lease();
            // Best-effort: the live session continues regardless of whether the relay hears
            // about this.
            let _ = self
                .deps
                .client
                .patch_status(
                    &self.init.session_id,
                    ArchiveStatusPatch {
                        status: ArchiveStatusSchema::Failed,
                        fence_epoch: lease.as_ref().map(|l| l.fence_epoch),
                        writer_id: lease.map(|l| l.writer_id),
                    },
                )
                .await;
        }
    }

    /// F1: the relay refused this write because another writer holds the machine identity's
    /// lease — a state dir running on two hosts.
    ///
    /// Terminal by design. Retrying is what turns a duplicate identity into a livelock, and
    /// every remaining route is fenced too — including the status patch that would otherwise
    /// report *the survivor's* archive as failed.
    fn fence_out(&self) {
        self.stop();
        self.set_status(ArchiverStatus::Fenced);
    }

    /// An unestablished lease is retried indefinitely, so without this the archive would sit
    /// "active" and make no progress with nothing said. Logged once per archiver: the usual
    /// cause is a startup window that resolves in seconds, the pathological one is an uplink
    /// that never connects.
    fn report_unestablished_lease(&self) {
        if self
            .reported_unestablished_lease
            .swap(true, Ordering::SeqCst)
        {
            return;
        }
        eprintln!(
            "[cadred:archive] {}: the relay has not seen this machine's writer lease claimed; \
             retrying every flush. Archiving stays paused until the relay uplink connects.",
            self.init.session_id
        );
    }

    fn disabled_state() -> ArchiverState {
        ArchiverState {
            archive: None,
            last_offset: 0,
            next_index: 0,
            key_id: 0,
            wrapped_key_id: None,
            consecutive_failures: 0,
            status: ArchiverStatus::Disabled,
        }
    }

    fn status(&self) -> Option<ArchiverStatus> {
        self.state
            .lock()
            .expect("archiver state poisoned")
            .as_ref()
            .map(|state| state.status)
    }

    fn set_state(&self, state: Option<ArchiverState>) {
        *self.state.lock().expect("archiver state poisoned") = state;
    }

    fn set_status(&self, status: ArchiverStatus) {
        self.with_state(|state| state.status = status);
    }

    fn with_state(&self, f: impl FnOnce(&mut ArchiverState)) {
        if let Some(state) = self.state.lock().expect("archiver state poisoned").as_mut() {
            f(state);
        }
    }
}

impl Drop for SessionArchiver {
    fn drop(&mut self) {
        // The timer task holds only a `Weak`, so it would notice on its next tick — up to ten
        // seconds of a task that exists to do nothing. Aborting here closes that window.
        if let Some(handle) = self.timer.get_mut().ok().and_then(Option::take) {
            handle.abort();
        }
    }
}

/// Narrow a protocol `number` to the counter it actually is.
///
/// Saturating rather than wrapping, and rounding toward zero: a relay that sent `NaN` or a
/// fractional `chunkCount` has already broken its own schema, and the least-harm reading of a
/// nonsense counter is 0 (re-register from the start, and be refused) rather than a huge index.
fn f64_to_i64(value: f64) -> i64 {
    if value.is_nan() {
        return 0;
    }
    value.trunc() as i64
}

fn f64_to_u64(value: f64) -> u64 {
    if value.is_nan() || value < 0.0 {
        return 0;
    }
    value.trunc() as u64
}

/// Compile-time assertion that the archiver is usable from a multi-threaded runtime.
///
/// Not decoration: `Arc<SessionArchiver>` is handed to a spawned timer task, and `tokio::spawn`
/// requires `Send + 'static`. Losing that (by holding a `std` guard across an await, say) fails
/// here with a readable error instead of at every call site.
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SessionArchiver>();
};
