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
//! # Authorization is machine-level, reused rather than re-derived
//!
//! [`crate::projects::machine_role_resolver`], the same gate `session.search` passes through. The
//! argument is in that module's header and holds unchanged here: `effective_role` cannot deny a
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
    SessionTaskOutputResult, Vendor,
};
use cadre_transport::{EventHandler, Subscription};

use crate::projects::{machine_role_resolver, ProjectRoleResolver};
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
pub struct HistoryService {
    manager: SessionManager,
    locate: Arc<dyn LocateTranscript>,
    index: Arc<MirrorIndex>,
    /// Where Claude's `claude/<slug>/<sessionId>/tasks/` tree is rooted — the machine's temp
    /// directory in production, a scratch directory in tests. See [`crate::task_output`].
    task_output_root: PathBuf,
}

impl std::fmt::Debug for HistoryService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HistoryService").finish_non_exhaustive()
    }
}

impl HistoryService {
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
            index,
            locate,
            manager,
            task_output_root,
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

        let outcome = tokio::task::spawn_blocking(move || read_window(&path, vendor, &req)).await;
        match outcome {
            Ok(Ok(window)) => into_result(cmd, &window),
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
        let outcome = tokio::task::spawn_blocking(move || {
            let full =
                cadre_adapter::history::read_full(&path, vendor).map_err(|err| err.to_string())?;
            let at = cut::cut(&full.entries, &anchor)?;
            let seed = cut::render_seed(&full.entries[..at.keep], &options);
            let native_id = match vendor {
                Vendor::Claude => path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .map(str::to_owned),
                _ => full.thread_id.clone(),
            };
            Ok(BranchRead {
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
pub struct RelayHistoryHost {
    inner: Arc<dyn ForwarderHost>,
    history: Arc<HistoryService>,
    role_for: ProjectRoleResolver,
}

impl std::fmt::Debug for RelayHistoryHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayHistoryHost").finish_non_exhaustive()
    }
}

impl RelayHistoryHost {
    /// Wrap a host so its binding also answers `session.history`.
    #[must_use]
    pub fn new(
        inner: Arc<dyn ForwarderHost>,
        history: Arc<HistoryService>,
        manager: &SessionManager,
    ) -> Self {
        Self {
            history,
            inner,
            role_for: machine_role_resolver(manager),
        }
    }
}

impl ForwarderHost for RelayHistoryHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn subscribe_events(&self, handler: EventHandler) -> Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(&'a self, command: ClientCommand, caller: &'a Caller) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            // `session.taskOutput` rides the same decorator: same transcript, same gate.
            if let Some(cmd) = task_output_command(&command) {
                if (self.role_for)(caller).is_none() {
                    caller.reply(DaemonEvent::SessionTaskOutputResult(task_output_refusal(
                        cmd,
                    )));
                    return;
                }
                let result = self.history.task_output(cmd).await;
                caller.reply(DaemonEvent::SessionTaskOutputResult(result));
                return;
            }
            let Some(cmd) = history_command(&command) else {
                self.inner.handle(command, caller).await;
                return;
            };
            if (self.role_for)(caller).is_none() {
                caller.reply(DaemonEvent::SessionHistoryResult(history_refusal(cmd)));
                return;
            }
            let result = self.history.history(cmd).await;
            caller.reply(DaemonEvent::SessionHistoryResult(result));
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
            Arc::new(crate::transcripts::VendorTranscripts),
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
                target_vendor: Vendor::Claude,
                target_model: None,
            })
            .await;
        assert!(missing.is_err());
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
            Arc::new(crate::transcripts::VendorTranscripts),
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
    }

    impl Wire {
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
                    reply: Arc::new(move |event| wire.events.lock().unwrap().push(event)),
                },
                Arc::new(|_: &BinaryFrameHeader, _: &[u8]| unreachable!("no bulk payload here")),
            )
        }

        fn local_caller(self: &Arc<Self>) -> Caller {
            let wire = Arc::clone(self);
            Caller::new(
                cadre_daemon::ReplyContext {
                    binding_id: None,
                    local: false,
                    connection_id: "local-1".to_owned(),
                    identity: None,
                    reply: Arc::new(move |event| wire.events.lock().unwrap().push(event)),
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
    async fn task_output_over_the_relay_is_gated_by_the_machine_role() {
        let dir = tempdir("task-relay");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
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

    /// A relay caller the machine *is* shared with reads it, and so does the owner.
    #[tokio::test]
    async fn the_owner_and_a_machine_sharee_both_read_history() {
        let dir = tempdir("sharee");
        let manager = manager();
        manager.set_default_role("guest", Role::Observer);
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

        let results = wire.results();
        assert_eq!(results.len(), 2, "{results:?}");
        for result in &results {
            assert!(result.error.is_none(), "an observer reads: {result:?}");
            assert!(!result.events.is_empty());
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
}
