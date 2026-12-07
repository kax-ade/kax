//! The command surface: every `fs.*` message a daemon answers.
//!
//! Port of `packages/daemon/src/fs/fs-manager.ts`. The interesting decisions are all about *not*
//! answering — the policy choke points [`FsManager::refuse`], [`FsManager::refuse_relative`] and
//! [`FsManager::refuse_browse`] — and about the bulk path, where content travels as raw binary
//! frames rather than base64 in a JSON event (D1 condition 1; the TypeScript measured 10 MiB at
//! 12.8 ms as a frame against 31.7 ms as base64).
//!
//! # Two shapes that had to change in the port
//!
//! - **`handle_binary` is `async`.** In TypeScript it is a synchronous method that ends with
//!   `void this.completeWrite(key)` — fire-and-forget, and the tests then `await` a timer to let
//!   it land. Rust has no ambient event loop to hand a detached future to without choosing a
//!   runtime for the caller, so completion is awaited by the caller instead. Nothing observable
//!   changes; the write still happens when the last of (command, final chunk) arrives.
//! - **Cancellation cannot interrupt a syscall in progress.** See [`crate::requests`]. A file read
//!   is streamed chunk by chunk (#995), so it does stop between chunks — and while paused for a
//!   slow consumer, which is where a large read spends its time.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, FsDeleteCmd, FsDeleteResult, FsEntry, FsError,
    FsListDirCmd, FsListDirResult, FsMkdirCmd, FsMkdirResult, FsReadFileCmd, FsReadFileResult,
    FsRenameCmd, FsRenameResult, FsRoot, FsRootsCmd, FsRootsResult, FsStat, FsStatCmd,
    FsStatResult, FsWriteFileCmd, FsWriteFileResult, RequestCancel,
};
use tokio::io::AsyncReadExt;

use crate::authorizer::{FsAccess, FsAuthorizer, FsDecision};
use crate::error::{denial, errno, flatten, fs_denial, fs_error_from, FsDenialReason};
use crate::paths::{self, Flavor, PathKind};
use crate::reply::{requester_of, BinaryFrame, ReplyContext};
use crate::requests::{RequestHandle, RequestRegistry};

/// `packages/protocol/src/fs.ts:327`.
pub const FS_READ_CHUNK: &str = "fs.readFile.chunk";
/// `packages/protocol/src/fs.ts:328`.
pub const FS_WRITE_CHUNK: &str = "fs.writeFile.chunk";

const MIB: usize = 1024 * 1024;

/// Separator inside a pending-write key. NUL appears in neither a connection id nor a request id,
/// so the two components can never be confused for one another.
const KEY_SEP: char = '\0';

/// Highest accepted chunk index. Bounds the completeness check, which is O(final_seq) — a frame
/// claiming a two-billion `seq` would otherwise be a one-message denial of service, and it would
/// land before any authorization ran. At the 1 MiB default this still allows a 64 GiB transfer,
/// which the byte ceiling refuses long before this one does.
const MAX_CHUNK_SEQ: i64 = 65_535;

/// Outbox depth above which `fs.readFile` stops queueing chunks (#995).
///
/// A read queues its next chunk only if that chunk would not take the connection's outbox past this
/// mark, so one read never holds more than this much of a file in the outbox, and
/// [`DEFAULT_MAX_CONCURRENT_READS`] reads racing each other at most one chunk each beyond it.
/// 4 MiB is four 1 MiB chunks: deep enough that a loopback socket, which drains a chunk in well
/// under the poll interval, never runs dry while the read is asleep — the same reasoning as the
/// PTY's `DEFAULT_PTY_HIGH_WATER_BYTES`, at a size that suits bulk content instead of a screen.
pub const DEFAULT_READ_HIGH_WATER_BYTES: u64 = 4 * MIB as u64;

/// How often a paused read re-checks the outbox, and a queued read re-checks for a slot or a
/// cancel. The PTY bridge's `PRESSURE_POLL_MS`, for the same reason: the outbox has no wake-up.
const READ_POLL: Duration = Duration::from_millis(20);

/// How long a paused read waits for the outbox to make **any** progress before it gives up.
///
/// Progress-based, not a ceiling on the read: a slow link that keeps draining keeps the read alive
/// indefinitely, and only a consumer that has stopped reading altogether trips it. 30 s is three
/// times the client's own 10 s idle deadline (`DaemonFsClient`), which cancels the read first in
/// every case where the client is alive to notice — so this is the backstop for one that is not,
/// and what it frees is an open file handle and one of the connection's read slots.
pub const DEFAULT_READ_STALL_TIMEOUT: Duration = Duration::from_secs(30);

/// How many `fs.readFile`s one connection may have streaming at once. Further reads wait in line.
///
/// Flow control bounds the outbox per *read*; this bounds the reads, so the two together bound
/// what one connection can make the daemon hold: the outbox at most `high-water + (n - 1) × chunk`
/// and, outside it, one chunk of read-ahead per read. Four keeps an Explorer opening a handful of
/// files at once from serialising behind the largest of them.
pub const DEFAULT_MAX_CONCURRENT_READS: usize = 4;

/// How many reads may wait for a slot before further ones are refused with `too-many-requests`.
///
/// A waiting read holds no file handle and no bytes, only its command — so the queue is generous,
/// and exists only so that the number of parked tasks a caller can create is not unbounded. A chat
/// full of images asks for all of them at once; 32 in line behind 4 streaming covers that without
/// refusing any of them.
pub const DEFAULT_MAX_QUEUED_READS: usize = 32;

/// Every command this manager answers.
#[derive(Clone, Debug, PartialEq)]
pub enum FsCommand {
    ListDir(FsListDirCmd),
    Roots(FsRootsCmd),
    Stat(FsStatCmd),
    ReadFile(FsReadFileCmd),
    WriteFile(FsWriteFileCmd),
    Mkdir(FsMkdirCmd),
    Delete(FsDeleteCmd),
    Rename(FsRenameCmd),
}

impl FsCommand {
    /// Narrow a client command to one this manager owns, **handing it back** when it is not.
    ///
    /// Exported for the same reason `isFsCommand` is: a composition root routes by one predicate
    /// instead of a hand-maintained list that silently drops a new operation.
    ///
    /// # Why `Result` and not `Option`
    ///
    /// A router asks this question of *every* command and passes the ones it does not own to the
    /// session manager, which needs them by value. With an `Option` the only way to ask without
    /// losing the command was to `clone()` it first — which every router did, on every command,
    /// including the ~200 that are never `fs.*`. The `Err` arm is the same command, unmoved: one
    /// `match` replaces a clone per command, and no caller has to keep a second list of the eight
    /// `fs.*` variants to avoid it.
    ///
    /// # Errors
    ///
    /// Returns the command untouched when it is not one of the eight `fs.*` commands. Not a failure
    /// — `Result` is being used for its move semantics, which is the only thing in Rust that can
    /// return ownership on the negative branch.
    // `clippy::result_large_err` asks for the `Err` to be boxed, and here that is backwards.
    // Measured on this workspace: `ClientCommand` is 424 bytes, `FsCommand` is 128, and the
    // `Result` is 424 — the same as the argument that was already being moved in, because the
    // *`Ok`* side carries the same command payloads. Boxing the `Err` would shrink the return to
    // ~136 bytes and buy it with a heap allocation on the **pass-through** path, which is the
    // common one (eight `fs.*` variants out of the protocol's whole command union) and the exact
    // path this signature exists to make free. The lint's premise — that an error is rare and a
    // large one is a hidden cost on every call — does not hold for a `Result` used as a
    // give-it-back channel.
    #[allow(clippy::result_large_err)]
    pub fn from_client(command: ClientCommand) -> Result<Self, ClientCommand> {
        Ok(match command {
            ClientCommand::FsListDirCmd(c) => Self::ListDir(c),
            ClientCommand::FsRootsCmd(c) => Self::Roots(c),
            ClientCommand::FsStatCmd(c) => Self::Stat(c),
            ClientCommand::FsReadFileCmd(c) => Self::ReadFile(c),
            ClientCommand::FsWriteFileCmd(c) => Self::WriteFile(c),
            ClientCommand::FsMkdirCmd(c) => Self::Mkdir(c),
            ClientCommand::FsDeleteCmd(c) => Self::Delete(c),
            ClientCommand::FsRenameCmd(c) => Self::Rename(c),
            other => return Err(other),
        })
    }

    #[must_use]
    pub fn request_id(&self) -> &str {
        match self {
            Self::ListDir(c) => &c.request_id,
            Self::Roots(c) => &c.request_id,
            Self::Stat(c) => &c.request_id,
            Self::ReadFile(c) => &c.request_id,
            Self::WriteFile(c) => &c.request_id,
            Self::Mkdir(c) => &c.request_id,
            Self::Delete(c) => &c.request_id,
            Self::Rename(c) => &c.request_id,
        }
    }
}

/// A structured log line. Aliased because the boxed closure appears in both [`FsManager`] and its
/// builder, and clippy is right that spelling it twice is worse than naming it once.
type LogFn = Box<dyn Fn(&str) + Send + Sync>;

/// The daemon's own home directory. Injected for the same reason `homedir` is in the TypeScript:
/// the tests must not depend on whose machine they run on.
type HomeFn = Box<dyn Fn() -> String + Send + Sync>;

/// Probes a filesystem root for presence — a Windows drive letter (`"C:\"`), in practice.
#[async_trait::async_trait]
pub trait DriveProbe: Send + Sync {
    async fn present(&self, path: &str) -> bool;
}

struct HostDriveProbe;

#[async_trait::async_trait]
impl DriveProbe for HostDriveProbe {
    async fn present(&self, path: &str) -> bool {
        tokio::fs::metadata(path).await.is_ok()
    }
}

/// A write whose command and whose bytes are still converging.
struct PendingWrite {
    command: Option<FsWriteFileCmd>,
    ctx: Arc<dyn ReplyContext>,
    /// Ordered, so reassembly is a walk rather than a sort.
    ///
    /// `Bytes` for the type the frame arrives in, but **never the frame's own slice** — every entry
    /// here has been through [`detach`], which is where the reason is written down.
    chunks: BTreeMap<i64, Bytes>,
    final_seq: Option<i64>,
    /// Highest index seen, so completeness is O(1) rather than a walk to `final_seq`.
    max_seq: i64,
    bytes: usize,
    /// Set once the write is doomed. The entry survives so the refusal can be *addressed* — a
    /// reply needs the `machineId`, and that may only arrive with the command.
    rejected: Option<FsError>,
    /// Registered for the life of the transfer, not just of the command: the bytes may still be
    /// arriving when `handle()` returns, and a cancel must still be able to stop them.
    request: RequestHandle,
    timer: tokio::task::JoinHandle<()>,
}

struct Inner {
    homedir: HomeFn,
    flavor: Flavor,
    drive_probe: Arc<dyn DriveProbe>,
    max_entries: usize,
    log: LogFn,
    authorizer: Option<Arc<FsAuthorizer>>,
    chunk_bytes: usize,
    max_read_bytes: u64,
    max_write_bytes: usize,
    pending_write_ttl: Duration,
    max_pending_writes: usize,
    read_high_water_bytes: u64,
    read_stall_timeout: Duration,
    max_concurrent_reads: usize,
    max_queued_reads: usize,
    /// connection id -> its streaming and waiting reads. An entry exists only while it has either.
    read_slots: Mutex<HashMap<String, ReadSlots>>,
    /// connection id + request id -> a write still assembling. Dropped on completion, on timeout,
    /// and on disconnect: an unfinished upload must not outlive the caller that started it.
    pending_writes: Mutex<HashMap<String, PendingWrite>>,
    /// One warning per process for an unpoliced relay browse; a per-request log would be noise.
    warned_unpoliced: AtomicBool,
    requests: Arc<RequestRegistry>,
}

/// The filesystem command handler. Cheap to clone; every clone shares one pending-write table.
#[derive(Clone)]
pub struct FsManager {
    inner: Arc<Inner>,
}

/// Builder for [`FsManager`]. Every field has the TypeScript's default.
pub struct FsManagerBuilder {
    homedir: Option<HomeFn>,
    flavor: Flavor,
    drive_probe: Arc<dyn DriveProbe>,
    max_entries: usize,
    log: Option<LogFn>,
    authorizer: Option<Arc<FsAuthorizer>>,
    chunk_bytes: usize,
    max_read_bytes: u64,
    max_write_bytes: usize,
    pending_write_ttl: Duration,
    max_pending_writes: usize,
    read_high_water_bytes: u64,
    read_stall_timeout: Duration,
    max_concurrent_reads: usize,
    max_queued_reads: usize,
    requests: Option<Arc<RequestRegistry>>,
}

impl Default for FsManagerBuilder {
    fn default() -> Self {
        Self {
            homedir: None,
            flavor: Flavor::host(),
            drive_probe: Arc::new(HostDriveProbe),
            max_entries: 2000,
            log: None,
            authorizer: None,
            chunk_bytes: MIB,
            max_read_bytes: 64 * MIB as u64,
            max_write_bytes: 64 * MIB,
            pending_write_ttl: Duration::from_secs(60),
            max_pending_writes: 16,
            read_high_water_bytes: DEFAULT_READ_HIGH_WATER_BYTES,
            read_stall_timeout: DEFAULT_READ_STALL_TIMEOUT,
            max_concurrent_reads: DEFAULT_MAX_CONCURRENT_READS,
            max_queued_reads: DEFAULT_MAX_QUEUED_READS,
            requests: None,
        }
    }
}

impl FsManagerBuilder {
    /// D2's policy point. **Without it every root-scoped operation is refused** (`no-policy`) — a
    /// daemon that has not been told what is granted grants nothing. `fs.listDir`/`fs.roots` keep
    /// their pre-existing unrestricted behaviour when it is absent, because a directory picker has
    /// to be able to browse to a project that is not a root yet, and because removing that would
    /// break every client shipped so far.
    #[must_use]
    pub fn authorizer(mut self, authorizer: Arc<FsAuthorizer>) -> Self {
        self.authorizer = Some(authorizer);
        self
    }
    #[must_use]
    pub fn homedir<F: Fn() -> String + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.homedir = Some(Box::new(f));
        self
    }
    #[must_use]
    pub fn flavor(mut self, flavor: Flavor) -> Self {
        self.flavor = flavor;
        self
    }
    #[must_use]
    pub fn drive_probe(mut self, probe: Arc<dyn DriveProbe>) -> Self {
        self.drive_probe = probe;
        self
    }
    #[must_use]
    pub fn max_entries(mut self, n: usize) -> Self {
        self.max_entries = n;
        self
    }
    #[must_use]
    pub fn log<F: Fn(&str) + Send + Sync + 'static>(mut self, f: F) -> Self {
        self.log = Some(Box::new(f));
        self
    }
    /// Bytes per binary frame when streaming a file back. Default 1 MiB. Lower it for a transport
    /// with a message ceiling — SCTP refuses a data-channel message over ~256 KiB.
    #[must_use]
    pub fn chunk_bytes(mut self, n: usize) -> Self {
        self.chunk_bytes = n;
        self
    }
    #[must_use]
    pub fn max_read_bytes(mut self, n: u64) -> Self {
        self.max_read_bytes = n;
        self
    }
    #[must_use]
    pub fn max_write_bytes(mut self, n: usize) -> Self {
        self.max_write_bytes = n;
        self
    }
    #[must_use]
    pub fn pending_write_ttl(mut self, d: Duration) -> Self {
        self.pending_write_ttl = d;
        self
    }
    /// How many bulk transfers one connection may have assembling at once. Default 16. Bytes alone
    /// are not a limit if a caller can open a thousand transfers each just under the byte cap.
    #[must_use]
    pub fn max_pending_writes(mut self, n: usize) -> Self {
        self.max_pending_writes = n;
        self
    }
    /// Outbox depth at which a read pauses. Default [`DEFAULT_READ_HIGH_WATER_BYTES`].
    #[must_use]
    pub fn read_high_water_bytes(mut self, n: u64) -> Self {
        self.read_high_water_bytes = n;
        self
    }
    /// How long a paused read waits for the outbox to drain at all. Default
    /// [`DEFAULT_READ_STALL_TIMEOUT`].
    #[must_use]
    pub fn read_stall_timeout(mut self, d: Duration) -> Self {
        self.read_stall_timeout = d;
        self
    }
    /// Reads one connection may stream at once. Default [`DEFAULT_MAX_CONCURRENT_READS`]; at
    /// least 1.
    #[must_use]
    pub fn max_concurrent_reads(mut self, n: usize) -> Self {
        self.max_concurrent_reads = n.max(1);
        self
    }
    /// Reads one connection may have waiting for a slot. Default [`DEFAULT_MAX_QUEUED_READS`].
    #[must_use]
    pub fn max_queued_reads(mut self, n: usize) -> Self {
        self.max_queued_reads = n;
        self
    }
    #[must_use]
    pub fn requests(mut self, registry: Arc<RequestRegistry>) -> Self {
        self.requests = Some(registry);
        self
    }

    #[must_use]
    pub fn build(self) -> FsManager {
        FsManager {
            inner: Arc::new(Inner {
                homedir: self.homedir.unwrap_or_else(|| Box::new(default_homedir)),
                flavor: self.flavor,
                drive_probe: self.drive_probe,
                max_entries: self.max_entries,
                log: self
                    .log
                    .unwrap_or_else(|| Box::new(|line: &str| eprintln!("{line}"))),
                authorizer: self.authorizer,
                chunk_bytes: self.chunk_bytes,
                max_read_bytes: self.max_read_bytes,
                max_write_bytes: self.max_write_bytes,
                pending_write_ttl: self.pending_write_ttl,
                max_pending_writes: self.max_pending_writes,
                read_high_water_bytes: self.read_high_water_bytes,
                read_stall_timeout: self.read_stall_timeout,
                max_concurrent_reads: self.max_concurrent_reads,
                max_queued_reads: self.max_queued_reads,
                read_slots: Mutex::new(HashMap::new()),
                pending_writes: Mutex::new(HashMap::new()),
                warned_unpoliced: AtomicBool::new(false),
                requests: self.requests.unwrap_or_default(),
            }),
        }
    }
}

/// One connection's reads.
///
/// The slots are a [`tokio::sync::Semaphore`] because it is **fair**: a released permit goes to
/// the longest-waiting acquirer, so a read that is in line is not overtaken by every read that
/// arrives after it — which, with the client's 10 s idle deadline, would time the queued one out
/// while later ones complete. Its `acquire` is also cancel-safe: a dropped waiter leaves the line.
struct ReadSlots {
    permits: Arc<tokio::sync::Semaphore>,
    /// Reads holding a [`ReadUser`] — streaming or waiting. The entry is removed at zero.
    users: usize,
    waiting: usize,
}

/// One read's claim on its connection's [`ReadSlots`] entry, streaming or waiting. A guard, so a
/// read that leaves by *any* path — including its task being aborted mid-wait — is counted out.
struct ReadUser {
    inner: Arc<Inner>,
    connection_id: String,
    waiting: bool,
}

impl ReadUser {
    /// Called with the table locked, so the count and the entry move together.
    fn join(fs: &FsManager, slots: &mut ReadSlots, connection_id: String, waiting: bool) -> Self {
        slots.users += 1;
        slots.waiting += usize::from(waiting);
        Self {
            inner: Arc::clone(&fs.inner),
            connection_id,
            waiting,
        }
    }

    /// A waiter got its permit: it now counts as streaming.
    fn promote(&mut self) {
        if std::mem::take(&mut self.waiting) {
            if let Some(slots) = self
                .inner
                .read_slots
                .lock()
                .unwrap()
                .get_mut(&self.connection_id)
            {
                slots.waiting -= 1;
            }
        }
    }
}

impl Drop for ReadUser {
    fn drop(&mut self) {
        let mut table = self.inner.read_slots.lock().unwrap();
        if let Some(slots) = table.get_mut(&self.connection_id) {
            slots.users -= 1;
            slots.waiting -= usize::from(self.waiting);
            if slots.users == 0 {
                table.remove(&self.connection_id);
            }
        }
    }
}

/// A streaming read's slot. Dropping it — on every path out of `read_file` — gives the permit back
/// and then counts the read out; fields drop in declaration order.
struct ReadSlot {
    _permit: tokio::sync::OwnedSemaphorePermit,
    _user: ReadUser,
}

/// What asking for a read slot came to.
enum Slot {
    Acquired(ReadSlot),
    /// Every slot is streaming and the line is full.
    Full,
    /// Cancelled while waiting in line.
    Cancelled,
}

/// How a streamed read ended.
enum Streamed {
    Done { bytes: u64, chunks: i64 },
    Failed(FsError),
    Cancelled,
}

impl Streamed {
    /// A failure, unless the caller has cancelled — then nobody is listening for it.
    fn failed(handle: &RequestHandle, error: FsError) -> Self {
        if handle.cancelled() {
            Self::Cancelled
        } else {
            Self::Failed(error)
        }
    }
}

/// What waiting for outbox room came to.
enum Room {
    Ready,
    Cancelled,
    Stalled,
}

/// Up to `n` bytes, short only at EOF. Empty means EOF.
async fn read_chunk(
    source: &mut tokio::io::Take<tokio::fs::File>,
    n: usize,
) -> io::Result<Vec<u8>> {
    // Sized to what is left, so a 5-byte file does not allocate a 1 MiB chunk.
    let cap = usize::try_from(source.limit()).map_or(n, |left| left.min(n));
    let mut buf = Vec::with_capacity(cap);
    // `read_to_end` through a second `take` stops at the chunk boundary or at EOF, whichever is
    // first — so the chunk is short only at the end.
    (&mut *source).take(n as u64).read_to_end(&mut buf).await?;
    Ok(buf)
}

/// Is the open file still the length and mtime it had when the read began?
///
/// A failed `fstat` answers no: a read that cannot confirm what it sent should not vouch for it.
async fn unchanged(file: &tokio::fs::File, before: &std::fs::Metadata) -> bool {
    file.metadata()
        .await
        .is_ok_and(|now| now.len() == before.len() && now.modified().ok() == before.modified().ok())
}

/// The file moved under a streaming read: what was sent is not one version of it.
fn changed_during_read(path: &str) -> FsError {
    errno(
        "EAGAIN",
        format!("EAGAIN: '{path}' changed while it was being read; read it again"),
        path,
    )
}

/// `os.homedir()`, without a crate for it: the daemon's own user, used only as the `home` hint in
/// an unscoped `fs.roots`.
fn default_homedir() -> String {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var(key).unwrap_or_default()
}

impl FsManager {
    #[must_use]
    pub fn builder() -> FsManagerBuilder {
        FsManagerBuilder::default()
    }

    /// The shared in-flight registry, for a composition root that routes `request.cancel` itself.
    #[must_use]
    pub fn requests(&self) -> &Arc<RequestRegistry> {
        &self.inner.requests
    }

    /// The policy this manager decides with, for a composition root that answers a command the
    /// manager does not own under **the same** grants (`fs.openNative` in `cadred`). `None` when the
    /// manager was built without one, which grants nothing.
    #[must_use]
    pub fn authorizer(&self) -> Option<&Arc<FsAuthorizer>> {
        self.inner.authorizer.as_ref()
    }

    /// Diagnostics and tests: how many transfers are assembling right now.
    #[must_use]
    pub fn pending_write_count(&self) -> usize {
        self.inner.pending_writes.lock().unwrap().len()
    }

    /// Diagnostics and tests: `(streaming, waiting)` reads of one connection.
    #[must_use]
    pub fn read_slot_stats(&self, connection_id: &str) -> (usize, usize) {
        self.inner
            .read_slots
            .lock()
            .unwrap()
            .get(connection_id)
            .map_or((0, 0), |s| (s.users - s.waiting, s.waiting))
    }

    /// Diagnostics and tests: `(buffered bytes, chunk count)` of one assembling transfer.
    #[must_use]
    pub fn pending_write_stats(
        &self,
        connection_id: &str,
        request_id: &str,
    ) -> Option<(usize, usize)> {
        let key = pending_key(connection_id, request_id);
        let table = self.inner.pending_writes.lock().unwrap();
        table.get(&key).map(|p| (p.bytes, p.chunks.len()))
    }

    pub async fn handle(&self, command: FsCommand, ctx: Arc<dyn ReplyContext>) {
        // A write registers itself: its request outlives this call, because the bytes may still be
        // arriving. Registering here as well would abort that registration — `RequestRegistry`
        // treats a duplicate id from one connection as a supersession.
        if let FsCommand::WriteFile(command) = command {
            self.write_file(command, ctx).await;
            return;
        }
        let handle = self
            .inner
            .requests
            .begin(command.request_id(), ctx.connection_id());
        // `read_dir` and the drive probes take no cancellation token, so the work itself cannot be
        // stopped mid-flight; suppressing the reply is the observable half of cancellation, and
        // the half the caller actually needs — it has stopped listening.
        let result: Option<DaemonEvent> = match command {
            FsCommand::ListDir(c) => Some(self.list_dir(&c, ctx.as_ref()).await),
            FsCommand::Roots(c) => Some(self.roots(&c, ctx.as_ref()).await),
            FsCommand::Stat(c) => Some(self.stat(&c, ctx.as_ref()).await),
            FsCommand::Mkdir(c) => Some(self.mkdir(&c, ctx.as_ref()).await),
            FsCommand::Delete(c) => Some(self.remove(&c, ctx.as_ref()).await),
            FsCommand::Rename(c) => Some(self.rename(&c, ctx.as_ref()).await),
            FsCommand::ReadFile(c) => {
                self.read_file(&c, ctx.as_ref(), &handle).await;
                None
            }
            FsCommand::WriteFile(_) => unreachable!("handled above"),
        };
        if let Some(event) = result {
            if !handle.cancelled() {
                ctx.reply(event);
            }
        }
        handle.finish();
    }

    /// Inbound bulk payload: the content of an `fs.writeFile`.
    ///
    /// Chunks and their command may arrive in either order. Every ordered transport we have
    /// delivers the text command first, but a caller that streams the bytes as it produces them is
    /// not wrong, and a race that corrupts a file is not a race worth leaving open.
    pub async fn handle_binary(&self, frame: &BinaryFrame, ctx: Arc<dyn ReplyContext>) {
        if frame.header.r#type != FS_WRITE_CHUNK {
            return; // unknown bulk type: dropped, as text is
        }
        // "Absent seq means the whole payload" (BinaryFrameHeader): one chunk, and it is the last.
        let seq = frame.header.seq.unwrap_or(0);
        let is_final = frame.header.r#final.unwrap_or(frame.header.seq.is_none());
        // A ceiling on the *index*, not only on the total: without one, a single frame claiming
        // `seq: 2_000_000_000, final: true` would make the completeness check walk two billion
        // integers before any authorization ran.
        //
        // The **lower** bound is this port's addition, and it is defence in depth rather than a
        // bug fix. The artifact pins `BinaryFrameHeader.seq` to `minimum: 0`, and the transport
        // validates the header before dispatching, so a negative `seq` cannot reach the
        // TypeScript's `handleBinary` as the daemon is composed today. It could reach *this*
        // method, which is public and does not validate its own argument — and a negative `seq`
        // satisfies `max_seq == final_seq` while failing the count check, so it would hold one of
        // the caller's sixteen transfer slots until the TTL expired. Cheaper to exclude than to
        // depend on a check that lives in another crate.
        if !(0..=MAX_CHUNK_SEQ).contains(&seq) {
            return;
        }
        let key = pending_key(ctx.connection_id(), &frame.header.request_id);
        {
            let mut table = self.inner.pending_writes.lock().unwrap();
            // Cap the *number* of transfers as well as the bytes in each: 64 MiB apiece is only a
            // limit if a caller cannot open a thousand of them.
            if !table.contains_key(&key)
                && count_pending_for(&table, ctx.connection_id()) >= self.inner.max_pending_writes
            {
                return;
            }
            let pending = match table.get_mut(&key) {
                Some(existing) => existing,
                None => {
                    let fresh =
                        self.new_pending(key.clone(), ctx.clone(), &frame.header.request_id);
                    table.entry(key.clone()).or_insert(fresh)
                }
            };

            if pending.rejected.is_none() {
                // Replace, and account for the replacement, so a re-sent chunk is not charged
                // twice against the ceiling and does not leave the older bytes in place.
                let previous = pending.chunks.get(&seq).map_or(0, Bytes::len);
                pending.bytes = pending.bytes + frame.payload.len() - previous;
                pending.chunks.insert(seq, detach(&frame.payload));
                pending.max_seq = pending.max_seq.max(seq);
                match (is_final, pending.final_seq) {
                    (true, Some(previous_final)) if previous_final != seq => {
                        // The sender contradicted itself. Honouring the newer `final` would write
                        // a prefix of the file and report success.
                        let path = pending
                            .command
                            .as_ref()
                            .map_or(String::new(), |c| c.path.clone());
                        reject(
                            pending,
                            errno(
                                "EINVAL",
                                format!(
                                    "EINVAL: conflicting final chunk {seq} after {previous_final}"
                                ),
                                &path,
                            ),
                        );
                    }
                    (true, _) => pending.final_seq = Some(seq),
                    (false, _) => {}
                }
                if pending.bytes > self.inner.max_write_bytes {
                    let path = pending
                        .command
                        .as_ref()
                        .map_or(String::new(), |c| c.path.clone());
                    reject(
                        pending,
                        fs_denial(FsDenialReason::TooLarge, Some(&path), "EFBIG"),
                    );
                }
            }
        }
        self.complete_write(&key).await;
    }

    /// Abandon one of *this caller's* in-flight requests. Always acknowledged.
    pub fn cancel(&self, command: &RequestCancel, ctx: &dyn ReplyContext) {
        // Registry first, and the order is load-bearing: a pending write holds a registration, and
        // `drop_pending` finishes it. Dropping first would deregister the very request being
        // cancelled, so the acknowledgement would say `outcome: "unknown"` about work that was in
        // fact stopped.
        self.inner.requests.cancel(command, ctx);
        self.drop_pending(&pending_key(ctx.connection_id(), &command.request_id));
    }

    /// A closed connection cancels everything it was waiting for, and abandons everything it was
    /// half-way through uploading.
    pub fn on_disconnect(&self, connection_id: &str) {
        // Same ordering rule as `cancel`: abort first, so an in-flight write sees a cancelled
        // registration rather than a deregistered one, then release the buffers.
        self.inner.requests.cancel_connection(connection_id);
        let prefix = format!("{connection_id}{KEY_SEP}");
        let keys: Vec<String> = self
            .inner
            .pending_writes
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .cloned()
            .collect();
        for key in keys {
            self.drop_pending(&key);
        }
    }

    /* ---------------------------------------------------------------- *
     * Browse
     * ---------------------------------------------------------------- */

    async fn list_dir(&self, command: &FsListDirCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let flavor = self.inner.flavor;
        let absolute = absolute_or_echo(flavor, &command.path);
        let parent = paths::compute_parent(flavor, &absolute);
        let fail = |error: FsError, entries: Vec<FsEntry>, truncated: Option<bool>| {
            DaemonEvent::FsListDirResult(FsListDirResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                // `parent` is computed from the caller's own input, so it leaks nothing they did
                // not send.
                path: absolute.clone(),
                parent: parent.clone(),
                entries,
                truncated,
                error: Some(flatten(&error)),
                error_detail: Some(error),
                r#type: FsListDirResult::TYPE.to_string(),
            })
        };
        if let Some(refusal) = self.refuse_browse(&absolute, ctx).await {
            return fail(refusal, Vec::new(), None);
        }
        // A caller whose browsing is root-scoped does not get links followed. Following one reports
        // the *target's* type, size and mtime, and a link inside a granted root can point anywhere —
        // which would turn a listing into an oracle for files under no grant at all. The machine's
        // own user is not scoped and keeps the resolved view.
        let follow_links = !self.is_scoped(ctx);

        let mut items: Vec<FsEntry> = Vec::new();
        let mut links: Vec<String> = Vec::new();
        let mut dir = match tokio::fs::read_dir(&absolute).await {
            Ok(d) => d,
            Err(err) => return fail(fs_error_from(&err, &absolute, "scandir"), Vec::new(), None),
        };
        loop {
            match dir.next_entry().await {
                Ok(None) => break,
                Err(err) => {
                    return fail(fs_error_from(&err, &absolute, "scandir"), Vec::new(), None)
                }
                Ok(Some(entry)) => {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let child = paths::join_child(flavor, &absolute, &name);
                    let file_type = entry.file_type().await.ok();
                    let mut is_dir = file_type.is_some_and(|t| t.is_dir());
                    if !is_dir && file_type.is_some_and(|t| t.is_symlink()) {
                        links.push(child.clone());
                        if follow_links {
                            if let Ok(meta) = tokio::fs::metadata(&child).await {
                                is_dir = meta.is_dir();
                            } // else: dangling
                        }
                    }
                    items.push(FsEntry {
                        name,
                        path: child,
                        is_dir,
                        size: None,
                        mtime: None,
                    });
                }
            }
        }
        items.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| locale_compare(&a.name, &b.name))
        });
        let total = items.len();
        let mut truncated = None;
        if total > self.inner.max_entries {
            items.truncate(self.inner.max_entries);
            truncated = Some(true);
            (self.inner.log)(&format!(
                "[cadred:fs] listDir truncated path={absolute} total={total} kept={}",
                items.len()
            ));
        }
        // Stat *after* truncation, so a directory the daemon refuses to list in full also refuses
        // to stat in full, and the cost is bounded by max_entries rather than by the directory.
        if command.stat != Some(false) {
            fill_stats(&mut items, &links, follow_links).await;
        }
        DaemonEvent::FsListDirResult(FsListDirResult {
            request_id: command.request_id.clone(),
            machine_id: command.machine_id.clone(),
            path: absolute,
            parent,
            entries: items,
            truncated,
            error: None,
            error_detail: None,
            r#type: FsListDirResult::TYPE.to_string(),
        })
    }

    /// True when this caller's browsing is confined to its grants.
    fn is_scoped(&self, ctx: &dyn ReplyContext) -> bool {
        let Some(authorizer) = &self.inner.authorizer else {
            return false;
        };
        authorizer.role_of(&requester_of(ctx)) != Some(cadre_protocol::generated::Role::Owner)
    }

    async fn roots(&self, command: &FsRootsCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let separator = self.inner.flavor.separator().to_string();
        let done = |home: String, roots: Vec<FsRoot>, scoped: Option<bool>| {
            DaemonEvent::FsRootsResult(FsRootsResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                home,
                roots,
                separator: separator.clone(),
                scoped,
                error: None,
                error_detail: None,
                r#type: FsRootsResult::TYPE.to_string(),
            })
        };
        if let Some(scoped) = self.scoped_roots_for(ctx) {
            // A root-scoped caller is told what it has, not what the machine has. `home` would name
            // the machine's user, which is not theirs to know, so it is the first grant instead.
            let home = scoped.first().map_or(String::new(), |r| r.path.clone());
            return done(home, scoped, Some(true));
        }
        let home = (self.inner.homedir)();
        if self.inner.flavor != Flavor::Windows {
            return done(
                home,
                vec![FsRoot {
                    name: "/".into(),
                    path: "/".into(),
                    kind: None,
                    id: None,
                }],
                None,
            );
        }
        let letters: Vec<String> = "CDEFGHIJKLMNOPQRSTUVWXYZAB"
            .chars()
            .map(|letter| format!("{letter}:\\"))
            .collect();
        let probe = &self.inner.drive_probe;
        let checks =
            futures::future::join_all(letters.iter().map(|path| probe.present(path))).await;
        let present = letters
            .into_iter()
            .zip(checks)
            .filter_map(|(path, exists)| {
                exists.then(|| FsRoot {
                    name: path.clone(),
                    path,
                    kind: None,
                    id: None,
                })
            })
            .collect();
        done(home, present, None)
    }

    /* ---------------------------------------------------------------- *
     * Root-scoped operations
     * ---------------------------------------------------------------- */

    async fn stat(&self, command: &FsStatCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let done = |stat: Option<FsStat>, error: Option<FsError>| {
            DaemonEvent::FsStatResult(FsStatResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute.clone(),
                stat,
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsStatResult::TYPE.to_string(),
            })
        };
        let decision = match self
            .authorize_path(&command.path, &absolute, FsAccess::Read, ctx)
            .await
        {
            Ok(d) => d,
            Err(err) => return done(None, Some(*err)),
        };
        let link = match tokio::fs::symlink_metadata(&absolute).await {
            Ok(m) => m,
            Err(err) => return done(None, Some(fs_error_from(&err, &absolute, "lstat"))),
        };
        let is_symlink = link.is_symlink();
        // Every other field describes the *target*: a client asking for a file's size wants the
        // file's size, not the length of the link's own path.
        let meta = if is_symlink {
            match tokio::fs::metadata(&absolute).await {
                Ok(m) => m,
                Err(err) => return done(None, Some(fs_error_from(&err, &absolute, "stat"))),
            }
        } else {
            link
        };
        if let Some(authorizer) = &self.inner.authorizer {
            if let Err(reason) = authorizer.verify_open_file(&decision, &meta).await {
                return done(None, Some(denial(reason, &absolute)));
            }
        }
        done(
            Some(FsStat {
                size: meta.len() as f64,
                is_dir: meta.is_dir(),
                mtime: system_time_ms(meta.modified().ok()),
                ctime: system_time_ms(meta.created().ok())
                    .or_else(|| system_time_ms(meta.modified().ok())),
                is_symlink: is_symlink.then_some(true),
            }),
            None,
        )
    }

    /// Read a file into binary frames, then terminate the request with a text result.
    ///
    /// The bytes never travel as base64-in-JSON — condition 1 of D1. The terminal text frame is
    /// what carries the metadata and, more importantly, the *structured error*: a failed read has
    /// no payload to attach one to.
    async fn read_file(
        &self,
        command: &FsReadFileCmd,
        ctx: &dyn ReplyContext,
        handle: &RequestHandle,
    ) {
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let finish = |error: Option<FsError>, ok: Option<(u64, i64, Option<f64>)>| {
            if handle.cancelled() {
                return;
            }
            let (bytes, chunks, mtime) = match ok {
                Some((b, c, m)) => (Some(b as f64), Some(c), m),
                None => (None, None, None),
            };
            ctx.reply(DaemonEvent::FsReadFileResult(FsReadFileResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute.clone(),
                bytes,
                chunks,
                mtime,
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsReadFileResult::TYPE.to_string(),
            }));
        };
        let decision = match self
            .authorize_path(&command.path, &absolute, FsAccess::Read, ctx)
            .await
        {
            Ok(d) => d,
            Err(err) => {
                finish(Some(*err), None);
                return;
            }
        };
        if !ctx.supports_binary() {
            finish(
                Some(fs_denial(
                    FsDenialReason::NoBinaryChannel,
                    Some(&absolute),
                    "ENOTSUP",
                )),
                None,
            );
            return;
        }
        // Held until the result is sent, so a read occupies its slot for exactly as long as it can
        // put bytes in the outbox.
        let _slot = match self.acquire_read_slot(ctx, handle).await {
            Slot::Acquired(slot) => slot,
            Slot::Full => {
                finish(
                    Some(fs_denial(
                        FsDenialReason::TooManyRequests,
                        Some(&absolute),
                        "EAGAIN",
                    )),
                    None,
                );
                return;
            }
            Slot::Cancelled => return,
        };
        // One open handle for the size check, the mtime and the content. Through the *path* those
        // three are three separate lookups with two windows between them, in which the file can
        // grow past `max_read_bytes` or be replaced entirely — so the size guard would guard
        // nothing and the reported mtime would not describe the bytes that were sent. Streaming
        // keeps that handle open longer; see `stream_file` for what holds across the wait.
        let file = match tokio::fs::File::open(&absolute).await {
            Ok(f) => f,
            Err(err) => {
                if !handle.cancelled() {
                    // Node's `open(dir, "r")` reports `EISDIR` on every platform, because libuv
                    // normalises it. Rust's `File::open` on Windows asks `CreateFileW` for a
                    // directory without `FILE_FLAG_BACKUP_SEMANTICS` and gets
                    // `ERROR_ACCESS_DENIED` — so a naive port answers a *read of a directory* with
                    // `EACCES`, which the client renders as a permissions problem the user cannot
                    // fix. One extra `metadata` call, on the failure path only, restores the
                    // answer. Adding the backup-semantics flag instead would open directories for
                    // real, which is a capability this code has no use for.
                    let error = if tokio::fs::metadata(&absolute)
                        .await
                        .is_ok_and(|m| m.is_dir())
                    {
                        errno(
                            "EISDIR",
                            format!("EISDIR: illegal operation on a directory, read '{absolute}'"),
                            &absolute,
                        )
                    } else {
                        fs_error_from(&err, &absolute, "open")
                    };
                    finish(Some(error), None);
                }
                return;
            }
        };
        let meta = match file.metadata().await {
            Ok(m) => m,
            Err(err) => {
                finish(Some(fs_error_from(&err, &absolute, "fstat")), None);
                return;
            }
        };
        if let Some(authorizer) = &self.inner.authorizer {
            if let Err(reason) = authorizer.verify_open_file(&decision, &meta).await {
                finish(Some(denial(reason, &absolute)), None);
                return;
            }
        }
        if meta.is_dir() {
            finish(
                Some(errno(
                    "EISDIR",
                    format!("EISDIR: illegal operation on a directory, read '{absolute}'"),
                    &absolute,
                )),
                None,
            );
            return;
        }
        if meta.len() > self.inner.max_read_bytes {
            finish(
                Some(fs_denial(
                    FsDenialReason::TooLarge,
                    Some(&absolute),
                    "EFBIG",
                )),
                None,
            );
            return;
        }
        let mtime = system_time_ms(meta.modified().ok());
        match self.stream_file(command, file, &meta, ctx, handle).await {
            Streamed::Done { bytes, chunks } => finish(None, Some((bytes, chunks, mtime))),
            Streamed::Failed(error) => finish(Some(error), None),
            // An aborted read is not a failure to report: the caller cancelled and has stopped
            // listening.
            Streamed::Cancelled => {}
        }
    }

    /// Stream an open file as `chunk_bytes` frames, `seq`-numbered, the last marked `final`, pacing
    /// itself against the connection's outbox (#995). A single frame still carries
    /// `seq: 0`/`final: true` so a reassembler has one shape to handle; an empty file sends none.
    ///
    /// # One handle, consistent mtime
    ///
    /// Every byte comes from the handle `read_file` opened and `fstat`ed, so a rename-replace of the
    /// path mid-stream — what an editor's atomic save does — changes nothing: the handle still names
    /// the old file, and the mtime reported is that file's. What streaming adds is *time*: a paused
    /// read keeps the handle open for as long as its consumer is slow, where reading the whole file
    /// first kept that window to one `read_to_end`. So the claim is checked rather than assumed:
    ///
    /// - **A file with a length is read to that length and no further**, so it cannot outgrow the
    ///   size ceiling mid-stream (the length was checked against it before the first byte).
    /// - **Once the last byte is read, the handle is `fstat`ed again**, and if its length or mtime
    ///   moved — an append, an in-place overwrite, a truncation — the read is refused with `EAGAIN`
    ///   *before* the `final` frame is sent. What was sent is then neither the old content nor the
    ///   new, and the mtime describes neither; the client discards the frames on an error result
    ///   (`DaemonFsClient.readFile` throws) and the caller can read again.
    ///
    /// A regular file that reports **length 0** is read to EOF, bounded by `max_read_bytes`, as
    /// before: the generated files of `/proc` `stat` as size 0 and still have content. It is still
    /// re-checked — an ordinary empty file that gains content mid-read changes length and is
    /// refused; a `/proc` file's length and mtime stay put, so it passes. A sysfs attribute that
    /// reports 4096 and holds less simply ends early, unmoved, and passes too. A non-regular file
    /// is read to EOF and not re-checked: its metadata does not describe its content.
    async fn stream_file(
        &self,
        command: &FsReadFileCmd,
        file: tokio::fs::File,
        meta: &std::fs::Metadata,
        ctx: &dyn ReplyContext,
        handle: &RequestHandle,
    ) -> Streamed {
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let checked = meta.is_file();
        let sized = checked && meta.len() > 0;
        let limit = if sized {
            meta.len()
        } else {
            self.inner.max_read_bytes.saturating_add(1)
        };
        let mut source = file.take(limit);
        let chunk_bytes = self.inner.chunk_bytes.max(1);
        let mut total: u64 = 0;
        let mut seq: i64 = 0;
        // One chunk of read-ahead, so `final` can be set on the frame that really is the last
        // without trusting the length to still be true.
        let mut current = match read_chunk(&mut source, chunk_bytes).await {
            Ok(c) => c,
            Err(err) => return Streamed::failed(handle, fs_error_from(&err, &absolute, "read")),
        };
        if checked && current.is_empty() && !unchanged(source.get_ref(), meta).await {
            return Streamed::failed(handle, changed_during_read(&absolute));
        }
        while !current.is_empty() {
            total += current.len() as u64;
            if total > self.inner.max_read_bytes {
                return Streamed::failed(
                    handle,
                    fs_denial(FsDenialReason::TooLarge, Some(&absolute), "EFBIG"),
                );
            }
            let next = match read_chunk(&mut source, chunk_bytes).await {
                Ok(c) => c,
                Err(err) => {
                    return Streamed::failed(handle, fs_error_from(&err, &absolute, "read"))
                }
            };
            // Every byte has been read: check the handle before the `final` frame can go out.
            if checked && next.is_empty() && !unchanged(source.get_ref(), meta).await {
                return Streamed::failed(handle, changed_during_read(&absolute));
            }
            match self.wait_for_room(ctx, handle, current.len() as u64).await {
                Room::Ready => {}
                Room::Cancelled => return Streamed::Cancelled,
                Room::Stalled => {
                    return Streamed::failed(
                        handle,
                        errno(
                            "ETIMEDOUT",
                            format!(
                                "ETIMEDOUT: the connection stopped draining while '{absolute}' was \
                                 being read"
                            ),
                            &absolute,
                        ),
                    )
                }
            }
            if handle.cancelled() {
                return Streamed::Cancelled;
            }
            ctx.reply_binary(
                BinaryFrameHeader {
                    r#type: FS_READ_CHUNK.to_string(),
                    request_id: command.request_id.clone(),
                    machine_id: Some(command.machine_id.clone()),
                    seq: Some(seq),
                    r#final: Some(next.is_empty()),
                    content_type: Some("application/octet-stream".to_string()),
                    cols: None,
                    error: None,
                    rows: None,
                    session_id: None,
                    truncated: None,
                },
                &current,
            );
            seq += 1;
            current = next;
        }
        if handle.cancelled() {
            return Streamed::Cancelled;
        }
        Streamed::Done {
            bytes: total,
            chunks: seq,
        }
    }

    /// Wait until queueing `next` bytes would not take this connection's outbox past the high-water
    /// mark — the PTY bridge's pause, applied to one read.
    ///
    /// A connection that cannot report its outbox is never waited for: the read then streams
    /// unpaced and is bounded by the per-connection read cap alone. A chunk larger than the mark
    /// goes out once the outbox is empty, so a misconfigured mark slows a read rather than wedging
    /// it.
    ///
    /// There is no resume hysteresis, unlike the PTY's: the outbox is shared with every other
    /// producer on the connection, and a resume point below the mark is one that steady traffic
    /// from them could hold the read above for ever. "Does the next chunk fit" is the condition.
    ///
    /// The read gives up with [`Room::Stalled`] when the outbox has not gone **down** between two
    /// polls for the whole stall timeout: a consumer that has stopped reading. Any decrease counts
    /// as progress, rather than a new low, because other producers refill what the socket drains
    /// and a live consumer behind steady traffic need never set one.
    async fn wait_for_room(
        &self,
        ctx: &dyn ReplyContext,
        handle: &RequestHandle,
        next: u64,
    ) -> Room {
        let high = self.inner.read_high_water_bytes;
        let fits = |buffered: u64| buffered == 0 || buffered.saturating_add(next) <= high;
        let Some(mut previous) = ctx.buffered_bytes() else {
            return Room::Ready;
        };
        if fits(previous) {
            return Room::Ready;
        }
        let mut since = tokio::time::Instant::now();
        loop {
            if handle.cancelled() {
                return Room::Cancelled;
            }
            tokio::time::sleep(READ_POLL).await;
            if handle.cancelled() {
                return Room::Cancelled;
            }
            let Some(buffered) = ctx.buffered_bytes() else {
                return Room::Ready;
            };
            if fits(buffered) {
                return Room::Ready;
            }
            if buffered < previous {
                since = tokio::time::Instant::now();
            } else if since.elapsed() >= self.inner.read_stall_timeout {
                return Room::Stalled;
            }
            previous = buffered;
        }
    }

    /// Take one of this connection's read slots, waiting in line for one if they are all streaming.
    ///
    /// [`Slot::Full`] is a refusal because the line itself is full. Taken *after* authorization and
    /// *before* the file is opened, so a refused or waiting read holds no handle.
    async fn acquire_read_slot(&self, ctx: &dyn ReplyContext, handle: &RequestHandle) -> Slot {
        let connection_id = ctx.connection_id().to_string();
        let (permits, mut user) = {
            let mut table = self.inner.read_slots.lock().unwrap();
            let slots = table
                .entry(connection_id.clone())
                .or_insert_with(|| ReadSlots {
                    permits: Arc::new(tokio::sync::Semaphore::new(self.inner.max_concurrent_reads)),
                    users: 0,
                    waiting: 0,
                });
            // A free permit is only *available* when no registered waiter is in line: the semaphore
            // hands a released permit straight to its oldest waiter, so this cannot jump the queue.
            // The one exception is a waiter counted below that has not yet polled its `acquire` —
            // no await separates the two, so the window is the lock release itself, and losing it
            // costs that read one place, not its turn.
            if let Ok(permit) = Arc::clone(&slots.permits).try_acquire_owned() {
                let user = ReadUser::join(self, slots, connection_id, false);
                return Slot::Acquired(ReadSlot {
                    _permit: permit,
                    _user: user,
                });
            }
            if slots.waiting >= self.inner.max_queued_reads {
                return Slot::Full;
            }
            let permits = Arc::clone(&slots.permits);
            (permits, ReadUser::join(self, slots, connection_id, true))
        };
        // One `acquire` future for the whole wait — recreating it would lose the place in line —
        // raced against a poll of the cancel flag, which has no wake-up of its own.
        let acquire = permits.acquire_owned();
        tokio::pin!(acquire);
        loop {
            tokio::select! {
                permit = &mut acquire => {
                    let Ok(permit) = permit else {
                        return Slot::Cancelled; // never closed; unreachable in practice
                    };
                    user.promote();
                    return Slot::Acquired(ReadSlot {
                        _permit: permit,
                        _user: user,
                    });
                }
                () = tokio::time::sleep(READ_POLL) => {
                    if handle.cancelled() {
                        return Slot::Cancelled;
                    }
                }
            }
        }
    }

    /// The command half of a write. The bytes arrive through [`FsManager::handle_binary`];
    /// whichever half is last triggers the write.
    async fn write_file(&self, command: FsWriteFileCmd, ctx: Arc<dyn ReplyContext>) {
        let key = pending_key(ctx.connection_id(), &command.request_id);
        {
            let mut table = self.inner.pending_writes.lock().unwrap();
            if !table.contains_key(&key)
                && count_pending_for(&table, ctx.connection_id()) >= self.inner.max_pending_writes
            {
                let error = denial(FsDenialReason::TooManyRequests, &command.path);
                ctx.reply(DaemonEvent::FsWriteFileResult(FsWriteFileResult {
                    request_id: command.request_id.clone(),
                    machine_id: command.machine_id.clone(),
                    path: command.path.clone(),
                    bytes: None,
                    mtime: None,
                    error: Some(flatten(&error)),
                    error_detail: Some(error),
                    r#type: FsWriteFileResult::TYPE.to_string(),
                }));
                return;
            }
            let request_id = command.request_id.clone();
            let pending = match table.get_mut(&key) {
                Some(existing) => existing,
                None => {
                    let fresh = self.new_pending(key.clone(), ctx.clone(), &request_id);
                    table.entry(key.clone()).or_insert(fresh)
                }
            };
            pending.command = Some(command);
            pending.ctx = ctx;
        }
        self.complete_write(&key).await;
    }

    fn new_pending(
        &self,
        key: String,
        ctx: Arc<dyn ReplyContext>,
        request_id: &str,
    ) -> PendingWrite {
        let weak = Arc::downgrade(&self.inner);
        let ttl = self.inner.pending_write_ttl;
        let timer_key = key;
        let timer = tokio::spawn(async move {
            tokio::time::sleep(ttl).await;
            if let Some(inner) = weak.upgrade() {
                FsManager { inner }.expire_pending(&timer_key);
            }
        });
        PendingWrite {
            request: self.inner.requests.begin(request_id, ctx.connection_id()),
            ctx,
            chunks: BTreeMap::new(),
            final_seq: None,
            max_seq: -1,
            bytes: 0,
            rejected: None,
            command: None,
            timer,
        }
    }

    /// The TTL fired. Answer if there is anyone to answer — a transfer whose command never arrived
    /// has no `machineId` to address a reply with, and a reply that fails validation is worse than
    /// silence. When the command *is* here, saying so is the difference between a client that
    /// retries and one that waits forever.
    fn expire_pending(&self, key: &str) {
        let Some(pending) = self.take_pending(key) else {
            return;
        };
        let Some(command) = &pending.command else {
            return;
        };
        let error = fs_denial(FsDenialReason::Incomplete, Some(&command.path), "ETIMEDOUT");
        pending
            .ctx
            .reply(DaemonEvent::FsWriteFileResult(FsWriteFileResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute_or_echo(self.inner.flavor, &command.path),
                bytes: None,
                mtime: None,
                error: Some(flatten(&error)),
                error_detail: Some(error),
                r#type: FsWriteFileResult::TYPE.to_string(),
            }));
    }

    /// Remove an entry and release everything it holds. The returned value still carries the
    /// context, so a refusal can be *addressed* after the entry is gone.
    fn take_pending(&self, key: &str) -> Option<PendingWrite> {
        let pending = self.inner.pending_writes.lock().unwrap().remove(key)?;
        pending.timer.abort();
        pending.request.finish();
        Some(pending)
    }

    fn drop_pending(&self, key: &str) {
        drop(self.take_pending(key));
    }

    /// Run the write once the command and every chunk up to `final` are present.
    async fn complete_write(&self, key: &str) {
        let pending = {
            let table = self.inner.pending_writes.lock().unwrap();
            let Some(p) = table.get(key) else { return };
            // The command carries the `machineId` every reply needs, so nothing can be answered
            // before it arrives — including a refusal.
            if p.command.is_none() {
                return;
            }
            if p.rejected.is_none() {
                // O(1): indices are unique keys and none exceeds `max_seq`, so "every index up to
                // final_seq is present" is exactly "max_seq is final_seq and there are
                // final_seq + 1 of them".
                let Some(final_seq) = p.final_seq else { return };
                if p.max_seq != final_seq {
                    return;
                }
                if p.chunks.len() as i64 != final_seq + 1 {
                    return; // a gap: wait for the missing frame
                }
            }
            drop(table);
            match self.take_pending(key) {
                Some(p) => p,
                None => return,
            }
        };
        if pending.request.cancelled() {
            return;
        }
        let command = pending.command.as_ref().expect("checked above");
        let ctx = pending.ctx.as_ref();
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let reply = |error: Option<FsError>, ok: Option<(usize, Option<f64>)>| {
            let (bytes, mtime) = match ok {
                Some((b, m)) => (Some(b as f64), m),
                None => (None, None),
            };
            ctx.reply(DaemonEvent::FsWriteFileResult(FsWriteFileResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute.clone(),
                bytes,
                mtime,
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsWriteFileResult::TYPE.to_string(),
            }));
        };
        if let Some(rejected) = &pending.rejected {
            let mut error = rejected.clone();
            error.path = Some(absolute.clone());
            reply(Some(error), None);
            return;
        }
        let decision = match self
            .authorize_path(&command.path, &absolute, FsAccess::Write, ctx)
            .await
        {
            Ok(d) => d,
            Err(d) => {
                reply(Some(*d), None);
                return;
            }
        };
        // Re-checked after the awaits above: `authorize_path` yields, and a cancel or a disconnect
        // in that window means the caller is gone and the file must not be touched.
        if pending.request.cancelled() {
            return;
        }

        let payload = concat(&pending.chunks, pending.final_seq.unwrap_or(-1));
        if let Some(expected) = command.bytes {
            if expected != payload.len() as f64 {
                // Refuse rather than half-apply: a truncated write that reports success is worse
                // than one that reports failure, because the file on disk is now wrong and nobody
                // knows.
                reply(
                    Some(errno(
                        "EINVAL",
                        format!(
                            "EINVAL: expected {expected} bytes, received {}",
                            payload.len()
                        ),
                        &absolute,
                    )),
                    None,
                );
                return;
            }
        }
        if command.create == Some(false) && !path_exists(&absolute).await {
            // Racy by construction — someone may create it in this gap — but the race is benign:
            // the caller asked not to create the file, and losing the race means it now exists and
            // gets written, which is what `create: false` was asking for.
            reply(
                Some(errno(
                    "ENOENT",
                    format!("ENOENT: no such file or directory, open '{absolute}'"),
                    &absolute,
                )),
                None,
            );
            return;
        }
        // Open without truncating first so open-handle device+inode verification (#996 §3) runs
        // before a single byte of an existing file (e.g. a hard link into `~/.cadre` or a swapped
        // symlink) can be truncated or overwritten.
        let exclusive = command.overwrite == Some(false);
        let (mut file, created_new) = match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&absolute)
            .await
        {
            Ok(f) => (f, true),
            Err(err) if !exclusive && err.kind() == std::io::ErrorKind::AlreadyExists => {
                match tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(&absolute)
                    .await
                {
                    Ok(f) => (f, false),
                    Err(open_err) => {
                        reply(Some(fs_error_from(&open_err, &absolute, "open")), None);
                        return;
                    }
                }
            }
            Err(err) => {
                reply(Some(fs_error_from(&err, &absolute, "open")), None);
                return;
            }
        };
        if let Some(authorizer) = &self.inner.authorizer {
            let open_meta = match file.metadata().await {
                Ok(m) => m,
                Err(err) => {
                    drop(file);
                    if created_new {
                        let _ = tokio::fs::remove_file(&absolute).await;
                    }
                    reply(Some(fs_error_from(&err, &absolute, "fstat")), None);
                    return;
                }
            };
            if let Err(reason) = authorizer.verify_open_file(&decision, &open_meta).await {
                drop(file);
                if created_new {
                    let _ = tokio::fs::remove_file(&absolute).await;
                }
                reply(Some(denial(reason, &absolute)), None);
                return;
            }
        }
        let written: std::io::Result<()> = async {
            use tokio::io::AsyncWriteExt as _;
            if !created_new {
                file.set_len(0).await?;
            }
            file.write_all(&payload).await?;
            file.flush().await
        }
        .await;
        match written {
            Ok(()) => {
                let mtime = file
                    .metadata()
                    .await
                    .ok()
                    .and_then(|m| system_time_ms(m.modified().ok()));
                reply(None, Some((payload.len(), mtime)));
            }
            Err(err) => reply(Some(fs_error_from(&err, &absolute, "open")), None),
        }
    }

    async fn mkdir(&self, command: &FsMkdirCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let done = |error: Option<FsError>| {
            DaemonEvent::FsMkdirResult(FsMkdirResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute.clone(),
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsMkdirResult::TYPE.to_string(),
            })
        };
        if let Some(d) = self
            .refuse_path(&command.path, &absolute, FsAccess::Write, ctx)
            .await
        {
            return done(Some(d));
        }
        let created = if command.recursive == Some(false) {
            tokio::fs::create_dir(&absolute).await
        } else {
            tokio::fs::create_dir_all(&absolute).await
        };
        match created {
            Ok(()) => done(None),
            Err(err) => done(Some(fs_error_from(&err, &absolute, "mkdir"))),
        }
    }

    async fn remove(&self, command: &FsDeleteCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let absolute = absolute_or_echo(self.inner.flavor, &command.path);
        let done = |error: Option<FsError>| {
            DaemonEvent::FsDeleteResult(FsDeleteResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                path: absolute.clone(),
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsDeleteResult::TYPE.to_string(),
            })
        };
        if let Some(d) = self
            .refuse_path(&command.path, &absolute, FsAccess::Write, ctx)
            .await
        {
            return done(Some(d));
        }
        let link = match tokio::fs::symlink_metadata(&absolute).await {
            Ok(m) => m,
            Err(err) => return done(Some(fs_error_from(&err, &absolute, "lstat"))),
        };
        let removed = if link.is_dir() {
            // `remove_dir` and not a recursive remove, because a non-empty directory must fail with
            // ENOTEMPTY rather than succeed quietly — the client seam says so explicitly.
            if command.recursive == Some(true) {
                tokio::fs::remove_dir_all(&absolute).await
            } else {
                tokio::fs::remove_dir(&absolute).await
            }
        } else {
            tokio::fs::remove_file(&absolute).await // a symlink is unlinked, never followed
        };
        match removed {
            Ok(()) => done(None),
            Err(err) => done(Some(fs_error_from(&err, &absolute, "unlink"))),
        }
    }

    async fn rename(&self, command: &FsRenameCmd, ctx: &dyn ReplyContext) -> DaemonEvent {
        let flavor = self.inner.flavor;
        let from = absolute_or_echo(flavor, &command.from);
        let to = absolute_or_echo(flavor, &command.to);
        let done = |error: Option<FsError>| {
            DaemonEvent::FsRenameResult(FsRenameResult {
                request_id: command.request_id.clone(),
                machine_id: command.machine_id.clone(),
                from: from.clone(),
                to: to.clone(),
                error: error.as_ref().map(flatten),
                error_detail: error,
                r#type: FsRenameResult::TYPE.to_string(),
            })
        };
        // Both ends are writes, and both are checked: a move is a delete at one path and a create
        // at the other, so a grant covering only one of them is not a grant to move between them.
        let denial = match self
            .refuse_path(&command.from, &from, FsAccess::Write, ctx)
            .await
        {
            Some(d) => Some(d),
            None => {
                self.refuse_path(&command.to, &to, FsAccess::Write, ctx)
                    .await
            }
        };
        if let Some(d) = denial {
            return done(Some(d));
        }
        if command.overwrite != Some(true)
            && !is_self_rename(&from, &to).await
            && path_exists(&to).await
        {
            return done(Some(errno(
                "EEXIST",
                format!("EEXIST: file already exists, rename '{from}' -> '{to}'"),
                &to,
            )));
        }
        match tokio::fs::rename(&from, &to).await {
            Ok(()) => done(None),
            Err(err) => done(Some(fs_error_from(&err, &to, "rename"))),
        }
    }

    /* ---------------------------------------------------------------- *
     * Policy
     * ---------------------------------------------------------------- */

    /// Like [`Self::refuse_path`], returning the [`FsDecision::Allowed`] on success so open-handle
    /// identity verification (#996 §3) can confirm the opened descriptor against its grant.
    async fn authorize_path(
        &self,
        raw: &str,
        absolute: &str,
        access: FsAccess,
        ctx: &dyn ReplyContext,
    ) -> Result<FsDecision, Box<FsError>> {
        if let Some(refusal) = self.refuse_relative(raw) {
            return Err(Box::new(refusal));
        }
        let Some(authorizer) = &self.inner.authorizer else {
            return Err(Box::new(denial(FsDenialReason::NoPolicy, absolute)));
        };
        match authorizer
            .authorize(&requester_of(ctx), absolute, access)
            .await
        {
            decision @ FsDecision::Allowed { .. } => Ok(decision),
            FsDecision::Denied { reason, .. } => Err(Box::new(denial(reason, absolute))),
        }
    }

    /// The single choke point for the root-scoped operations: the relative-path guard and the
    /// authorization check, in that order.
    async fn refuse_path(
        &self,
        raw: &str,
        absolute: &str,
        access: FsAccess,
        ctx: &dyn ReplyContext,
    ) -> Option<FsError> {
        self.authorize_path(raw, absolute, access, ctx)
            .await
            .err()
            .map(|e| *e)
    }

    /// Root-scoped operations take absolute paths only.
    ///
    /// A relative path has no meaning across a wire — the daemon's process cwd is not something the
    /// caller knows, and resolving against it would answer a question nobody asked. Refusing before
    /// any resolution also keeps that cwd out of the reply: a denial for `"x"` echoes `"x"`, not
    /// the daemon's working directory with `x` on the end.
    fn refuse_relative(&self, path: &str) -> Option<FsError> {
        match paths::classify(self.inner.flavor, path) {
            PathKind::Absolute => None,
            PathKind::Relative => Some(errno(
                "EINVAL",
                format!("EINVAL: path must be absolute, got '{path}'"),
                path,
            )),
            PathKind::Unsupported(why) => Some(errno(
                "EINVAL",
                format!("EINVAL: {why}, got '{path}'"),
                path,
            )),
        }
    }

    /// Browse is scoped only for callers who are not the machine's owner.
    ///
    /// The owner browsing their own machine is the directory picker, which must reach a project
    /// before that project can become a root; scoping it would make adding one impossible.
    /// Everyone else — every relay principal — sees names only inside their grants.
    async fn refuse_browse(&self, path: &str, ctx: &dyn ReplyContext) -> Option<FsError> {
        let Some(authorizer) = &self.inner.authorizer else {
            // Unrestricted browsing is the behaviour that predates D2, and it is kept so a client
            // built before this change still works. It is *not* what a shared machine should do,
            // and a remote caller reaching it means the composition root never installed a policy —
            // say so, once per process, rather than leaving it to be discovered.
            if crate::authorizer::is_relay_connection(ctx.connection_id())
                && !self.inner.warned_unpoliced.swap(true, Ordering::SeqCst)
            {
                (self.inner.log)(
                    "[cadred:fs] a relay caller is browsing this machine with no filesystem policy \
                     configured: every directory is listable. Pass FsManager an FsAuthorizer to \
                     scope it to the granted roots (D2).",
                );
            }
            return None;
        };
        let requester = requester_of(ctx);
        if authorizer.role_of(&requester) == Some(cadre_protocol::generated::Role::Owner) {
            return None;
        }
        match authorizer.authorize(&requester, path, FsAccess::Read).await {
            FsDecision::Allowed { .. } => None,
            FsDecision::Denied { reason, .. } => Some(denial(reason, path)),
        }
    }

    /// The caller's grants when their browsing is root-scoped, `None` when it is not.
    fn scoped_roots_for(&self, ctx: &dyn ReplyContext) -> Option<Vec<FsRoot>> {
        let authorizer = self.inner.authorizer.as_ref()?;
        let requester = requester_of(ctx);
        if authorizer.role_of(&requester) == Some(cadre_protocol::generated::Role::Owner) {
            return None;
        }
        Some(
            authorizer
                .roots_for(&requester)
                .into_iter()
                .map(|grant| {
                    let fallback = paths::basename(self.inner.flavor, &grant.path);
                    FsRoot {
                        name: grant.name.unwrap_or(if fallback.is_empty() {
                            grant.path.clone()
                        } else {
                            fallback
                        }),
                        path: grant.path,
                        kind: Some(grant.kind.as_str().to_string()),
                        id: Some(grant.id),
                    }
                })
                .collect(),
        )
    }
}

/// Doom a transfer: free its bytes now, keep the entry so the caller gets an answer.
fn reject(pending: &mut PendingWrite, error: FsError) {
    pending.chunks.clear();
    pending.bytes = 0;
    pending.rejected = Some(error);
}

/// Copy a payload out of whatever buffer it arrived in, before parking it.
///
/// **The one place a `Bytes` must not be kept as-is**, and the reason is the property that makes it
/// worth taking in the first place: a `Bytes` produced by `cadre_transport::decode_binary_frame` is
/// a *slice* of the whole inbound message, and it keeps that message alive for as long as the slice
/// lives — the frame prefix and a header of up to 64 KiB along with it. A pending write holds its
/// chunks for up to the transfer TTL while `pending.bytes` charges only `payload.len()`, so parking
/// the slice would make the byte ceiling and the transfer count describe something other than the
/// memory actually held: 65 536 one-byte chunks (the `MAX_CHUNK_SEQ` bound) each carrying a fat
/// header would be charged 65 KiB and retain up to 4 GiB.
///
/// `cadre_webrtc::chunking::BinaryChunkReassembler::accept` reached the same conclusion for its own
/// group table and copies there for the same stated reason; this is that rule, applied to the
/// second buffering table in the daemon.
///
/// What this does **not** undo is the change that introduced it. The copy this crate used to force
/// was at the seam (`cadred`'s `handle_binary` did `payload.to_vec()`), so it ran for every frame
/// and was then cloned again into this table — two copies. One remains, and it happens only where a
/// payload stops being transient.
fn detach(payload: &Bytes) -> Bytes {
    Bytes::copy_from_slice(payload)
}

fn pending_key(connection_id: &str, request_id: &str) -> String {
    format!("{connection_id}{KEY_SEP}{request_id}")
}

fn count_pending_for(table: &HashMap<String, PendingWrite>, connection_id: &str) -> usize {
    let prefix = format!("{connection_id}{KEY_SEP}");
    table.keys().filter(|k| k.starts_with(&prefix)).count()
}

fn concat(chunks: &BTreeMap<i64, Bytes>, final_seq: i64) -> Vec<u8> {
    let mut out = Vec::new();
    for seq in 0..=final_seq {
        if let Some(part) = chunks.get(&seq) {
            out.extend_from_slice(part);
        }
    }
    out
}

/// The absolute form of a path, or the path untouched when it is not absolute.
///
/// Never resolves a relative path: the root-scoped operations refuse those outright
/// ([`FsManager::refuse_relative`]), and resolving one against the daemon's process cwd only to
/// refuse it would put that cwd in the reply.
fn absolute_or_echo(flavor: Flavor, path: &str) -> String {
    match paths::classify(flavor, path) {
        PathKind::Absolute => paths::lexical_resolve(flavor, path),
        PathKind::Relative | PathKind::Unsupported(_) => path.to_string(),
    }
}

/// Absent means **absent**, not "we could not tell". Any error other than "not found" is reported
/// as present, so an unreadable target is never mistaken for a free name and overwritten.
async fn path_exists(path: &str) -> bool {
    match tokio::fs::symlink_metadata(path).await {
        Ok(_) => true,
        Err(err) => err.kind() != io::ErrorKind::NotFound,
    }
}

/// True when "the target already exists" is really "the target *is* the source" — a case-only
/// rename on a case-insensitive filesystem, which the client seam calls out as a legitimate move
/// rather than a clash.
///
/// # Where this is weaker than the TypeScript, and why
///
/// Node decides identity by `(dev, ino)` and falls back to the name comparison only when `ino` is
/// 0. Rust's `std::fs::Metadata` exposes `ino`/`dev` on Unix (`MetadataExt`) but on Windows the
/// equivalents (`file_index`, `volume_serial_number`) are documented to return `None` unless the
/// metadata came from an open `File` handle — which would mean opening both paths, and opening the
/// *target* of a rename that is meant to fail with EEXIST is a side effect the check exists to
/// avoid. So Windows uses the same name comparison the TypeScript falls back to there anyway, and
/// Unix keeps the exact `(dev, ino)` test, which is where it matters: on a case-*sensitive*
/// filesystem `a.txt` and `A.TXT` are two different files and `overwrite: false` must refuse.
async fn is_self_rename(from: &str, to: &str) -> bool {
    if from == to {
        return true;
    }
    if !from.eq_ignore_ascii_case(to) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (source, target) = futures::future::join(
            tokio::fs::symlink_metadata(from),
            tokio::fs::symlink_metadata(to),
        )
        .await;
        let (Ok(source), Ok(target)) = (source, target) else {
            return false;
        };
        source.ino() == target.ino() && source.dev() == target.dev()
    }
    #[cfg(not(unix))]
    {
        // Case-insensitive equality is the only signal left; see the doc comment.
        true
    }
}

/// Fold the stat into the listing (decisions doc §2.2, condition 2).
///
/// Concurrently, because that is the entire point: each `metadata` call lands on the blocking pool,
/// where an `.await` in a loop would serialise them — the TypeScript measured 2000 pipelined stats
/// at 53 ms against 234 ms sequential. A per-entry failure leaves `size`/`mtime` unset rather than
/// failing the listing; a file can disappear between the read_dir and the stat, and a listing that
/// dies because of one of them is worse than one that omits its size.
async fn fill_stats(entries: &mut [FsEntry], links: &[String], follow_links: bool) {
    let results = futures::future::join_all(entries.iter().map(|entry| {
        let path = entry.path.clone();
        // A link the caller may not follow is described by itself, not by its target.
        let use_lstat = !follow_links && links.contains(&path);
        async move {
            let meta = if use_lstat {
                tokio::fs::symlink_metadata(&path).await
            } else {
                tokio::fs::metadata(&path).await
            };
            meta.ok()
                .map(|m| (m.len() as f64, system_time_ms(m.modified().ok())))
        }
    }))
    .await;
    for (entry, result) in entries.iter_mut().zip(results) {
        if let Some((size, mtime)) = result {
            entry.size = Some(size);
            entry.mtime = mtime;
        }
    }
}

fn system_time_ms(t: Option<SystemTime>) -> Option<f64> {
    t?.duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as f64)
}

/// Stand-in for `String.prototype.localeCompare`.
///
/// **Not the same function.** Node's is ICU collation, which orders `a` before `B` and applies
/// locale rules this cannot reproduce without an ICU dependency an order of magnitude larger than
/// this crate. What is reproduced is the property the listing depends on and the tests assert:
/// case-insensitive primary ordering, with the exact bytes as a deterministic tiebreak so the sort
/// is total. A directory containing names that differ only by accent or script will order
/// differently here than in the TypeScript daemon; nothing depends on that ordering but a human
/// reading the list.
fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    let folded = a.to_lowercase().cmp(&b.to_lowercase());
    if folded != std::cmp::Ordering::Equal {
        return folded;
    }
    a.cmp(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A parked chunk must not point into the buffer the frame arrived in.
    ///
    /// The property, not the call: `Bytes` keeps its whole parent allocation alive for as long as
    /// any slice of it lives, so a table that holds slices holds far more than it charges for. The
    /// assertion is on the *address*, because that is the only observable difference between a
    /// clone and a copy — a `clone()` here passes every value comparison and every length check
    /// while pinning a megabyte per byte stored.
    ///
    /// Watched failing with `detach` returning `payload.clone()`.
    #[test]
    fn a_parked_chunk_does_not_alias_the_buffer_the_frame_arrived_in() {
        // The shape `decode_binary_frame` produces: one received message, of which the payload is
        // the tail slice.
        let message = Bytes::from(vec![9u8; 64 * 1024]);
        let payload = message.slice(65_000..65_010);
        assert!(
            ptr_within(&payload, &message),
            "the fixture is not a slice of the message, so it proves nothing"
        );

        let parked = detach(&payload);
        assert_eq!(parked.as_ref(), payload.as_ref(), "the bytes are unchanged");
        assert!(
            !ptr_within(&parked, &message),
            "a parked chunk still points into the transport's buffer, pinning all {} bytes of it",
            message.len()
        );
    }

    fn ptr_within(part: &Bytes, whole: &Bytes) -> bool {
        let base = whole.as_ptr() as usize;
        let at = part.as_ptr() as usize;
        (base..base + whole.len()).contains(&at)
    }
}
