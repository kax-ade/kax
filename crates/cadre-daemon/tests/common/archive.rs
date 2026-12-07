//! Doubles for the archive, durability and fork tests.
//!
//! Deliberately *recording* rather than scripted: every behaviour under test here is "did the
//! daemon call this, with what, and in what order" — `cadre-archive`'s own tests own the response
//! patterns (a 409 with a particular code, a lost confirmation), and repeating that machinery here
//! would be testing that crate through this one.
//!
//! One thing is real rather than faked, and it matters: [`RecordingArchiveClient`] hands back an
//! archive whose `ownerRecoveryPublicKey` is a **genuine ed25519 key**. `post_key_wrap` skips an
//! unconvertible recipient key *silently* (by design — a malformed key from the relay must not take
//! archiving down for a session whose other recovery key is good), so a placeholder string would
//! make every "the wrap was published" assertion pass without a wrap ever being attempted.

#![allow(dead_code)] // each test binary uses a different subset

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, Mutex};

use cadre_archive::archiver::{ArchiveClientLike, ContentsQuery};
use cadre_archive::error::{ArchiveError, Result as ArchiveResult};
use cadre_daemon::archive::{ArchiveEnvironment, ForkRestoreDeps, ForkRestorer, LocateTranscript};
use cadre_daemon::durability::VendorTranscriptPath;
use cadre_daemon::{
    AdapterCapabilities, AgentAdapter, AgentError, AgentSession, ApprovalScope, Decision,
    PtyChannel, SpawnOptions, StartedAgent,
};
use cadre_daemon_support::conversation::store::{
    ArtifactRecord, BindingRecord, ConversationError, ConversationRecord, LiveSessionRecord,
    LiveSessionStore, NewConversation,
};
use cadre_daemon_support::conversation::ConversationStore;
use cadre_daemon_support::liveness::ProcessProbe;
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveCreateRequest, ArchiveInfo, ArchiveKeyWrapPostRequest,
    ArchiveRotateKeyResponse, ArchiveStatusPatch, ArchiveStatusSchema, ArchiveVendorSchema,
    BindingSpec, ChunkConfirmRequest, ChunkRegisterRequest, ChunkRegisterResponse,
    ProjectionConfirmRequest, ProjectionRegisterRequest, ProjectionRegisterResponse,
    SessionForkEvent, SessionMode, Vendor, WriterLease,
};

// ─────────────────────────────────────────────────────────────────── temp dirs

/// A temp directory that removes itself. `tempfile` is deliberately not in this workspace — see
/// `cadre-daemon-support/src/testing.rs` for the argument, which is that a shared dev-dependency is
/// a file every crate authored in parallel has to write to.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    #[must_use]
    pub fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    #[must_use]
    pub fn join(&self, rel: impl AsRef<Path>) -> PathBuf {
        self.path.join(rel)
    }

    pub fn write(&self, rel: impl AsRef<Path>, body: impl AsRef<[u8]>) -> PathBuf {
        let full = self.join(rel);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("create parent");
        }
        std::fs::write(&full, body).expect("write file");
        full
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

// ──────────────────────────────────────────────────────────── the relay double

#[derive(Default)]
struct ClientLog {
    creates: Vec<ArchiveCreateRequest>,
    key_wraps: Vec<(String, ArchiveKeyWrapPostRequest)>,
    status: Vec<(String, ArchiveStatusSchema)>,
    rotations: Vec<String>,
    /// Portable-transcript uploads: `(sessionId, revision, ciphertext, confirm body)`.
    projections: Vec<(String, i64, Vec<u8>, ProjectionConfirmRequest)>,
    /// The ciphertext PUT to a projection URL, held until its confirm arrives.
    projection_put: Option<Vec<u8>>,
}

/// The owner recovery root the fake relay names **and** the test environment pins, so archiving
/// is admitted (#881). A test that wants a relay naming some other key builds its own client.
pub static TEST_OWNER_ROOT: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| cadre_crypto::generate_signing_key_pair().public_key);

pub struct RecordingArchiveClient {
    log: Mutex<ClientLog>,
    owner_public_key: String,
    /// What `rotate_key_epoch` answers. The relay's decision, not the daemon's.
    next_key_id: Mutex<i64>,
}

impl Default for RecordingArchiveClient {
    fn default() -> Self {
        Self::new()
    }
}

impl RecordingArchiveClient {
    #[must_use]
    pub fn new() -> Self {
        Self {
            log: Mutex::new(ClientLog::default()),
            owner_public_key: TEST_OWNER_ROOT.clone(),
            next_key_id: Mutex::new(1),
        }
    }

    #[must_use]
    pub fn shared() -> Arc<Self> {
        Arc::new(Self::new())
    }

    #[must_use]
    pub fn creates(&self) -> Vec<ArchiveCreateRequest> {
        self.log.lock().unwrap().creates.clone()
    }

    #[must_use]
    pub fn key_wraps(&self) -> Vec<(String, ArchiveKeyWrapPostRequest)> {
        self.log.lock().unwrap().key_wraps.clone()
    }

    #[must_use]
    pub fn status_patches(&self) -> Vec<(String, ArchiveStatusSchema)> {
        self.log.lock().unwrap().status.clone()
    }

    #[must_use]
    pub fn rotations(&self) -> Vec<String> {
        self.log.lock().unwrap().rotations.clone()
    }

    /// Every portable transcript confirmed, in order.
    #[must_use]
    pub fn projections(&self) -> Vec<(String, i64, Vec<u8>, ProjectionConfirmRequest)> {
        self.log.lock().unwrap().projections.clone()
    }

    fn info(&self, session_id: &str, vendor: ArchiveVendorSchema) -> ArchiveInfo {
        ArchiveInfo {
            chunk_count: 0.0,
            created_at: 0.0,
            current_key_id: 0.0,
            id: "A1".to_string(),
            machine_id: None,
            org_recovery_public_key: None,
            owner_recovery_public_key: Some(self.owner_public_key.clone()),
            owner_user_id: "u-owner".to_string(),
            parent_session_id: None,
            session_id: session_id.to_string(),
            status: ArchiveStatusSchema::Active,
            archive_mode: None,
            total_bytes: 0.0,
            updated_at: 0.0,
            vendor,
            workspace_id: "w-1".to_string(),
            projection_revision: None,
        }
    }
}

#[async_trait::async_trait]
impl ArchiveClientLike for RecordingArchiveClient {
    async fn create_archive(&self, body: ArchiveCreateRequest) -> ArchiveResult<ArchiveInfo> {
        let info = self.info(&body.session_id, body.vendor);
        self.log.lock().unwrap().creates.push(body);
        Ok(info)
    }

    async fn find_archive(&self, _session_id: &str) -> ArchiveResult<Option<ArchiveInfo>> {
        Ok(None)
    }

    async fn get_archive_contents(
        &self,
        _session_id: &str,
        _options: ContentsQuery,
    ) -> ArchiveResult<ArchiveContentsResponse> {
        Err(ArchiveError::message(
            "get_archive_contents is not scripted",
        ))
    }

    async fn patch_status(
        &self,
        session_id: &str,
        body: ArchiveStatusPatch,
    ) -> ArchiveResult<ArchiveInfo> {
        let mut info = self.info(session_id, ArchiveVendorSchema::Claude);
        info.status = body.status;
        self.log
            .lock()
            .unwrap()
            .status
            .push((session_id.to_string(), body.status));
        Ok(info)
    }

    async fn register_chunk(
        &self,
        _session_id: &str,
        _body: ChunkRegisterRequest,
    ) -> ArchiveResult<ChunkRegisterResponse> {
        // Every transcript in these tests is empty, so a registration means the flush path ran when
        // it had nothing to send — a real defect, and one a permissive stub would hide.
        panic!("register_chunk was called with no scripted response");
    }

    async fn confirm_chunk(
        &self,
        _session_id: &str,
        _index: i64,
        _body: ChunkConfirmRequest,
    ) -> ArchiveResult<()> {
        panic!("confirm_chunk was called with no scripted response");
    }

    async fn post_key_wrap(
        &self,
        session_id: &str,
        body: ArchiveKeyWrapPostRequest,
    ) -> ArchiveResult<()> {
        self.log
            .lock()
            .unwrap()
            .key_wraps
            .push((session_id.to_string(), body));
        Ok(())
    }

    async fn rotate_key_epoch(
        &self,
        session_id: &str,
        _operation_id: Option<&str>,
        _lease: Option<&WriterLease>,
    ) -> ArchiveResult<ArchiveRotateKeyResponse> {
        self.log
            .lock()
            .unwrap()
            .rotations
            .push(session_id.to_string());
        #[allow(clippy::cast_precision_loss)]
        let new_key_id = *self.next_key_id.lock().unwrap() as f64;
        Ok(ArchiveRotateKeyResponse { new_key_id })
    }

    async fn put_object(&self, put_url: &str, ciphertext: &[u8]) -> ArchiveResult<()> {
        // The one object an empty transcript legitimately uploads is its portable projection.
        assert!(
            put_url.starts_with("https://objects.test/projection/"),
            "put_object was called with no scripted response: {put_url}"
        );
        self.log.lock().unwrap().projection_put = Some(ciphertext.to_vec());
        Ok(())
    }

    async fn register_projection(
        &self,
        _session_id: &str,
        body: ProjectionRegisterRequest,
    ) -> ArchiveResult<ProjectionRegisterResponse> {
        #[allow(clippy::cast_precision_loss)]
        let revision = body.revision as f64;
        Ok(ProjectionRegisterResponse {
            revision,
            object_key: format!("projection/{}", body.revision),
            #[allow(clippy::cast_precision_loss)]
            key_id: body.expected_key_id.unwrap_or(0) as f64,
            encoding: None,
            put_url: format!("https://objects.test/projection/{}", body.revision),
            put_headers: None,
            ttl_seconds: 300.0,
        })
    }

    async fn confirm_projection(
        &self,
        session_id: &str,
        revision: i64,
        body: ProjectionConfirmRequest,
    ) -> ArchiveResult<()> {
        let mut log = self.log.lock().unwrap();
        let ciphertext = log
            .projection_put
            .take()
            .expect("a projection is confirmed after its PUT");
        log.projections
            .push((session_id.to_string(), revision, ciphertext, body));
        Ok(())
    }
}

/// The `{ client, ownerUserIdFor, workspaceIdFor }` of `SessionManagerArchiveDeps`.
pub struct TestArchiveEnv {
    client: Arc<dyn ArchiveClientLike>,
    owner: Option<String>,
    workspace: Option<String>,
    /// Every machine id this environment was asked to resolve a tenancy for.
    ///
    /// Recorded because the *answer* is stubbed here but the **question** is the interesting part:
    /// these two resolvers are where a session's `machineId` stops being a label and starts
    /// selecting an owner, a workspace and an upload route. What gets asked about is therefore
    /// worth asserting on its own.
    asked: Mutex<Vec<String>>,
    /// The relay grantee source handed to every archiver started from here (#980); `None` is a
    /// binding whose forwarder holds no relay grantee.
    relay: Mutex<Option<cadre_archive::RelayGranteeSource>>,
}

impl TestArchiveEnv {
    /// Answer `relay_grantee_for` with `source` from now on.
    pub fn offer_relay(&self, source: cadre_archive::RelayGranteeSource) {
        *self.relay.lock().unwrap() = Some(source);
    }

    #[must_use]
    pub fn new(client: Arc<dyn ArchiveClientLike>) -> Arc<Self> {
        Arc::new(Self {
            client,
            owner: Some("u-owner".to_string()),
            workspace: Some("w-1".to_string()),
            asked: Mutex::new(Vec::new()),
            relay: Mutex::new(None),
        })
    }

    /// The machine ids passed to [`ArchiveEnvironment::owner_user_id_for`] and
    /// [`ArchiveEnvironment::workspace_id_for`], in order.
    #[must_use]
    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }

    /// An environment that cannot name the workspace these archives belong to — the branch that
    /// must still release grants at epoch 0.
    ///
    /// The *workspace* rather than the owner, deliberately: a `session.spawn` always carries an
    /// identity, so `owner_user_id_for` is only ever consulted on the fork path, and a test that
    /// blanked the owner would be asserting about a branch a spawn cannot reach.
    #[must_use]
    pub fn without_workspace(client: Arc<dyn ArchiveClientLike>) -> Arc<Self> {
        Arc::new(Self {
            client,
            owner: Some("u-owner".to_string()),
            workspace: None,
            asked: Mutex::new(Vec::new()),
            relay: Mutex::new(None),
        })
    }
}

#[async_trait::async_trait]
impl ArchiveEnvironment for TestArchiveEnv {
    fn client(&self) -> Arc<dyn ArchiveClientLike> {
        Arc::clone(&self.client)
    }

    async fn owner_user_id_for(
        &self,
        machine_id: &str,
        _binding_id: Option<&str>,
    ) -> Option<String> {
        self.asked.lock().unwrap().push(machine_id.to_string());
        self.owner.clone()
    }

    async fn workspace_id_for(
        &self,
        machine_id: &str,
        _binding_id: Option<&str>,
    ) -> Option<String> {
        self.asked.lock().unwrap().push(machine_id.to_string());
        self.workspace.clone()
    }

    async fn trusted_recovery_keys_for(
        &self,
        _machine_id: &str,
        _binding_id: Option<&str>,
    ) -> cadre_archive::TrustedRecoveryKeys {
        cadre_archive::TrustedRecoveryKeys {
            owner: Some(TEST_OWNER_ROOT.clone()),
            org: None,
        }
    }
    fn relay_grantee_for(
        &self,
        _machine_id: &str,
        _binding_id: Option<&str>,
    ) -> Option<cadre_archive::RelayGranteeSource> {
        self.relay.lock().unwrap().clone()
    }
}

// ─────────────────────────────────────────────────────────── transcript lookup

/// Answers one path for everything, and records what it was asked.
pub struct FixedLocate {
    path: Option<PathBuf>,
    asked: Mutex<Vec<(Vendor, String, Option<String>)>>,
}

impl FixedLocate {
    #[must_use]
    pub fn at(path: impl Into<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            path: Some(path.into()),
            asked: Mutex::new(Vec::new()),
        })
    }

    /// The vendor swept it: nothing to find.
    #[must_use]
    pub fn missing() -> Arc<Self> {
        Arc::new(Self {
            path: None,
            asked: Mutex::new(Vec::new()),
        })
    }

    #[must_use]
    pub fn asked(&self) -> Vec<(Vendor, String, Option<String>)> {
        self.asked.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl LocateTranscript for FixedLocate {
    async fn locate(
        &self,
        vendor: Vendor,
        session_id: &str,
        vendor_session_id: Option<&str>,
    ) -> Option<PathBuf> {
        self.asked.lock().unwrap().push((
            vendor,
            session_id.to_string(),
            vendor_session_id.map(str::to_string),
        ));
        self.path.clone()
    }
}

/// Where the vendor *would* keep a transcript. One fixed path, so layer 3 has a destination.
pub struct FixedVendorPath(pub PathBuf);

impl VendorTranscriptPath for FixedVendorPath {
    fn path_for(&self, _vendor: Vendor, _native_session_id: &str, _cwd: &str) -> Option<PathBuf> {
        Some(self.0.clone())
    }
}

// ────────────────────────────────────────────────────────── the conversation store

/// A store that keeps everything in memory, including `live_session`.
#[derive(Default)]
pub struct MemoryStore {
    pub conversations: Mutex<Vec<NewConversation>>,
    pub artifacts: Mutex<Vec<ArtifactRecord>>,
    pub bindings: Mutex<Vec<(String, BindingSpec, Option<String>)>>,
    pub live: Mutex<HashMap<String, LiveSessionRecord>>,
    pub cleared: Mutex<Vec<String>>,
    /// Native id → conversation id, as `conversation_for_native_id` answers it.
    pub native_index: Mutex<HashMap<String, String>>,
    /// Failures to hand back from `live_sessions` before it starts succeeding.
    pub live_read_failures: Mutex<u32>,
    pub live_reads: Mutex<u32>,
    /// When set, the store claims no `live_session` capability at all.
    pub no_live_table: bool,
}

impl MemoryStore {
    #[must_use]
    pub fn shared() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// A store that answers every conversation call and has no `live_session` table — the "bare
    /// store" case.
    #[must_use]
    pub fn bare() -> Arc<Self> {
        Arc::new(Self {
            no_live_table: true,
            ..Self::default()
        })
    }

    pub fn seed_live(&self, rows: &[LiveSessionRecord]) {
        let mut live = self.live.lock().unwrap();
        for row in rows {
            live.insert(row.native_session_id.clone(), row.clone());
        }
    }

    #[must_use]
    pub fn live_keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self.live.lock().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    }

    #[must_use]
    pub fn artifact_summary(&self) -> Vec<(String, bool)> {
        self.artifacts
            .lock()
            .unwrap()
            .iter()
            .map(|a| (a.native_session_id.clone(), a.owned))
            .collect()
    }
}

#[async_trait::async_trait]
impl ConversationStore for MemoryStore {
    async fn create_conversation(&self, record: NewConversation) -> Result<(), ConversationError> {
        self.conversations.lock().unwrap().push(record);
        Ok(())
    }

    async fn get_conversation(
        &self,
        _id: &str,
    ) -> Result<Option<ConversationRecord>, ConversationError> {
        Ok(None)
    }

    async fn record_artifact(&self, artifact: ArtifactRecord) -> Result<(), ConversationError> {
        self.native_index.lock().unwrap().insert(
            artifact.native_session_id.clone(),
            artifact.conversation_id.clone(),
        );
        self.artifacts.lock().unwrap().push(artifact);
        Ok(())
    }

    async fn artifacts_for(
        &self,
        _conversation_id: &str,
    ) -> Result<Vec<ArtifactRecord>, ConversationError> {
        Ok(Vec::new())
    }

    async fn conversation_for_native_id(
        &self,
        native_session_id: &str,
    ) -> Result<Option<String>, ConversationError> {
        Ok(self
            .native_index
            .lock()
            .unwrap()
            .get(native_session_id)
            .cloned())
    }

    async fn open_binding(
        &self,
        conversation_id: &str,
        binding: BindingSpec,
        at: &str,
    ) -> Result<(), ConversationError> {
        let mut rows = self.bindings.lock().unwrap();
        for (id, _, ended) in rows.iter_mut() {
            if id == conversation_id && ended.is_none() {
                *ended = Some(at.to_string());
            }
        }
        rows.push((conversation_id.to_string(), binding, None));
        Ok(())
    }

    async fn close_binding(
        &self,
        conversation_id: &str,
        at: &str,
    ) -> Result<(), ConversationError> {
        for (id, _, ended) in self.bindings.lock().unwrap().iter_mut() {
            if id == conversation_id && ended.is_none() {
                *ended = Some(at.to_string());
            }
        }
        Ok(())
    }

    async fn live_binding(
        &self,
        conversation_id: &str,
    ) -> Result<Option<BindingSpec>, ConversationError> {
        Ok(self
            .bindings
            .lock()
            .unwrap()
            .iter()
            .find(|(id, _, ended)| id == conversation_id && ended.is_none())
            .map(|(_, spec, _)| spec.clone()))
    }

    async fn binding_history(
        &self,
        _conversation_id: &str,
    ) -> Result<Vec<BindingRecord>, ConversationError> {
        Ok(Vec::new())
    }

    async fn close(&self) -> Result<(), ConversationError> {
        Ok(())
    }

    fn as_live_sessions(&self) -> Option<&dyn LiveSessionStore> {
        if self.no_live_table {
            None
        } else {
            Some(self)
        }
    }
}

#[async_trait::async_trait]
impl LiveSessionStore for MemoryStore {
    async fn record_live_session(
        &self,
        record: LiveSessionRecord,
    ) -> Result<(), ConversationError> {
        self.live
            .lock()
            .unwrap()
            .insert(record.native_session_id.clone(), record);
        Ok(())
    }

    async fn clear_live_session(&self, native_session_id: &str) -> Result<(), ConversationError> {
        self.cleared
            .lock()
            .unwrap()
            .push(native_session_id.to_string());
        self.live.lock().unwrap().remove(native_session_id);
        Ok(())
    }

    async fn live_sessions(&self) -> Result<Vec<LiveSessionRecord>, ConversationError> {
        *self.live_reads.lock().unwrap() += 1;
        let mut left = self.live_read_failures.lock().unwrap();
        if *left > 0 {
            *left -= 1;
            drop(left);
            // The realistic failure is `SQLITE_BUSY` from another process touching `cadre.db`.
            return Err(ConversationError::Unrecognised {
                field: "live_session",
                value: "database is locked".to_string(),
            });
        }
        Ok(self.live.lock().unwrap().values().cloned().collect())
    }
}

// ────────────────────────────────────────────────────────────── process probe

/// A pid oracle a test drives by hand.
pub struct FakeProbe {
    alive: Mutex<Box<dyn Fn(i64) -> bool + Send + Sync>>,
    booted_at_ms: i64,
}

impl FakeProbe {
    /// `booted_at` is epoch ms; a row stamped before it reads dead however the pid answers.
    #[must_use]
    pub fn new(
        alive: impl Fn(i64) -> bool + Send + Sync + 'static,
        booted_at_ms: i64,
    ) -> Arc<Self> {
        Arc::new(Self {
            alive: Mutex::new(Box::new(alive)),
            booted_at_ms,
        })
    }

    pub fn set_alive(&self, alive: impl Fn(i64) -> bool + Send + Sync + 'static) {
        *self.alive.lock().unwrap() = Box::new(alive);
    }
}

#[async_trait::async_trait]
impl ProcessProbe for FakeProbe {
    fn is_alive(&self, pid: i64) -> bool {
        (self.alive.lock().unwrap())(pid)
    }

    fn booted_at_ms(&self) -> i64 {
        self.booted_at_ms
    }

    async fn start_token_of(&self, _pid: i64) -> Option<String> {
        None
    }

    fn request_stop(&self, _pid: i64) -> bool {
        false
    }
}

// ──────────────────────────────────────────────────────────── a PTY-backed agent

type PtyListener = Arc<dyn Fn(&[u8]) + Send + Sync>;
type PtyListeners = Mutex<Vec<(u64, PtyListener)>>;

/// A terminal a test drives by hand.
///
/// It was `cols`/`rows`/`pid` while the byte stream was not ported. It is now a **real** channel: a
/// fake that answered `on_data` with an inert subscription and swallowed `write` would let every
/// assertion about `pty.attach` and `pty.input` pass without a byte moving, which is exactly the
/// false-green this repository keeps finding.
pub struct FakePty {
    pub pid: i64,
    cols: AtomicI64,
    rows: AtomicI64,
    resizable: bool,
    listeners: Arc<PtyListeners>,
    next_listener: AtomicI64,
    written: Mutex<Vec<u8>>,
    pauses: AtomicI64,
    resumes: AtomicI64,
}

impl std::fmt::Debug for FakePty {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakePty")
            .field("pid", &self.pid)
            .finish_non_exhaustive()
    }
}

impl FakePty {
    #[must_use]
    pub fn new(pid: i64, cols: i64, rows: i64) -> Arc<Self> {
        Arc::new(Self {
            pid,
            cols: AtomicI64::new(cols),
            rows: AtomicI64::new(rows),
            resizable: true,
            listeners: Arc::new(Mutex::new(Vec::new())),
            next_listener: AtomicI64::new(0),
            written: Mutex::new(Vec::new()),
            pauses: AtomicI64::new(0),
            resumes: AtomicI64::new(0),
        })
    }

    /// What the terminal wrote to its viewers.
    pub fn emit(&self, text: &str) {
        let listeners: Vec<PtyListener> = self
            .listeners
            .lock()
            .unwrap()
            .iter()
            .map(|(_, l)| Arc::clone(l))
            .collect();
        for listener in listeners {
            listener(text.as_bytes());
        }
    }

    /// Everything written *to* the terminal, as text.
    #[must_use]
    pub fn written(&self) -> String {
        String::from_utf8_lossy(&self.written.lock().unwrap()).into_owned()
    }

    #[must_use]
    pub fn pauses(&self) -> i64 {
        self.pauses.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// How many viewers the bridge has registered on this channel. `0` after a dispose.
    #[must_use]
    pub fn listener_count(&self) -> usize {
        self.listeners.lock().unwrap().len()
    }
}

impl PtyChannel for FakePty {
    fn cols(&self) -> Option<i64> {
        Some(self.cols.load(std::sync::atomic::Ordering::SeqCst))
    }

    fn rows(&self) -> Option<i64> {
        Some(self.rows.load(std::sync::atomic::Ordering::SeqCst))
    }

    fn pid(&self) -> i64 {
        self.pid
    }

    fn on_data(&self, listener: cadre_daemon::PtyDataListener) -> cadre_daemon::PtySubscription {
        let id = u64::try_from(
            self.next_listener
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst),
        )
        .unwrap_or(0);
        self.listeners
            .lock()
            .unwrap()
            .push((id, Arc::from(listener)));
        let listeners = Arc::clone(&self.listeners);
        cadre_daemon::PtySubscription::new(move || {
            listeners.lock().unwrap().retain(|(other, _)| *other != id);
        })
    }

    fn write(&self, data: &[u8]) {
        self.written.lock().unwrap().extend_from_slice(data);
    }

    fn can_pause(&self) -> bool {
        true
    }

    fn pause(&self) -> bool {
        self.pauses
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        true
    }

    fn resume(&self) -> bool {
        self.resumes
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        true
    }

    fn resize(&self, cols: i64, rows: i64) -> bool {
        if !self.resizable {
            return false;
        }
        self.cols.store(cols, std::sync::atomic::Ordering::SeqCst);
        self.rows.store(rows, std::sync::atomic::Ordering::SeqCst);
        true
    }
}

struct PtySession {
    queue: cadre_daemon::testing::EventQueue,
    pty: Option<Arc<dyn PtyChannel>>,
    /// Every text this session was asked to send, in order.
    ///
    /// The **carry** a `pty` send prepends (a held exchange, or a queue inherited across a rebind) is
    /// built in the daemon and handed to `send`, not written to the terminal, so it is invisible to
    /// [`FakePty::written`] — which is what raw typing goes through. Recorded here so a test can tell
    /// what the daemon *asked the CLI to submit* from what a client typed at the bridge.
    sent: Arc<Mutex<Vec<String>>>,
    /// What `send` refuses with, when it refuses. A `pty` adapter's type-ahead cap is the real
    /// one, and it is the case that matters: a refusal the agent recovers from, on a session
    /// whose turn is genuinely running.
    send_error: Option<String>,
    /// Shared with the adapter so a test can make it appear *after* `start`, which is what Codex
    /// does: the rollout file is named after a thread id the vendor mints once the thread runs.
    vendor_session_id: Arc<Mutex<Option<String>>>,
    /// Runs inside `stop()`, before it returns.
    ///
    /// A real CLI does two things on its way out that the daemon has to order around: it flushes
    /// its last transcript line, and it stays alive until it has. Both are only observable from
    /// *inside* the stop, which is what this hook is for.
    on_stop: Option<Arc<dyn Fn() + Send + Sync>>,
}

#[async_trait::async_trait]
impl AgentSession for PtySession {
    async fn wait_for_exit(&self) -> Result<(), AgentError> {
        self.queue.wait_for_exit().await
    }

    async fn send(&self, text: &str) -> Result<(), AgentError> {
        self.sent.lock().unwrap().push(text.to_string());
        match &self.send_error {
            Some(message) => Err(AgentError::new(message.clone())),
            None => Ok(()),
        }
    }

    async fn respond_permission(
        &self,
        _request_id: &str,
        _decision: Decision,
        _scope: ApprovalScope,
        _by: Option<cadre_daemon::adapter::ApprovalDecider>,
    ) -> Result<(), AgentError> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), AgentError> {
        if let Some(hook) = &self.on_stop {
            hook();
        }
        self.queue.close();
        Ok(())
    }

    fn vendor_session_id(&self) -> Option<String> {
        self.vendor_session_id.lock().unwrap().clone()
    }

    fn pty(&self) -> Option<Arc<dyn PtyChannel>> {
        self.pty.clone()
    }
}

/// An adapter whose sessions run under a terminal, so `live_session` has something to record.
pub struct PtyAdapter {
    id: &'static str,
    pid: i64,
    /// Sizes the "PTY" allocated, which are deliberately *not* the ones asked for.
    cols: i64,
    rows: i64,
    vendor_session_id: Arc<Mutex<Option<String>>>,
    with_pty: bool,
    mode: SessionMode,
    on_stop: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    starts: Mutex<Vec<SpawnOptions>>,
    /// Every terminal this adapter has handed out, newest last — so a test can drive the one the
    /// *current* binding is running on, and prove that a rebind's predecessor reaches nobody.
    ptys: Mutex<Vec<Arc<FakePty>>>,
    /// Every started session's event queue, so a test can end a CLI **without** calling `stop` —
    /// which is the only way to exercise "the CLI exited on its own".
    queues: Mutex<Vec<cadre_daemon::testing::EventQueue>>,
    /// Set by [`PtyAdapter::refusing_sends`].
    send_error: Mutex<Option<String>>,
    /// Shared with every session this adapter starts; see [`PtySession::sent`].
    sends: Arc<Mutex<Vec<String>>>,
}

impl PtyAdapter {
    #[must_use]
    pub fn new(id: &'static str, pid: i64) -> Arc<Self> {
        Arc::new(Self {
            id,
            pid,
            cols: 100,
            rows: 30,
            vendor_session_id: Arc::new(Mutex::new(None)),
            with_pty: true,
            mode: SessionMode::Pty,
            on_stop: Mutex::new(None),
            starts: Mutex::new(Vec::new()),
            ptys: Mutex::new(Vec::new()),
            queues: Mutex::new(Vec::new()),
            send_error: Mutex::new(None),
            sends: Arc::new(Mutex::new(Vec::new())),
        })
    }

    /// Make the vendor session id appear (or change) — the Codex late-thread-id case.
    pub fn set_vendor_session_id(&self, id: Option<&str>) {
        *self.vendor_session_id.lock().unwrap() = id.map(str::to_string);
    }

    /// The same double in `sdk` mode with no terminal — the `pty → sdk` rebind's destination.
    #[must_use]
    pub fn without_pty(id: &'static str) -> Arc<Self> {
        Arc::new(Self {
            id,
            pid: 0,
            cols: 0,
            rows: 0,
            vendor_session_id: Arc::new(Mutex::new(None)),
            with_pty: false,
            mode: SessionMode::Sdk,
            on_stop: Mutex::new(None),
            starts: Mutex::new(Vec::new()),
            ptys: Mutex::new(Vec::new()),
            queues: Mutex::new(Vec::new()),
            send_error: Mutex::new(None),
            sends: Arc::new(Mutex::new(Vec::new())),
        })
    }

    #[must_use]
    pub fn allocating(id: &'static str, pid: i64, cols: i64, rows: i64) -> Arc<Self> {
        Arc::new(Self {
            id,
            pid,
            cols,
            rows,
            vendor_session_id: Arc::new(Mutex::new(None)),
            with_pty: true,
            mode: SessionMode::Pty,
            on_stop: Mutex::new(None),
            starts: Mutex::new(Vec::new()),
            ptys: Mutex::new(Vec::new()),
            queues: Mutex::new(Vec::new()),
            send_error: Mutex::new(None),
            sends: Arc::new(Mutex::new(Vec::new())),
        })
    }

    /// Make every `send` this adapter's sessions receive fail with `message`.
    ///
    /// Set before `start`, because the session copies it. The refusal a `pty` adapter really
    /// raises is its type-ahead cap, which is recoverable and arrives while the agent is working.
    pub fn refusing_sends(self: &Arc<Self>, message: &str) {
        *self.send_error.lock().unwrap() = Some(message.to_string());
    }

    /// What a session of this adapter does inside `stop()`, before it returns.
    pub fn on_stop(&self, hook: impl Fn() + Send + Sync + 'static) {
        *self.on_stop.lock().unwrap() = Some(Arc::new(hook));
    }

    #[must_use]
    pub fn starts(&self) -> Vec<SpawnOptions> {
        self.starts.lock().unwrap().clone()
    }

    /// The terminal of the binding started most recently.
    ///
    /// # Panics
    ///
    /// If nothing has been started yet — a test that drives a terminal before there is one is
    /// asserting against a session that does not exist.
    /// Every text a session of this adapter was asked to `send`, across all its bindings.
    ///
    /// Distinct from [`FakePty::written`], which is what reached the *terminal*: a `pty` send's
    /// carry is composed in the daemon and handed to `send`, and this double's `send` does not write
    /// it to the pty. Use this to assert what the CLI was asked to submit.
    #[must_use]
    pub fn sent(&self) -> Vec<String> {
        self.sends.lock().unwrap().clone()
    }

    /// The terminal the current binding is running on.
    #[must_use]
    pub fn pty(&self) -> Arc<FakePty> {
        Arc::clone(
            self.ptys
                .lock()
                .unwrap()
                .last()
                .expect("a started pty binding"),
        )
    }

    /// Every terminal handed out, oldest first.
    #[must_use]
    pub fn ptys(&self) -> Vec<Arc<FakePty>> {
        self.ptys.lock().unwrap().clone()
    }

    /// Report `event` from the most recently started session, as its transcript tail would.
    ///
    /// # Panics
    ///
    /// If nothing has been started yet.
    pub fn push(&self, event: cadre_daemon::NormalizedEvent) {
        self.queues
            .lock()
            .unwrap()
            .last()
            .expect("a started session")
            .push(event);
    }

    /// End the most recently started session's event stream, as a CLI exiting on its own does.
    ///
    /// # Panics
    ///
    /// If nothing has been started yet.
    pub fn end(&self) {
        self.queues
            .lock()
            .unwrap()
            .last()
            .expect("a started session")
            .close();
    }
}

#[async_trait::async_trait]
impl AgentAdapter for PtyAdapter {
    fn id(&self) -> &str {
        self.id
    }

    fn vendor(&self) -> Vendor {
        Vendor::Claude
    }

    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            interactive_approvals: true,
            mode: Some(self.mode),
        }
    }

    async fn start(&self, opts: SpawnOptions) -> Result<StartedAgent, AgentError> {
        self.starts.lock().unwrap().push(opts);
        let queue = cadre_daemon::testing::EventQueue::new();
        self.queues.lock().unwrap().push(queue.clone());
        let session = PtySession {
            queue: queue.clone(),
            pty: {
                let pty = self
                    .with_pty
                    .then(|| FakePty::new(self.pid, self.cols, self.rows));
                if let Some(pty) = &pty {
                    self.ptys.lock().unwrap().push(Arc::clone(pty));
                }
                pty.map(|p| p as Arc<dyn PtyChannel>)
            },
            vendor_session_id: Arc::clone(&self.vendor_session_id),
            on_stop: self.on_stop.lock().unwrap().clone(),
            send_error: self.send_error.lock().unwrap().clone(),
            sent: Arc::clone(&self.sends),
        };
        Ok(StartedAgent {
            session: Arc::new(session),
            events: queue.take_stream(),
        })
    }
}

// ──────────────────────────────────────────────────────────────── fork restore

/// Records the fork it was asked to restore and writes a transcript where it says it did.
pub struct RecordingForkRestorer {
    path: PathBuf,
    seen: Mutex<Vec<(SessionForkEvent, String, String)>>,
}

impl RecordingForkRestorer {
    #[must_use]
    pub fn writing(path: impl Into<PathBuf>) -> Arc<Self> {
        Arc::new(Self {
            path: path.into(),
            seen: Mutex::new(Vec::new()),
        })
    }

    /// `(event, machineId, machineSecretKey)` for every restore requested.
    #[must_use]
    pub fn seen(&self) -> Vec<(SessionForkEvent, String, String)> {
        self.seen.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl ForkRestorer for RecordingForkRestorer {
    async fn restore(
        &self,
        event: &SessionForkEvent,
        deps: &ForkRestoreDeps,
    ) -> Result<PathBuf, String> {
        // A real restore is a network round trip and reaches a suspension point before it has done
        // anything. Without this the double completes on its first poll, and a `join!` of two forks
        // is not concurrent at all — the second would find the first's session already *registered*
        // and pass for the wrong reason. Measured: the reservation test was green with the
        // reservation removed until this yield was added.
        tokio::task::yield_now().await;
        self.seen.lock().unwrap().push((
            event.clone(),
            deps.machine_id.clone(),
            deps.machine_secret_key.clone(),
        ));
        std::fs::write(&self.path, b"{\"type\":\"restored\"}\n").map_err(|e| e.to_string())?;
        Ok(self.path.clone())
    }
}

/// A restorer that refuses, so the failure branch is not merely asserted to exist.
pub struct FailingForkRestorer(pub &'static str);

#[async_trait::async_trait]
impl ForkRestorer for FailingForkRestorer {
    async fn restore(
        &self,
        _event: &SessionForkEvent,
        _deps: &ForkRestoreDeps,
    ) -> Result<PathBuf, String> {
        Err(self.0.to_string())
    }
}

/// A `KeyRotationSink` that just records.
#[derive(Default)]
pub struct RecordingRotations(Mutex<Vec<(String, String)>>);

impl RecordingRotations {
    #[must_use]
    pub fn shared() -> Arc<Self> {
        Arc::new(Self::default())
    }

    #[must_use]
    pub fn seen(&self) -> Vec<(String, String)> {
        self.0.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl cadre_archive::KeyRotationSink for RecordingRotations {
    async fn session_key_rotated(&self, session_id: &str, new_key: &str) {
        self.0
            .lock()
            .unwrap()
            .push((session_id.to_string(), new_key.to_string()));
    }
}
