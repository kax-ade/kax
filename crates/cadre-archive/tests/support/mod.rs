//! Shared doubles for the integration tests.
//!
//! `archiver.test.ts` is built on `vi.fn()` mocks whose responses are scripted per call
//! (`mockResolvedValueOnce` … `mockResolvedValue`) and on hand-rolled deferreds that let a test
//! hold a request open while it does something else. Both are reproduced here rather than
//! approximated, because the behaviours under test *are* interleavings: "a flush queued behind a
//! rotation that then fails" is not expressible with a mock that answers immediately.
//!
//! Design notes:
//!
//! - [`Script`] is `mockResolvedValueOnce`/`mockResolvedValue`: a queue of one-shot outcomes
//!   followed by a repeating default. Exhausting both is a panic, not a default value — a test
//!   that makes an unscripted call has changed behaviour and should say so loudly.
//! - Failures are described by [`Fail`], not by `ArchiveError`, because `ArchiveError` is not
//!   `Clone` (it carries a `CryptoError`) and a repeating default has to be cloneable.
//! - [`Gate`] is the `deferred()` helper: a call parks in it until the test releases it, and the
//!   test can wait for the call to have *arrived*. Built from semaphores so neither side can
//!   miss the other's signal, which a bare `Notify` can.
//! - Every call is appended to one [`MockClient::calls`] log, so ordering assertions
//!   (`registerOrder < putOrder < confirmOrder`) fall out of the log's index rather than needing
//!   per-mock invocation counters.

#![allow(dead_code)] // each test binary uses a different subset

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_archive::archiver::{
    ArchiveClientLike, ContentsQuery, KeyRotationSink, TranscriptSource,
};
use cadre_archive::error::{ArchiveError, Result};
use cadre_archive::http::{HttpRequest, HttpResponse, HttpTransport};
use cadre_protocol::generated::{
    ArchiveContentsResponse, ArchiveCreateRequest, ArchiveInfo, ArchiveKeyWrapPostRequest,
    ArchiveRotateKeyResponse, ArchiveStatusPatch, ArchiveStatusSchema, ArchiveVendorSchema,
    ChunkConfirmRequest, ChunkRegisterRequest, ChunkRegisterResponse, ProjectionConfirmRequest,
    ProjectionRegisterRequest, ProjectionRegisterResponse, WriterLease,
};

// ── scripted outcomes ────────────────────────────────────────────────────────────────────

/// A scripted failure. Mirrors the shapes `archiver.test.ts` throws.
#[derive(Clone, Debug)]
pub enum Fail {
    /// `new ArchiveHttpError(status, body)`.
    Http(u16, String),
    /// `new Error(message)` — a transport blip, not a relay verdict.
    Message(String),
}

impl Fail {
    /// A 409 carrying a relay `code`, as the routes emit.
    pub fn conflict(code: &str) -> Self {
        Self::Http(
            409,
            serde_json::json!({ "error": code, "code": code }).to_string(),
        )
    }

    fn into_error(self) -> ArchiveError {
        match self {
            Self::Http(status, body) => ArchiveError::Http { status, body },
            Self::Message(text) => ArchiveError::Transport(text),
        }
    }
}

#[derive(Clone, Debug)]
pub enum Outcome<T> {
    Ok(T),
    Err(Fail),
}

impl<T> Outcome<T> {
    fn into_result(self) -> Result<T> {
        match self {
            Self::Ok(value) => Ok(value),
            Self::Err(fail) => Err(fail.into_error()),
        }
    }
}

/// A `vi.fn()`'s response programme.
#[derive(Debug)]
pub struct Script<T> {
    once: VecDeque<Outcome<T>>,
    default: Option<Outcome<T>>,
    label: &'static str,
}

impl<T: Clone> Script<T> {
    pub fn new(label: &'static str) -> Self {
        Self {
            once: VecDeque::new(),
            default: None,
            label,
        }
    }

    /// `mockResolvedValueOnce` / `mockRejectedValueOnce`.
    pub fn once_ok(&mut self, value: T) -> &mut Self {
        self.once.push_back(Outcome::Ok(value));
        self
    }

    pub fn once_err(&mut self, fail: Fail) -> &mut Self {
        self.once.push_back(Outcome::Err(fail));
        self
    }

    /// `mockResolvedValue` / `mockRejectedValue`.
    pub fn always_ok(&mut self, value: T) -> &mut Self {
        self.default = Some(Outcome::Ok(value));
        self
    }

    pub fn always_err(&mut self, fail: Fail) -> &mut Self {
        self.default = Some(Outcome::Err(fail));
        self
    }

    fn take(&mut self) -> Result<T> {
        if let Some(outcome) = self.once.pop_front() {
            return outcome.into_result();
        }
        match self.default.clone() {
            Some(outcome) => outcome.into_result(),
            None => panic!("{} was called with no scripted response", self.label),
        }
    }
}

// ── gate ─────────────────────────────────────────────────────────────────────────────────

/// The `deferred()` helper: a call parks here until the test lets it through.
///
/// Two semaphores rather than one `Notify` in each direction: a `Notify` permit is lost if the
/// waiter has not arrived yet, which makes `await putStarted.promise` racy in exactly the tests
/// that exist to exercise a race.
#[derive(Clone)]
pub struct Gate {
    entered: Arc<tokio::sync::Semaphore>,
    release: Arc<tokio::sync::Semaphore>,
    outcome: Arc<Mutex<Option<Fail>>>,
}

impl Default for Gate {
    fn default() -> Self {
        Self::new()
    }
}

impl Gate {
    pub fn new() -> Self {
        Self {
            entered: Arc::new(tokio::sync::Semaphore::new(0)),
            release: Arc::new(tokio::sync::Semaphore::new(0)),
            outcome: Arc::new(Mutex::new(None)),
        }
    }

    /// Called by the mock: announce arrival, then block until released.
    pub async fn pass(&self) -> Result<()> {
        self.entered.add_permits(1);
        self.release
            .acquire()
            .await
            .expect("gate release semaphore closed")
            .forget();
        match self.outcome.lock().expect("gate outcome poisoned").take() {
            Some(fail) => Err(fail.into_error()),
            None => Ok(()),
        }
    }

    /// Called by the test: wait until a call has arrived at the gate.
    pub async fn wait_entered(&self) {
        self.entered
            .acquire()
            .await
            .expect("gate entered semaphore closed")
            .forget();
    }

    pub fn release_ok(&self) {
        self.release.add_permits(1);
    }

    pub fn release_err(&self, fail: Fail) {
        *self.outcome.lock().expect("gate outcome poisoned") = Some(fail);
        self.release.add_permits(1);
    }
}

// ── call log ─────────────────────────────────────────────────────────────────────────────

/// Every client call, in order.
///
/// Bodies are kept as `serde_json::Value` rather than the protocol structs: the assertions that
/// matter are about the **wire shape** (`{ index, expectedKeyId }` and nothing else when there
/// is no lease), and comparing structs would silently accept a field that serialises when it
/// should be skipped.
#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    CreateArchive(serde_json::Value),
    FindArchive(String),
    GetContents(String, Option<String>, Option<String>),
    PatchStatus(String, serde_json::Value),
    RegisterChunk(String, serde_json::Value),
    ConfirmChunk(String, i64, serde_json::Value),
    PostKeyWrap(String, serde_json::Value),
    RotateKeyEpoch(String, Option<String>, Option<WriterLease>),
    PutObject(String, Vec<u8>),
    RegisterProjection(String, serde_json::Value),
    ConfirmProjection(String, i64, serde_json::Value),
}

impl Call {
    pub fn name(&self) -> &'static str {
        match self {
            Self::CreateArchive(_) => "createArchive",
            Self::FindArchive(_) => "findArchive",
            Self::GetContents(..) => "getArchiveContents",
            Self::PatchStatus(..) => "patchStatus",
            Self::RegisterChunk(..) => "registerChunk",
            Self::ConfirmChunk(..) => "confirmChunk",
            Self::PostKeyWrap(..) => "postKeyWrap",
            Self::RotateKeyEpoch(..) => "rotateKeyEpoch",
            Self::PutObject(..) => "putObject",
            Self::RegisterProjection(..) => "registerProjection",
            Self::ConfirmProjection(..) => "confirmProjection",
        }
    }
}

pub struct MockClientScripts {
    pub create_archive: Script<ArchiveInfo>,
    pub find_archive: Script<Option<ArchiveInfo>>,
    pub get_contents: Script<ArchiveContentsResponse>,
    pub patch_status: Script<ArchiveInfo>,
    pub register_chunk: Script<ChunkRegisterResponse>,
    pub confirm_chunk: Script<()>,
    pub post_key_wrap: Script<()>,
    pub rotate_key_epoch: Script<ArchiveRotateKeyResponse>,
    pub put_object: Script<()>,
    pub register_projection: Script<ProjectionRegisterResponse>,
    pub confirm_projection: Script<()>,
}

/// The `makeClientMock()` equivalent.
pub struct MockClient {
    pub calls: Mutex<Vec<Call>>,
    pub scripts: Mutex<MockClientScripts>,
    /// When set, `registerChunk` echoes the relay's stamping behaviour: the response's `keyId`
    /// is whatever the relay currently holds, and a mismatched `expectedKeyId` is a 409.
    pub gates: Mutex<MockGates>,
}

#[derive(Default)]
pub struct MockGates {
    pub put_object: Option<Gate>,
    pub post_key_wrap_nth: Option<(usize, Gate)>,
    pub rotate_key_epoch: Option<Gate>,
}

impl MockClient {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            scripts: Mutex::new(MockClientScripts {
                create_archive: Script::new("createArchive"),
                find_archive: Script::new("findArchive"),
                get_contents: Script::new("getArchiveContents"),
                patch_status: Script::new("patchStatus"),
                register_chunk: Script::new("registerChunk"),
                confirm_chunk: Script::new("confirmChunk"),
                post_key_wrap: Script::new("postKeyWrap"),
                rotate_key_epoch: Script::new("rotateKeyEpoch"),
                put_object: Script::new("putObject"),
                register_projection: Script::new("registerProjection"),
                confirm_projection: Script::new("confirmProjection"),
            }),
            gates: Mutex::new(MockGates::default()),
        })
    }

    pub fn script(&self, f: impl FnOnce(&mut MockClientScripts)) {
        f(&mut self.scripts.lock().expect("mock scripts poisoned"));
    }

    pub fn gate(&self, f: impl FnOnce(&mut MockGates)) {
        f(&mut self.gates.lock().expect("mock gates poisoned"));
    }

    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().expect("mock calls poisoned").clone()
    }

    pub fn calls_named(&self, name: &str) -> Vec<Call> {
        self.calls()
            .into_iter()
            .filter(|call| call.name() == name)
            .collect()
    }

    pub fn count(&self, name: &str) -> usize {
        self.calls_named(name).len()
    }

    /// Index of the first call with this name, for ordering assertions.
    pub fn order_of(&self, name: &str) -> Option<usize> {
        self.calls().iter().position(|call| call.name() == name)
    }

    fn record(&self, call: Call) {
        self.calls.lock().expect("mock calls poisoned").push(call);
    }

    fn take<T: Clone>(
        &self,
        pick: impl FnOnce(&mut MockClientScripts) -> &mut Script<T>,
    ) -> Result<T> {
        let mut scripts = self.scripts.lock().expect("mock scripts poisoned");
        pick(&mut scripts).take()
    }
}

#[async_trait]
impl ArchiveClientLike for MockClient {
    async fn create_archive(&self, body: ArchiveCreateRequest) -> Result<ArchiveInfo> {
        self.record(Call::CreateArchive(to_value(&body)));
        self.take(|s| &mut s.create_archive)
    }

    async fn find_archive(&self, session_id: &str) -> Result<Option<ArchiveInfo>> {
        self.record(Call::FindArchive(session_id.to_owned()));
        self.take(|s| &mut s.find_archive)
    }

    async fn get_archive_contents(
        &self,
        session_id: &str,
        options: ContentsQuery,
    ) -> Result<ArchiveContentsResponse> {
        self.record(Call::GetContents(
            session_id.to_owned(),
            options.grant_machine_id,
            options.grant_session_id,
        ));
        self.take(|s| &mut s.get_contents)
    }

    async fn patch_status(
        &self,
        session_id: &str,
        body: ArchiveStatusPatch,
    ) -> Result<ArchiveInfo> {
        self.record(Call::PatchStatus(session_id.to_owned(), to_value(&body)));
        self.take(|s| &mut s.patch_status)
    }

    async fn register_chunk(
        &self,
        session_id: &str,
        body: ChunkRegisterRequest,
    ) -> Result<ChunkRegisterResponse> {
        self.record(Call::RegisterChunk(session_id.to_owned(), to_value(&body)));
        self.take(|s| &mut s.register_chunk)
    }

    async fn confirm_chunk(
        &self,
        session_id: &str,
        index: i64,
        body: ChunkConfirmRequest,
    ) -> Result<()> {
        self.record(Call::ConfirmChunk(
            session_id.to_owned(),
            index,
            to_value(&body),
        ));
        self.take(|s| &mut s.confirm_chunk)
    }

    async fn post_key_wrap(&self, session_id: &str, body: ArchiveKeyWrapPostRequest) -> Result<()> {
        let nth = self.count("postKeyWrap");
        self.record(Call::PostKeyWrap(session_id.to_owned(), to_value(&body)));
        let gate = self
            .gates
            .lock()
            .expect("mock gates poisoned")
            .post_key_wrap_nth
            .as_ref()
            .filter(|(index, _)| *index == nth)
            .map(|(_, gate)| gate.clone());
        if let Some(gate) = gate {
            gate.pass().await?;
        }
        self.take(|s| &mut s.post_key_wrap)
    }

    async fn rotate_key_epoch(
        &self,
        session_id: &str,
        operation_id: Option<&str>,
        lease: Option<&WriterLease>,
    ) -> Result<ArchiveRotateKeyResponse> {
        self.record(Call::RotateKeyEpoch(
            session_id.to_owned(),
            operation_id.map(ToOwned::to_owned),
            lease.cloned(),
        ));
        let gate = self
            .gates
            .lock()
            .expect("mock gates poisoned")
            .rotate_key_epoch
            .clone();
        if let Some(gate) = gate {
            gate.pass().await?;
        }
        self.take(|s| &mut s.rotate_key_epoch)
    }

    async fn put_object(&self, put_url: &str, ciphertext: &[u8]) -> Result<()> {
        self.record(Call::PutObject(put_url.to_owned(), ciphertext.to_vec()));
        let gate = self
            .gates
            .lock()
            .expect("mock gates poisoned")
            .put_object
            .clone();
        if let Some(gate) = gate {
            gate.pass().await?;
        }
        self.take(|s| &mut s.put_object)
    }

    async fn register_projection(
        &self,
        session_id: &str,
        body: ProjectionRegisterRequest,
    ) -> Result<ProjectionRegisterResponse> {
        self.record(Call::RegisterProjection(
            session_id.to_owned(),
            to_value(&body),
        ));
        self.take(|s| &mut s.register_projection)
    }

    async fn confirm_projection(
        &self,
        session_id: &str,
        revision: i64,
        body: ProjectionConfirmRequest,
    ) -> Result<()> {
        self.record(Call::ConfirmProjection(
            session_id.to_owned(),
            revision,
            to_value(&body),
        ));
        self.take(|s| &mut s.confirm_projection)
    }
}

// ── transcript ───────────────────────────────────────────────────────────────────────────

/// A transcript the test grows by hand.
///
/// `size` is tracked separately from `bytes` on purpose: several tests set the size before the
/// bytes are visible (or the other way round) to reproduce a writer that is mid-append.
#[derive(Default)]
pub struct FakeTranscript {
    inner: Mutex<(u64, Vec<u8>)>,
}

impl FakeTranscript {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set(&self, bytes: Vec<u8>) {
        let mut guard = self.inner.lock().expect("transcript poisoned");
        guard.0 = bytes.len() as u64;
        guard.1 = bytes;
    }

    pub fn set_size(&self, size: u64) {
        self.inner.lock().expect("transcript poisoned").0 = size;
    }

    pub fn size(&self) -> u64 {
        self.inner.lock().expect("transcript poisoned").0
    }
}

#[async_trait]
impl TranscriptSource for FakeTranscript {
    async fn stat_size(&self, _path: &Path) -> Result<u64> {
        Ok(self.size())
    }

    async fn read_bytes(&self, _path: &Path, from: u64, to: u64) -> Result<Vec<u8>> {
        let guard = self.inner.lock().expect("transcript poisoned");
        let from = usize::try_from(from)
            .unwrap_or(usize::MAX)
            .min(guard.1.len());
        let to = usize::try_from(to).unwrap_or(usize::MAX).min(guard.1.len());
        Ok(guard.1[from..to].to_vec())
    }
}

/// `readBytes: async (_p, from, to) => new Uint8Array(to - from)` — a transcript of zeros whose
/// size the test controls.
pub struct ZeroTranscript {
    size: Mutex<u64>,
}

impl ZeroTranscript {
    pub fn new(size: u64) -> Arc<Self> {
        Arc::new(Self {
            size: Mutex::new(size),
        })
    }

    pub fn set_size(&self, size: u64) {
        *self.size.lock().expect("transcript poisoned") = size;
    }
}

#[async_trait]
impl TranscriptSource for ZeroTranscript {
    async fn stat_size(&self, _path: &Path) -> Result<u64> {
        Ok(*self.size.lock().expect("transcript poisoned"))
    }

    async fn read_bytes(&self, _path: &Path, from: u64, to: u64) -> Result<Vec<u8>> {
        Ok(vec![
            0u8;
            usize::try_from(to.saturating_sub(from)).unwrap_or(0)
        ])
    }
}

// ── rotation sink ────────────────────────────────────────────────────────────────────────

/// Records `onSessionKeyRotated` notifications.
#[derive(Default)]
pub struct RotationLog {
    pub entries: Mutex<Vec<(String, String)>>,
}

impl RotationLog {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn entries(&self) -> Vec<(String, String)> {
        self.entries.lock().expect("rotation log poisoned").clone()
    }

    pub fn last(&self) -> Option<(String, String)> {
        self.entries().last().cloned()
    }
}

#[async_trait]
impl KeyRotationSink for RotationLog {
    async fn session_key_rotated(&self, session_id: &str, new_key: &str) {
        self.entries
            .lock()
            .expect("rotation log poisoned")
            .push((session_id.to_owned(), new_key.to_owned()));
    }
}

// ── http ─────────────────────────────────────────────────────────────────────────────────

/// Serves a fixed URL → body map, and records what was asked for.
pub struct MapTransport {
    pub objects: Mutex<std::collections::HashMap<String, (u16, Vec<u8>)>>,
    pub requests: Mutex<Vec<HttpRequest>>,
}

impl MapTransport {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            objects: Mutex::new(std::collections::HashMap::new()),
            requests: Mutex::new(Vec::new()),
        })
    }

    pub fn put(&self, url: &str, status: u16, body: Vec<u8>) {
        self.objects
            .lock()
            .expect("transport poisoned")
            .insert(url.to_owned(), (status, body));
    }

    pub fn request_count(&self) -> usize {
        self.requests.lock().expect("transport poisoned").len()
    }
}

#[async_trait]
impl HttpTransport for MapTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let entry = self
            .objects
            .lock()
            .expect("transport poisoned")
            .get(&request.url)
            .cloned();
        self.requests
            .lock()
            .expect("transport poisoned")
            .push(request.clone());
        match entry {
            Some((status, body)) => Ok(HttpResponse { status, body }),
            None => Ok(HttpResponse {
                status: 404,
                body: format!("no object for {}", request.url).into_bytes(),
            }),
        }
    }
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────

/// `archiveInfo()` from the TypeScript, with an owner recovery key by default.
pub fn archive_info(owner_public_key: Option<String>) -> ArchiveInfo {
    ArchiveInfo {
        id: "A1".to_owned(),
        session_id: "S".to_owned(),
        machine_id: None,
        workspace_id: "W".to_owned(),
        owner_user_id: "U".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        status: ArchiveStatusSchema::Active,
        archive_mode: None,
        current_key_id: 0.0,
        chunk_count: 0.0,
        total_bytes: 0.0,
        created_at: 0.0,
        updated_at: 0.0,
        owner_recovery_public_key: owner_public_key,
        org_recovery_public_key: None,
        parent_session_id: None,
        projection_revision: None,
    }
}

/// `registerProjection` response for `revision`, stamped with `key_id`.
pub fn projection_register_response(revision: i64, key_id: i64) -> ProjectionRegisterResponse {
    ProjectionRegisterResponse {
        revision: revision as f64,
        object_key: format!("ws/W/sess/S/projection/{revision}.bin"),
        key_id: key_id as f64,
        encoding: None,
        put_url: format!("https://objects.test/projection/{revision}"),
        put_headers: None,
        ttl_seconds: 300.0,
    }
}

pub fn to_value<T: serde::Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).expect("body serialises")
}

/// `registerChunk` response for `index`, stamped with `key_id`.
pub fn register_response(index: i64, key_id: i64) -> ChunkRegisterResponse {
    ChunkRegisterResponse {
        index: index as f64,
        key_id: key_id as f64,
        encoding: None,
        object_key: format!("k{index}"),
        put_url: format!("http://m/{index}"),
        put_headers: None,
        ttl_seconds: 300.0,
    }
}
