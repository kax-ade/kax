//! `session.history`, wired — finding the transcript, authorizing the read, and both dispatch
//! surfaces.
//!
//! The window reader itself is [`cadre_adapter::history`] and knows nothing about a daemon: hand it
//! a path, a vendor and a byte budget and it resolves one page. Everything that reader cannot know
//! lives here, and it is deliberately the *same* everything [`crate::search`] supplies — the two
//! commands ask the same question of the machine ("where is this session's transcript, and may this
//! caller read it") and answering it twice differently is how two surfaces drift apart.
//!
//! # Target resolution: the index first, then a vendor-root walk
//!
//! Both sources [`crate::search`] uses, in the same order and for the same reasons:
//!
//! 1. **The mirror's index** ([`crate::search::MirrorIndex`]), which discovery already keeps as
//!    transcript path → session id → mtime for every human-started session. One `HashMap` lookup.
//! 2. **`LocateTranscript`**, for the sessions discovery deliberately excludes — the ones CADRE
//!    spawned, whose transcript path goes to `claimed_paths` rather than to `tracked`.
//!
//! There is **no third tier over the replay rings**, and its absence is the point of the feature:
//! the ring is what the client already has. A session with no file on disk has no history older
//! than the ring, so the honest answer is an empty window rather than a second copy of the events
//! the client is already rendering.
//!
//! # The scan is blocking, and belongs off the runtime
//!
//! [`cadre_adapter::history::read_window`] is a seek, a read of up to 8 MiB, and then JSON parsing
//! and thread reconstruction over it — CPU-bound after the read, exactly as the search engine is
//! (`cadre_adapter::search`'s header states the reasoning). So it goes through `spawn_blocking`
//! rather than interleaving with the daemon's own event pumps.
//!
//! # Authorization is machine-level and scoped to the receiving binding
//!
//! Use the receiving binding's owner and shares, as project reads do.
//! The machine-role gate still holds: `effective_role` cannot deny a
//! read, and `admit_sharee` publishes a key for every session the machine owns, so there is no
//! principal that holds one session's key and not the rest. Deriving a second, subtly different
//! answer for a second read command is how the two surfaces come to disagree about who may read.
//!
//! # Both dispatch paths, because a missed one is silent
//!
//! `SessionManager::handle` ends in `_ => {}`. An unwired command is not an error the client can
//! see — it is a request nobody answers, which the client reports as the machine timing out. So
//! this is routed twice, from [`RelayHistoryHost`] on the relay chain and from `DaemonHost` on the
//! local socket, and both call the same [`HistoryService`].

use std::path::PathBuf;
use std::sync::Arc;

use cadre_adapter::history::{
    read_window, HistoryCursor, HistoryError, HistoryRequest, HistoryWindow, HISTORY_MAX_BYTES_MAX,
    HISTORY_MAX_LINES_MAX,
};
use cadre_daemon::archive::LocateTranscript;
use cadre_daemon::SessionManager;
use cadre_forwarder::host::{BoxFuture, ForwarderHost};
use cadre_forwarder::Caller;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, SessionHistoryCmd, SessionHistoryResult, SessionTaskOutputCmd,
    SessionTaskOutputResult, VcsDiffCmd, VcsDiffResult, VcsRemoteCmd, VcsRemoteResult,
    VcsSummaryCmd, VcsSummaryResult, Vendor,
};
use cadre_transport::{EventHandler, Subscription};

use crate::git_view::GitView;
use crate::projects::ProjectRoleResolver;
use crate::search::MirrorIndex;
use crate::task_output;

/* ------------------------------------------------------------------ *
 * The service
 * ------------------------------------------------------------------ */

/// Answers one `session.history`. Shared by both dispatch surfaces.
///
/// Holds no machine id, exactly as [`crate::search::SearchService`] holds none: the reply echoes
/// `cmd.machine_id`, which is what lets one instance serve every relay binding and the local socket
/// at once.
type RoundIndexBuildOutcome = Result<Arc<Vec<crate::round_history::IndexedRound>>, String>;
type RoundIndexInflightMap = Arc<
    std::sync::Mutex<
        std::collections::HashMap<
            RoundIndexBuildKey,
            tokio::sync::watch::Receiver<Option<RoundIndexBuildOutcome>>,
        >,
    >,
>;
type OpeningInflightMap =
    Arc<std::sync::Mutex<std::collections::HashMap<String, (usize, Arc<tokio::sync::Notify>)>>>;

/// RAII guard keeping a session's in-flight `recent:opening` read visible to concurrent
/// `session.attach` calls until the opening reply has been handed to the outbound transport.
pub struct OpeningReadGuard {
    map: OpeningInflightMap,
    session_id: String,
}

impl Drop for OpeningReadGuard {
    fn drop(&mut self) {
        let notify = {
            let mut map = self
                .map
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((count, notify)) = map.get_mut(&self.session_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    let notify = Arc::clone(notify);
                    map.remove(&self.session_id);
                    Some(notify)
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(notify) = notify {
            notify.notify_waiters();
        }
    }
}

pub struct HistoryService {
    rewind_media_authorizer: std::sync::RwLock<Option<Arc<cadre_fs::FsAuthorizer>>>,
    round_indexes: Arc<std::sync::Mutex<std::collections::HashMap<PathBuf, RoundIndexCache>>>,
    round_index_inflight: RoundIndexInflightMap,
    opening_inflight: OpeningInflightMap,
    manager: SessionManager,
    locate: Arc<dyn LocateTranscript>,
    index: Arc<MirrorIndex>,
    /// Where Claude's `claude/<slug>/<sessionId>/tasks/` tree is rooted — the machine's temp
    /// directory in production, a scratch directory in tests. See [`crate::task_output`].
    task_output_root: PathBuf,
    /// The git reader behind `vcs.summary` / `vcs.diff` / `vcs.remote`. Held rather than built per
    /// call so a test can drive it with a scripted runner; see [`crate::git_view`].
    git: GitView,
    /// The reader behind `vcs.status`, set late by the composition root once the project manager and
    /// the plugin host exist. Unset answers "unavailable", never a guess. See [`crate::vcs_status`].
    vcs_status: std::sync::OnceLock<Arc<crate::vcs_status::VcsStatusReader>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RoundIndexBuildKey {
    path: PathBuf,
    session: String,
    vendor: Vendor,
    size: u64,
    modified: Option<std::time::SystemTime>,
    attributions: (usize, Option<(String, String, String)>),
}

struct RoundIndexCache {
    bytes: usize,
    session: String,
    vendor: Vendor,
    size: u64,
    modified: Option<std::time::SystemTime>,
    /// Which remembered attribution rows the index was built with. See `rounds`.
    attributions: (usize, Option<(String, String, String)>),
    /// A recency stamp set on every hit and on every insert, so eviction can drop the entry nobody
    /// has asked for rather than the whole cache. See [`next_stamp`] and [`evict_round_index`].
    used: u64,
    rounds: Arc<Vec<crate::round_history::IndexedRound>>,
}

/// Bytes of built round indexes this daemon keeps before it starts dropping entries.
const ROUND_INDEX_CACHE_MAX_BYTES: usize = 128 * 1024 * 1024;
/// How many conversations' round indexes are remembered at once.
const ROUND_INDEX_CACHE_MAX_ENTRIES: usize = 8;

/// The next recency stamp: one past the highest in the cache.
///
/// **Derived from the entries rather than held in a counter on the service, and that is safe only
/// because a stamp is only ever compared against other stamps in the same map.** Restarting at 1
/// when the cache empties is harmless for the same reason — an empty map has nothing to compare
/// against. Saturating rather than wrapping, so a stamp can never go *backwards* and turn the most
/// recently used entry into the coldest one.
fn next_stamp(cache: &std::collections::HashMap<PathBuf, RoundIndexCache>) -> u64 {
    cache
        .values()
        .map(|entry| entry.used)
        .max()
        .unwrap_or(0)
        .saturating_add(1)
}

/// Make room for an entry of `incoming` bytes by dropping the **least recently used** ones.
///
/// This used to be `cache.clear()` the moment the map held [`ROUND_INDEX_CACHE_MAX_ENTRIES`] entries
/// or [`ROUND_INDEX_CACHE_MAX_BYTES`], which threw away seven good indexes to insert the eighth — and
/// because a live session's file grows, so its entry misses on every append anyway, a reader cycling
/// between a handful of long conversations paid a whole-transcript rebuild on nearly every open.
///
/// `used` orders the entries. A *hit* stamps the entry it was answered from, so an entry somebody
/// keeps reopening stays; a stamp only on insert would make this insertion-order eviction wearing an
/// LRU's name. A miss does not stamp: the entry it found is about to be replaced.
fn evict_round_index(
    cache: &mut std::collections::HashMap<PathBuf, RoundIndexCache>,
    incoming: usize,
) {
    while cache.len() >= ROUND_INDEX_CACHE_MAX_ENTRIES
        || cache.values().map(|entry| entry.bytes).sum::<usize>() + incoming
            > ROUND_INDEX_CACHE_MAX_BYTES
    {
        let Some(coldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.used)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        cache.remove(&coldest);
    }
}

/// Put a freshly built index for `path` into the cache, making room for it first.
///
/// **The entry this replaces goes before eviction runs, or eviction counts it twice.** `insert`
/// overwrites a key rather than growing the map, so with the stale entry still present a rebuild of
/// an already-cached conversation evicted an unrelated one — and, with the stale bytes still summed
/// into the total, could evict more than one.
fn admit_round_index(
    cache: &mut std::collections::HashMap<PathBuf, RoundIndexCache>,
    path: PathBuf,
    mut entry: RoundIndexCache,
) {
    cache.remove(&path);
    evict_round_index(cache, entry.bytes);
    entry.used = next_stamp(cache);
    cache.insert(path, entry);
}

impl std::fmt::Debug for HistoryService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HistoryService").finish_non_exhaustive()
    }
}

impl HistoryService {
    pub fn set_rewind_media_authorizer(&self, authorizer: Arc<cadre_fs::FsAuthorizer>) {
        *self
            .rewind_media_authorizer
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(authorizer);
    }

    #[must_use]
    pub fn new(
        manager: SessionManager,
        locate: Arc<dyn LocateTranscript>,
        index: Arc<MirrorIndex>,
    ) -> Arc<Self> {
        Self::with_task_output_root(manager, locate, index, std::env::temp_dir())
    }

    /// [`Self::new`] with Claude's task-output tree rooted somewhere other than the machine's temp
    /// directory. Tests use it; production has exactly one root, the one Claude writes to.
    #[must_use]
    pub fn with_task_output_root(
        manager: SessionManager,
        locate: Arc<dyn LocateTranscript>,
        index: Arc<MirrorIndex>,
        task_output_root: PathBuf,
    ) -> Arc<Self> {
        Arc::new(Self {
            rewind_media_authorizer: std::sync::RwLock::new(None),
            round_indexes: Arc::default(),
            round_index_inflight: Arc::default(),
            opening_inflight: Arc::default(),
            git: GitView::new(),
            index,
            locate,
            manager,
            task_output_root,
            vcs_status: std::sync::OnceLock::new(),
        })
    }

    /// Install the `vcs.status` reader. A second call is ignored: there is one per daemon.
    pub fn set_vcs_status(&self, reader: Arc<crate::vcs_status::VcsStatusReader>) {
        let _ = self.vcs_status.set(reader);
    }

    /// `vcs.status` for a caller already allowed to ask about this root.
    pub async fn vcs_status(
        &self,
        request: &cadre_protocol::generated::VcsStatusRequest,
    ) -> cadre_protocol::generated::VcsStatusResult {
        match self.vcs_status.get() {
            Some(reader) => reader.status(request).await,
            None => crate::vcs_status::VcsStatusReader::refusal(
                request,
                "This machine cannot read VCS status.",
            ),
        }
    }

    /// `root` canonicalized, when a relay principal may ask `vcs.status` about it: inside a
    /// registered project or worktree, or a live session's folder. See [`crate::vcs_status`].
    #[must_use]
    pub fn vcs_status_contained(&self, root: &str) -> Option<String> {
        self.vcs_status_contained_within(root, None)
    }

    /// [`Self::vcs_status_contained`], counting only the session folders in `scope` when there is
    /// one (#203): a relay binding may ask about its own sessions' folders, not another account's.
    /// Projects and worktrees still count machine-wide -- the project list is not per account yet
    /// (the remaining #203 SB work).
    pub fn vcs_status_contained_within(
        &self,
        root: &str,
        scope: Option<&std::collections::HashSet<String>>,
    ) -> Option<String> {
        let reader = self.vcs_status.get()?;
        let mut seen = std::collections::HashSet::new();
        let sessions: Vec<String> = self
            .manager
            .list_session_summaries()
            .into_iter()
            .filter(|session| scope.is_none_or(|scope| scope.contains(&session.session_id)))
            .map(|session| session.cwd)
            .filter(|cwd| !cwd.is_empty() && seen.insert(cwd.clone()))
            .collect();
        reader
            .contained(root, &sessions)
            .map(|path| path.to_string_lossy().into_owned())
    }

    /// [`Self::with_task_output_root`], with the git reader supplied.
    ///
    /// The seam for the git commands, and it exists for the reason [`crate::git_view`]'s own runner
    /// does: the interesting cases are output a real `git` cannot be made to produce on demand — a
    /// truncated cap, a rename whose fields arrive in the other order. Nothing in production takes
    /// this path.
    #[must_use]
    pub fn with_git_view(
        manager: SessionManager,
        locate: Arc<dyn LocateTranscript>,
        index: Arc<MirrorIndex>,
        task_output_root: PathBuf,
        git: GitView,
    ) -> Arc<Self> {
        Arc::new(Self {
            rewind_media_authorizer: std::sync::RwLock::new(None),
            round_indexes: Arc::default(),
            round_index_inflight: Arc::default(),
            opening_inflight: Arc::default(),
            git,
            index,
            locate,
            manager,
            task_output_root,
            vcs_status: std::sync::OnceLock::new(),
        })
    }

    /// Read one window of a background shell's output (`session.taskOutput`).
    ///
    /// Answered here beside `session.history` because the first question is the same — where is
    /// this session's transcript — and the path to the output file is derived from that answer
    /// ([`crate::task_output::output_path`]). Only Claude writes such files; another vendor's
    /// session is refused with a reason rather than searched for one.
    pub async fn task_output(&self, cmd: &SessionTaskOutputCmd) -> SessionTaskOutputResult {
        let Some((transcript, vendor)) = self.target(&cmd.session_id).await else {
            return task_output_failed(cmd, "no transcript on this machine for that session");
        };
        if vendor != Vendor::Claude {
            return task_output_failed(cmd, "only a Claude session has background shells");
        }
        let path = match task_output::output_path(&self.task_output_root, &transcript, &cmd.task_id)
        {
            Ok(path) => path,
            Err(err) => return task_output_failed(cmd, &err.to_string()),
        };
        // A negative offset is refused, not read as "no offset": the wire's zod schema forbids it,
        // but a frame built by hand reaches this `i64` directly, and "the tail" is a different
        // request from the one made. (Raised by an independent review.)
        let offset = match cmd.offset {
            None => None,
            Some(o) => match u64::try_from(o) {
                Ok(o) => Some(o),
                Err(_) => {
                    return task_output_failed(
                        cmd,
                        &task_output::TaskOutputError::InvalidOffset.to_string(),
                    )
                }
            },
        };
        let max_bytes = clamp_u64(
            cmd.max_bytes,
            task_output::MAX_BYTES,
            task_output::MAX_BYTES_DEFAULT,
        );
        let root = self.task_output_root.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            task_output::read_window(&root, &path, offset, max_bytes)
        })
        .await;
        match outcome {
            Ok(Ok(window)) => SessionTaskOutputResult {
                error: None,
                machine_id: cmd.machine_id.clone(),
                offset: i64::try_from(window.offset).unwrap_or(i64::MAX),
                request_id: cmd.request_id.clone(),
                session_id: cmd.session_id.clone(),
                size: i64::try_from(window.size).unwrap_or(i64::MAX),
                task_id: cmd.task_id.clone(),
                text: window.text,
                r#type: SessionTaskOutputResult::TYPE.to_owned(),
            },
            Ok(Err(err)) => task_output_failed(cmd, &err.to_string()),
            Err(err) => {
                // Answered rather than dropped, for the reason `history` gives above.
                eprintln!("[cadre] the task output read panicked: {err}");
                task_output_failed(
                    cmd,
                    &task_output::TaskOutputError::Unreadable("panic".into()).to_string(),
                )
            }
        }
    }

    /// One session's git info (`vcs.summary`, `vcs.diff`, `vcs.remote`).
    ///
    /// Answered here beside `session.history` and `session.taskOutput` because the one thing all
    /// three need from the daemon is the same: **which directory is this session in**. The daemon
    /// derives it from its own roster ([`Self::cwd_of`]) rather than accepting one from the client,
    /// which is the decision `crate::task_output` records at length — a client that sends a path can
    /// ask about any directory on the machine; a client that sends a *session* asks about exactly
    /// the directories its sessions are in.
    ///
    /// The reading itself is [`crate::git_view`]'s and runs no git outside it.
    pub async fn vcs_summary(&self, cmd: &VcsSummaryCmd) -> VcsSummaryResult {
        let cwd = self.cwd_of(&cmd.session_id);
        // What the session's own transcript says it committed (#1134). Best-effort: a session with
        // no readable transcript still gets its summary, just without `sessionCommits`.
        let evidence = match self.target(&cmd.session_id).await {
            None => None,
            Some((path, vendor)) => tokio::task::spawn_blocking(move || {
                crate::session_commits::read_evidence(&path, vendor)
            })
            .await
            .ok()
            .flatten(),
        };
        self.git.summary_for_session(cmd, cwd, evidence).await
    }

    /// A session's normalized events from its own transcript, oldest first, and whether the read
    /// reached the start. `None` when the session has no readable transcript. For readers of
    /// session evidence outside this service (the forge plugins).
    pub async fn session_events(
        &self,
        session_id: &str,
    ) -> Option<(Vec<cadre_protocol::generated::SessionHistoryEvent>, bool)> {
        let (path, vendor) = self.target(session_id).await?;
        let attributions = self.manager.turn_attributions_for(session_id, vendor);
        let (mut events, complete, undated) = tokio::task::spawn_blocking(move || {
            let before = mtime_stamp(&path);
            let read = crate::session_commits::read_events(&path, vendor);
            let undated: Vec<String> = before.into_iter().chain(mtime_stamp(&path)).collect();
            read.map(|(events, complete)| (events, complete, undated))
        })
        .await
        .ok()
        .flatten()?;
        recover_attributions(&attributions, &mut events, &undated);
        Some((events, complete))
    }

    /// One diff (`vcs.diff`). See [`Self::vcs_summary`] for why the cwd comes from here.
    pub async fn vcs_diff(&self, cmd: &VcsDiffCmd) -> VcsDiffResult {
        let cwd = self.cwd_of(&cmd.session_id);
        self.git.diff(cmd, cwd).await
    }

    /// One session's remote and any open pull request (`vcs.remote`).
    pub async fn vcs_remote(&self, cmd: &VcsRemoteCmd) -> VcsRemoteResult {
        let cwd = self.cwd_of(&cmd.session_id);
        self.git.remote(cmd, cwd).await
    }

    /// The directory a session runs in, as the **roster** has it, or `None` when this daemon knows
    /// no such session.
    ///
    /// From [`SessionManager::search_roster`] rather than the transcript lookup, because it answers
    /// `cwd` for every published session including the ones discovery excluded — which is the same
    /// reason [`crate::search`] reaches for the same call. An **empty** `cwd` is `None`: the field
    /// is a `String` on the wire and a summary built without one would otherwise have `git -C ""`
    /// run against the daemon's own working directory, reporting the wrong repository's git.
    fn cwd_of(&self, session_id: &str) -> Option<String> {
        self.manager
            .search_roster()
            .into_iter()
            .find(|entry| entry.session_id == session_id)
            .map(|entry| entry.cwd)
            .filter(|cwd| !cwd.is_empty())
    }

    /// Mark a `recent:opening` request in flight until its reply has been enqueued on the
    /// outbound transport, so an immediately following `session.attach` replay burst does not
    /// queue hundreds of kilobytes of `session.event` frames ahead of the 3 KiB opening preview.
    #[must_use]
    pub fn begin_opening_read(
        &self,
        cmd: &cadre_protocol::generated::SessionRoundsCmd,
    ) -> Option<OpeningReadGuard> {
        if cmd.round_id.is_some()
            || cmd.cursor.as_deref() != Some(crate::round_history::OPENING_PREVIEW_CURSOR)
        {
            return None;
        }
        let mut map = self
            .opening_inflight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = map
            .entry(cmd.session_id.clone())
            .or_insert_with(|| (0, Arc::new(tokio::sync::Notify::new())));
        entry.0 = entry.0.saturating_add(1);
        Some(OpeningReadGuard {
            map: Arc::clone(&self.opening_inflight),
            session_id: cmd.session_id.clone(),
        })
    }

    /// Wait briefly for an in-flight `recent:opening` reply on `session_id` to enter the outbound
    /// transport before emitting a `session.attach` replay burst. Returns immediately when no
    /// opening read is in flight.
    pub async fn wait_opening_settled(&self, session_id: &str, timeout: std::time::Duration) {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notify = {
                let map = self
                    .opening_inflight
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                map.get(session_id).map(|(_, notify)| Arc::clone(notify))
            };
            let Some(notify) = notify else {
                return;
            };
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let still_inflight = {
                let map = self
                    .opening_inflight
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                map.get(session_id)
                    .is_some_and(|(_, current)| Arc::ptr_eq(current, &notify))
            };
            if !still_inflight {
                return;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return;
            }
        }
    }

    /// The index and detail pages share transcript lookup and authorization with history reads.
    pub async fn rounds(
        &self,
        cmd: &cadre_protocol::generated::SessionRoundsCmd,
    ) -> cadre_protocol::generated::SessionRoundsResult {
        let Some((path, vendor)) = self.target(&cmd.session_id).await else {
            return crate::round_history::failure(
                cmd,
                "no transcript on this machine for that session",
            );
        };
        let attributions = self.manager.turn_attributions_for(&cmd.session_id, vendor);
        let is_opening = cmd.round_id.is_none()
            && cmd.cursor.as_deref() == Some(crate::round_history::OPENING_PREVIEW_CURSOR);
        let metadata = match tokio::fs::metadata(&path).await {
            Ok(metadata) => metadata,
            Err(error) => return crate::round_history::failure(cmd, &error.to_string()),
        };
        let size = metadata.len();
        let modified = metadata.modified().ok();
        let attr_rev = attributions.revision();
        let build_key = RoundIndexBuildKey {
            path: path.clone(),
            session: cmd.session_id.clone(),
            vendor,
            size,
            modified,
            attributions: attr_rev.clone(),
        };

        // Single lock discipline (`round_index_inflight` -> `round_indexes`) eliminates the window
        // between missing the cache and joining an in-flight build. The producer owns both the
        // `InflightGuard` and `watch::Sender` inside `spawn_blocking`, so cancelling a lead caller
        // never strands waiters or allows duplicate scans while the blocking read is still running.
        const OPENING_CANONICAL_MAX_BYTES: u64 = 512 * 1024;
        enum Dispatch {
            Cached(Arc<Vec<crate::round_history::IndexedRound>>),
            OpeningPreview,
            Wait(tokio::sync::watch::Receiver<Option<RoundIndexBuildOutcome>>),
        }
        let dispatch = {
            let mut inflight = self
                .round_index_inflight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let (cached, previous) = {
                let mut cache = self
                    .round_indexes
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                // Stamp **after** validation, not before: a lookup that misses on size or mtime is
                // about to throw this entry away, and heating it up first would protect an entry that
                // no longer describes any file while eviction reached for a live one instead. Only a
                // hit — an entry this request can actually be answered from — counts as a use.
                let previous = cache
                    .get(&path)
                    .filter(|entry| entry.session == cmd.session_id && entry.vendor == vendor);
                // The remembered attributions are part of what the previews were built from: a turn
                // delivered after the index was cut must not keep its unattributed prompt (#1133).
                let current = previous
                    .filter(|entry| {
                        entry.size == size
                            && entry.attributions == attr_rev
                            && entry.modified == modified
                            && entry.session == cmd.session_id
                            && entry.vendor == vendor
                    })
                    .map(|entry| Arc::clone(&entry.rounds));
                let previous = previous.map(|entry| Arc::clone(&entry.rounds));
                if current.is_some() {
                    let stamp = next_stamp(&cache);
                    if let Some(entry) = cache.get_mut(&path) {
                        entry.used = stamp;
                    }
                }
                (current, previous)
            };
            if let Some(rounds) = cached {
                Dispatch::Cached(rounds)
            } else if is_opening && size > OPENING_CANONICAL_MAX_BYTES {
                // For short transcripts (<= 512 KiB) or already-cached indexes, answer
                // `recent:opening` directly with the canonical newest page (`recent:`). Large cold
                // transcripts stay bounded to the O(1) tail preview (`opening_preview`).
                Dispatch::OpeningPreview
            } else if let Some(rx) = inflight.get(&build_key) {
                Dispatch::Wait(rx.clone())
            } else {
                let (tx, rx) = tokio::sync::watch::channel(None);
                inflight.insert(build_key.clone(), rx.clone());
                struct InflightGuard {
                    map: RoundIndexInflightMap,
                    key: RoundIndexBuildKey,
                }
                impl Drop for InflightGuard {
                    fn drop(&mut self) {
                        let mut inflight = self
                            .map
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        inflight.remove(&self.key);
                    }
                }
                let guard = InflightGuard {
                    map: Arc::clone(&self.round_index_inflight),
                    key: build_key.clone(),
                };
                let caches = Arc::clone(&self.round_indexes);
                let path_for_build = path.clone();
                let session_for_build = cmd.session_id.clone();
                let attributions_for_build = attributions.clone();
                let attr_rev_for_build = attr_rev.clone();
                tokio::task::spawn_blocking(move || {
                    let _guard = guard;
                    let built = (|| {
                        let rounds = match crate::round_history::build_index_attributed(
                            &path_for_build,
                            vendor,
                            &session_for_build,
                            &attributions_for_build,
                        ) {
                            Ok(mut rounds) => {
                                if let Some(previous) = &previous {
                                    crate::round_history::carry_forward_revisions(
                                        previous,
                                        &mut rounds,
                                    );
                                }
                                Arc::new(rounds)
                            }
                            Err(error) => return Err(error),
                        };
                        let bytes: usize = rounds.iter().fold(0usize, |acc, round| {
                            acc.saturating_add(round.summary_bytes)
                                .saturating_add(round.event_seqs.capacity().saturating_mul(24))
                                .saturating_add(
                                    serde_json::to_vec(&round.thread_markers)
                                        .map_or(0, |value| value.len()),
                                )
                        });
                        const CACHE_MAX_BYTES: usize = ROUND_INDEX_CACHE_MAX_BYTES;
                        if bytes > CACHE_MAX_BYTES {
                            return Err("round index exceeds the 128 MiB index limit".to_owned());
                        }
                        {
                            let mut cache = caches
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            // Guard against an older build overwriting a newer snapshot that
                            // finished first for the same file path.
                            let superseded = cache
                                .get(&path_for_build)
                                .filter(|entry| {
                                    entry.session == session_for_build && entry.vendor == vendor
                                })
                                .is_some_and(|entry| {
                                    entry.size > size
                                        || (entry.size == size && entry.modified > modified)
                                        || (entry.size == size
                                            && entry.modified == modified
                                            && entry.attributions.0 > attr_rev_for_build.0)
                                });
                            if !superseded {
                                // Evict one entry, not all of them, and never the one being replaced:
                                // see [`admit_round_index`].
                                admit_round_index(
                                    &mut cache,
                                    path_for_build,
                                    RoundIndexCache {
                                        bytes,
                                        session: session_for_build,
                                        vendor,
                                        size,
                                        modified,
                                        attributions: attr_rev_for_build,
                                        used: 0,
                                        rounds: Arc::clone(&rounds),
                                    },
                                );
                            }
                        }
                        Ok(rounds)
                    })();
                    let _ = tx.send(Some(built));
                });
                Dispatch::Wait(rx)
            }
        };

        let rounds = match dispatch {
            Dispatch::Cached(rounds) => rounds,
            Dispatch::OpeningPreview => {
                let request = cmd.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    crate::round_history::opening_preview(&request, &path, vendor, &attributions)
                })
                .await;
                let reply = outcome
                    .unwrap_or_else(|error| crate::round_history::failure(cmd, &error.to_string()));
                self.record_rounds_attachment_evidence(&cmd.session_id, &reply);
                return reply;
            }
            Dispatch::Wait(mut rx) => loop {
                if let Some(done) = rx.borrow().clone() {
                    match done {
                        Ok(rounds) => break rounds,
                        Err(error) => return crate::round_history::failure(cmd, &error),
                    }
                }
                if rx.changed().await.is_err() {
                    return crate::round_history::failure(cmd, "round index build cancelled");
                }
            },
        };

        let mut request = cmd.clone();
        if is_opening {
            request.cursor = Some(cadre_protocol::RECENT_ROUND_INDEX_CURSOR.to_owned());
        }
        let outcome = tokio::task::spawn_blocking(move || {
            let before = mtime_stamp(&path);
            let mut reply = crate::round_history::reply(&request, &path, vendor, &rounds);
            let undated: Vec<String> = before.into_iter().chain(mtime_stamp(&path)).collect();
            recover_attributions(&attributions, &mut reply.events, &undated);
            reply
        })
        .await;
        let reply =
            outcome.unwrap_or_else(|error| crate::round_history::failure(cmd, &error.to_string()));
        self.record_rounds_attachment_evidence(&cmd.session_id, &reply);
        reply
    }

    fn record_rounds_attachment_evidence(
        &self,
        session_id: &str,
        reply: &cadre_protocol::generated::SessionRoundsResult,
    ) {
        let mut events: Vec<&cadre_protocol::generated::SessionHistoryEvent> =
            reply.events.iter().collect();
        for round in &reply.rounds {
            if let Some(prompt) = round.prompt.as_ref() {
                events.push(prompt);
            }
        }
        self.record_history_attachment_evidence(session_id, events);
    }

    fn record_history_attachment_evidence<'a>(
        &self,
        session_id: &str,
        events: impl IntoIterator<Item = &'a cadre_protocol::generated::SessionHistoryEvent>,
    ) {
        let mut payloads = Vec::new();
        for event in events {
            if event.event.kind == cadre_protocol::generated::EventKind::UserMessage {
                if let Some(data) = event.event.data.as_ref() {
                    if data
                        .get("attachments")
                        .and_then(serde_json::Value::as_array)
                        .is_some_and(|list| !list.is_empty())
                    {
                        payloads.push(data);
                    }
                }
            }
        }
        if payloads.is_empty() {
            return;
        }
        let cwd = self.manager.session_cwd(session_id);
        for data in payloads {
            self.manager
                .record_attachment_evidence(session_id, &cwd, data);
        }
    }

    /// Read one window.
    pub async fn history(&self, cmd: &SessionHistoryCmd) -> SessionHistoryResult {
        let Some((path, vendor)) = self.target(&cmd.session_id).await else {
            return failed(cmd, "no transcript on this machine for that session");
        };

        // A cursor from another conversation is refused rather than reinterpreted: it names a byte
        // offset, and a byte offset into someone else's file names an arbitrary record. Refusing is
        // also what keeps the id opaque *and* checkable — the client is told not to read it, and
        // the daemon is told not to trust it.
        let before = match cmd.before.as_deref() {
            None => None,
            Some(raw) => match HistoryCursor::parse(raw) {
                Some(cursor) if cursor.session.is_empty() || cursor.session == cmd.session_id => {
                    Some(cursor.offset)
                }
                Some(_) => return failed(cmd, "that cursor belongs to a different session"),
                None => return failed(cmd, "that cursor is not one this daemon issued"),
            },
        };

        let req = HistoryRequest {
            before,
            max_bytes: clamp_u64(
                cmd.max_bytes,
                HISTORY_MAX_BYTES_MAX,
                HistoryRequest::default().max_bytes,
            ),
            max_lines: clamp_usize(
                cmd.max_lines,
                HISTORY_MAX_LINES_MAX,
                HistoryRequest::default().max_lines,
            ),
        };

        // Read before the blocking hop, and detached from the lock: the window is resolved on its
        // own thread, and every turn in it that this daemon delivered gets its attribution back.
        let attributions = self.manager.turn_attributions_for(&cmd.session_id, vendor);
        let outcome = tokio::task::spawn_blocking(move || {
            let before = mtime_stamp(&path);
            let window = read_window(&path, vendor, &req);
            let undated: Vec<String> = before.into_iter().chain(mtime_stamp(&path)).collect();
            window.map(|window| (window, undated))
        })
        .await;
        match outcome {
            Ok(Ok((window, undated))) => {
                let mut result = into_result(cmd, &window);
                recover_attributions(&attributions, &mut result.events, &undated);
                self.record_history_attachment_evidence(&cmd.session_id, &result.events);
                result
            }
            Ok(Err(err)) => failed(cmd, &err.to_string()),
            Err(err) => {
                // A panicking read is answered rather than dropped, for the reason every refusal on
                // this surface is: silence is indistinguishable from a daemon that predates the
                // command, and the client reports that as the machine being unreachable.
                eprintln!("[cadre] the history read panicked: {err}");
                failed(cmd, &HistoryError::Unreadable.to_string())
            }
        }
    }

    /// Where this session's transcript is, and which vendor wrote it.
    async fn target(&self, session_id: &str) -> Option<(PathBuf, Vendor)> {
        // (1) The mirror index. A tracked transcript whose session is not on the roster yet still
        // counts: discovery tracks the file before it registers the session.
        if let Some(tracked) = self
            .index
            .transcripts()
            .into_iter()
            .find(|t| t.session_id == session_id)
        {
            return Some((tracked.path, tracked.vendor));
        }
        // (2) One vendor-root walk, for a session CADRE spawned. Uncapped, unlike the search's
        // sixty-four, because this is a *single* lookup for a session the caller named rather than
        // a sweep over the roster — the cap there exists to bound a browse-everything query.
        let entry = self
            .manager
            .search_roster()
            .into_iter()
            .find(|e| e.session_id == session_id)?;
        let path = self
            .locate
            .locate(
                entry.vendor,
                &entry.session_id,
                entry.vendor_session_id.as_deref(),
            )
            .await?;
        Some((path, entry.vendor))
    }
}

/* ------------------------------------------------------------------ *
 * Branching (#1027)
 * ------------------------------------------------------------------ */

/// `session.branch`'s transcript read: the same lookup `session.history` makes, then the whole file
/// through the same normalizers, cut at the branch point and rendered for the target. The gates are
/// the manager's (`cadre_daemon::branch`); this answers only "what does the transcript say".
#[async_trait::async_trait]
impl cadre_daemon::branch::BranchSource for HistoryService {
    async fn read(
        &self,
        request: cadre_daemon::branch::BranchReadRequest,
    ) -> Result<cadre_daemon::branch::BranchRead, String> {
        use cadre_adapter::branch as cut;
        use cadre_daemon::branch::{Anchor, BranchRead, RenderedSeed, Side};
        let Some((path, vendor)) = self.target(&request.session_id).await else {
            return Err("this session has no transcript on this machine yet".to_string());
        };
        let side = |side: Side| match side {
            Side::User => cut::Side::User,
            Side::Assistant => cut::Side::Assistant,
        };
        let anchor = match request.anchor {
            Anchor::Latest => cut::Anchor::Latest,
            Anchor::Seq { seq, side: s } => cut::Anchor::Seq { seq, side: side(s) },
            Anchor::Prompt {
                text,
                later_matches,
                turns_after,
                side: s,
            } => cut::Anchor::Prompt {
                text,
                later_matches,
                turns_after,
                side: side(s),
            },
            Anchor::TurnsFromEnd {
                later_turns,
                side: s,
            } => cut::Anchor::TurnsFromEnd {
                later_turns,
                side: side(s),
            },
        };
        let options = cut::SeedOptions {
            source_title: request.source_title,
            source_vendor: Some(vendor),
            source_model: request.source_model,
            budget_chars: cut::seed_budget_chars(
                request.target_vendor,
                request.target_model.as_deref(),
            ),
        };
        let attributions = request.recover_inputs.then(|| {
            self.manager
                .turn_attributions_for(&request.session_id, vendor)
        });
        let media_authorizer = self
            .rewind_media_authorizer
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let runtime = tokio::runtime::Handle::current();
        let outcome = tokio::task::spawn_blocking(move || {
            let (full, at, recovered_inputs) = if request.recover_inputs {
                let before = mtime_stamp(&path);
                let authorize = |path: &std::path::Path| {
                    let (Some(authorizer), Some(caller), Some(path)) = (&media_authorizer, &request.recovery_caller, path.to_str()) else { return false; };
                    let requester = cadre_fs::FsRequester { connection_id: caller.connection_id.clone(),
                        identity: caller.identity.as_ref().map(|identity| cadre_fs::CallerIdentity { user_id: identity.user_id.clone(), name: identity.name.clone() }) };
                    matches!(runtime.block_on(authorizer.authorize(&requester, path, cadre_fs::FsAccess::Read)), cadre_fs::FsDecision::Allowed { .. })
                };
                let mut source = cadre_adapter::history::read_portable_source_authorized(&path, vendor, &authorize).map_err(|err| err.to_string())?;
                let undated = before.into_iter().chain(mtime_stamp(&path)).collect::<Vec<_>>();
                if let Some(attributions) = &attributions {
                    let mut consumed = cadre_daemon_support::turn_attribution::Consumed::default();
                    for entry in &mut source.full.entries {
                        recover_attribution(attributions, &mut entry.event, &undated, &mut consumed);
                    }
                }
                let (at, recovered) = cadre_adapter::rewind::recover_inputs(&source, &anchor)?;
                let selected_seq = recovered.inputs[0].event.seq;
                // The native cut helper predates image-only synthetic turns. Refuse an earlier
                // such turn until its native identity can be represented, rather than seed away
                // original context or claim an empty cut while earlier user media exists.
                for record in &source.media {
                    if !record.echo && i64::try_from(record.offset).is_ok_and(|offset| offset < selected_seq)
                        && record.items.iter().any(|item| item.role == cadre_adapter::media::MediaRole::User)
                        && !source.full.entries.iter().any(|entry| record.holds(entry.event.seq)
                            && entry.event.event.kind == cadre_protocol::generated::EventKind::UserMessage) {
                        return Err("an earlier image-only input has no native cut identity; nothing was rewound".to_owned());
                    }
                }
                let inputs = recovered.inputs.into_iter().map(|input| {
                    let data = input.event.event.data.as_ref().and_then(serde_json::Value::as_object);
                    let string = |key: &str| data.and_then(|data| data.get(key)).and_then(serde_json::Value::as_str).map(str::to_owned);
                    cadre_protocol::generated::RewindInput {
                        text: string("text").unwrap_or_default(), name: string("name"), user_id: string("userId"),
                        queued_id: None, effort: string("effort"), reply_language: string("replyLanguage"),
                        metadata: data.map(|data| data.iter().map(|(key, value)| (key.clone(), value.clone())).collect()),
                        attachments: input.attachments.into_iter().map(|attachment| cadre_protocol::generated::RewindAttachment {
                            media_type: attachment.media_type, name: attachment.name, base64: attachment.base64,
                        }).collect(),
                    }
                }).collect();
                (source.full, at, Some((selected_seq, inputs)))
            } else {
                let full = cadre_adapter::history::read_full(&path, vendor).map_err(|err| err.to_string())?;
                let at = cut::cut(&full.entries, &anchor)?;
                (full, at, None)
            };
            let seed = cut::render_seed(&full.entries[..at.keep], &options);
            let native_id = match vendor {
                Vendor::Claude => path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .map(str::to_owned),
                _ => full.thread_id.clone(),
            };
            Ok(BranchRead {
                recovered_inputs,
                vendor,
                native_id,
                turns: at.turns,
                at_end: at.at_end(&full.entries),
                claude_entry: at.claude_entry,
                codex_turn: at.codex_turn,
                seed: RenderedSeed {
                    text: seed.text,
                    turns: seed.turns,
                    omitted_turns: seed.omitted_turns,
                    truncated: seed.truncated,
                },
            })
        })
        .await;
        match outcome {
            Ok(result) => result,
            Err(err) => {
                eprintln!("[cadre] the branch read panicked: {err}");
                Err(HistoryError::Unreadable.to_string())
            }
        }
    }
}

/// A bound the client may lower but not raise, defaulting when it names none.
fn clamp_u64(value: Option<i64>, max: u64, fallback: u64) -> u64 {
    value
        .and_then(|v| u64::try_from(v).ok())
        .map_or(fallback, |v| v.clamp(1, max))
}

fn clamp_usize(value: Option<i64>, max: usize, fallback: usize) -> usize {
    value
        .and_then(|v| usize::try_from(v).ok())
        .map_or(fallback, |v| v.clamp(1, max))
}

/// Give a turn read back out of the vendor's transcript the attribution it was delivered with
/// (#1133). The page past the replay ring is the case a user reaches without doing anything unusual —
/// scrolling far enough back — so a plugin's turn there must not come back drawn as the person's.
///
/// The vendor's own timestamp is what tells two sends of the same words apart. A line that had none
/// is matched only when every candidate agrees, and there are two ways to know it had none: the
/// round index marks it `_historyUndated`, and a history window stamps it with the file's mtime —
/// `undated_ts` is that stamp, so a turn wearing it is not read as dated. `consumed` spans one reply:
/// one delivery attributes one turn. See `cadre_daemon_support::turn_attribution` for the rule.
pub(crate) fn recover_attribution(
    attributions: &cadre_daemon_support::turn_attribution::SessionAttributions,
    event: &mut cadre_protocol::generated::SessionHistoryEvent,
    undated_ts: &[String],
    consumed: &mut cadre_daemon_support::turn_attribution::Consumed,
) {
    if attributions.is_empty()
        || event.event.kind != cadre_protocol::generated::EventKind::UserMessage
    {
        return;
    }
    let Some(data) = event.event.data.as_mut() else {
        return;
    };
    let undated = data.get("_historyUndated") == Some(&serde_json::Value::Bool(true))
        || undated_ts.contains(&event.ts);
    let ts = (!undated).then_some(event.ts.as_str());
    attributions.recover(data, ts, consumed);
}

fn recover_attributions(
    attributions: &cadre_daemon_support::turn_attribution::SessionAttributions,
    events: &mut [cadre_protocol::generated::SessionHistoryEvent],
    undated_ts: &[String],
) {
    let mut consumed = cadre_daemon_support::turn_attribution::Consumed::default();
    for event in events {
        recover_attribution(attributions, event, undated_ts, &mut consumed);
    }
}

/// The stamp a history window gives a record that carries none: the file's mtime, in the reader's
/// own format (`cadre_adapter::history`'s `iso_of`). Read on both sides of the read, so a file that
/// grew meanwhile yields both instants.
fn mtime_stamp(path: &std::path::Path) -> Option<String> {
    use cadre_daemon_support::timestamps::{format_utc_millis, from_epoch_millis};

    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let ms = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())?;
    from_epoch_millis(ms).map(format_utc_millis)
}

fn into_result(cmd: &SessionHistoryCmd, window: &HistoryWindow) -> SessionHistoryResult {
    SessionHistoryResult {
        // Only when there is more to fetch. A cursor on a window that reached the start would
        // invite a client to keep asking, and every answer would be the same empty page.
        cursor: window.has_more.then(|| {
            HistoryCursor {
                offset: window.start,
                session: cmd.session_id.clone(),
            }
            .encode()
        }),
        error: None,
        events: window.events.clone(),
        has_more: window.has_more,
        machine_id: cmd.machine_id.clone(),
        request_id: cmd.request_id.clone(),
        session_id: cmd.session_id.clone(),
        r#type: SessionHistoryResult::TYPE.to_owned(),
    }
}

/// A reply that carries a reason instead of a window.
///
/// `hasMore: false` beside the error on purpose: a client that ignores `error` must not be told
/// there is more to fetch, or it will page forever against a session it cannot read.
#[must_use]
pub fn history_failure(cmd: &SessionHistoryCmd, reason: &str) -> SessionHistoryResult {
    failed(cmd, reason)
}

fn failed(cmd: &SessionHistoryCmd, reason: &str) -> SessionHistoryResult {
    SessionHistoryResult {
        cursor: None,
        error: Some(reason.to_owned()),
        events: Vec::new(),
        has_more: false,
        machine_id: cmd.machine_id.clone(),
        request_id: cmd.request_id.clone(),
        session_id: cmd.session_id.clone(),
        r#type: SessionHistoryResult::TYPE.to_owned(),
    }
}

/// The command, if this is one. Named like `search_command` so `DaemonHost`'s match reads the same.
#[must_use]
pub fn history_command(command: &ClientCommand) -> Option<&SessionHistoryCmd> {
    match command {
        ClientCommand::SessionHistoryCmd(cmd) => Some(cmd),
        _ => None,
    }
}

/// The reply a caller who may not read this machine gets. Answered, never dropped.
#[must_use]
pub fn history_refusal(cmd: &SessionHistoryCmd) -> SessionHistoryResult {
    failed(cmd, "this machine is not shared with you")
}

/// The `session.taskOutput` command, if this is one.
#[must_use]
pub fn task_output_command(command: &ClientCommand) -> Option<&SessionTaskOutputCmd> {
    match command {
        ClientCommand::SessionTaskOutputCmd(cmd) => Some(cmd),
        _ => None,
    }
}

/// The git commands, if this is one of them.
///
/// The same three-matchers-one-branch shape the two reads above use, and deliberately not a table
/// of closures: each of the three has a different request type and a different reply type, and the
/// `unwrap_or_else(unreachable!)` a generic table needs is a panic waiting for the day one matcher
/// and one arm disagree. The branch in [`RelayHistoryHost::handle`] is three blocks that print the
/// same way, which is the property a reviewer can check by reading.
#[must_use]
pub fn vcs_summary_command(command: &ClientCommand) -> Option<&VcsSummaryCmd> {
    crate::git_view::summary_command(command)
}

/// See [`vcs_summary_command`].
#[must_use]
pub fn vcs_diff_command(command: &ClientCommand) -> Option<&VcsDiffCmd> {
    crate::git_view::diff_command(command)
}

/// See [`vcs_summary_command`].
#[must_use]
pub fn vcs_remote_command(command: &ClientCommand) -> Option<&VcsRemoteCmd> {
    crate::git_view::remote_command(command)
}

/// A `session.taskOutput` reply carrying a reason instead of a window. `offset`/`size` are zero so
/// a client that ignores `error` reads "nothing here" rather than a position to resume from.
fn task_output_failed(cmd: &SessionTaskOutputCmd, reason: &str) -> SessionTaskOutputResult {
    SessionTaskOutputResult {
        error: Some(reason.to_owned()),
        machine_id: cmd.machine_id.clone(),
        offset: 0,
        request_id: cmd.request_id.clone(),
        session_id: cmd.session_id.clone(),
        size: 0,
        task_id: cmd.task_id.clone(),
        text: String::new(),
        r#type: SessionTaskOutputResult::TYPE.to_owned(),
    }
}

/// The `session.taskOutput` reply a caller who may not read this machine gets.
#[must_use]
pub fn task_output_refusal(cmd: &SessionTaskOutputCmd) -> SessionTaskOutputResult {
    task_output_failed(cmd, "this machine is not shared with you")
}

/* ------------------------------------------------------------------ *
 * The relay decorator
 * ------------------------------------------------------------------ */

/// `session.history` over a relay binding: a [`ForwarderHost`] decorator, the shape
/// [`crate::search::RelaySearchHost`] and [`crate::fs::RelayFsHost`] both take.
/// Maximum concurrent read-only tasks spawned per [`RelayHistoryHost`] binding so a flood of
/// history/rounds/git queries cannot starve the runtime without head-of-line blocking the loop.
const RELAY_READ_CONCURRENCY: usize = 32;
const RELAY_READ_BUSY_ERROR: &str = "too many concurrent read requests";

pub struct RelayHistoryHost {
    inner: Arc<dyn ForwarderHost>,
    history: Arc<HistoryService>,
    role_for: ProjectRoleResolver,
    read_permits: Arc<tokio::sync::Semaphore>,
}

impl std::fmt::Debug for RelayHistoryHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayHistoryHost").finish_non_exhaustive()
    }
}

impl RelayHistoryHost {
    /// Wrap a host so its binding also answers `session.history`.
    #[cfg(test)]
    #[must_use]
    pub fn new(
        inner: Arc<dyn ForwarderHost>,
        history: Arc<HistoryService>,
        manager: &SessionManager,
    ) -> Self {
        Self::with_role_resolver(
            inner,
            history,
            crate::projects::machine_role_resolver(manager),
        )
    }

    pub(crate) fn with_role_resolver(
        inner: Arc<dyn ForwarderHost>,
        history: Arc<HistoryService>,
        role_for: ProjectRoleResolver,
    ) -> Self {
        Self {
            inner,
            history,
            role_for,
            read_permits: Arc::new(tokio::sync::Semaphore::new(RELAY_READ_CONCURRENCY)),
        }
    }
}

/// Whether `caller` is this machine's own loopback user, exempt from binding scope (#203 SB).
///
/// Both halves, so it fails closed: the context must say it is local **and** the connection must
/// not be a relay one. `RelayForwarder::caller_for` always produces a `relay:` id with
/// `local: false`, so no relay caller can satisfy either half.
pub(crate) fn is_loopback(caller: &Caller) -> bool {
    caller.ctx().local && !cadre_fs::is_relay_connection(caller.connection_id())
}

impl RelayHistoryHost {
    /// Whether `caller` may read `session_id` over this binding: a machine role, **and** a session
    /// this binding owns (#203).
    ///
    /// The role half is #867's contract and unchanged. The ownership half is what keeps one
    /// account's binding from reading another's transcripts on a shared machine: the set is the one
    /// this binding's `session.list` answers with, so a relay caller can read exactly the sessions it
    /// can list. Both failures get the same refusal, so a caller cannot use it to learn whether a
    /// session exists under another account.
    fn admits(&self, caller: &Caller, session_id: &str) -> bool {
        // A loopback caller reaching this decorator is this machine's own OS user, for whom the
        // accounts are not a boundary (#203 SB); only a relay caller is held to its binding.
        (self.role_for)(caller).is_some()
            && (is_loopback(caller) || self.inner.owns_session(session_id))
    }

    /// The sessions this caller may read over this binding, or `None` for a loopback caller.
    fn scope(&self, caller: &Caller) -> Option<std::collections::HashSet<String>> {
        (!is_loopback(caller)).then(|| {
            self.inner
                .list_sessions()
                .into_iter()
                .map(|summary| summary.session_id)
                .collect()
        })
    }

    /// [`Self::admits`] for `session.taskOutput`, which also needs the **parent**: a subagent's
    /// task output lives in its root session's directory (`task_output::session_directory`), so a
    /// child this binding owns must not open a parent it does not. (Raised by an independent
    /// review.)
    fn admits_task_output(&self, caller: &Caller, session_id: &str) -> bool {
        if (self.role_for)(caller).is_none() {
            return false;
        }
        if is_loopback(caller) {
            return true;
        }
        let sessions = self.inner.list_sessions();
        let Some(found) = sessions
            .iter()
            .find(|summary| summary.session_id == session_id)
        else {
            return false;
        };
        found
            .parent_session_id
            .as_deref()
            .is_none_or(|parent| sessions.iter().any(|summary| summary.session_id == parent))
    }
}

impl ForwarderHost for RelayHistoryHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    fn subscribe_events(&self, handler: EventHandler) -> Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            // Read-only disk/git queries are authorized synchronously and then **spawned** rather
            // than awaited inline — matching `DaemonHost::handle` and `RelaySearchHost::handle`.
            // `RelayForwarder` awaits `ForwarderHost::handle` sequentially on its single frame loop
            // (and per-user channel/loopback loops), so awaiting a multi-second round-index scan,
            // history read, or `git` subprocess here head-of-line blocks `session.attach`,
            // `recent:opening`, and every subsequent frame on the connection. Mutating commands
            // still fall through to `self.inner.handle` awaited in arrival order.
            if let ClientCommand::SessionRoundsCmd(cmd) = &command {
                if !self.admits(caller, &cmd.session_id) {
                    caller.reply(DaemonEvent::SessionRoundsResult(
                        crate::round_history::failure(cmd, "this machine is not shared with you"),
                    ));
                    return;
                }
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    caller.reply(DaemonEvent::SessionRoundsResult(
                        crate::round_history::failure(cmd, RELAY_READ_BUSY_ERROR),
                    ));
                    return;
                };
                let cmd = cmd.clone();
                let history = Arc::clone(&self.history);
                let opening_guard = history.begin_opening_read(&cmd);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let _opening_guard = opening_guard;
                    let result = history.rounds(&cmd).await;
                    caller.reply(DaemonEvent::SessionRoundsResult(result));
                });
                return;
            }
            // The three `vcs.*` reads ride this decorator too, and go through the **same gate**, in
            // the same order, before anything is read. The contract is #867's machine-level one and
            // is deliberately not narrowed here: every machine role reads every session, and a relay
            // principal holding *no* role is refused. See the header for why a per-session answer
            // would only be a second thing to disagree with the first.
            //
            // The refusal is checked **first**, before the command is even matched against a
            // session: `(self.role_for)(caller).is_none()` is the gate, and a refused caller must
            // not be able to tell a session that exists from one that does not.
            if let Some(cmd) = vcs_summary_command(&command) {
                if !self.admits(caller, &cmd.session_id) {
                    caller.reply(DaemonEvent::VcsSummaryResult(
                        crate::git_view::summary_refusal(cmd),
                    ));
                    return;
                }
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    let mut reply = crate::git_view::summary_refusal(cmd);
                    reply.error = Some(RELAY_READ_BUSY_ERROR.to_owned());
                    caller.reply(DaemonEvent::VcsSummaryResult(reply));
                    return;
                };
                let cmd = cmd.clone();
                let history = Arc::clone(&self.history);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let result = history.vcs_summary(&cmd).await;
                    caller.reply(DaemonEvent::VcsSummaryResult(result));
                });
                return;
            }
            if let Some(cmd) = vcs_diff_command(&command) {
                if !self.admits(caller, &cmd.session_id) {
                    caller.reply(DaemonEvent::VcsDiffResult(crate::git_view::diff_refusal(
                        cmd,
                    )));
                    return;
                }
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    let mut reply = crate::git_view::diff_refusal(cmd);
                    reply.error = Some(RELAY_READ_BUSY_ERROR.to_owned());
                    caller.reply(DaemonEvent::VcsDiffResult(reply));
                    return;
                };
                let cmd = cmd.clone();
                let history = Arc::clone(&self.history);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let result = history.vcs_diff(&cmd).await;
                    caller.reply(DaemonEvent::VcsDiffResult(result));
                });
                return;
            }
            if let Some(cmd) = vcs_remote_command(&command) {
                // `vcs.remote` asks GitHub with the owner's `gh` sign-in, so -- like the GitHub
                // plugin, which can share read-only review data deliberately -- it answers the
                // owner alone. Any other role would read private forge data on borrowed credentials.
                if !self.admits(caller, &cmd.session_id) {
                    caller.reply(DaemonEvent::VcsRemoteResult(
                        crate::git_view::remote_refusal(cmd),
                    ));
                    return;
                }
                match (self.role_for)(caller) {
                    None => {
                        caller.reply(DaemonEvent::VcsRemoteResult(
                            crate::git_view::remote_refusal(cmd),
                        ));
                        return;
                    }
                    Some(role) if role != cadre_protocol::generated::Role::Owner => {
                        caller.reply(DaemonEvent::VcsRemoteResult(
                            crate::git_view::remote_owner_only(cmd),
                        ));
                        return;
                    }
                    Some(_) => {}
                }
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    let mut reply = crate::git_view::remote_refusal(cmd);
                    reply.error = Some(RELAY_READ_BUSY_ERROR.to_owned());
                    caller.reply(DaemonEvent::VcsRemoteResult(reply));
                    return;
                };
                let cmd = cmd.clone();
                let history = Arc::clone(&self.history);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let result = history.vcs_remote(&cmd).await;
                    caller.reply(DaemonEvent::VcsRemoteResult(result));
                });
                return;
            }
            // `vcs.status` (owner, 2026-10-21): any machine role, and for **every** relay caller --
            // the owner on another device too, as `fs` contains it -- only a root inside a project,
            // a worktree or a live session's folder, checked and then read canonically.
            if let Some(request) = crate::vcs_status::command(&command) {
                if (self.role_for)(caller).is_none() {
                    caller.reply(DaemonEvent::VcsStatusResult(
                        crate::vcs_status::VcsStatusReader::refusal(
                            request,
                            "You have no access to this machine.",
                        ),
                    ));
                    return;
                }
                let scope = self.scope(caller);
                let history_check = Arc::clone(&self.history);
                let root_check = request.root.clone();
                let resolved = tokio::task::spawn_blocking(move || {
                    history_check.vcs_status_contained_within(&root_check, scope.as_ref())
                })
                .await
                .ok()
                .flatten();
                let Some(root) = resolved else {
                    caller.reply(DaemonEvent::VcsStatusResult(
                        crate::vcs_status::VcsStatusReader::refusal(
                            request,
                            "Only a project, a worktree or a chat's folder on this machine can be asked about.",
                        ),
                    ));
                    return;
                };
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    caller.reply(DaemonEvent::VcsStatusResult(
                        crate::vcs_status::VcsStatusReader::refusal(request, RELAY_READ_BUSY_ERROR),
                    ));
                    return;
                };
                let original_root = request.root.clone();
                let mut contained = request.clone();
                contained.root = root;
                let history = Arc::clone(&self.history);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let mut result = history.vcs_status(&contained).await;
                    // Answered under the root the caller named, so it can match the reply.
                    result.root = original_root;
                    caller.reply(DaemonEvent::VcsStatusResult(result));
                });
                return;
            }
            // `session.taskOutput` rides the same decorator: same transcript, same gate.
            if let Some(cmd) = task_output_command(&command) {
                if !self.admits_task_output(caller, &cmd.session_id) {
                    caller.reply(DaemonEvent::SessionTaskOutputResult(task_output_refusal(
                        cmd,
                    )));
                    return;
                }
                let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                    caller.reply(DaemonEvent::SessionTaskOutputResult(task_output_failed(
                        cmd,
                        RELAY_READ_BUSY_ERROR,
                    )));
                    return;
                };
                let cmd = cmd.clone();
                let history = Arc::clone(&self.history);
                let caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let result = history.task_output(&cmd).await;
                    caller.reply(DaemonEvent::SessionTaskOutputResult(result));
                });
                return;
            }
            let Some(cmd) = history_command(&command) else {
                if let ClientCommand::SessionAttach(attach) = &command {
                    // Bounded so a slow disk read cannot stall `RelayForwarder`'s frame loop.
                    self.history
                        .wait_opening_settled(
                            &attach.session_id,
                            std::time::Duration::from_millis(250),
                        )
                        .await;
                }
                self.inner.handle(command, caller).await;
                return;
            };
            if !self.admits(caller, &cmd.session_id) {
                caller.reply(DaemonEvent::SessionHistoryResult(history_refusal(cmd)));
                return;
            }
            let Ok(permit) = Arc::clone(&self.read_permits).try_acquire_owned() else {
                caller.reply(DaemonEvent::SessionHistoryResult(failed(
                    cmd,
                    RELAY_READ_BUSY_ERROR,
                )));
                return;
            };
            let cmd = cmd.clone();
            let history = Arc::clone(&self.history);
            let caller = caller.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let result = history.history(&cmd).await;
                caller.reply(DaemonEvent::SessionHistoryResult(result));
            });
        })
    }

    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: cadre_transport::BinaryFrameMessage,
        caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.inner.advertisement()
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    fn rotate_archive_session_key(&self, session_id: &str) {
        self.inner.rotate_archive_session_key(session_id);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn default_machine_name(&self) -> Option<String> {
        self.inner.default_machine_name()
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_daemon_support::mirror::TrackedTranscript;
    use cadre_protocol::generated::{BinaryFrameHeader, EventKind, Role};
    use std::sync::Mutex;
    use std::time::Duration;

    /// Register `session_id` as a mirror bound to `binding` (or to none), the way discovery does.
    fn register(manager: &SessionManager, session_id: &str, binding: Option<&str>) {
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        manager.register_deferred_mirror(
            session_id,
            "m1",
            Vendor::Claude,
            "C:/work",
            factory,
            None,
            binding.map(str::to_owned),
            None,
            None,
            None,
            cadre_protocol::generated::SessionStatus::Running,
        );
    }

    fn manager() -> SessionManager {
        SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )))
    }

    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cadred-history-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// A chained Claude transcript, long enough that one window cannot hold it.
    fn claude_transcript(dir: &std::path::Path, count: usize) -> PathBuf {
        let path = dir.join("session.jsonl");
        let body: String = (0..count)
            .map(|i| {
                let line = serde_json::json!({
                    "type": "user",
                    "uuid": format!("u-{i}"),
                    "parentUuid": if i == 0 {
                        serde_json::Value::Null
                    } else {
                        serde_json::json!(format!("u-{}", i - 1))
                    },
                    "timestamp": "2026-08-20T10:00:00.000Z",
                    "message": { "role": "user", "content": format!("message {i}") },
                });
                format!("{line}\n")
            })
            .collect();
        std::fs::write(&path, body).expect("fixture");
        path
    }

    fn service(manager: &SessionManager, path: PathBuf) -> Arc<HistoryService> {
        let index = MirrorIndex::new();
        index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1_755_000_000_000,
                path: path.clone(),
                session_id: "s-mirrored".to_owned(),
                vendor: Vendor::Claude,
            }]
        }));
        HistoryService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
        )
    }

    fn cmd(session_id: &str) -> SessionHistoryCmd {
        SessionHistoryCmd {
            before: None,
            machine_id: "m1".to_owned(),
            max_bytes: Some(400),
            max_lines: None,
            request_id: "r1".to_owned(),
            session_id: session_id.to_owned(),
            r#type: SessionHistoryCmd::TYPE.to_owned(),
        }
    }

    fn texts(result: &SessionHistoryResult) -> Vec<String> {
        result
            .events
            .iter()
            .filter(|e| e.event.kind == EventKind::UserMessage)
            .map(|e| {
                e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            })
            .collect()
    }

    /* -------------------------------------------------------------- *
     * The read
     * -------------------------------------------------------------- */

    /// **The whole point: a client can now reach history the ring has forgotten.**
    ///
    /// Twelve records against a 400-byte window, paged back to the start of the conversation.
    #[tokio::test]
    async fn paging_back_reaches_the_first_message_of_a_conversation() {
        let dir = tempdir("paging");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, 12));

        let mut seen: Vec<String> = Vec::new();
        let mut before: Option<String> = None;
        for page in 0..20 {
            let mut command = cmd("s-mirrored");
            command.before = before.clone();
            let result = service.history(&command).await;
            assert!(result.error.is_none(), "page {page}: {result:?}");
            assert_eq!(result.session_id, "s-mirrored");
            assert_eq!(
                result.machine_id, "m1",
                "the reply echoes the machine addressed"
            );
            assert_eq!(result.request_id, "r1");
            let mut window = texts(&result);
            window.extend(seen);
            seen = window;
            if !result.has_more {
                assert!(
                    result.cursor.is_none(),
                    "a finished page offers nothing to resume from"
                );
                break;
            }
            let next = result
                .cursor
                .clone()
                .expect("a window with more below carries a cursor");
            assert_ne!(
                Some(&next),
                before.as_ref(),
                "page {page} handed back its own cursor"
            );
            before = Some(next);
        }
        assert_eq!(
            seen,
            (0..12).map(|i| format!("message {i}")).collect::<Vec<_>>(),
            "every message, once, oldest first"
        );
    }

    /// `session.branch`'s read (#1027), end to end over a real file: the cut lands after the chosen
    /// turn, the Claude chain entry and the transcript's stem are what a native fork names, and the
    /// seed carries nothing after the point.
    #[tokio::test]
    async fn a_branch_read_cuts_the_real_transcript_at_the_chosen_turn() {
        use cadre_daemon::branch::{Anchor, BranchReadRequest, BranchSource as _, Side};
        let dir = tempdir("branch");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, 5));
        let read = service
            .read(BranchReadRequest {
                session_id: "s-mirrored".into(),
                anchor: Anchor::Prompt {
                    text: "message 2".into(),
                    later_matches: 0,
                    turns_after: Some(2),
                    side: Side::Assistant,
                },
                source_title: Some("Five".into()),
                source_model: None,
                recover_inputs: false,
                recovery_caller: None,
                target_vendor: Vendor::Codex,
                target_model: None,
            })
            .await
            .expect("a read");
        assert_eq!(read.vendor, Vendor::Claude);
        assert_eq!(read.native_id.as_deref(), Some("session"));
        assert_eq!(read.turns, 3);
        assert!(!read.at_end);
        assert_eq!(read.claude_entry.as_deref(), Some("u-2"));
        assert!(read.seed.text.contains("message 2"));
        assert!(!read.seed.text.contains("message 3"), "{}", read.seed.text);
        assert!(read.seed.text.contains("\"Five\""));

        let missing = service
            .read(BranchReadRequest {
                session_id: "s-mirrored".into(),
                anchor: Anchor::Prompt {
                    text: "never said".into(),
                    later_matches: 0,
                    turns_after: None,
                    side: Side::Assistant,
                },
                source_title: None,
                source_model: None,
                recover_inputs: false,
                recovery_caller: None,
                target_vendor: Vendor::Claude,
                target_model: None,
            })
            .await;
        assert!(missing.is_err());
    }

    #[tokio::test]
    async fn rewind_media_uses_the_callers_existing_grants_and_protected_root_policy() {
        use cadre_daemon::branch::{
            Anchor, BranchReadRequest, BranchRecoveryCaller, BranchSource as _, Side,
        };
        use cadre_fs::{FsAuthorizer, FsProtectedRoot, FsRootGrant, FsRootKind};
        let dir = tempdir("rewind-media-policy");
        let image = dir.join("image.png");
        let protected = dir.join("state");
        std::fs::create_dir(&protected).unwrap();
        let secret = protected.join("secret.png");
        let png = b"\x89PNG\r\n\x1a\nfixture";
        std::fs::write(&image, png).unwrap();
        std::fs::write(&secret, png).unwrap();
        let transcript = dir.join("rollout.jsonl");
        let write = |image: &std::path::Path| {
            let rows = [
                serde_json::json!({"type":"session_meta","payload":{"id":"native-rewind","cwd":dir}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"look","local_images":[image]}}),
            ];
            std::fs::write(
                &transcript,
                rows.iter()
                    .map(|row| format!("{row}\n"))
                    .collect::<String>(),
            )
            .unwrap();
        };
        write(&image);
        let index = MirrorIndex::new();
        let indexed = transcript.clone();
        index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1,
                path: indexed.clone(),
                session_id: "rewind-media".into(),
                vendor: Vendor::Codex,
            }]
        }));
        let service = HistoryService::new(
            manager(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
        );
        let request = |caller: &str| BranchReadRequest {
            session_id: "rewind-media".into(),
            anchor: Anchor::Prompt {
                text: "look".into(),
                later_matches: 0,
                turns_after: Some(0),
                side: Side::User,
            },
            source_title: None,
            source_model: None,
            target_vendor: Vendor::Codex,
            target_model: None,
            recover_inputs: true,
            recovery_caller: Some(BranchRecoveryCaller {
                connection_id: "viewer".into(),
                identity: Some(cadre_protocol::generated::Viewer {
                    user_id: caller.into(),
                    name: caller.into(),
                    avatar: None,
                }),
            }),
        };
        assert!(
            service.read(request("allowed")).await.is_err(),
            "missing filesystem authority fails closed"
        );
        let grant = dir.to_string_lossy().into_owned();
        service.set_rewind_media_authorizer(Arc::new(
            FsAuthorizer::new(
                Arc::new(move || {
                    vec![FsRootGrant::new(
                        "project",
                        FsRootKind::Project,
                        grant.clone(),
                    )]
                }),
                Arc::new(|request| {
                    request
                        .identity
                        .as_ref()
                        .filter(|identity| identity.user_id == "allowed")
                        .map(|_| Role::Collaborator)
                }),
            )
            .with_protected_roots(vec![FsProtectedRoot::new(
                protected.to_string_lossy().into_owned(),
            )]),
        ));
        let read = service
            .read(request("allowed"))
            .await
            .expect("granted image is recoverable");
        assert_eq!(read.recovered_inputs.unwrap().1[0].attachments.len(), 1);
        assert!(
            service.read(request("stranger")).await.is_err(),
            "caller identity reaches the existing policy"
        );
        let mut no_caller = request("allowed");
        no_caller.recovery_caller = None;
        assert!(service.read(no_caller).await.is_err());
        write(&secret);
        assert!(
            service.read(request("allowed")).await.is_err(),
            "protected subtree beats the encompassing project grant"
        );
        #[cfg(unix)]
        {
            let alias = dir.join("alias");
            std::os::unix::fs::symlink(&protected, &alias).unwrap();
            write(&alias.join("secret.png"));
            assert!(
                service.read(request("allowed")).await.is_err(),
                "an ancestor symlink cannot bypass the protected floor"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /* -------------------------------------------------------------- *
     * #1476: a CADRE chat finds its own transcript
     * -------------------------------------------------------------- */

    /// A minimal Claude test double that learns its CLI-minted `vendor_session_id` asynchronously
    /// after start (matching how `cadre-provider-claude` reports `session/state` on `system/init`).
    #[derive(Debug, Default)]
    struct ScriptedClaude {
        native_id: Arc<Mutex<Option<String>>>,
        sink: Mutex<Option<cadre_adapter::queue::EventSink>>,
    }

    impl ScriptedClaude {
        fn set_native_id(&self, id: &str) {
            *self.native_id.lock().unwrap() = Some(id.to_owned());
            if let Some(sink) = self.sink.lock().unwrap().as_ref() {
                sink.emit(
                    cadre_protocol::generated::EventKind::Status,
                    serde_json::json!({ "phase": "init", "sessionId": id }),
                );
            }
        }
    }

    #[derive(Debug)]
    struct ScriptedClaudeSession {
        native_id: Arc<Mutex<Option<String>>>,
    }

    #[async_trait::async_trait]
    impl cadre_adapter::AgentSession for ScriptedClaudeSession {
        async fn send(&self, _text: &str) -> Result<(), cadre_adapter::AdapterError> {
            Ok(())
        }
        async fn respond_permission(
            &self,
            _request_id: &str,
            _allow: bool,
            _scope: cadre_adapter::ApprovalScope,
            _by: Option<&cadre_adapter::ApprovalDecider>,
        ) -> Result<(), cadre_adapter::AdapterError> {
            Ok(())
        }
        async fn stop(&self) -> Result<(), cadre_adapter::AdapterError> {
            Ok(())
        }
        fn vendor_session_id(&self) -> Option<String> {
            self.native_id.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl cadre_adapter::AgentAdapter for ScriptedClaude {
        fn id(&self) -> &'static str {
            "claude"
        }
        fn vendor(&self) -> Vendor {
            Vendor::Claude
        }
        fn capabilities(&self) -> cadre_adapter::AdapterCapabilities {
            cadre_adapter::AdapterCapabilities {
                interactive_approvals: true,
                mode: None,
            }
        }
        async fn start(
            &self,
            _opts: cadre_adapter::SpawnOptions,
        ) -> Result<
            (Box<dyn cadre_adapter::AgentSession>, cadre_adapter::Events),
            cadre_adapter::AdapterError,
        > {
            let (sink, events) = cadre_adapter::queue::channel();
            *self.sink.lock().unwrap() = Some(sink);
            Ok((
                Box::new(ScriptedClaudeSession {
                    native_id: Arc::clone(&self.native_id),
                }),
                events,
            ))
        }
    }

    /// Finds `<dir>/<id>.jsonl` by the vendor's rule — the agent's id, else the session's — and
    /// nothing else, so a transcript filed under an id the daemon never learned is not found.
    struct ById(PathBuf);

    #[async_trait::async_trait]
    impl LocateTranscript for ById {
        async fn locate(
            &self,
            _vendor: Vendor,
            session_id: &str,
            vendor_session_id: Option<&str>,
        ) -> Option<PathBuf> {
            let path = self
                .0
                .join(format!("{}.jsonl", vendor_session_id.unwrap_or(session_id)));
            path.exists().then_some(path)
        }
    }

    /// **The two errors of the report, gone.** A chat whose CLI chose its own transcript id: its
    /// older messages load, and the read a provider switch makes finds the transcript — where both
    /// used to answer "no transcript on this machine".
    #[tokio::test]
    async fn a_chat_reads_the_transcript_its_cli_named_for_history_and_a_provider_switch() {
        use cadre_daemon::branch::{Anchor, BranchReadRequest, BranchSource as _};
        let dir = tempdir("issue-1476");
        let driver = Arc::new(ScriptedClaude::default());
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(Arc::new(crate::adapters::BridgedAdapter::new(
            Arc::clone(&driver) as Arc<dyn cadre_adapter::AgentAdapter>,
            true,
        )));
        let mut deps = cadre_daemon::Deps::new(Arc::new(registry));
        deps.new_id = cadre_daemon::testing::seq_ids(&["s-chat"]);
        let manager = SessionManager::new(deps);
        manager
            .handle(
                ClientCommand::SessionSpawn(cadre_protocol::generated::SessionSpawn {
                    args: cadre_protocol::generated::SpawnArgs {
                        permission_mode: None,
                        adapter_id: None,
                        cols: None,
                        endpoint: None,
                        env: None,
                        extra: std::collections::BTreeMap::new(),
                        mcp_servers: None,
                        mode: None,
                        model: None,
                        profile_id: None,
                        rows: None,
                    },
                    conversation_id: None,
                    cwd: Some(r"C:\Users\ada\GameDesinger\.cadre\worktrees\fd187b79".to_owned()),
                    machine_id: "m1".to_owned(),
                    request_id: None,
                    r#type: cadre_protocol::generated::SessionSpawn::TYPE.to_owned(),
                    target: None,
                    vendor: Vendor::Claude,
                }),
                &cadre_daemon::ReplyContext {
                    binding_id: None,
                    local: false,
                    connection_id: "c1".to_owned(),
                    identity: None,
                    reply: Arc::new(|_| {}),
                },
            )
            .await;
        let transcript = dir.join("8d2344a8-cli-minted.jsonl");
        std::fs::copy(claude_transcript(&dir, 5), &transcript).expect("fixture");
        driver.set_native_id("8d2344a8-cli-minted");
        let service = HistoryService::new(manager.clone(), Arc::new(ById(dir)), MirrorIndex::new());

        let mut result = service.history(&cmd("s-chat")).await;
        for _ in 0..100 {
            if result.error.is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
            result = service.history(&cmd("s-chat")).await;
        }
        assert!(result.error.is_none(), "{result:?}");
        assert!(
            texts(&result).contains(&"message 4".to_owned()),
            "{result:?}"
        );

        let read = service
            .read(BranchReadRequest {
                session_id: "s-chat".into(),
                anchor: Anchor::Latest,
                source_title: None,
                source_model: None,
                recover_inputs: false,
                recovery_caller: None,
                target_vendor: Vendor::Codex,
                target_model: None,
            })
            .await
            .expect("switching provider reads the chat's transcript");
        assert_eq!(read.native_id.as_deref(), Some("8d2344a8-cli-minted"));
    }

    /// A session the machine has no transcript for is a reply with a reason, not a silence.
    #[tokio::test]
    async fn an_unknown_session_is_answered_with_a_reason() {
        let dir = tempdir("unknown");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, 2));
        let result = service.history(&cmd("s-nowhere")).await;
        assert!(result.error.is_some(), "{result:?}");
        assert!(result.events.is_empty());
        assert!(
            !result.has_more,
            "an error must not invite a client to page"
        );
        assert_eq!(
            result.request_id, "r1",
            "a refusal must correlate, or it never settles"
        );
    }

    /// **A cursor issued for one session is refused against another.**
    ///
    /// It names a byte offset, and an offset into another conversation's file names an arbitrary
    /// record. Drop the `cursor.session == cmd.session_id` guard and this answers with a window
    /// read at that offset instead.
    #[tokio::test]
    async fn a_cursor_from_another_session_is_refused_rather_than_reinterpreted() {
        let dir = tempdir("cross-cursor");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, 12));

        let first = service.history(&cmd("s-mirrored")).await;
        let cursor = first.cursor.clone().expect("a cursor");

        let mut forged = cmd("s-mirrored");
        forged.before = Some(cursor.replace("s-mirrored", "s-somewhere-else"));
        let refused = service.history(&forged).await;
        assert!(refused.error.is_some(), "{refused:?}");
        assert!(refused.events.is_empty());

        let mut mangled = cmd("s-mirrored");
        mangled.before = Some("not-a-cursor".to_owned());
        assert!(service.history(&mangled).await.error.is_some());
    }

    /// The client may lower the bounds and may not raise them past the protocol's ceiling.
    #[tokio::test]
    async fn the_line_cap_is_honoured_and_clamped() {
        let dir = tempdir("caps");
        let manager = manager();
        let service = service(&manager, claude_transcript(&dir, 12));

        let mut small = cmd("s-mirrored");
        small.max_bytes = None;
        small.max_lines = Some(3);
        let result = service.history(&small).await;
        assert_eq!(
            texts(&result),
            vec!["message 9", "message 10", "message 11"]
        );
        assert!(result.has_more);

        // Past the ceiling, and a nonsense negative: both land on something legal rather than
        // panicking or reading the whole file.
        let mut absurd = cmd("s-mirrored");
        absurd.max_bytes = Some(i64::MAX);
        absurd.max_lines = Some(-4);
        let result = service.history(&absurd).await;
        assert!(result.error.is_none(), "{result:?}");
        assert_eq!(
            texts(&result).len(),
            12,
            "clamped up to a legal window, not down to nothing"
        );
    }

    /* -------------------------------------------------------------- *
     * session.taskOutput
     * -------------------------------------------------------------- */

    /// A Claude layout under a scratch root: the transcript at `projects/<slug>/<sessionId>.jsonl`
    /// and the shell's output at `<root>/claude/<slug>/<sessionId>/tasks/<taskId>.output`.
    fn claude_layout(dir: &std::path::Path, output: Option<&str>) -> (PathBuf, PathBuf) {
        let transcript_dir = dir.join("projects").join("C--repo");
        std::fs::create_dir_all(&transcript_dir).unwrap();
        let transcript = transcript_dir.join("0195-sess.jsonl");
        std::fs::write(&transcript, "").unwrap();
        let root = dir.join("tmp");
        if let Some(text) = output {
            let tasks = root
                .join("claude")
                .join("C--repo")
                .join("0195-sess")
                .join("tasks");
            std::fs::create_dir_all(&tasks).unwrap();
            std::fs::write(tasks.join("bn0zrmlgx.output"), text).unwrap();
        }
        (transcript, root)
    }

    fn task_service(
        manager: &SessionManager,
        transcript: PathBuf,
        vendor: Vendor,
        root: PathBuf,
    ) -> Arc<HistoryService> {
        let index = MirrorIndex::new();
        index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1_755_000_000_000,
                path: transcript.clone(),
                session_id: "s-mirrored".to_owned(),
                vendor,
            }]
        }));
        HistoryService::with_task_output_root(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
            root,
        )
    }

    fn task_cmd(session_id: &str, task_id: &str, offset: Option<i64>) -> SessionTaskOutputCmd {
        SessionTaskOutputCmd {
            machine_id: "m1".to_owned(),
            max_bytes: None,
            offset,
            request_id: "r1".to_owned(),
            session_id: session_id.to_owned(),
            task_id: task_id.to_owned(),
            r#type: SessionTaskOutputCmd::TYPE.to_owned(),
        }
    }

    /// **The whole point: the output file is found from the transcript, never from a path the
    /// client sent.** Two reads — the tail, then what was appended after it.
    #[tokio::test]
    async fn a_task_output_read_finds_the_file_beside_the_transcript() {
        let dir = tempdir("task-output");
        let manager = manager();
        let (transcript, root) = claude_layout(&dir, Some("building...\n"));
        let service = task_service(&manager, transcript, Vendor::Claude, root.clone());

        let first = service
            .task_output(&task_cmd("s-mirrored", "bn0zrmlgx", None))
            .await;
        assert_eq!(first.error, None, "{first:?}");
        assert_eq!(first.text, "building...\n");
        assert_eq!((first.offset, first.size), (12, 12));
        assert_eq!(
            (
                first.request_id.as_str(),
                first.machine_id.as_str(),
                first.task_id.as_str()
            ),
            ("r1", "m1", "bn0zrmlgx")
        );

        let file = root
            .join("claude")
            .join("C--repo")
            .join("0195-sess")
            .join("tasks")
            .join("bn0zrmlgx.output");
        std::fs::write(&file, "building...\ndone\n").unwrap();
        let more = service
            .task_output(&task_cmd("s-mirrored", "bn0zrmlgx", Some(first.offset)))
            .await;
        assert_eq!(more.text, "done\n");
        assert_eq!((more.offset, more.size), (17, 17));
    }

    /// The reason a client sees when the file is not on this machine (a different `TMPDIR`, a
    /// cleaned temp directory) — a reply, not a silence, and not a window either.
    #[tokio::test]
    async fn a_task_output_read_of_a_missing_file_is_answered_not_found() {
        let dir = tempdir("task-missing");
        let manager = manager();
        let (transcript, root) = claude_layout(&dir, None);
        let service = task_service(&manager, transcript, Vendor::Claude, root);
        let result = service
            .task_output(&task_cmd("s-mirrored", "bn0zrmlgx", None))
            .await;
        assert_eq!(result.error.as_deref(), Some("not found"), "{result:?}");
        assert_eq!((result.offset, result.size), (0, 0));
    }

    #[tokio::test]
    async fn a_malformed_task_id_and_a_codex_session_are_refused() {
        let dir = tempdir("task-refused");
        let manager = manager();
        let (transcript, root) = claude_layout(&dir, Some("x"));
        let service = task_service(&manager, transcript.clone(), Vendor::Claude, root.clone());
        let result = service
            .task_output(&task_cmd("s-mirrored", "../../etc/passwd", None))
            .await;
        assert!(result.error.is_some(), "{result:?}");
        assert!(result.text.is_empty());

        let codex = task_service(&manager, transcript, Vendor::Codex, root);
        let result = codex
            .task_output(&task_cmd("s-mirrored", "bn0zrmlgx", None))
            .await;
        assert!(
            result
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("Claude"),
            "{result:?}"
        );

        let unknown = service
            .task_output(&task_cmd("s-nowhere", "bn0zrmlgx", None))
            .await;
        assert!(unknown.error.is_some());
        assert_eq!(
            unknown.request_id, "r1",
            "a refusal must correlate, or it never settles"
        );

        // A negative offset names no position and is not read as "the tail" (which `None` means).
        let negative = service
            .task_output(&task_cmd("s-mirrored", "bn0zrmlgx", Some(-1)))
            .await;
        assert!(negative.error.is_some(), "{negative:?}");
        assert!(negative.text.is_empty());
    }

    /* -------------------------------------------------------------- *
     * The relay surface
     * -------------------------------------------------------------- */

    #[derive(Default)]
    struct Wire {
        events: Mutex<Vec<DaemonEvent>>,
        notify: tokio::sync::Notify,
    }

    impl Wire {
        fn push(&self, event: DaemonEvent) {
            self.events.lock().unwrap().push(event);
            self.notify.notify_waiters();
        }

        async fn wait_events(&self, min_count: usize) {
            let deadline = std::time::Duration::from_secs(30);
            let wait = async {
                loop {
                    let notified = self.notify.notified();
                    if self.events.lock().unwrap().len() >= min_count {
                        return;
                    }
                    notified.await;
                }
            };
            let _ = tokio::time::timeout(deadline, wait).await;
        }

        fn relay_caller(self: &Arc<Self>, user_id: &str) -> Caller {
            let wire = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    binding_id: Some("b1".to_owned()),
                    local: false,
                    connection_id: format!("relay:m1:{user_id}"),
                    identity: Some(cadre_protocol::generated::Viewer {
                        name: user_id.to_owned(),
                        user_id: user_id.to_owned(),
                        avatar: None,
                    }),
                    reply: Arc::new(move |event| wire.push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| unreachable!("no bulk payload here")),
            )
        }

        fn local_caller(self: &Arc<Self>) -> Caller {
            let wire = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    binding_id: None,
                    local: true,
                    connection_id: "local-1".to_owned(),
                    identity: None,
                    reply: Arc::new(move |event| wire.push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| unreachable!("no bulk payload here")),
            )
        }

        fn results(&self) -> Vec<SessionHistoryResult> {
            self.events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::SessionHistoryResult(r) => Some(r.clone()),
                    _ => None,
                })
                .collect()
        }
    }

    /// **A refusal has to be answered, not dropped** — the lesson `crate::search` records.
    #[tokio::test]
    async fn a_relay_caller_with_no_machine_role_is_refused_rather_than_ignored() {
        let dir = tempdir("refusal");
        let manager = manager();
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, 4)),
            &manager,
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionHistoryCmd(cmd("s-mirrored")),
            &wire.relay_caller("stranger"),
        )
        .await;

        let results = wire.results();
        assert_eq!(
            results.len(),
            1,
            "the refusal is a reply, not a silence: {results:?}"
        );
        assert_eq!(results[0].request_id, "r1");
        assert!(results[0].error.is_some(), "{:?}", results[0]);
        assert!(
            results[0].events.is_empty(),
            "a refused read leaks no history"
        );
    }

    /// The same gate, for the same reason, on `session.taskOutput`: a stranger's read of a shell's
    /// output is a reply with a reason and no text, and a sharee's is the text.
    #[tokio::test]
    async fn round_index_and_details_use_targeted_replies_and_the_machine_read_gate() {
        let dir = tempdir("round-read-gate");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        // Owned by this binding: a relay read reaches only what its binding lists (#203).
        register(&manager, "s-mirrored", Some("b1"));
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, 4)),
            &manager,
        );
        let wire = Arc::new(Wire::default());
        let command = cadre_protocol::generated::SessionRoundsCmd {
            r#type: "session.rounds".into(),
            machine_id: "m1".into(),
            request_id: "r-round".into(),
            session_id: "s-mirrored".into(),
            round_id: None,
            cursor: None,
        };
        host.handle(
            ClientCommand::SessionRoundsCmd(command.clone()),
            &wire.relay_caller("stranger"),
        )
        .await;
        host.handle(
            ClientCommand::SessionRoundsCmd(command.clone()),
            &wire.relay_caller("guest"),
        )
        .await;
        wire.wait_events(2).await;
        let replies: Vec<_> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::SessionRoundsResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(replies.len(), 2);
        assert!(replies[0].error.is_some());
        assert!(replies[0].rounds.is_empty());
        assert!(replies[1].error.is_none(), "{:?}", replies[1]);
        assert_eq!(replies[1].count, 4);
        assert!(replies[1].events.is_empty());
        let mut details = command;
        details.round_id = Some(replies[1].rounds[0].id.clone());
        host.handle(
            ClientCommand::SessionRoundsCmd(details),
            &wire.relay_caller("guest"),
        )
        .await;
        wire.wait_events(3).await;
        let events = wire.events.lock().unwrap();
        let Some(DaemonEvent::SessionRoundsResult(result)) = events.last() else {
            panic!("targeted details reply")
        };
        assert!(result.error.is_none());
        assert!(!result.events.is_empty());
        assert_eq!(result.request_id, "r-round");
    }

    #[tokio::test]
    async fn task_output_over_the_relay_is_gated_by_the_machine_role() {
        let dir = tempdir("task-relay");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        // Owned by this binding: a relay read reaches only what its binding lists (#203).
        register(&manager, "s-mirrored", Some("b1"));
        let (transcript, root) = claude_layout(&dir, Some("hi\n"));
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            task_service(&manager, transcript, Vendor::Claude, root),
            &manager,
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionTaskOutputCmd(task_cmd("s-mirrored", "bn0zrmlgx", None)),
            &wire.relay_caller("stranger"),
        )
        .await;
        host.handle(
            ClientCommand::SessionTaskOutputCmd(task_cmd("s-mirrored", "bn0zrmlgx", None)),
            &wire.relay_caller("guest"),
        )
        .await;
        wire.wait_events(2).await;

        let results: Vec<SessionTaskOutputResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::SessionTaskOutputResult(r) => Some(r.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            results.len(),
            2,
            "both answered, neither dropped: {results:?}"
        );
        assert!(
            results[0].error.is_some(),
            "the stranger is refused: {:?}",
            results[0]
        );
        assert!(results[0].text.is_empty(), "a refused read leaks no output");
        assert_eq!(results[1].error, None, "the sharee reads: {:?}", results[1]);
        assert_eq!(results[1].text, "hi\n");
    }

    /* -------------------------------------------------------------- *
     * The git reads, gated the same way
     * -------------------------------------------------------------- */

    /// A service whose git reads run against a real temporary repository, over the seam
    /// [`crate::git_view::GitView`] exposes.
    fn git_service(manager: &SessionManager, repo: &std::path::Path) -> Arc<HistoryService> {
        let dir = tempdir("git-roster");
        let index = MirrorIndex::new();
        // The roster is what `cwd_of` reads, so the session has to be *registered*, not merely
        // tracked: `search_roster` publishes sessions, and the transcript index does not create
        // them. Registered with no agent, which is the seam `register_deferred_mirror` exists for.
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        manager.register_deferred_mirror(
            "s-mirrored",
            "m1",
            Vendor::Claude,
            &repo.display().to_string(),
            factory,
            None,
            // Bound to `b1`, the binding every relay fixture below is built on, because a relay read
            // reaches only the sessions its binding owns (#203). Loopback callers are unscoped.
            Some("b1".to_owned()),
            None,
            None,
            None,
            cadre_protocol::generated::SessionStatus::Running,
        );
        let _ = &dir;
        HistoryService::with_task_output_root(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
            dir,
        )
    }

    fn summary_cmd(session_id: &str) -> VcsSummaryCmd {
        VcsSummaryCmd {
            request_id: "r1".to_owned(),
            session_id: session_id.to_owned(),
            r#type: VcsSummaryCmd::TYPE.to_owned(),
        }
    }

    fn diff_cmd(session_id: &str, target: &str) -> VcsDiffCmd {
        VcsDiffCmd {
            file_offset: None,
            max_bytes: None,
            request_id: "r1".to_owned(),
            session_id: session_id.to_owned(),
            target: target.to_owned(),
            r#type: VcsDiffCmd::TYPE.to_owned(),
        }
    }

    fn remote_cmd(session_id: &str) -> VcsRemoteCmd {
        VcsRemoteCmd {
            request_id: "r1".to_owned(),
            session_id: session_id.to_owned(),
            r#type: VcsRemoteCmd::TYPE.to_owned(),
        }
    }

    /// **The owner's case, end to end (#1134): a session that made two commits on a branch of ten
    /// shows two.** A real repository with ten commits; a real Claude transcript on disk in which the
    /// session committed two of them through its `Bash` tool and printed git's summary line for
    /// each; a third `git log` call that *prints* a summary-shaped line and must not count. Read
    /// through `HistoryService::vcs_summary`, which is the path a client's `vcs.summary` takes.
    ///
    /// Then the honest empty state: a session whose transcript made no commits gets
    /// `sessionCommits: []` — an answer — and not the branch's ten.
    #[tokio::test]
    async fn a_session_that_made_two_commits_on_a_branch_of_ten_shows_two() {
        let repo = crate::git_view::tests_support::repo("session-commits");
        let git = crate::git_view::tests_support::git;
        for n in 3..=10 {
            std::fs::write(repo.path().join("tracked.txt"), "x\n".repeat(n)).unwrap();
            git(repo.path(), &["commit", "-qam", &format!("commit {n}")]);
        }
        let log = git(repo.path(), &["log", "--format=%h %s"]);
        let short = |subject: &str| -> String {
            log.lines()
                .find(|line| line.ends_with(subject))
                .and_then(|line| line.split_whitespace().next())
                .unwrap()
                .to_owned()
        };
        let (four, seven, nine) = (short("commit 4"), short("commit 7"), short("commit 9"));

        let manager = manager();
        let transcript_dir = tempdir("session-commits-transcript");
        let transcript = transcript_dir.join("s.jsonl");
        let line = |uuid: &str, parent: Option<&str>, message: serde_json::Value| {
            let mut record = serde_json::json!({
                "type": message["role"], "uuid": uuid, "timestamp": "2026-10-02T00:00:00Z",
                "message": message,
            });
            if let Some(parent) = parent {
                record["parentUuid"] = serde_json::json!(parent);
            }
            format!("{record}\n")
        };
        let use_ = |id: &str, command: &str| {
            serde_json::json!({"role":"assistant","content":[
            {"type":"tool_use","id":id,"name":"Bash","input":{"command":command}}]})
        };
        let out = |id: &str, text: String| {
            serde_json::json!({"role":"user","content":[
            {"type":"tool_result","tool_use_id":id,"content":text}]})
        };
        let body = [
            line(
                "a1",
                None,
                use_("t1", "git add -A && git commit -m 'commit 4'"),
            ),
            line(
                "u1",
                Some("a1"),
                out("t1", format!("[main {four}] commit 4\n 1 file changed")),
            ),
            line("a2", Some("u1"), use_("t2", "git log -1")),
            line(
                "u2",
                Some("a2"),
                out("t2", format!("[main {nine}] printed by a log, not made")),
            ),
            line("a3", Some("u2"), use_("t3", "git commit -am 'commit 7'")),
            line(
                "u3",
                Some("a3"),
                out("t3", format!("[main {seven}] commit 7\n 1 file changed")),
            ),
        ]
        .concat();
        std::fs::write(&transcript, body).unwrap();

        let service = git_service(&manager, repo.path());
        let tracked = transcript.clone();
        service.index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1_755_000_000_000,
                path: tracked.clone(),
                session_id: "s-mirrored".to_owned(),
                vendor: Vendor::Claude,
            }]
        }));

        let summary = service.vcs_summary(&summary_cmd("s-mirrored")).await;
        let repo_summary = summary.repo.expect("a repository");
        assert_eq!(repo_summary.commits.len(), 10, "the branch has ten");
        let mine: Vec<&str> = repo_summary
            .session_commits
            .as_deref()
            .expect("the transcript was read")
            .iter()
            .map(|commit| commit.subject.as_str())
            .collect();
        assert_eq!(
            mine,
            vec!["commit 7", "commit 4"],
            "two, newest first, not the logged one"
        );
        assert_eq!(repo_summary.session_commits_complete, Some(true));

        // A session whose transcript committed nothing: an empty answer, not the branch.
        std::fs::write(
            &transcript,
            [
                line("a1", None, use_("t1", "ls")),
                line("u1", Some("a1"), out("t1", "a\nb".into())),
            ]
            .concat(),
        )
        .unwrap();
        let none = service.vcs_summary(&summary_cmd("s-mirrored")).await;
        let none = none.repo.expect("a repository");
        assert_eq!(none.session_commits, Some(Vec::new()), "{none:?}");
        assert_eq!(
            none.commits.len(),
            10,
            "the branch history is still there for the disclosure"
        );

        // The same checkout and service with a current Codex rollout. Native command items run
        // inside an exec wrapper; each one's own command/output is the evidence, not the wrapper.
        let codex_path = transcript_dir.join("codex.jsonl");
        let meta = serde_json::json!({"type":"session_meta","payload":{"id":"codex-test"}});
        let native = |id: &str, command: &str, sha: &str, code: i64| {
            serde_json::json!({
                "timestamp":"2026-10-02T00:00:00Z", "type":"event_msg", "payload": {
                    "type":"item_completed", "item": { "type":"CommandExecution", "id":id,
                        "command":["/bin/zsh","-lc",command], "aggregated_output":format!("[main {sha}] result"),
                        "exit_code":code, "status":if code == 0 { "completed" } else { "failed" }
                    }
                }
            })
        };
        let codex_body = [
            meta.clone(),
            native("exec-four", "git commit -m 'commit 4'", &four, 0),
            native("exec-log", "git log -1", &nine, 0),
            native("exec-failed", "git commit -m failed", &nine, 1),
            native("exec-seven", "git commit -am 'commit 7'", &seven, 0),
        ]
        .iter()
        .map(|record| format!("{record}\n"))
        .collect::<String>();
        std::fs::write(&codex_path, codex_body).unwrap();
        let tracked = codex_path.clone();
        service.index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 1_755_000_000_000,
                path: tracked.clone(),
                session_id: "s-mirrored".to_owned(),
                vendor: Vendor::Codex,
            }]
        }));
        let summary = service
            .vcs_summary(&summary_cmd("s-mirrored"))
            .await
            .repo
            .unwrap();
        assert_eq!(
            summary
                .session_commits
                .as_ref()
                .unwrap()
                .iter()
                .map(|commit| commit.subject.as_str())
                .collect::<Vec<_>>(),
            vec!["commit 7", "commit 4"]
        );
        // A failed chained command printed commit evidence; don't claim this search is exhaustive.
        assert_eq!(summary.session_commits_complete, Some(false));
        std::fs::write(
            &codex_path,
            format!("{meta}\n{}\n", native("log", "git log -1", &nine, 0)),
        )
        .unwrap();
        let none = service
            .vcs_summary(&summary_cmd("s-mirrored"))
            .await
            .repo
            .unwrap();
        assert_eq!(none.session_commits, Some(Vec::new()));
        assert_eq!(none.commits.len(), 10);
    }

    /// **A relay caller with no machine role is refused for all three** — and the refusal is a
    /// normal result carrying `error`, echoing the request, not a dropped frame and not a panic.
    ///
    /// This is the machine-level contract of #867 and is deliberately not narrowed per session: the
    /// same gate `session.history` and `session.taskOutput` pass through.
    #[tokio::test]
    async fn a_stranger_is_refused_the_git_reads_rather_than_ignored() {
        let repo = crate::git_view::tests_support::repo("relay-git-stranger");
        let manager = manager();
        let service = git_service(&manager, repo.path());
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            Arc::clone(&service),
            &manager,
        );
        let wire = Arc::new(Wire::default());
        // `manager()` sets no role for `stranger`, so `machine_role_for` is `None` and
        // `machine_role_resolver` returns `None` — the `Some(None)`-shaped refusal the resolver
        // flattens. A principal the machine *has* shared with is the next case.
        host.handle(
            ClientCommand::VcsSummaryCmd(summary_cmd("s-mirrored")),
            &wire.relay_caller("stranger"),
        )
        .await;
        host.handle(
            ClientCommand::VcsDiffCmd(diff_cmd("s-mirrored", "worktree:a.txt")),
            &wire.relay_caller("stranger"),
        )
        .await;
        host.handle(
            ClientCommand::VcsRemoteCmd(remote_cmd("s-mirrored")),
            &wire.relay_caller("stranger"),
        )
        .await;

        let events = wire.events.lock().unwrap().clone();
        let summaries: Vec<VcsSummaryResult> = events
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsSummaryResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        let diffs: Vec<VcsDiffResult> = events
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsDiffResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        let remotes: Vec<VcsRemoteResult> = events
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsRemoteResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();

        assert_eq!(
            (summaries.len(), diffs.len(), remotes.len()),
            (1, 1, 1),
            "every refusal is a reply, not a silence: {events:?}"
        );
        for summary in &summaries {
            assert!(
                summary.error.is_some(),
                "the stranger is refused: {summary:?}"
            );
            assert!(summary.repo.is_none(), "a refused read leaks no repository");
            assert_eq!(summary.request_id, "r1");
            assert_eq!(summary.session_id, "s-mirrored");
        }
        for diff in &diffs {
            assert!(diff.error.is_some(), "{diff:?}");
            assert!(diff.files.is_empty(), "a refused read leaks no patch");
            assert_eq!(diff.request_id, "r1");
            assert_eq!(diff.session_id, "s-mirrored");
            assert_eq!(diff.target, "worktree:a.txt", "the target is echoed back");
        }
        for remote in &remotes {
            assert!(remote.error.is_some(), "{remote:?}");
            assert!(
                remote.remote_url.is_none(),
                "a refused read leaks no remote"
            );
            assert_eq!(remote.request_id, "r1");
            assert_eq!(remote.session_id, "s-mirrored");
        }
    }

    /// **An observer reads git info.** The deliberate half of the contract: an observer can already
    /// read the transcript of every session on a machine they hold a role for, and the checkout is
    /// the same project — so git is not a narrower door, and refusing it would show a permanent
    /// error to a role that may read everything else.
    #[tokio::test]
    async fn an_observer_may_read_git_info() {
        let repo = crate::git_view::tests_support::repo("relay-git-observer");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        let service = git_service(&manager, repo.path());
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service,
            &manager,
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::VcsSummaryCmd(summary_cmd("s-mirrored")),
            &wire.relay_caller("guest"),
        )
        .await;

        wire.wait_events(1).await;
        let summaries: Vec<VcsSummaryResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsSummaryResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(summaries.len(), 1, "the observer is answered");
        let summary = &summaries[0];
        assert_eq!(
            summary.error, None,
            "an observer holds a machine role, so git is not a narrower door: {summary:?}"
        );
        let repo_summary = summary.repo.as_ref().expect("a repository answer");
        assert_eq!(repo_summary.branch, "main");
        assert!(
            !repo_summary.commits.is_empty(),
            "the observer reads the real log: {repo_summary:?}"
        );
    }

    /// **But not the forge.** `vcs.remote` asks GitHub with the owner's `gh` sign-in, so a shared
    /// role is refused it -- what a collaborator sees of a forge is what the owner chose to share
    /// through the GitHub plugin, never the owner's credentials by another door.
    #[tokio::test]
    async fn a_shared_role_is_refused_the_forge_read() {
        let repo = crate::git_view::tests_support::repo("relay-git-forge-collaborator");
        let manager = manager();
        manager.set_default_role("guest", Role::Collaborator);
        let service = git_service(&manager, repo.path());
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service,
            &manager,
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::VcsRemoteCmd(remote_cmd("s-mirrored")),
            &wire.relay_caller("guest"),
        )
        .await;
        let remotes: Vec<VcsRemoteResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsRemoteResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(remotes.len(), 1);
        assert!(remotes[0]
            .error
            .as_deref()
            .is_some_and(|error| error.contains("only this machine's owner")));
        assert!(remotes[0].prs.is_none() && remotes[0].remote_url.is_none());
    }

    /// The local socket answers all three rather than dropping them.
    ///
    /// `SessionManager::handle` ends in `_ => {}`, so an unwired command is not an error a client
    /// can see — it is a request nobody answers, which reads as the machine timing out.
    #[tokio::test]
    async fn the_local_socket_answers_the_git_reads() {
        let repo = crate::git_view::tests_support::repo("relay-git-local");
        let manager = manager();
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            git_service(&manager, repo.path()),
            &manager,
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::VcsSummaryCmd(summary_cmd("s-mirrored")),
            &wire.local_caller(),
        )
        .await;
        wire.wait_events(1).await;

        let summaries: Vec<VcsSummaryResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsSummaryResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            summaries.len(),
            1,
            "the local socket must answer vcs.summary; a dropped command reads as a timeout"
        );
        assert_eq!(summaries[0].error, None, "{:?}", summaries[0]);
        assert!(summaries[0].repo.is_some());
    }

    /// **The guard is on the input, not the outcome**: a hostile target from a relay caller is
    /// refused before any process is spawned, and the refusal arrives as a normal result.
    ///
    /// The service here is wired to a real repository, so a guard that ran *after* the read would
    /// report a different reason — or, for `--upload-pack=…`, would have already executed something.
    #[tokio::test]
    async fn a_hostile_diff_target_is_refused_before_git_is_run() {
        let repo = crate::git_view::tests_support::repo("relay-git-hostile");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            git_service(&manager, repo.path()),
            &manager,
        );
        let wire = Arc::new(Wire::default());
        for target in [
            "--upload-pack=touch /tmp/pwned",
            "worktree:-",
            "commit:HEAD~1",
        ] {
            host.handle(
                ClientCommand::VcsDiffCmd(diff_cmd("s-mirrored", target)),
                &wire.relay_caller("guest"),
            )
            .await;
        }
        wire.wait_events(3).await;

        let diffs: Vec<VcsDiffResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsDiffResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(diffs.len(), 3, "each refusal is answered: {diffs:?}");
        for diff in &diffs {
            assert!(diff.error.is_some(), "{diff:?}");
            assert!(diff.files.is_empty());
        }
        assert!(
            !std::path::Path::new("/tmp/pwned").exists(),
            "an option-shaped target must never reach git"
        );
    }

    /// A relay caller the machine *is* shared with reads it, and so does the owner.
    #[tokio::test]
    async fn the_owner_and_a_machine_sharee_both_read_history() {
        let dir = tempdir("sharee");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        // Owned by this binding: a relay read reaches only what its binding lists (#203).
        register(&manager, "s-mirrored", Some("b1"));
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, 4)),
            &manager,
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionHistoryCmd(cmd("s-mirrored")),
            &wire.local_caller(),
        )
        .await;
        host.handle(
            ClientCommand::SessionHistoryCmd(cmd("s-mirrored")),
            &wire.relay_caller("guest"),
        )
        .await;
        wire.wait_events(2).await;

        let results = wire.results();
        assert_eq!(results.len(), 2, "{results:?}");
        for result in &results {
            assert!(result.error.is_none(), "an observer reads: {result:?}");
            assert!(!result.events.is_empty());
        }
    }

    /// #203: two accounts on one machine are two bindings. A relay caller on `b1` holding a machine
    /// role must still be refused the transcript of a session another binding owns, or that no
    /// binding owns -- in the same words a stranger gets, so the refusal reveals nothing -- while the
    /// loopback user reads it.
    #[tokio::test]
    async fn a_relay_history_read_is_refused_for_another_bindings_session() {
        for (owner, label) in [(Some("b2"), "another account's binding"), (None, "unbound")] {
            let dir = tempdir("cross-binding-history");
            let manager = manager();
            manager.set_default_role("guest", Role::Observer);
            register(&manager, "s-mirrored", owner);
            let host = RelayHistoryHost::new(
                Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
                service(&manager, claude_transcript(&dir, 4)),
                &manager,
            );
            let wire = Arc::new(Wire::default());
            host.handle(
                ClientCommand::SessionHistoryCmd(cmd("s-mirrored")),
                &wire.relay_caller("guest"),
            )
            .await;
            host.handle(
                ClientCommand::SessionHistoryCmd(cmd("s-mirrored")),
                &wire.local_caller(),
            )
            .await;
            wire.wait_events(2).await;
            let results = wire.results();
            assert_eq!(results.len(), 2, "{label}: {results:?}");
            assert_eq!(
                results[0].error,
                history_refusal(&cmd("s-mirrored")).error,
                "{label}: the relay caller is refused as a stranger would be"
            );
            assert!(results[0].events.is_empty(), "{label}");
            assert!(results[1].error.is_none(), "{label}: loopback reads it");
            assert!(!results[1].events.is_empty(), "{label}");
        }
    }

    /// Register a mirror with an explicit cwd and parent, for the cross-binding fixtures below.
    fn register_with(
        manager: &SessionManager,
        session_id: &str,
        cwd: &str,
        binding: Option<&str>,
        parent: Option<&str>,
    ) {
        let factory: cadre_daemon::MirrorFactory = Arc::new(|_start_offset| {
            Box::pin(async {
                Err(cadre_daemon::adapter::AgentError::new(
                    "not materialised here",
                ))
            })
        });
        manager.register_deferred_mirror(
            session_id,
            "m1",
            Vendor::Claude,
            cwd,
            factory,
            None,
            binding.map(str::to_owned),
            None,
            None,
            parent.map(|native| cadre_daemon::MirrorParent {
                native_id: native.to_owned(),
                tool_call_id: None,
                subagent_path: None,
            }),
            cadre_protocol::generated::SessionStatus::Running,
        );
    }

    /// Raised by the independent review (#203): `vcs.status` counted every session's folder as a
    /// grantable root, so a relay caller on `b1` could read the changed files of a checkout only a
    /// session on `b2` had open. Only the caller's own binding's session folders count now; the
    /// loopback user still reads it.
    #[tokio::test]
    async fn vcs_status_over_a_relay_does_not_reach_another_bindings_session_folder() {
        let repo = crate::git_view::tests_support::repo("relay-vcs-status-cross-binding");
        let root = repo.path().display().to_string();
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        register_with(&manager, "s-other", &root, Some("b2"), None);
        let service = service(&manager, PathBuf::from("unused.jsonl"));
        let vcs = Arc::new(cadre_vcs::VcsRegistry::new());
        let projects = Arc::new(cadre_daemon_support::projects::ProjectManager::new(
            cadre_daemon_support::projects::ProjectManagerDeps {
                vcs: Arc::clone(&vcs),
                store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                    tempdir("vcs-status-projects").join("state.json"),
                )),
                worktree_root: None,
                new_id: cadre_daemon_support::projects::uuid_ids(),
                create_watcher: cadre_daemon_support::projects::default_create_watcher(),
                shell_cwds: Arc::new(Vec::new),
            },
        ));
        service.set_vcs_status(Arc::new(crate::vcs_status::VcsStatusReader::new(
            vcs, projects,
        )));

        // The containment answer itself, both ways.
        let elsewhere: std::collections::HashSet<String> =
            ["s-mine".to_owned()].into_iter().collect();
        assert_eq!(
            service.vcs_status_contained_within(&root, Some(&elsewhere)),
            None
        );
        assert!(
            service.vcs_status_contained(&root).is_some(),
            "loopback is unscoped"
        );

        // And through the relay host, which is where a caller on b1 meets it.
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            Arc::clone(&service),
            &manager,
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::VcsStatusRequest(cadre_protocol::generated::VcsStatusRequest {
                ignored: None,
                machine_id: "m1".to_owned(),
                request_id: "r-status".to_owned(),
                root: root.clone(),
                r#type: cadre_protocol::generated::VcsStatusRequest::TYPE.to_owned(),
            }),
            &wire.relay_caller("guest"),
        )
        .await;
        let statuses: Vec<cadre_protocol::generated::VcsStatusResult> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::VcsStatusResult(result) => Some(result.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(statuses.len(), 1, "{statuses:?}");
        assert!(
            statuses[0].error.is_some() && statuses[0].files.is_empty(),
            "a caller on b1 is refused b2's checkout: {:?}",
            statuses[0]
        );
    }

    /// Raised by the independent review (#203): a subagent's task output is read from its
    /// **parent's** directory. A child on `b1` whose parent is on `b2` must not open it; the same
    /// child with its parent on `b1` reads it.
    #[tokio::test]
    async fn a_subagents_task_output_needs_its_parent_on_the_same_binding() {
        for (parent_binding, readable) in [(Some("b2"), false), (Some("b1"), true)] {
            let dir = tempdir("task-parent-binding");
            let manager = manager();
            manager.set_default_role("guest", Role::Observer);
            register_with(&manager, "s-parent", "C:/repo", parent_binding, None);
            register_with(
                &manager,
                "s-mirrored",
                "C:/repo",
                Some("b1"),
                Some("s-parent"),
            );
            let (transcript, root) = claude_layout(&dir, Some("hi\n"));
            let host = RelayHistoryHost::new(
                Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
                task_service(&manager, transcript, Vendor::Claude, root),
                &manager,
            );
            let wire = Arc::new(Wire::default());
            host.handle(
                ClientCommand::SessionTaskOutputCmd(task_cmd("s-mirrored", "bn0zrmlgx", None)),
                &wire.relay_caller("guest"),
            )
            .await;
            wire.wait_events(1).await;
            let results: Vec<SessionTaskOutputResult> = wire
                .events
                .lock()
                .unwrap()
                .iter()
                .filter_map(|event| match event {
                    DaemonEvent::SessionTaskOutputResult(result) => Some(result.clone()),
                    _ => None,
                })
                .collect();
            assert_eq!(results.len(), 1, "{results:?}");
            if readable {
                assert_eq!(results[0].error, None, "parent on b1: {:?}", results[0]);
                assert_eq!(results[0].text, "hi\n");
            } else {
                assert_eq!(
                    results[0].error.as_deref(),
                    Some("this machine is not shared with you"),
                    "parent on b2: {:?}",
                    results[0]
                );
                assert!(results[0].text.is_empty());
            }
        }
    }

    /// Everything this decorator does not own still reaches the host beneath it.
    #[tokio::test]
    async fn every_other_command_passes_through() {
        let dir = tempdir("passthrough");
        let manager = manager();
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            service(&manager, claude_transcript(&dir, 2)),
            &manager,
        );

        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionList(cadre_protocol::generated::SessionList {
                r#type: cadre_protocol::generated::SessionList::TYPE.to_owned(),
            }),
            &wire.local_caller(),
        )
        .await;

        assert!(
            wire.results().is_empty(),
            "a session.list is not a history result"
        );
        assert!(
            !wire.events.lock().unwrap().is_empty(),
            "the inner host answered session.list, so the passthrough is real"
        );
    }

    /* -------------------------------------------------------------- *
     * The local socket
     * -------------------------------------------------------------- */

    #[derive(Default)]
    struct Collector {
        events: Mutex<Vec<DaemonEvent>>,
    }

    impl cadre_transport::ReplyChannel for Collector {
        fn reply(&self, event: &DaemonEvent) {
            self.events.lock().unwrap().push(event.clone());
        }
    }

    /// **The second dispatch path, which fails silently when it is missed.**
    ///
    /// Drop the `with_history` call or the dispatch branch and this runs to its deadline: the
    /// command reaches `SessionManager::handle`'s `_ => {}` and is never answered, which the
    /// desktop client reports as its own local daemon having timed out.
    #[tokio::test]
    async fn the_local_socket_answers_a_history_read_rather_than_dropping_it() {
        use cadre_transport::SessionHost;

        let dir = tempdir("local-socket");
        let manager = manager();
        let host = crate::host::DaemonHost::new(
            manager.clone(),
            None,
            Arc::new(|| unreachable!("daemon.info is not asked for here")),
            Arc::new(|| {}),
        )
        .with_history(service(&manager, claude_transcript(&dir, 4)));

        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(cadre_transport::ReplyContext::new(
            "c1".to_owned(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(ClientCommand::SessionHistoryCmd(cmd("s-mirrored")), &ctx);

        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let found = channel
                    .events
                    .lock()
                    .unwrap()
                    .iter()
                    .find_map(|event| match event {
                        DaemonEvent::SessionHistoryResult(r) => Some(r.clone()),
                        _ => None,
                    });
                if let Some(found) = found {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(
            "the local socket must answer session.history; a dropped command reads as a timeout",
        );

        assert_eq!(reply.request_id, "r1");
        assert!(reply.error.is_none(), "{reply:?}");
        assert!(
            !reply.events.is_empty(),
            "the same reader answers on both surfaces: {reply:?}"
        );
    }

    /// The same silent failure mode for `session.taskOutput`: drop the dispatch branch in
    /// `DaemonHost` and this runs to its deadline.
    #[tokio::test]
    async fn the_local_socket_answers_a_task_output_read_rather_than_dropping_it() {
        use cadre_transport::SessionHost;

        let dir = tempdir("local-task-output");
        let manager = manager();
        let (transcript, root) = claude_layout(&dir, Some("from the socket\n"));
        let host = crate::host::DaemonHost::new(
            manager.clone(),
            None,
            Arc::new(|| unreachable!("daemon.info is not asked for here")),
            Arc::new(|| {}),
        )
        .with_history(task_service(&manager, transcript, Vendor::Claude, root));

        let channel = Arc::new(Collector::default());
        let ctx = Arc::new(cadre_transport::ReplyContext::new(
            "c1".to_owned(),
            true,
            Arc::clone(&channel) as Arc<dyn cadre_transport::ReplyChannel>,
        ));
        host.handle(
            ClientCommand::SessionTaskOutputCmd(task_cmd("s-mirrored", "bn0zrmlgx", None)),
            &ctx,
        );

        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let found = channel
                    .events
                    .lock()
                    .unwrap()
                    .iter()
                    .find_map(|event| match event {
                        DaemonEvent::SessionTaskOutputResult(r) => Some(r.clone()),
                        _ => None,
                    });
                if let Some(found) = found {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(
            "the local socket must answer session.taskOutput; a dropped command reads as a timeout",
        );

        assert_eq!(reply.request_id, "r1");
        assert_eq!(reply.error, None, "{reply:?}");
        assert_eq!(reply.text, "from the socket\n");
    }

    /* -------------------------------------------------------------- *
     * Attribution past the replay ring (#1133)
     * -------------------------------------------------------------- */

    struct SeededAttributions(Vec<cadre_daemon_support::turn_attribution::TurnAttributionRecord>);

    /// Rows a test can add to between two hydrations.
    #[derive(Default)]
    struct GrowingAttributions(
        Mutex<Vec<cadre_daemon_support::turn_attribution::TurnAttributionRecord>>,
    );

    #[async_trait::async_trait]
    impl cadre_daemon_support::turn_attribution::TurnAttributionStore for GrowingAttributions {
        async fn load(
            &self,
        ) -> Result<
            Vec<cadre_daemon_support::turn_attribution::TurnAttributionRecord>,
            cadre_daemon_support::turn_attribution::TurnAttributionStoreError,
        > {
            Ok(self.0.lock().unwrap().clone())
        }

        async fn put(
            &self,
            _record: &cadre_daemon_support::turn_attribution::TurnAttributionRecord,
            _cap: usize,
        ) -> Result<(), cadre_daemon_support::turn_attribution::TurnAttributionStoreError> {
            Ok(())
        }
    }

    #[async_trait::async_trait]
    impl cadre_daemon_support::turn_attribution::TurnAttributionStore for SeededAttributions {
        async fn load(
            &self,
        ) -> Result<
            Vec<cadre_daemon_support::turn_attribution::TurnAttributionRecord>,
            cadre_daemon_support::turn_attribution::TurnAttributionStoreError,
        > {
            Ok(self.0.clone())
        }

        async fn put(
            &self,
            _record: &cadre_daemon_support::turn_attribution::TurnAttributionRecord,
            _cap: usize,
        ) -> Result<(), cadre_daemon_support::turn_attribution::TurnAttributionStoreError> {
            Ok(())
        }
    }

    /// **The case a user reaches without doing anything unusual**: scrolling back past the ring,
    /// with the daemon still running. Turn 3 of the transcript was a plugin's; the page that reads it
    /// back from the vendor's file — and the round index's prompt preview — must say so, and the
    /// person's turns around it must not gain the label.
    #[tokio::test]
    async fn a_paged_in_plugin_turn_is_still_the_plugins() {
        use cadre_daemon_support::turn_attribution::{text_hash, TurnAttributionRecord};
        let dir = tempdir("attribution");
        let path = claude_transcript(&dir, 6);
        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        deps.turn_attribution_store =
            Some(Arc::new(SeededAttributions(vec![TurnAttributionRecord {
                vendor: "claude".into(),
                native_session_id: "s-mirrored".into(),
                text_hash: text_hash("message 3"),
                sent_hash: text_hash("message 3"),
                sent_at: "2026-08-20T10:00:01.000Z".into(),
                attribution: serde_json::json!({
                    "userId": "u-1", "name": "Ann", "origin": "plugin",
                    "pluginOrigin": { "pluginId": "cadre.example", "name": "Example Plugin" },
                })
                .to_string(),
            }])));
        let manager = SessionManager::new(deps);
        manager.hydrate_turn_attributions().await;
        let service = service(&manager, path);

        let mut command = cmd("s-mirrored");
        command.max_bytes = Some(1_000_000);
        let result = service.history(&command).await;
        assert!(result.error.is_none(), "{result:?}");
        let turns: Vec<&serde_json::Value> = result
            .events
            .iter()
            .filter(|e| e.event.kind == EventKind::UserMessage)
            .filter_map(|e| e.event.data.as_ref())
            .collect();
        assert_eq!(turns.len(), 6);
        for (i, data) in turns.iter().enumerate() {
            if i == 3 {
                assert_eq!(data["origin"], serde_json::json!("plugin"), "{data}");
                assert_eq!(
                    data["pluginOrigin"]["pluginId"],
                    serde_json::json!("cadre.example")
                );
            } else {
                assert!(
                    data.get("origin").is_none(),
                    "turn {i} gained a label: {data}"
                );
            }
        }

        let rounds = service
            .rounds(&cadre_protocol::generated::SessionRoundsCmd {
                cursor: None,
                machine_id: "m1".into(),
                request_id: "r2".into(),
                round_id: None,
                session_id: "s-mirrored".into(),
                r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
            })
            .await;
        assert!(rounds.error.is_none(), "{rounds:?}");
        let prompt = rounds.rounds[3]
            .prompt
            .as_ref()
            .and_then(|p| p.event.data.clone())
            .expect("round 3's prompt");
        assert_eq!(prompt["origin"], serde_json::json!("plugin"), "{prompt}");
        assert_eq!(
            prompt["pluginOrigin"]["pluginId"],
            serde_json::json!("cadre.example")
        );
    }

    /// A record with no timestamp is stamped with the file's mtime on the way out, and that stamp is
    /// not evidence of when anybody sent anything: with two rows that disagree, an undated turn is
    /// left as the transcript has it rather than handed to whichever row was sent nearest the mtime.
    #[tokio::test]
    async fn an_undated_turn_is_not_dated_by_the_files_mtime() {
        use cadre_daemon_support::timestamps::{format_utc_millis, from_epoch_millis, parse_ms};
        use cadre_daemon_support::turn_attribution::{text_hash, TurnAttributionRecord};
        let dir = tempdir("attribution-undated");
        let path = dir.join("session.jsonl");
        let line = serde_json::json!({
            "type": "user", "uuid": "u-0", "parentUuid": null,
            "message": { "role": "user", "content": "go" },
        });
        std::fs::write(&path, format!("{line}\n")).expect("fixture");
        let mtime = mtime_stamp(&path).expect("an mtime");
        let ms = parse_ms(&mtime).expect("mtime is a timestamp");
        let earlier = format_utc_millis(from_epoch_millis(ms - 9 * 60 * 1000).unwrap());
        let row = |sent_at: &str, attribution: serde_json::Value| TurnAttributionRecord {
            vendor: "claude".into(),
            native_session_id: "s-mirrored".into(),
            text_hash: text_hash("go"),
            sent_hash: text_hash("go"),
            sent_at: sent_at.into(),
            attribution: attribution.to_string(),
        };
        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        deps.turn_attribution_store = Some(Arc::new(SeededAttributions(vec![
            row(
                &earlier,
                serde_json::json!({ "userId": "u-1", "name": "Ann" }),
            ),
            row(
                &mtime,
                serde_json::json!({ "userId": "u-1", "origin": "plugin",
                    "pluginOrigin": { "pluginId": "cadre.example" } }),
            ),
        ])));
        let manager = SessionManager::new(deps);
        manager.hydrate_turn_attributions().await;
        let service = service(&manager, path);
        let result = service.history(&cmd("s-mirrored")).await;
        let turn = result
            .events
            .iter()
            .find(|e| e.event.kind == EventKind::UserMessage)
            .and_then(|e| e.event.data.clone())
            .expect("the turn");
        assert_eq!(turn, serde_json::json!({ "text": "go" }), "{result:?}");
    }

    /// The round index is cached against the transcript, and a turn's row can land after the index
    /// was cut from a file that has not changed since. The cache must not keep the unattributed
    /// prompt for ever.
    #[tokio::test]
    async fn a_cached_round_index_picks_up_a_row_written_after_it() {
        use cadre_daemon_support::turn_attribution::{text_hash, TurnAttributionRecord};
        let dir = tempdir("attribution-cache");
        let path = claude_transcript(&dir, 3);
        let store = Arc::new(GrowingAttributions::default());
        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        deps.turn_attribution_store = Some(Arc::clone(&store) as Arc<_>);
        let manager = SessionManager::new(deps);
        let service = service(&manager, path);
        let rounds = || cadre_protocol::generated::SessionRoundsCmd {
            cursor: None,
            machine_id: "m1".into(),
            request_id: "r".into(),
            round_id: None,
            session_id: "s-mirrored".into(),
            r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
        };
        let origin_of = |result: &cadre_protocol::generated::SessionRoundsResult| {
            result.rounds[1]
                .prompt
                .as_ref()
                .and_then(|p| p.event.data.as_ref())
                .and_then(|d| d.get("origin").cloned())
        };
        assert_eq!(origin_of(&service.rounds(&rounds()).await), None);

        store.0.lock().unwrap().push(TurnAttributionRecord {
            vendor: "claude".into(),
            native_session_id: "s-mirrored".into(),
            text_hash: text_hash("message 1"),
            sent_hash: text_hash("message 1"),
            sent_at: "2026-08-20T10:00:00.000Z".into(),
            attribution: serde_json::json!({ "origin": "plugin" }).to_string(),
        });
        manager.hydrate_turn_attributions().await;
        assert_eq!(
            origin_of(&service.rounds(&rounds()).await),
            Some(serde_json::json!("plugin"))
        );
    }

    /// Opening one conversation too many must not throw away the ones already built.
    ///
    /// This fails against the `cache.clear()` this replaced, and it fails in the way the defect
    /// actually hurt a reader: cycling through a handful of long conversations, every ninth open
    /// (and, before this fix, every open after the cache was full) re-read the whole transcript.
    #[test]
    fn filling_the_round_index_cache_evicts_the_least_recently_used_entry() {
        let mut cache = std::collections::HashMap::new();
        let key = |n: usize| PathBuf::from(format!("transcript-{n}.jsonl"));
        let entry = |used: u64| RoundIndexCache {
            bytes: 1024,
            session: "s".into(),
            vendor: Vendor::Claude,
            size: 0,
            modified: None,
            attributions: (0, None),
            used,
            rounds: Arc::new(Vec::new()),
        };
        for n in 0..ROUND_INDEX_CACHE_MAX_ENTRIES {
            cache.insert(key(n), entry(n as u64 + 1));
        }
        // The reader keeps coming back to the first conversation, so it is not the coldest even
        // though it is the oldest.
        cache.get_mut(&key(0)).unwrap().used = 100;

        evict_round_index(&mut cache, 1024);

        assert_eq!(cache.len(), ROUND_INDEX_CACHE_MAX_ENTRIES - 1);
        assert!(
            cache.contains_key(&key(0)),
            "the entry that was just read stays"
        );
        assert!(!cache.contains_key(&key(1)), "the coldest entry goes");
        assert!(
            cache.contains_key(&key(2)),
            "and the rest of the cache survives"
        );
    }

    /// The byte ceiling evicts too, and it keeps evicting until the incoming entry fits.
    #[test]
    fn a_large_entry_evicts_until_it_fits_rather_than_emptying_the_cache() {
        let mut cache = std::collections::HashMap::new();
        let key = |n: usize| PathBuf::from(format!("transcript-{n}.jsonl"));
        let entry = |used: u64, bytes: usize| RoundIndexCache {
            bytes,
            session: "s".into(),
            vendor: Vendor::Claude,
            size: 0,
            modified: None,
            attributions: (0, None),
            used,
            rounds: Arc::new(Vec::new()),
        };
        // Two entries of 40 MiB each against a 128 MiB ceiling, then a 60 MiB one: one eviction is
        // enough, and it must be the colder of the two.
        cache.insert(key(0), entry(1, 40 * 1024 * 1024));
        cache.insert(key(1), entry(2, 40 * 1024 * 1024));

        evict_round_index(&mut cache, 60 * 1024 * 1024);

        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key(&key(1)), "the warmer entry survives");
    }

    /// Rebuilding a conversation that is already cached replaces its own entry and evicts nothing
    /// else. Evicting before the stale entry was removed took an unrelated conversation's index
    /// with it, leaving a full cache one entry short.
    #[test]
    fn rebuilding_a_cached_conversation_evicts_no_other_entry() {
        let mut cache = std::collections::HashMap::new();
        let key = |n: usize| PathBuf::from(format!("transcript-{n}.jsonl"));
        let entry = |used: u64| RoundIndexCache {
            bytes: 1024,
            session: "s".into(),
            vendor: Vendor::Claude,
            size: 0,
            modified: None,
            attributions: (0, None),
            used,
            rounds: Arc::new(Vec::new()),
        };
        for n in 0..ROUND_INDEX_CACHE_MAX_ENTRIES {
            cache.insert(key(n), entry(n as u64 + 1));
        }
        // The newest entry's file grew, so its index is rebuilt.
        let rebuilt = key(ROUND_INDEX_CACHE_MAX_ENTRIES - 1);
        admit_round_index(&mut cache, rebuilt.clone(), entry(0));

        assert_eq!(
            cache.len(),
            ROUND_INDEX_CACHE_MAX_ENTRIES,
            "nothing else was evicted"
        );
        assert!(
            cache.contains_key(&key(0)),
            "the coldest unrelated entry survives"
        );
        assert_eq!(
            cache[&rebuilt].used, ROUND_INDEX_CACHE_MAX_ENTRIES as u64,
            "and the rebuilt entry is the warmest"
        );
    }

    #[tokio::test]
    async fn rounds_returns_canonical_page_for_opening_cursor_on_short_or_cached_transcripts() {
        let dir = tempdir("opening-canonical-fast-path");
        let short_path = claude_transcript(&dir, 4);
        let manager = manager();
        let short_service = service(&manager, short_path);
        let opening_cmd = cadre_protocol::generated::SessionRoundsCmd {
            r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: "r-short".into(),
            session_id: "s-mirrored".into(),
            round_id: None,
            cursor: Some(crate::round_history::OPENING_PREVIEW_CURSOR.into()),
        };
        let short_reply = short_service.rounds(&opening_cmd).await;
        assert_eq!(short_reply.error, None);
        assert_eq!(short_reply.rounds.len(), 4);
        assert!(
            short_reply
                .rounds
                .iter()
                .all(|round| !round.id.starts_with("opening:") && round.revision.is_some()),
            "short transcripts answer recent:opening with canonical rounds directly: {:?}",
            short_reply.rounds
        );

        // A large (> 512 KiB) cold transcript stays on the bounded provisional opening preview,
        // and upgrades to canonical rounds once the round index cache is warm.
        let large_path = dir.join("large-codex.jsonl");
        let mut content = String::new();
        content.push_str(
            "{\"timestamp\":\"2026-10-01T10:00:00.000Z\",\"type\":\"session_meta\",\"payload\":{\"id\":\"s-mirrored\"}}\n",
        );
        let pad = "x".repeat(32 * 1024);
        for turn in 0..24 {
            content.push_str(&format!(
                "{{\"timestamp\":\"2026-10-01T10:{turn:02}:00.000Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"prompt {turn}\"}}}}\n"
            ));
            content.push_str(&format!(
                "{{\"timestamp\":\"2026-10-01T10:{turn:02}:01.000Z\",\"type\":\"response_item\",\"payload\":{{\"type\":\"function_call\",\"call_id\":\"c{turn}\",\"name\":\"exec_command\",\"arguments\":\"{{}}\"}}}}\n"
            ));
            content.push_str(&format!(
                "{{\"timestamp\":\"2026-10-01T10:{turn:02}:02.000Z\",\"type\":\"response_item\",\"payload\":{{\"type\":\"function_call_output\",\"call_id\":\"c{turn}\",\"output\":\"{pad}\"}}}}\n"
            ));
            content.push_str(&format!(
                "{{\"timestamp\":\"2026-10-01T10:{turn:02}:03.000Z\",\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"answer {turn}\"}}]}}}}\n"
            ));
        }
        std::fs::write(&large_path, content).expect("write large transcript");
        assert!(std::fs::metadata(&large_path).unwrap().len() > 512 * 1024);

        let index = MirrorIndex::new();
        let tracked_path = large_path.clone();
        index.set(Arc::new(move || {
            vec![TrackedTranscript {
                listed: true,
                modified_ms: 0,
                path: tracked_path.clone(),
                session_id: "s-mirrored".into(),
                vendor: Vendor::Codex,
            }]
        }));
        let large_service = HistoryService::new(
            manager.clone(),
            Arc::new(crate::transcripts::VendorTranscripts::default()),
            index,
        );
        let cold_opening = large_service.rounds(&opening_cmd).await;
        assert_eq!(cold_opening.error, None);
        assert_eq!(cold_opening.rounds.len(), 1);
        assert!(cold_opening.rounds[0].id.starts_with("opening:"));

        let canonical = large_service
            .rounds(&cadre_protocol::generated::SessionRoundsCmd {
                cursor: Some(cadre_protocol::RECENT_ROUND_INDEX_CURSOR.into()),
                ..opening_cmd.clone()
            })
            .await;
        assert_eq!(canonical.error, None);
        assert_eq!(canonical.count, 24);

        let warm_opening = large_service.rounds(&opening_cmd).await;
        assert_eq!(warm_opening.error, None);
        assert_eq!(warm_opening.count, 24);
        assert_eq!(warm_opening.rounds.len(), 12);
        assert!(warm_opening
            .rounds
            .iter()
            .all(|round| !round.id.starts_with("opening:") && round.revision.is_some()));
    }

    #[tokio::test]
    async fn rounds_singleflights_concurrent_index_builds_and_relay_host_spawns_without_blocking() {
        let dir = tempdir("singleflight-and-relay-spawn");
        let path = claude_transcript(&dir, 8);
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
        register(&manager, "s-mirrored", Some("b1"));
        let svc = service(&manager, path);
        let recent_cmd = cadre_protocol::generated::SessionRoundsCmd {
            r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: "r-sf".into(),
            session_id: "s-mirrored".into(),
            round_id: None,
            cursor: Some(cadre_protocol::RECENT_ROUND_INDEX_CURSOR.into()),
        };
        let (a, b, c, d) = tokio::join!(
            svc.rounds(&recent_cmd),
            svc.rounds(&recent_cmd),
            svc.rounds(&recent_cmd),
            svc.rounds(&recent_cmd),
        );
        for reply in [&a, &b, &c, &d] {
            assert_eq!(reply.error, None);
            assert_eq!(reply.count, 8);
            assert_eq!(reply.rounds.len(), 8);
        }
        assert_eq!(svc.round_indexes.lock().unwrap().len(), 1);
        assert!(svc.round_index_inflight.lock().unwrap().is_empty());

        // RelayHistoryHost dispatches admitted read-only commands asynchronously so subsequent
        // frames on the forwarder loop are not head-of-line blocked.
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            svc,
            &manager,
        );
        let wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                request_id: "r-1".into(),
                ..recent_cmd.clone()
            }),
            &wire.relay_caller("guest"),
        )
        .await;
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                request_id: "r-2".into(),
                cursor: Some(crate::round_history::OPENING_PREVIEW_CURSOR.into()),
                ..recent_cmd
            }),
            &wire.relay_caller("guest"),
        )
        .await;
        wire.wait_events(2).await;
        let ids: std::collections::HashSet<String> = wire
            .events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                DaemonEvent::SessionRoundsResult(r) => Some(r.request_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            ids,
            std::collections::HashSet::from(["r-1".to_owned(), "r-2".to_owned()])
        );

        // Exhausting the bounded read semaphore returns an immediate error reply without blocking.
        let held = host
            .read_permits
            .clone()
            .acquire_many_owned(RELAY_READ_CONCURRENCY as u32)
            .await
            .expect("acquire all permits");
        let busy_wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
                machine_id: "m1".into(),
                request_id: "r-busy".into(),
                session_id: "s-mirrored".into(),
                round_id: None,
                cursor: Some(cadre_protocol::RECENT_ROUND_INDEX_CURSOR.into()),
            }),
            &busy_wire.relay_caller("guest"),
        )
        .await;
        drop(held);
        let busy_events = busy_wire.events.lock().unwrap();
        assert_eq!(busy_events.len(), 1);
        let DaemonEvent::SessionRoundsResult(busy_reply) = &busy_events[0] else {
            panic!(
                "expected busy SessionRoundsResult, got {:?}",
                busy_events[0]
            );
        };
        assert_eq!(busy_reply.request_id, "r-busy");
        assert_eq!(busy_reply.error.as_deref(), Some(RELAY_READ_BUSY_ERROR));
    }

    #[tokio::test]
    async fn attach_wait_defers_until_in_flight_opening_read_guard_drops_and_bounds_wait() {
        let mgr = manager();
        let service = HistoryService::new(
            mgr.clone(),
            Arc::new(ById(PathBuf::new())),
            Arc::new(MirrorIndex::default()),
        );

        // No opening read in flight -> returns immediately.
        let t0 = tokio::time::Instant::now();
        service
            .wait_opening_settled("s-idle", Duration::from_millis(200))
            .await;
        assert!(t0.elapsed() < Duration::from_millis(50));

        // Non-opening cursors do not acquire a guard.
        let recent_cmd = cadre_protocol::generated::SessionRoundsCmd {
            r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: "r-recent".into(),
            session_id: "s-1".into(),
            round_id: None,
            cursor: Some(cadre_protocol::RECENT_ROUND_INDEX_CURSOR.into()),
        };
        assert!(service.begin_opening_read(&recent_cmd).is_none());

        // An in-flight recent:opening guard holds wait_opening_settled until dropped.
        let opening_cmd = cadre_protocol::generated::SessionRoundsCmd {
            cursor: Some(crate::round_history::OPENING_PREVIEW_CURSOR.into()),
            ..recent_cmd
        };
        let guard = service
            .begin_opening_read(&opening_cmd)
            .expect("opening guard");
        let svc_wait = Arc::clone(&service);
        let waiter = tokio::spawn(async move {
            let start = tokio::time::Instant::now();
            svc_wait
                .wait_opening_settled("s-1", Duration::from_millis(500))
                .await;
            start.elapsed()
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(!waiter.is_finished());
        drop(guard);
        let elapsed = waiter.await.expect("waiter completed");
        assert!(elapsed >= Duration::from_millis(30));
        assert!(elapsed < Duration::from_millis(300));

        // Wait is strictly bounded even if an opening read stalls.
        let stuck_guard = service
            .begin_opening_read(&opening_cmd)
            .expect("stuck guard");
        let start = tokio::time::Instant::now();
        service
            .wait_opening_settled("s-1", Duration::from_millis(35))
            .await;
        assert!(start.elapsed() >= Duration::from_millis(25));
        assert!(start.elapsed() < Duration::from_millis(200));
        drop(stuck_guard);
    }

    #[tokio::test]
    async fn relay_history_host_enqueues_opening_reply_ahead_of_attach_and_releases_guard_on_error()
    {
        let dir = tempdir("opening-attach-order");
        let path = claude_transcript(&dir, 4);
        let mgr = manager();
        mgr.set_default_role("owner", Role::Owner);
        register(&mgr, "s-mirrored", Some("b1"));
        let svc = service(&mgr, path);
        let host = RelayHistoryHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(mgr.clone(), "b1")),
            Arc::clone(&svc),
            &mgr,
        );
        let wire = Arc::new(Wire::default());
        let caller = wire.relay_caller("owner");

        // Dispatch `recent:opening` immediately followed by `session.attach` on the same session.
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
                machine_id: "m1".into(),
                request_id: "r-open".into(),
                session_id: "s-mirrored".into(),
                round_id: None,
                cursor: Some(crate::round_history::OPENING_PREVIEW_CURSOR.into()),
            }),
            &caller,
        )
        .await;
        host.handle(
            ClientCommand::SessionAttach(cadre_protocol::generated::SessionAttach {
                r#type: cadre_protocol::generated::SessionAttach::TYPE.into(),
                session_id: "s-mirrored".into(),
                from_seq: 0,
            }),
            &caller,
        )
        .await;
        wire.wait_events(2).await;

        let events = wire.events.lock().unwrap().clone();
        let rounds_pos = events
            .iter()
            .position(
                |e| matches!(e, DaemonEvent::SessionRoundsResult(r) if r.request_id == "r-open"),
            )
            .expect("opening rounds reply delivered");
        let attach_pos = events
            .iter()
            .position(|e| matches!(e, DaemonEvent::Presence(_) | DaemonEvent::SessionEvent(_)))
            .expect("attach reply delivered");
        assert!(
            rounds_pos < attach_pos,
            "recent:opening reply (idx {rounds_pos}) must enter wire ahead of attach response (idx {attach_pos})"
        );

        // An error/refusal path on `recent:opening` (unknown session) must not leave a leaked guard.
        let err_wire = Arc::new(Wire::default());
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                r#type: cadre_protocol::generated::SessionRoundsCmd::TYPE.into(),
                machine_id: "m1".into(),
                request_id: "r-missing".into(),
                session_id: "s-missing".into(),
                round_id: None,
                cursor: Some(crate::round_history::OPENING_PREVIEW_CURSOR.into()),
            }),
            &err_wire.relay_caller("owner"),
        )
        .await;
        let t0 = tokio::time::Instant::now();
        svc.wait_opening_settled("s-missing", Duration::from_millis(200))
            .await;
        assert!(t0.elapsed() < Duration::from_millis(50));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
