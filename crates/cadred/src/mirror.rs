//! `MirrorDiscovery`, wired to the session manager and to the two tail adapters.
//!
//! `cadre-daemon-support` deliberately spells its dependency on the manager as a six-method trait
//! ([`MirrorManager`]) and its dependency on an adapter as two more ([`MirrorLocator`],
//! [`MirrorAdapter`]), so that discovery's tests can run against fakes in microseconds. The real
//! implementations of all three are here, and nowhere else — which is the seam working as designed:
//! this is the only file in the workspace where discovery and the manager are in the same room.
//!
//! # The type parameter is not a placeholder
//!
//! `MirrorDiscovery<Tail>` is generic because `cadre-daemon-support` refuses to name
//! `@cadre/adapter`'s session type ("inventing a shape for it would fork that contract"). The
//! composition root is where `Tail` gets its value, and the value is
//! [`cadre_daemon::StartedAgent`] — the manager's own spelling of "a started agent", so the factory
//! discovery hands over is exactly the factory `register_deferred_mirror` will run. No adapter
//! layer sits between them.
//!
//! # Deferred, and why that is the whole measurement
//!
//! Nothing here starts a tailer. The factory below is *stored* by the manager and run on the first
//! `session.attach` (design D1), which is why an idle daemon with 137 discoverable transcripts pays
//! ~1 MB rather than the 417–425 MB the eager `adapter.start()` cost. `MirrorAdapter::start` is
//! called by the *manager*, never by discovery — if this file ever grows a call to it in the
//! adoption path, the regression it reintroduces is the one the whole port was motivated by.

use std::path::Path;
use std::sync::Arc;

use cadre_daemon::SessionManager;
use cadre_daemon_support::mirror::{
    CachedLocate, DeferredMirror, MirrorAdapter, MirrorDiscovery, MirrorDiscoveryOptions,
    MirrorLocation, MirrorLocator, MirrorManager, MirrorSource, MirrorStartOptions, MirrorStatus,
};
use cadre_protocol::generated::{SessionState, SessionStatus, Vendor};

/// The tail this composition root deals in: the manager's own started-agent handle.
pub type Tail = cadre_daemon::StartedAgent;

/// `~/.claude/projects`.
#[must_use]
pub fn claude_projects_root() -> std::path::PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .map_or_else(
            || cadre_daemon_support::home::home_dir().join(".claude"),
            std::path::PathBuf::from,
        )
        .join("projects")
}

/// Remove the project directory Claude creates for an internal turn's scratch cwd, **if it holds
/// no file**. Shared by prompt enhancement and the provider probe, the two internal turns that run
/// Claude in a scratch directory.
///
/// Measured with Claude Code 2.1.280: `--no-session-persistence` writes no transcript, but the CLI
/// still creates `~/.claude/projects/<sanitized cwd>/memory/`, empty. Nothing lists it as a chat
/// (there is no `.jsonl`), but one empty directory per internal turn is litter in the user's Claude
/// folder. Matched by the scratch directory's name, which ends in six random characters, and only
/// removed when the whole tree is directories: a file in it would be the vendor's, and not ours to
/// delete. Best effort; a failure here costs nothing but the litter.
pub fn remove_empty_project_dirs(projects_root: &Path, scratch_name: &str) {
    /// Whether anything under `dir` is not a directory. Whatever cannot be read counts as a file.
    fn holds_a_file(dir: &Path) -> bool {
        std::fs::read_dir(dir).map_or(true, |entries| {
            entries.into_iter().any(|entry| {
                entry.map_or(true, |entry| match entry.file_type() {
                    Ok(kind) if kind.is_dir() => holds_a_file(&entry.path()),
                    _ => true,
                })
            })
        })
    }
    /// Bottom-up with `remove_dir`, which refuses a directory that is not empty, so a file written
    /// after `holds_a_file` looked is still never deleted.
    fn remove_bottom_up(dir: &Path) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    remove_bottom_up(&entry.path());
                }
            }
        }
        let _ = std::fs::remove_dir(dir);
    }
    let Ok(entries) = std::fs::read_dir(projects_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ours = entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.ends_with(scratch_name));
        if ours && entry.file_type().is_ok_and(|kind| kind.is_dir()) && !holds_a_file(&path) {
            remove_bottom_up(&path);
        }
    }
}

/// `~/.codex/sessions`.
#[must_use]
pub fn codex_sessions_root() -> std::path::PathBuf {
    std::env::var_os("CODEX_HOME")
        .map_or_else(
            || cadre_daemon_support::home::home_dir().join(".codex"),
            std::path::PathBuf::from,
        )
        .join("sessions")
}

/// `~/.gemini/antigravity-cli/brain` and `~/.gemini/antigravity/brain`.
///
/// Antigravity CLI and Antigravity IDE write compact append-only transcripts to
/// `<data_dir>/brain/<conversation-uuid>/.system_generated/logs/transcript.jsonl`. Both roots are
/// disjoint siblings under `~/.gemini/` (and disjoint from Claude and Codex roots).
#[must_use]
pub fn antigravity_brain_roots() -> Vec<std::path::PathBuf> {
    let gemini_home = cadre_daemon_support::home::home_dir().join(".gemini");
    let cli = std::env::var_os("ANTIGRAVITY_CLI_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map_or_else(
            || gemini_home.join("antigravity-cli"),
            std::path::PathBuf::from,
        )
        .join("brain");
    let ide = std::env::var_os("ANTIGRAVITY_DATA_DIR")
        .filter(|v| !v.is_empty())
        .map_or_else(|| gemini_home.join("antigravity"), std::path::PathBuf::from)
        .join("brain");
    let mut roots = vec![cli];
    if !roots.contains(&ide) {
        roots.push(ide);
    }
    roots
}

/// [`MirrorManager`] over the real session manager.
///
/// Five of the six methods are a rename away from the manager's own; the sixth
/// (`register_deferred_mirror`) unpacks a struct into an eight-argument call. That asymmetry is
/// `cadre-daemon`'s (`ops.rs` takes the arguments loose) and is left alone rather than "fixed" in
/// the crate it belongs to, because a parallel author owns that file.
struct ManagerMirrors(SessionManager);

#[async_trait::async_trait]
impl MirrorManager<Tail> for ManagerMirrors {
    fn vendor_enabled(&self, vendor: Vendor) -> bool {
        self.0.provider_refusal(vendor).is_none()
    }
    fn is_claimed(&self, id: &str) -> bool {
        self.0.is_claimed(id)
    }

    fn mark_modified(&self, session_id: &str, modified_at: &str) {
        self.0.mark_modified(session_id, modified_at);
    }

    fn mark_status(&self, session_id: &str, status: MirrorStatus) {
        // `MirrorStatus` has two variants where `SessionStatus` has three, deliberately: discovery
        // cannot observe an `error`, so the seam does not carry one. Widening here is total.
        self.0.mark_status(
            session_id,
            match status {
                MirrorStatus::Running => SessionStatus::Running,
                MirrorStatus::Ended => SessionStatus::Ended,
            },
        );
    }

    /// `occupied` is the manager's derived state for a conversation this daemon does not execute
    /// and a live process outside it does — the same answer `session.list` publishes, for both
    /// vendors, read off the probe snapshot the preceding `refresh_liveness` left.
    fn is_occupied(&self, session_id: &str) -> bool {
        self.0.state_of(session_id) == SessionState::Occupied
    }

    fn mark_title(&self, session_id: &str, title: Option<&str>) {
        self.0.mark_title(session_id, title);
    }

    async fn remember_title(&self, session_id: &str, title: &str, size: u64, cwd: &str) {
        self.0
            .remember_mirror_title(session_id, title, size, cwd)
            .await;
    }

    fn derived_size(&self, session_id: &str) -> Option<u64> {
        self.0.mirror_title_size(session_id)
    }

    fn cached_entry(
        &self,
        path: &std::path::Path,
        vendor: Vendor,
        size: u64,
        modified_ms: i64,
    ) -> Option<CachedLocate> {
        // The caller's vendor is passed *down* as part of the question rather than read back off the
        // row. Discovery has already matched this path to a source — the roots are disjoint, so
        // exactly one owns it — and a row written under one vendor and replayed under another would
        // hand a transcript's identity to the wrong normalizer. `MirrorEntrySet::fresh` refuses the
        // mismatch, so the answer is a miss and the file is read again.
        self.0
            .mirror_entry_cached(&path.display().to_string(), vendor, size, modified_ms)
            .map(|located| match located {
                Some(location) => CachedLocate::Located(location),
                None => CachedLocate::Refused,
            })
    }

    async fn remember_entry(
        &self,
        path: &std::path::Path,
        vendor: Vendor,
        size: u64,
        modified_ms: i64,
        located: Option<&MirrorLocation>,
    ) {
        self.0
            .remember_mirror_entry(
                &path.display().to_string(),
                vendor,
                size,
                modified_ms,
                located,
            )
            .await;
    }

    fn cached_paths(&self) -> Vec<String> {
        self.0.mirror_entry_paths()
    }

    async fn forget_entries(&self, paths: &[String]) {
        self.0.forget_mirror_entries(paths).await;
    }

    fn register_deferred_mirror(&self, mirror: DeferredMirror<Tail>) {
        let factory = mirror.factory;
        let origin = mirror
            .spawn_source
            .map(|source| cadre_daemon::MirrorSpawnOrigin {
                source,
                detail: mirror.spawn_source_detail,
            });
        self.0.register_deferred_mirror_with_origin(
            &mirror.session_id,
            &mirror.machine_id,
            mirror.vendor,
            &mirror.cwd,
            // Two error types meet here: discovery's factory fails with a `String`, and the
            // manager's with an `AgentError`. The message is the same message — the adapter's
            // `Display` — so this is a re-wrap rather than a loss.
            Arc::new(move |start_offset| {
                let factory = Arc::clone(&factory);
                Box::pin(async move {
                    factory(start_offset)
                        .await
                        .map_err(cadre_daemon::AgentError::new)
                })
            }),
            mirror.resume_id,
            mirror.binding_id,
            Some(mirror.modified_at),
            mirror.started_at,
            mirror
                .parent_session_id
                .map(|native| cadre_daemon::MirrorParent {
                    native_id: native,
                    tool_call_id: mirror.parent_tool_call_id,
                    subagent_path: mirror.subagent_path,
                }),
            // Discovery decided this from the transcript's mtime before the row was built — see
            // `DeferredMirror::status`. Widening the two-variant seam to the three-variant wire
            // enum is the same total mapping `mark_status` makes above.
            match mirror.status {
                MirrorStatus::Running => SessionStatus::Running,
                MirrorStatus::Ended => SessionStatus::Ended,
            },
            origin,
        );
    }

    async fn attach_claimed(
        &self,
        path: &std::path::Path,
        location: &MirrorLocation,
        machine_id: &str,
    ) {
        self.0
            .attach_claimed_transcript(found(path, location, None, machine_id))
            .await;
    }

    async fn attach_orphan(
        &self,
        path: &std::path::Path,
        location: &MirrorLocation,
        created_ms: Option<i64>,
        machine_id: &str,
    ) {
        self.0
            .attach_orphan_transcript(found(path, location, created_ms, machine_id))
            .await;
    }

    async fn drop_mirror(&self, session_id: &str) {
        self.0.drop_mirror(session_id).await;
    }

    async fn refresh_liveness(&self) {
        self.0.refresh_liveness().await;
    }

    fn tail_offset(&self, session_id: &str) -> Option<u64> {
        self.0.mirror_tail_offset(session_id)
    }

    async fn remirror(&self, session_id: &str) {
        self.0.remirror(session_id).await;
    }
}

/// What the #1476 repair is told about one transcript discovery located.
fn found<'a>(
    path: &'a std::path::Path,
    location: &'a MirrorLocation,
    created_ms: Option<i64>,
    machine_id: &'a str,
) -> cadre_daemon::reattach::FoundTranscript<'a> {
    cadre_daemon::reattach::FoundTranscript {
        vendor: location.vendor,
        native_id: &location.session_id,
        cwd: &location.cwd,
        path,
        created_ms,
        machine_id,
    }
}

/// [`MirrorLocator`] over `@cadre/adapter`'s per-vendor first-line readers.
struct VendorLocator {
    vendor: Vendor,
    title_index: Option<std::path::PathBuf>,
    codex_state_db: Option<std::path::PathBuf>,
    claude_desktop_dir: Option<std::path::PathBuf>,
    indexed: tokio::sync::Mutex<Option<CachedCodexJsonl>>,
    codex_sqlite: tokio::sync::Mutex<Option<CachedCodexSqlite>>,
    claude_desktop: tokio::sync::Mutex<cadre_daemon_support::app_titles::ClaudeDesktopIndexCache>,
    antigravity_data_dirs: Vec<std::path::PathBuf>,
    antigravity_dbs:
        tokio::sync::Mutex<std::collections::HashMap<std::path::PathBuf, CachedAntigravityDb>>,
    antigravity_histories:
        tokio::sync::Mutex<std::collections::HashMap<std::path::PathBuf, CachedAntigravityHistory>>,
}

type TitleIndex = Arc<std::collections::HashMap<String, String>>;
type CodexRecords =
    Arc<std::collections::HashMap<String, cadre_daemon_support::app_titles::CodexTitleRecord>>;
type AntigravitySummaryMap =
    Arc<std::collections::HashMap<String, cadre_daemon_support::antigravity::AntigravitySummary>>;
type AntigravityHistoryIds = Arc<std::collections::HashSet<String>>;

struct CachedCodexJsonl {
    stamp: (std::time::SystemTime, u64),
    records: CodexRecords,
}

struct CachedCodexSqlite {
    stamp: cadre_daemon_support::app_titles::SqliteWalStamp,
    records: CodexRecords,
}

struct CachedAntigravityDb {
    stamp: cadre_daemon_support::antigravity::AntigravityDbStamp,
    summaries: AntigravitySummaryMap,
}

struct CachedAntigravityHistory {
    stamp: (std::time::SystemTime, u64),
    ids: AntigravityHistoryIds,
}

enum HistoryLookup {
    Loaded(AntigravityHistoryIds),
    Missing,
    Unreadable,
}

/// Determine whether an Antigravity CLI conversation's root conversation appears in
/// `history.jsonl`, walking `parent_conversation_id` links up to 16 hops (cycle-safe).
///
/// Fails open (`None`) whenever `history.jsonl` is unreadable or when ancestry cannot be proven
/// back to a confirmed top-level root (missing/unreadable `conversation_summaries.db`, broken
/// intermediate parent link, cycle, or depth overflow) so an interactive subagent is never
/// misclassified as headless.
fn antigravity_root_in_history(
    summaries: Option<&AntigravitySummaryMap>,
    conversation_id: &str,
    history: &HistoryLookup,
) -> Option<bool> {
    let history_ids = match history {
        HistoryLookup::Loaded(ids) => Some(ids),
        HistoryLookup::Missing => None,
        HistoryLookup::Unreadable => return None,
    };
    let in_history = |id: &str| history_ids.is_some_and(|ids| ids.contains(id));

    if in_history(conversation_id) {
        return Some(true);
    }
    let map = summaries?;
    let mut current = conversation_id;
    let mut seen = std::collections::HashSet::new();
    seen.insert(current);
    for _ in 0..16 {
        let row = map.get(current)?;
        if row.parent_conversation_id.is_empty() {
            return Some(in_history(current));
        }
        let parent = row.parent_conversation_id.as_str();
        if in_history(parent) {
            return Some(true);
        }
        if !seen.insert(parent) {
            return None;
        }
        current = parent;
    }
    None
}

impl VendorLocator {
    async fn antigravity_history_ids_for(&self, data_dir: &Path) -> HistoryLookup {
        use tokio::io::AsyncReadExt as _;
        let history_path = data_dir.join("history.jsonl");
        let meta = match tokio::fs::metadata(&history_path).await {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return HistoryLookup::Missing;
            }
            Err(_) => return HistoryLookup::Unreadable,
        };
        if meta.len() > cadre_adapter::gemini_tail::HISTORY_BUDGET {
            return HistoryLookup::Unreadable;
        }
        let Ok(modified) = meta.modified() else {
            return HistoryLookup::Unreadable;
        };
        let stamp = (modified, meta.len());
        {
            let guard = self.antigravity_histories.lock().await;
            if let Some(hit) = guard
                .get(&history_path)
                .filter(|entry| entry.stamp == stamp)
            {
                return HistoryLookup::Loaded(Arc::clone(&hit.ids));
            }
        }
        let Ok(file) = tokio::fs::File::open(&history_path).await else {
            return HistoryLookup::Unreadable;
        };
        let mut text = String::new();
        if file
            .take(cadre_adapter::gemini_tail::HISTORY_BUDGET + 1)
            .read_to_string(&mut text)
            .await
            .is_err()
        {
            return HistoryLookup::Unreadable;
        }
        if text.len() as u64 > cadre_adapter::gemini_tail::HISTORY_BUDGET {
            return HistoryLookup::Unreadable;
        }
        let ids = Arc::new(cadre_adapter::gemini_tail::parse_history_conversation_ids(
            &text,
        ));
        let mut guard = self.antigravity_histories.lock().await;
        guard.insert(
            history_path,
            CachedAntigravityHistory {
                stamp,
                ids: Arc::clone(&ids),
            },
        );
        HistoryLookup::Loaded(ids)
    }

    async fn antigravity_summaries_for(&self, data_dir: &Path) -> Option<AntigravitySummaryMap> {
        let db_path = data_dir.join("conversation_summaries.db");
        let stamp = cadre_daemon_support::antigravity::db_stamp(&db_path)?;
        {
            let guard = self.antigravity_dbs.lock().await;
            if let Some(hit) = guard.get(&db_path).filter(|entry| entry.stamp == stamp) {
                return Some(Arc::clone(&hit.summaries));
            }
        }
        let read_path = db_path.clone();
        let loaded = tokio::task::spawn_blocking(move || {
            cadre_daemon_support::antigravity::read_conversation_summaries(&read_path)
        })
        .await
        .ok()
        .flatten();
        let mut guard = self.antigravity_dbs.lock().await;
        if let Some(map) = loaded {
            let summaries = Arc::new(map);
            guard.insert(
                db_path,
                CachedAntigravityDb {
                    stamp,
                    summaries: Arc::clone(&summaries),
                },
            );
            Some(summaries)
        } else {
            guard
                .get(&db_path)
                .map(|entry| Arc::clone(&entry.summaries))
        }
    }
    async fn codex_jsonl_titles(&self) -> Option<CodexRecords> {
        use tokio::io::AsyncReadExt as _;

        const BUDGET: u64 = 16 * 1024 * 1024;
        let path = self.title_index.as_ref()?;
        let mut cached = self.indexed.lock().await;
        let read = async {
            let file = tokio::fs::File::open(path).await.ok()?;
            let metadata = file.metadata().await.ok()?;
            let stamp = (metadata.modified().ok()?, metadata.len());
            if let Some(hit) = cached.as_ref().filter(|index| index.stamp == stamp) {
                return Some(Arc::clone(&hit.records));
            }
            if metadata.len() > BUDGET {
                return None;
            }
            let mut text = String::new();
            file.take(BUDGET + 1).read_to_string(&mut text).await.ok()?;
            if text.len() as u64 > BUDGET {
                return None;
            }
            let records = Arc::new(cadre_daemon_support::app_titles::parse_codex_session_index(
                &text,
            ));
            *cached = Some(CachedCodexJsonl {
                stamp,
                records: Arc::clone(&records),
            });
            Some(records)
        };
        read.await
            .or_else(|| cached.as_ref().map(|index| Arc::clone(&index.records)))
    }

    async fn codex_sqlite_titles(&self) -> Option<CodexRecords> {
        let db_path = self.codex_state_db.as_ref()?;
        let stamp = cadre_daemon_support::app_titles::sqlite_wal_stamp(db_path)?;
        {
            let guard = self.codex_sqlite.lock().await;
            if let Some(hit) = guard.as_ref().filter(|entry| entry.stamp == stamp) {
                return Some(Arc::clone(&hit.records));
            }
        }
        let read_path = db_path.clone();
        let loaded = tokio::task::spawn_blocking(move || {
            cadre_daemon_support::app_titles::read_codex_state_titles(&read_path)
        })
        .await
        .ok()
        .flatten();
        let mut guard = self.codex_sqlite.lock().await;
        if let Some(map) = loaded {
            let records = Arc::new(map);
            *guard = Some(CachedCodexSqlite {
                stamp,
                records: Arc::clone(&records),
            });
            Some(records)
        } else {
            guard.as_ref().map(|entry| Arc::clone(&entry.records))
        }
    }

    async fn claude_desktop_snapshot(
        &self,
    ) -> Option<cadre_daemon_support::app_titles::ClaudeDesktopSnapshot> {
        let root = self.claude_desktop_dir.as_ref()?.clone();
        let mut guard = self.claude_desktop.lock().await;
        // Incremental per-file stat + parse of changed `local_*.json` files only.
        cadre_daemon_support::app_titles::read_claude_desktop_index(&root, &mut guard)
    }
}

#[cfg(test)]
#[test]
fn codex_desktop_title_uses_the_last_valid_index_record() {
    let titles = cadre_daemon_support::app_titles::parse_codex_session_index(concat!(
        "{\"id\":\"one\",\"thread_name\":\"First desktop title\"}\n",
        "{\"id\":\"two\",\"thread_name\":\"Another chat\"}\n",
        "{\"id\":\"one\",\"thread_name\":\"Renamed in desktop\"}\n",
        "{\"id\":\"one\",\"thread_name\":\" \"}\n",
        "{\"id\":\"one\",\"thread_name\":",
    ));
    assert_eq!(titles["one"].title, "Renamed in desktop");
    assert_eq!(titles["two"].title, "Another chat");
}

#[async_trait::async_trait]
impl MirrorLocator for VendorLocator {
    async fn locate(&self, path: &Path) -> Option<MirrorLocation> {
        // Each is a bounded read — at most 64 KiB, one JSON line — which is exactly what makes
        // eager `locate` affordable where eager `start` was not.
        let found = match self.vendor {
            Vendor::Claude => cadre_adapter::claude_tail::locate_claude(path).await,
            Vendor::Codex => cadre_adapter::codex_tail::locate_codex(path).await,
            Vendor::Gemini => {
                let parsed = cadre_adapter::gemini_tail::parse_antigravity_transcript_path(path)?;
                let summaries = self.antigravity_summaries_for(&parsed.data_dir).await;
                let in_cli_dir =
                    cadre_adapter::gemini_tail::is_antigravity_cli_data_dir(&parsed.data_dir);
                let root_in_history = if in_cli_dir {
                    let history = self.antigravity_history_ids_for(&parsed.data_dir).await;
                    antigravity_root_in_history(
                        summaries.as_ref(),
                        &parsed.conversation_id,
                        &history,
                    )
                } else {
                    None
                };
                let spawn_origin = cadre_adapter::gemini_tail::AntigravityOriginHint::Resolved(
                    cadre_adapter::mirror::gemini_spawn_origin(in_cli_dir, root_in_history),
                );
                let meta = match summaries
                    .as_ref()
                    .and_then(|map| map.get(&parsed.conversation_id).cloned())
                {
                    Some(row) => {
                        let has_parent = !row.parent_conversation_id.is_empty();
                        cadre_adapter::gemini_tail::AntigravityConversationMeta {
                            cwd: cadre_adapter::gemini_tail::first_workspace_cwd(
                                &row.workspace_uris,
                            ),
                            parent_session_id: has_parent.then_some(row.parent_conversation_id),
                            subagent_path: (has_parent && !row.agent_name.is_empty())
                                .then_some(row.agent_name),
                            spawn_origin,
                        }
                    }
                    None => cadre_adapter::gemini_tail::AntigravityConversationMeta {
                        spawn_origin,
                        ..Default::default()
                    },
                };
                cadre_adapter::gemini_tail::locate_antigravity_with_meta(path, Some(meta)).await
            }
        }?;
        Some(MirrorLocation {
            vendor: found.vendor,
            session_id: found.session_id,
            resume_id: found.resume_id,
            cwd: found.cwd,
            parent_session_id: found.parent_session_id,
            parent_tool_call_id: found.parent_tool_call_id,
            subagent_path: found.subagent_path,
            spawn_source: found.spawn_source,
            spawn_source_detail: found.spawn_source_detail,
        })
    }

    /// Unlike [`Self::locate`] this is *not* a bounded first-line read — see the trait's own note —
    /// which is why discovery calls it on a separate pass that never runs before the daemon is
    /// listening.
    async fn title(&self, path: &Path) -> Option<String> {
        match self.vendor {
            Vendor::Claude => cadre_adapter::claude_tail::claude_title(path).await,
            Vendor::Codex => cadre_adapter::codex_tail::codex_title(path).await,
            Vendor::Gemini => cadre_adapter::gemini_tail::antigravity_title(path).await,
        }
    }

    async fn indexed_titles(&self) -> Option<TitleIndex> {
        match self.vendor {
            Vendor::Gemini => {
                let mut titles = std::collections::HashMap::new();
                for data_dir in &self.antigravity_data_dirs {
                    if let Some(summaries) = self.antigravity_summaries_for(data_dir).await {
                        for (id, row) in summaries.iter() {
                            let title = row.title.trim();
                            if !title.is_empty() {
                                titles.entry(id.clone()).or_insert_with(|| title.to_owned());
                            }
                        }
                    }
                }
                (!titles.is_empty()).then(|| Arc::new(titles))
            }
            Vendor::Codex => {
                let sqlite = self.codex_sqlite_titles().await;
                let jsonl = self.codex_jsonl_titles().await;
                if sqlite.is_none() && jsonl.is_none() {
                    return None;
                }
                let merged = cadre_daemon_support::app_titles::merge_codex_titles(
                    sqlite.as_deref(),
                    jsonl.as_deref(),
                );
                (!merged.is_empty()).then(|| Arc::new(merged))
            }
            Vendor::Claude => {
                let snap = self.claude_desktop_snapshot().await?;
                (!snap.titles.is_empty()).then(|| Arc::new(snap.titles))
            }
        }
    }

    async fn unavailable_sessions(&self) -> Option<Arc<std::collections::HashSet<String>>> {
        if self.vendor != Vendor::Claude {
            return None;
        }
        let snap = self.claude_desktop_snapshot().await?;
        (!snap.unavailable.is_empty()).then(|| Arc::new(snap.unavailable))
    }

    async fn invalidate_index_cache(&self) {
        *self.indexed.lock().await = None;
        *self.codex_sqlite.lock().await = None;
        self.claude_desktop.lock().await.clear();
        self.antigravity_dbs.lock().await.clear();
    }
}

/// [`MirrorAdapter`] over a tail adapter, producing the manager's `StartedAgent`.
struct TailStarter {
    adapter: Arc<dyn cadre_daemon::AgentAdapter>,
}

#[async_trait::async_trait]
impl MirrorAdapter<Tail> for TailStarter {
    async fn start(&self, options: MirrorStartOptions) -> Result<Tail, String> {
        // The tail adapters read their configuration out of `args`, by the names
        // `FileTailerOptions::from_args` uses. Spelled here rather than typed on `SpawnOptions`
        // because that is where `@cadre/adapter` put them, and a second spelling would be a second
        // contract.
        let mut args = std::collections::BTreeMap::new();
        args.insert(
            "transcriptPath".to_string(),
            serde_json::Value::String(options.transcript_path.to_string_lossy().into_owned()),
        );
        args.insert(
            "pollMs".to_string(),
            serde_json::Value::from(u64::try_from(options.poll.as_millis()).unwrap_or(u64::MAX)),
        );
        if let Some(bytes) = options.backfill_bytes {
            args.insert("backfillBytes".to_string(), serde_json::Value::from(bytes));
        }
        if let Some(offset) = options.start_offset {
            args.insert("startOffset".to_string(), serde_json::Value::from(offset));
        }
        self.adapter
            .start(cadre_daemon::SpawnOptions {
                cwd: options.cwd,
                args,
                ..Default::default()
            })
            .await
            .map_err(|e| e.to_string())
    }
}

fn source(vendor: Vendor, root: std::path::PathBuf) -> MirrorSource<Tail> {
    source_with_roots(vendor, vec![root])
}

fn source_with_roots(vendor: Vendor, roots: Vec<std::path::PathBuf>) -> MirrorSource<Tail> {
    let claude_desktop_dir = if vendor == Vendor::Claude {
        cadre_daemon_support::app_titles::default_claude_desktop_sessions_dir()
    } else {
        None
    };
    source_with_options(vendor, roots, claude_desktop_dir)
}

fn source_with_options(
    vendor: Vendor,
    roots: Vec<std::path::PathBuf>,
    claude_desktop_dir: Option<std::path::PathBuf>,
) -> MirrorSource<Tail> {
    let codex_home = if vendor == Vendor::Codex {
        roots
            .first()
            .and_then(|root| root.parent())
            .map(Path::to_path_buf)
    } else {
        None
    };
    let title_index = codex_home
        .as_ref()
        .map(|home| home.join("session_index.jsonl"));
    let codex_state_db = codex_home.as_ref().map(|home| home.join("state_5.sqlite"));
    let antigravity_data_dirs = if vendor == Vendor::Gemini {
        roots
            .iter()
            .filter_map(|root| root.parent().map(Path::to_path_buf))
            .collect()
    } else {
        Vec::new()
    };
    let mut index_watches = Vec::new();
    if let Some(home) = codex_home {
        index_watches.push(cadre_daemon_support::mirror::IndexWatch {
            root: home,
            recursive: false,
            matches: Arc::new(cadre_daemon_support::app_titles::is_codex_title_index_file),
        });
    }
    if let Some(ref claude_dir) = claude_desktop_dir {
        index_watches.push(cadre_daemon_support::mirror::IndexWatch {
            root: claude_dir.clone(),
            recursive: true,
            matches: Arc::new(cadre_daemon_support::app_titles::is_claude_desktop_session_file),
        });
    }
    for data_dir in &antigravity_data_dirs {
        index_watches.push(cadre_daemon_support::mirror::IndexWatch {
            root: data_dir.clone(),
            recursive: false,
            matches: Arc::new(|path: &Path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        matches!(
                            name,
                            "conversation_summaries.db" | "conversation_summaries.db-wal"
                        )
                    })
            }),
        });
    }
    MirrorSource {
        vendor,
        roots,
        index_watches,
        locate: Arc::new(VendorLocator {
            vendor,
            title_index,
            codex_state_db,
            claude_desktop_dir,
            indexed: tokio::sync::Mutex::new(None),
            codex_sqlite: tokio::sync::Mutex::new(None),
            claude_desktop: tokio::sync::Mutex::new(
                cadre_daemon_support::app_titles::ClaudeDesktopIndexCache::default(),
            ),
            antigravity_data_dirs,
            antigravity_dbs: tokio::sync::Mutex::new(std::collections::HashMap::new()),
            antigravity_histories: tokio::sync::Mutex::new(std::collections::HashMap::new()),
        }),
        adapter: Arc::new(TailStarter {
            // `can_set_model: false` — a transcript mirror is read-only; it cannot even `send`.
            adapter: Arc::new(crate::adapters::BridgedAdapter::new(
                crate::adapters::tail_adapter(vendor)
                    .expect("discovery is only built over vendors that write a transcript"),
                false,
            )),
        }),
    }
}

/// Build discovery over this machine's vendor transcript roots.
///
/// **Roots must be disjoint** ([`MirrorSource`] says so, and enforces nothing): `~/.claude/projects`,
/// `~/.codex/sessions`, `~/.gemini/antigravity-cli/brain`, and `~/.gemini/antigravity/brain` sit
/// under disjoint directories, so the requirement holds by construction here.
#[must_use]
pub fn create_discovery(
    manager: &SessionManager,
    machine_id: String,
    binding_id: Option<String>,
    projects: Option<Arc<cadre_daemon_support::projects::ProjectManager>>,
    tuning: cadre_daemon_support::mirror::MirrorTuning,
    // Per-folder attribution (#203 SD); `None` stamps every publishable mirror with `binding_id`.
    route: Option<cadre_daemon_support::mirror::MirrorRoute>,
) -> Arc<MirrorDiscovery<Tail>> {
    Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
        manager: Arc::new(ManagerMirrors(manager.clone())),
        sources: vec![
            source(Vendor::Claude, claude_projects_root()),
            source(Vendor::Codex, codex_sessions_root()),
            source_with_roots(Vendor::Gemini, antigravity_brain_roots()),
        ],
        machine_id,
        binding_id,
        publish_scope: publish_scope(projects),
        route,
        tuning,
        now_ms: None,
    }))
}

/// What may leave this machine: a conversation running inside a folder somebody registered.
///
/// Read from `ProjectManager` on **every** call rather than snapshotted, because the answer moves
/// while the daemon runs — a folder registered after boot must start publishing its conversations
/// without a restart, and a folder removed must stop.
///
/// `None` when there is no registry to ask, which keeps the permissive previous behaviour for an
/// embedder. A local-only daemon has no binding to publish over anyway, so the permissive default
/// cannot widen anything on its own.
///
/// # Why this is a named function rather than a closure inside `create_mirror_discovery`
///
/// It had two callers — discovery, deciding whether a conversation gets a binding (#484), and the
/// #485 boot purge, deciding whether a *stored title* could stay — and they must not have answered
/// the same question differently. The purge is gone, so only the binding decision remains, but the
/// name stays: this is the one definition of "inside a registered folder", and the moment it is
/// inlined the next caller writes a second one that matches case-sensitively, or that lets an empty
/// root claim every directory on the machine.
#[must_use]
pub fn publish_scope(
    projects: Option<Arc<cadre_daemon_support::projects::ProjectManager>>,
) -> Option<cadre_daemon_support::mirror::PublishScope> {
    projects.map(|projects| {
        Arc::new(move |cwd: &str| {
            projects
                .list_projects()
                .iter()
                .any(|project| within(&project.path, cwd))
        }) as cadre_daemon_support::mirror::PublishScope
    })
}

/// Whether `cwd` is `root` or sits underneath it.
///
/// Compared **component-wise on normalized paths**, not as a string prefix, for `source_for`'s
/// reason: `C:/work/cadre-old` starts with `C:/work/cadre` as a string and is a different folder.
/// Case-insensitively, because Windows paths are and a registered `C:/Work/Cadre` has to claim a
/// session the vendor recorded as `c:/work/cadre`.
pub(crate) fn within(root: &str, cwd: &str) -> bool {
    let split = |p: &str| {
        p.replace('\\', "/")
            .split('/')
            .filter(|part| !part.is_empty())
            .map(str::to_lowercase)
            .collect::<Vec<_>>()
    };
    let (root, cwd) = (split(root), split(cwd));
    // An empty root would otherwise claim every directory on the machine, which is the failure this
    // whole change exists to remove.
    !root.is_empty() && cwd.len() >= root.len() && cwd[..root.len()] == root[..]
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_daemon_support::mirror::MirrorTuning;
    use cadre_protocol::generated::SessionSpawnSource;

    #[tokio::test]
    async fn disabled_provider_pauses_live_mirrors_without_losing_replay() {
        use cadre_protocol::generated::ClientCommand;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("mirror.jsonl");
        let id = "11111111-2222-3333-4444-888888888888";
        std::fs::write(&path, "{\"uuid\":\"u1\",\"parentUuid\":null,\"cwd\":\"C:/repo\",\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"BEFORE-DISABLE\"}}\n").unwrap();
        let gate = Arc::new(crate::provider_gate::ProviderGate::new());
        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        let read = gate.clone();
        deps.provider_refusal = Some(Arc::new(move |vendor| read.turned_off(vendor)));
        let manager = SessionManager::new(deps);
        manager.register_deferred_mirror(
            id,
            "local",
            Vendor::Claude,
            "C:/repo",
            {
                let path = path.clone();
                Arc::new(move |offset| {
                    let path = path.clone();
                    Box::pin(async move {
                        TailStarter {
                            adapter: Arc::new(crate::adapters::BridgedAdapter::new(
                                crate::adapters::tail_adapter(Vendor::Claude).unwrap(),
                                false,
                            )),
                        }
                        .start(MirrorStartOptions {
                            cwd: "C:/repo".into(),
                            transcript_path: path,
                            poll: std::time::Duration::from_millis(20),
                            backfill_bytes: None,
                            start_offset: offset,
                        })
                        .await
                        .map_err(cadre_daemon::AgentError::new)
                    })
                })
            },
            Some(id.into()),
            None,
            None,
            None,
            None,
            SessionStatus::Ended,
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = seen.clone();
        let _subscription = manager.on_event(move |event| {
            sink.lock()
                .unwrap()
                .push(serde_json::to_string(&event).unwrap())
        });
        let sink = seen.clone();
        let ctx = cadre_daemon::ReplyContext {
            connection_id: "reader".into(),
            reply: Arc::new(move |event| {
                sink.lock()
                    .unwrap()
                    .push(serde_json::to_string(&event).unwrap())
            }),
            ..cadre_daemon::ReplyContext::direct()
        };
        let attach = || {
            serde_json::from_value::<ClientCommand>(
                serde_json::json!({"type":"session.attach", "sessionId":id, "fromSeq":0}),
            )
            .unwrap()
        };
        manager.handle(attach(), &ctx).await;
        assert!(
            wait_until(&seen, |events| events
                .iter()
                .any(|e| e.contains("BEFORE-DISABLE")))
            .await
        );
        gate.set(vec![(Vendor::Claude, "off".into())]);
        manager.settle_provider_plugins().await;
        assert!(manager.is_deferred_mirror(id));
        seen.lock().unwrap().clear();
        manager.handle(attach(), &ctx).await;
        assert!(
            seen.lock()
                .unwrap()
                .iter()
                .any(|e| e.contains("BEFORE-DISABLE")),
            "cached CADRE replay was lost"
        );
        assert!(
            manager.is_deferred_mirror(id),
            "attaching restarted a disabled tailer"
        );
        {
            use std::io::Write as _;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            writeln!(file, "{{\"uuid\":\"u2\",\"parentUuid\":\"u1\",\"cwd\":\"C:/repo\",\"type\":\"user\",\"message\":{{\"role\":\"user\",\"content\":\"AFTER-ENABLE\"}}}}").unwrap();
        }
        gate.set(vec![]);
        manager.settle_provider_plugins().await;
        assert!(
            wait_until(&seen, |events| events
                .iter()
                .any(|e| e.contains("AFTER-ENABLE")))
            .await
        );
        manager.stop_all().await;
    }

    /// Poll a captured event log until `done`, or give up after ten seconds.
    ///
    /// The tailer polls at `MirrorTuning::default().poll` (250 ms), so ten seconds is forty
    /// chances: long enough that a failure is the mirror not delivering rather than the test being
    /// impatient.
    async fn wait_until(
        seen: &Arc<std::sync::Mutex<Vec<String>>>,
        done: impl Fn(&[String]) -> bool,
    ) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if done(&seen.lock().expect("sink")) {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// **The mirror keeps mirroring** — a line appended after someone attached reaches them.
    ///
    /// This is the assertion the mirror never had. Everything around it was covered: that a
    /// transcript is discovered, that a tailer materialises on attach, that stopping one ends its
    /// stream, that a status flips on growth. What no test anywhere asserted is the thing the
    /// feature *is* — that while Claude keeps writing, the reader keeps seeing it. The one
    /// existing live-append test (`claude_tail::tests`, #229) deliberately asserts
    /// `delivered <= APPENDED`, so a mirror that delivered nothing at all satisfied it.
    ///
    /// Written through the real tail adapter and the real `session.attach`, because the seam being
    /// checked is the whole chain: poll loop -> `ClaudeThread` -> normalizer -> pump -> replay ring
    /// -> broadcast. A fake adapter would prove only that the daemon forwards what it is handed.
    #[tokio::test]
    async fn a_line_appended_after_attach_reaches_the_viewer() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("root");
        let session_id = "11111111-2222-3333-4444-888888888888";
        let transcript = projects.join(format!("{session_id}.jsonl"));
        std::fs::write(
            &transcript,
            "{\"uuid\":\"u-1\",\"parentUuid\":null,\"cwd\":\"C:/work\",\"type\":\"user\",\
             \"message\":{\"role\":\"user\",\"content\":\"started outside cadre\"}}\n",
        )
        .expect("transcript");

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;
        assert!(
            manager.is_deferred_mirror(session_id),
            "discovery adopted nothing"
        );

        // Every event this viewer is sent, as JSON — the payload shape is not what is under test,
        // only whether the appended words arrive at all.
        //
        // **Both halves of the wire, because they are different channels.** A `session.attach` is
        // answered on the connection's own `reply`, while everything a session emits afterwards is
        // a *broadcast* to the handlers registered with `on_event` — which is what the socket
        // server subscribes on behalf of each client. Capturing only the `ReplyContext` sees the
        // replayed ring and nothing live, so a mirror that never emitted another event again would
        // look identical to one working perfectly.
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let broadcasts = Arc::clone(&seen);
        let _unsubscribe = manager.on_event(move |event| {
            if let Ok(json) = serde_json::to_string(&event) {
                broadcasts.lock().expect("sink").push(json);
            }
        });
        let sink = Arc::clone(&seen);
        let ctx = cadre_daemon::ReplyContext {
            connection_id: "c-1".to_string(),
            identity: Some(cadre_protocol::generated::Viewer {
                user_id: "u-1".to_string(),
                name: "Alice".to_string(),
                avatar: None,
            }),
            binding_id: None,
            local: false,
            reply: Arc::new(move |event| {
                if let Ok(json) = serde_json::to_string(&event) {
                    sink.lock().expect("sink").push(json);
                }
            }),
        };
        manager
            .handle(
                cadre_protocol::generated::ClientCommand::SessionAttach(
                    cadre_protocol::generated::SessionAttach {
                        r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                        session_id: session_id.to_string(),
                        from_seq: 0,
                    },
                ),
                &ctx,
            )
            .await;
        assert!(
            !manager.is_deferred_mirror(session_id),
            "the tailer never materialised"
        );

        // **Wait for the backfill first, and that wait is what makes this test about live append.**
        // Appending immediately races the tailer's first poll: the line lands before the window is
        // even opened, arrives as part of the backfill, and the test then passes without a single
        // byte having been tailed. Measured — that is exactly what the first draft of this did.
        let backfilled = wait_until(&seen, |events| {
            events.iter().any(|e| e.contains("started outside cadre"))
        })
        .await;
        assert!(
            backfilled,
            "the mirror delivered no backfill, so nothing is caught up yet"
        );

        // Claude writes its next turn, exactly as it does while a human watches.
        const MARKER: &str = "APPENDED-WHILE-WATCHING";
        {
            use std::io::Write as _;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&transcript)
                .expect("append");
            writeln!(
                file,
                "{{\"uuid\":\"u-2\",\"parentUuid\":\"u-1\",\"cwd\":\"C:/work\",\
                 \"type\":\"assistant\",\"message\":{{\"role\":\"assistant\",\"id\":\"m-1\",\
                 \"content\":[{{\"type\":\"text\",\"text\":\"{MARKER}\"}}]}}}}"
            )
            .expect("append");
        }

        let arrived = wait_until(&seen, |events| events.iter().any(|e| e.contains(MARKER))).await;
        let events = seen.lock().expect("sink").clone();
        assert!(
            arrived,
            "the mirror went silent: {} events reached the viewer after attach, none carrying the \
             appended turn.\n{}",
            events.len(),
            events.join("\n")
        );

        let _ = tokio::time::timeout(std::time::Duration::from_secs(20), manager.stop_all()).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// **A mirror that was evicted and reopened keeps mirroring.**
    ///
    /// The live-tailer cap (`max_live_mirrors`, 8 by default) means a reader with a real corpus is
    /// evicting constantly: this machine's daemon lists 485 conversations, so any mirror the reader
    /// scrolls away from is a candidate the moment the ninth is opened. Eviction is supposed to be
    /// invisible — the tailer stops, its byte offset and replay ring are snapshotted, and the next
    /// attach resumes from exactly there.
    ///
    /// This is the path the sibling test above cannot reach, and it is the one the reported defect
    /// lives on: "nothing ever appears live, and reopening the session does not help either". A
    /// first attach works, so a mirror opened on a quiet daemon looks perfect; it is the *second*
    /// materialisation that has state behind it.
    ///
    /// `max_live_mirrors: 1` rather than a corpus of nine, so the eviction is forced by the rule
    /// rather than by volume and the test stays a few hundred milliseconds.
    #[tokio::test]
    async fn a_mirror_that_was_evicted_and_reopened_still_delivers_new_lines() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-evict-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("root");
        let watched = "11111111-2222-3333-4444-aaaaaaaaaaaa";
        let other = "11111111-2222-3333-4444-bbbbbbbbbbbb";
        let line = |uuid: &str, text: &str| {
            format!(
                "{{\"uuid\":\"{uuid}\",\"parentUuid\":null,\"cwd\":\"C:/work\",\"type\":\"user\",\
                 \"message\":{{\"role\":\"user\",\"content\":\"{text}\"}}}}\n"
            )
        };
        let transcript = projects.join(format!("{watched}.jsonl"));
        std::fs::write(&transcript, line("u-1", "first turn")).expect("transcript");
        std::fs::write(
            projects.join(format!("{other}.jsonl")),
            line("v-1", "another"),
        )
        .expect("other transcript");

        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        // One live tailer at a time, so opening the other conversation evicts this one.
        deps.max_live_mirrors = 1;
        let manager = SessionManager::new(deps);
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let broadcasts = Arc::clone(&seen);
        let _unsubscribe = manager.on_event(move |event| {
            if let Ok(json) = serde_json::to_string(&event) {
                broadcasts.lock().expect("sink").push(json);
            }
        });
        let ctx = cadre_daemon::ReplyContext {
            connection_id: "c-1".to_string(),
            identity: Some(cadre_protocol::generated::Viewer {
                user_id: "u-1".to_string(),
                name: "Alice".to_string(),
                avatar: None,
            }),
            binding_id: None,
            local: false,
            reply: Arc::new(|_| {}),
        };
        let attach = |id: &str| {
            let id = id.to_string();
            let manager = manager.clone();
            let ctx = ctx.clone();
            async move {
                manager
                    .handle(
                        cadre_protocol::generated::ClientCommand::SessionAttach(
                            cadre_protocol::generated::SessionAttach {
                                r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                                session_id: id,
                                from_seq: 0,
                            },
                        ),
                        &ctx,
                    )
                    .await;
            }
        };
        let detach = |id: &str| {
            let id = id.to_string();
            let manager = manager.clone();
            let ctx = ctx.clone();
            async move {
                manager
                    .handle(
                        cadre_protocol::generated::ClientCommand::SessionDetach(
                            cadre_protocol::generated::SessionDetach {
                                r#type: cadre_protocol::generated::SessionDetach::TYPE.to_string(),
                                session_id: id,
                            },
                        ),
                        &ctx,
                    )
                    .await;
            }
        };

        // Open it, and wait for the backfill so the tailer is genuinely caught up before anything
        // is evicted — an eviction that snapshots an offset nothing has read yet proves nothing.
        attach(watched).await;
        assert!(
            wait_until(&seen, |e| e.iter().any(|x| x.contains("first turn"))).await,
            "the first attach delivered no backfill"
        );

        // Scroll away, then open another conversation. Only a mirror with no viewers may be
        // evicted, so the detach is what makes this one a candidate.
        detach(watched).await;
        attach(other).await;

        // Come back to it, exactly as a reader does.
        attach(watched).await;

        const MARKER: &str = "APPENDED-AFTER-REOPEN";
        {
            use std::io::Write as _;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&transcript)
                .expect("append");
            write!(file, "{}", line("u-2", MARKER)).expect("append");
        }

        let arrived = wait_until(&seen, |e| e.iter().any(|x| x.contains(MARKER))).await;
        let events = seen.lock().expect("sink").clone();
        assert!(
            arrived,
            "the reopened mirror went silent: {} events, none carrying the line appended after \
             it was reopened.\n{}",
            events.len(),
            events.join("\n")
        );

        let _ = tokio::time::timeout(std::time::Duration::from_secs(20), manager.stop_all()).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// **A tailer nobody is watching is reclaimed without waiting for someone to open another one.**
    ///
    /// The cap on live tailers was checked in exactly one place — materialising a new mirror — so it
    /// was enforced when the set *grew* and at no other time. A mirror becomes evictable when its
    /// last reader closes the pane, and that materialises nothing, so nothing re-ran the check and
    /// the tailer went on opening and reading its transcript four times a second for the life of the
    /// daemon.
    ///
    /// Measured on this machine, which is why this is a defect rather than untidiness: a daemon up
    /// for two and a quarter hours against a 485-conversation corpus had spent 1,160 CPU-seconds,
    /// 90 threads and 174 MB; the same binary started fresh against the same corpus spent 3.8
    /// seconds, 52 threads and 39 MB in five minutes.
    #[tokio::test]
    async fn a_mirror_with_no_readers_is_reclaimed_by_the_sweep() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("root");
        let session_id = "11111111-2222-3333-4444-cccccccccccc";
        std::fs::write(
            projects.join(format!("{session_id}.jsonl")),
            "{\"uuid\":\"u-1\",\"parentUuid\":null,\"cwd\":\"C:/work\",\"type\":\"user\",\
             \"message\":{\"role\":\"user\",\"content\":\"resting\"}}\n",
        )
        .expect("transcript");

        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        // Zero headroom: one live tailer is already over the line, so a single viewerless mirror is
        // the whole of what the sweep has to notice.
        deps.max_live_mirrors = 1;
        let manager = SessionManager::new(deps);
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        let ctx = cadre_daemon::ReplyContext {
            connection_id: "c-1".to_string(),
            identity: Some(cadre_protocol::generated::Viewer {
                user_id: "u-1".to_string(),
                name: "Alice".to_string(),
                avatar: None,
            }),
            binding_id: None,
            local: false,
            reply: Arc::new(|_| {}),
        };
        manager
            .handle(
                cadre_protocol::generated::ClientCommand::SessionAttach(
                    cadre_protocol::generated::SessionAttach {
                        r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                        session_id: session_id.to_string(),
                        from_seq: 0,
                    },
                ),
                &ctx,
            )
            .await;
        assert!(
            !manager.is_deferred_mirror(session_id),
            "the tailer never materialised"
        );

        // A sweep while somebody is reading must leave it alone — the cap is not a reason to stop
        // tailing a conversation that is on screen.
        manager.sweep_live_mirrors().await;
        assert!(
            !manager.is_deferred_mirror(session_id),
            "the sweep stopped a tailer that a reader still had open"
        );

        // The reader closes the pane. Nothing else happens: no other conversation is opened, which
        // is precisely the case the old cap could not see.
        manager
            .handle(
                cadre_protocol::generated::ClientCommand::SessionDetach(
                    cadre_protocol::generated::SessionDetach {
                        r#type: cadre_protocol::generated::SessionDetach::TYPE.to_string(),
                        session_id: session_id.to_string(),
                    },
                ),
                &ctx,
            )
            .await;
        manager.sweep_live_mirrors().await;
        assert!(
            manager.is_deferred_mirror(session_id),
            "the tailer is still running for a conversation nobody is watching"
        );

        let _ = tokio::time::timeout(std::time::Duration::from_secs(20), manager.stop_all()).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_discovered_transcript_reaches_the_manager_as_a_deferred_mirror() {
        // The whole seam, end to end, on a transcript this test writes: discovery walks a root,
        // `locate_claude` reads its first line, and the manager ends up holding a summary with no
        // tailer. If the factory were run at adoption (design D1's regression) the assertion below
        // on `is_deferred_mirror` would fail — the session would be live.
        let dir = std::env::temp_dir().join(format!("cadred-mirror-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("root");
        let session_id = "11111111-2222-3333-4444-555555555555";
        std::fs::write(
            projects.join(format!("{session_id}.jsonl")),
            "{\"cwd\":\"C:/work\",\"type\":\"user\"}\n",
        )
        .expect("transcript");

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        assert_eq!(discovery.tracked_len(), 1, "discovery tracked nothing");
        let summaries = manager.list_session_summaries();
        assert_eq!(
            summaries.len(),
            1,
            "the manager holds no mirror: {summaries:?}"
        );
        assert_eq!(summaries[0].session_id, session_id);
        assert!(
            manager.is_deferred_mirror(session_id),
            "the tailer was materialised at discovery time -- design D1 has regressed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #203 SD: with two accounts enrolled, discovery files each mirror under the binding that owns
    /// its folder -- through `Attribution`, as the daemon wires it -- not under one static binding;
    /// a folder no account claimed stays local; and the publish scope still runs first.
    #[tokio::test]
    async fn discovery_routes_each_mirror_to_the_binding_owning_its_folder() {
        let dir = std::env::temp_dir().join(format!(
            "cadred-mirror-route-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let root = dir.join("projects");
        let transcripts = [
            ("11111111-0000-0000-0000-00000000000a", "C:/work/alice-repo"),
            (
                "11111111-0000-0000-0000-00000000000b",
                "C:/work/bob-repo/src",
            ),
            ("11111111-0000-0000-0000-00000000000c", "C:/work/nobodys"),
            ("11111111-0000-0000-0000-00000000000d", "C:/unregistered"),
        ];
        for (index, (session_id, cwd)) in transcripts.iter().enumerate() {
            let folder = root.join(format!("C--slug-{index}"));
            std::fs::create_dir_all(&folder).expect("root");
            std::fs::write(
                folder.join(format!("{session_id}.jsonl")),
                format!("{{\"cwd\":\"{cwd}\",\"type\":\"user\"}}\n"),
            )
            .expect("transcript");
        }

        let owners = Arc::new(crate::attribution::ProjectOwners::load(&dir));
        owners.record("C:/work/alice-repo", "b-alice");
        owners.record("C:/work/bob-repo", "b-bob");
        // Owned, but outside every registered folder: the publish scope runs first and keeps it
        // local, which is what proves the scope still precedes the route.
        owners.record("C:/unregistered", "b-bob");
        let default_binding = crate::host::DefaultBinding::unset();
        default_binding.claim_if_unset("b-alice");
        let attribution = Arc::new(crate::attribution::Attribution::new(
            owners,
            Arc::new(|| {
                vec![
                    ("b-alice".to_owned(), "acc-alice".to_owned()),
                    ("b-bob".to_owned(), "acc-bob".to_owned()),
                ]
            }),
            default_binding,
        ));

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, root)],
            machine_id: "local".into(),
            // What `bindings.first()` used to hand every mirror.
            binding_id: Some("b-alice".into()),
            // Three folders are registered; `C:/unregistered` is not.
            publish_scope: Some(Arc::new(|cwd: &str| cwd.starts_with("C:/work"))),
            route: Some(attribution.mirror_route()),
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;
        assert_eq!(manager.list_session_summaries().len(), 4);

        let on = |binding: &str| -> Vec<String> {
            let mut ids: Vec<String> = manager
                .list_session_summaries_for(binding)
                .into_iter()
                .map(|s| s.session_id)
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(on("b-alice"), vec![transcripts[0].0.to_owned()]);
        assert_eq!(
            on("b-bob"),
            vec![transcripts[1].0.to_owned()],
            "bob's folder lands on bob's binding, not the first one"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_transcript_with_no_readable_first_line_is_not_adopted() {
        // The ordinary case a discovery loop retries, not an error: a file whose first line has not
        // been written yet. Asserted because the failure mode is a mirror registered with an empty
        // cwd, which a client renders as a session in the filesystem root.
        let dir = std::env::temp_dir().join(format!("cadred-mirror-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("projects")).expect("root");
        std::fs::write(dir.join("projects").join("abc.jsonl"), "").expect("empty transcript");

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;
        assert!(manager.list_session_summaries().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The roster, through the real `locate_claude` and the whole registration chain — the assertion
    /// the unit tests cannot make. A subagent transcript beside a real one used to be refused (it
    /// carries a cwd, so before the sidechain rule it was adopted as a conversation under an id
    /// `claude --resume` does not accept); it is now adopted **as the child of the session whose
    /// directory it sits in**, with the parent's tool call read from the sidecar, and the roster
    /// shows both rows.
    #[tokio::test]
    async fn a_subagent_transcript_beside_a_real_one_reaches_the_roster_as_its_child() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-sub-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        let session_id = "11111111-2222-3333-4444-555555555555";
        std::fs::create_dir_all(projects.join(session_id).join("subagents")).expect("root");
        std::fs::write(
            projects.join(format!("{session_id}.jsonl")),
            "{\"cwd\":\"C:/work\",\"type\":\"user\"}\n",
        )
        .expect("transcript");
        std::fs::write(
            projects
                .join(session_id)
                .join("subagents")
                .join("agent-a1d1f8561a527f516.jsonl"),
            format!(
                "{{\"parentUuid\":null,\"isSidechain\":true,\"agentId\":\"a1d1f8561a527f516\",\
                 \"sessionId\":\"{session_id}\",\"cwd\":\"C:/work\",\"type\":\"user\"}}\n"
            ),
        )
        .expect("subagent transcript");
        std::fs::write(
            projects
                .join(session_id)
                .join("subagents")
                .join("agent-a1d1f8561a527f516.meta.json"),
            "{\"agentType\":\"Explore\",\"description\":\"Map the UI\",\"toolUseId\":\"toolu_01\"}",
        )
        .expect("sidecar");

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        let summaries = manager.list_session_summaries();
        let mut ids: Vec<&str> = summaries.iter().map(|s| s.session_id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![session_id, "agent-a1d1f8561a527f516"]);
        let child = summaries
            .iter()
            .find(|s| s.session_id == "agent-a1d1f8561a527f516")
            .unwrap();
        assert_eq!(child.parent_session_id.as_deref(), Some(session_id));
        assert_eq!(child.parent_tool_call_id.as_deref(), Some("toolu_01"));
        let parent = summaries
            .iter()
            .find(|s| s.session_id == session_id)
            .unwrap();
        assert_eq!(parent.parent_session_id, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// **Take-over of a discovered mirror has to come back** — #229, and the fence for it.
    ///
    /// `SessionManager::takeover` stops the process occupying the conversation and then awakens it,
    /// and awakening retires the mirror first: `stop` asks the tailer to stop and then waits for the
    /// pump that drains its events (`await_pump`). The pump owns the `Events` receiver, so a tailer
    /// whose `stop` closed nothing made that wait unsatisfiable — the receiver is dropped only when
    /// the pump ends, and the pump ends only when the stream does. So the take-over hung there
    /// forever, silently, *after* the occupying process had been asked to leave: the conversation
    /// was left with nothing running it, and typing into it then blocked on the awakening gate the
    /// hung call still held. Same deadlock by the `dead` route, where the take-over is simply an
    /// awakening.
    ///
    /// This is the level it had to be caught at: `cadre-daemon`'s own take-over tests register a
    /// mirror whose factory is a `FakeAdapter`, and a fake closes its own queue on `stop`. Only the
    /// **real** tail adapter retains the sink, and only this crate has both it and the manager. Two
    /// things here are doubles, each for a reason that keeps the subject in view: the occupancy, so
    /// that no platform's process semantics decide the result (`request_stop` refuses on Windows by
    /// design, which is why every developer run took the refusal branch and this went unseen); and
    /// the agent it wakes *into*, so that a runner without `claude` on PATH is not the thing being
    /// measured. The tailer being retired is the shipping one, which is the half that was broken.
    #[tokio::test]
    async fn taking_over_a_discovered_mirror_awakens_it_rather_than_hanging() {
        let dir =
            std::env::temp_dir().join(format!("cadred-mirror-takeover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("root");
        let session_id = "11111111-2222-3333-4444-777777777777";
        std::fs::write(
            projects.join(format!("{session_id}.jsonl")),
            "{\"uuid\":\"u-1\",\"parentUuid\":null,\"cwd\":\"C:/work\",\"type\":\"user\",\"message\":{\"content\":\"started outside cadre\"}}\n",
        )
        .expect("transcript");

        // A fake in place of the `claude` the awakening resumes, and its stream stays open: a
        // session whose agent exits at once is `dead` for the right reason and would hide this one.
        let mut registry = cadre_daemon::AdapterRegistry::new();
        registry.register(Arc::new(crate::adapters::BridgedAdapter::new(
            Arc::new(cadre_adapter::testing::FakeAdapter::new(
                cadre_adapter::testing::FakeAdapterConfig {
                    keep_open: true,
                    ..cadre_adapter::testing::FakeAdapterConfig::default()
                },
            )),
            false,
        )) as Arc<_>);
        let mut deps = cadre_daemon::Deps::new(Arc::new(registry));
        // Something CADRE does not manage is executing the conversation, which is the shape the
        // take-over exists for: `occupied`, so the command stops that process and then awakens.
        deps.liveness = Some(cadre_daemon::testing::MutableProbe::new(Some(
            cadre_protocol::generated::SessionOccupant {
                kind: cadre_protocol::generated::SessionOccupantKind::Process,
                pid: Some(4821),
                cwd: Some("C:/work".to_string()),
                detail: None,
                proc_start: None,
                process_name: None,
            },
        )));
        let manager = SessionManager::new(deps);
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Claude, dir.join("projects"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;
        assert!(
            manager.is_deferred_mirror(session_id),
            "discovery adopted nothing"
        );
        assert_eq!(
            manager.state_of(session_id),
            cadre_protocol::generated::SessionState::Occupied,
            "the fixture did not establish the occupancy the take-over is about"
        );

        let ctx = cadre_daemon::ReplyContext {
            connection_id: "c-1".to_string(),
            identity: Some(cadre_protocol::generated::Viewer {
                user_id: "u-1".to_string(),
                name: "Alice".to_string(),
                avatar: None,
            }),
            binding_id: None,
            local: false,
            reply: Arc::new(|_event| {}),
        };
        // The attach is what materialises the real tailer, and it is what a person reading the
        // mirror has already done before they press "take over".
        manager
            .handle(
                cadre_protocol::generated::ClientCommand::SessionAttach(
                    cadre_protocol::generated::SessionAttach {
                        r#type: cadre_protocol::generated::SessionAttach::TYPE.to_string(),
                        session_id: session_id.to_string(),
                        from_seq: 0,
                    },
                ),
                &ctx,
            )
            .await;
        assert!(
            !manager.is_deferred_mirror(session_id),
            "the tailer never materialised"
        );

        let took = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            manager.handle(
                cadre_protocol::generated::ClientCommand::SessionTakeover(
                    cadre_protocol::generated::SessionTakeover {
                        r#type: cadre_protocol::generated::SessionTakeover::TYPE.to_string(),
                        session_id: session_id.to_string(),
                        user_id: "u-1".to_string(),
                        client_msg_id: "m-1".to_string(),
                        force: false,
                        kill: false,
                    },
                ),
                &ctx,
            ),
        )
        .await;
        assert!(
            took.is_ok(),
            "the take-over never returned: the mirror's tailer stream does not end on stop, so the \
             pump the daemon waits for never finishes"
        );
        assert_eq!(
            manager.state_of(session_id),
            cadre_protocol::generated::SessionState::Alive,
            "the take-over returned but the conversation is not running here"
        );
        let stopped =
            tokio::time::timeout(std::time::Duration::from_secs(20), manager.stop_all()).await;
        assert!(stopped.is_ok(), "stop_all did not return");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #998 §4 through the real manager: a mirror is `running` while a live process holds it and
    /// ends once nothing does, for a Claude transcript and a Codex rollout alike. Both are adopted
    /// quiet (mtime two hours back), so growth alone would call them ended throughout.
    #[tokio::test]
    async fn a_mirror_is_running_while_a_live_process_holds_it_for_both_vendors() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let claude_id = "11111111-2222-3333-4444-099800000001";
        let codex_id = "11111111-2222-3333-4444-099800000002";
        let projects = dir.join("projects").join("C--work");
        std::fs::create_dir_all(&projects).expect("claude root");
        let claude_path = projects.join(format!("{claude_id}.jsonl"));
        std::fs::write(
            &claude_path,
            "{\"uuid\":\"u-1\",\"parentUuid\":null,\"cwd\":\"C:/work\",\"type\":\"user\",\"message\":{\"content\":\"started outside cadre\"}}\n",
        )
        .expect("transcript");
        let day = dir.join("sessions").join("2026").join("10").join("26");
        std::fs::create_dir_all(&day).expect("codex root");
        let codex_path = day.join(format!("rollout-2026-10-26T10-00-00-{codex_id}.jsonl"));
        std::fs::write(
            &codex_path,
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{codex_id}\",\"cwd\":\"C:/work\",\"source\":\"cli\"}}}}\n"),
        )
        .expect("rollout");
        let quiet = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 60 * 60);
        for path in [&claude_path, &codex_path] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .and_then(|file| file.set_modified(quiet))
                .expect("mtime");
        }

        let probe = cadre_daemon::testing::MutableProbe::new(None);
        let mut deps =
            cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        deps.liveness = Some(probe.clone());
        let manager = SessionManager::new(deps);
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![
                source(Vendor::Claude, dir.join("projects")),
                source(Vendor::Codex, dir.join("sessions")),
            ],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        let statuses = |manager: &SessionManager| {
            let mut rows: Vec<(String, SessionStatus)> = manager
                .list_session_summaries()
                .into_iter()
                .map(|s| (s.session_id, s.status))
                .collect();
            rows.sort_by(|a, b| a.0.cmp(&b.0));
            rows
        };
        discovery.scan_once().await;
        assert_eq!(
            statuses(&manager),
            vec![
                (claude_id.to_string(), SessionStatus::Ended),
                (codex_id.to_string(), SessionStatus::Ended),
            ],
            "precondition: both quiet transcripts are adopted ended"
        );

        // A live process holds both: running, with no growth at all.
        probe.set(Some(cadre_protocol::generated::SessionOccupant {
            kind: cadre_protocol::generated::SessionOccupantKind::Process,
            pid: Some(4821),
            cwd: Some("C:/work".to_string()),
            detail: None,
            proc_start: None,
            process_name: None,
        }));
        manager.refresh_liveness().await;
        discovery.check_idle();
        assert_eq!(
            statuses(&manager),
            vec![
                (claude_id.to_string(), SessionStatus::Running),
                (codex_id.to_string(), SessionStatus::Running),
            ],
            "a held mirror is running however quiet its transcript"
        );

        // The process exits: both end on the next pass.
        probe.set(None);
        manager.refresh_liveness().await;
        discovery.check_idle();
        assert_eq!(
            statuses(&manager),
            vec![
                (claude_id.to_string(), SessionStatus::Ended),
                (codex_id.to_string(), SessionStatus::Ended),
            ],
            "a mirror nothing holds ends once it is quiet"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_non_interactive_rollout_beside_an_interactive_one_is_listed_as_automated() {
        // Through the real `locate_codex`. `codex resume` hides the exec one without
        // --include-non-interactive; the roster agrees by *marking* it (#977), so a client hides it
        // by default and a setting can still reveal it. It used to be refused outright.
        let dir = std::env::temp_dir().join(format!("cadred-mirror-cx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let day = dir.join("sessions").join("2026").join("08").join("17");
        std::fs::create_dir_all(&day).expect("root");
        let kept = "11111111-2222-3333-4444-555555555555";
        let hidden = "11111111-2222-3333-4444-666666666666";
        std::fs::write(
            day.join(format!("rollout-2026-08-17T10-00-00-{kept}.jsonl")),
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{kept}\",\"cwd\":\"C:/work\",\"source\":\"cli\"}}}}\n"),
        )
        .expect("interactive rollout");
        std::fs::write(
            day.join(format!("rollout-2026-08-17T10-00-01-{hidden}.jsonl")),
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{hidden}\",\"cwd\":\"C:/work\",\"source\":\"exec\"}}}}\n"),
        )
        .expect("exec rollout");

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![source(Vendor::Codex, dir.join("sessions"))],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        let mut rows: Vec<(String, Option<bool>, Option<SessionSpawnSource>)> = manager
            .list_session_summaries()
            .into_iter()
            .map(|s| (s.session_id, s.automated, s.spawn_source))
            .collect();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                (kept.to_string(), None, Some(SessionSpawnSource::CodexCli)),
                (
                    hidden.to_string(),
                    Some(true),
                    Some(SessionSpawnSource::CodexExec)
                ),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn antigravity_headless_sessions_and_subagents_are_listed_as_automated() {
        let dir = std::env::temp_dir().join(format!("cadred-mirror-ag-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cli_dir = dir.join("antigravity-cli");
        let ide_dir = dir.join("antigravity");
        std::fs::create_dir_all(&cli_dir).expect("cli dir");
        std::fs::create_dir_all(&ide_dir).expect("ide dir");

        let cli_root = "11111111-1111-1111-1111-000000000001";
        let cli_child = "11111111-1111-1111-1111-000000000002";
        let cli_grandchild = "11111111-1111-1111-1111-000000000003";
        let headless_root = "22222222-2222-2222-2222-000000000001";
        let headless_child = "22222222-2222-2222-2222-000000000002";
        let ide_root = "33333333-3333-3333-3333-000000000001";

        let write_tx = |base: &std::path::Path, id: &str| {
            let logs = base
                .join("brain")
                .join(id)
                .join(".system_generated")
                .join("logs");
            std::fs::create_dir_all(&logs).expect("logs dir");
            std::fs::write(
                logs.join("transcript.jsonl"),
                "{\"step_index\":0,\"source\":\"USER_EXPLICIT\",\"type\":\"USER_INPUT\",\"status\":\"DONE\",\"content\":\"<USER_REQUEST>\\nhi\\n</USER_REQUEST>\"}\n",
            )
            .expect("transcript");
        };
        for id in [
            cli_root,
            cli_child,
            cli_grandchild,
            headless_root,
            headless_child,
        ] {
            write_tx(&cli_dir, id);
        }
        write_tx(&ide_dir, ide_root);

        // Only interactive TUI root conversations are logged to `antigravity-cli/history.jsonl`.
        std::fs::write(
            cli_dir.join("history.jsonl"),
            format!("{{\"conversationId\":\"{cli_root}\",\"workspace\":\"C:/work\",\"display\":\"hi\"}}\n"),
        )
        .expect("history");

        let seed_db = |base: &std::path::Path, rows: &[(&str, &str, &str)]| {
            let db_rows: Vec<cadre_daemon_support::antigravity::AntigravitySummary> = rows
                .iter()
                .map(
                    |(id, parent, role)| cadre_daemon_support::antigravity::AntigravitySummary {
                        conversation_id: (*id).to_string(),
                        title: String::new(),
                        workspace_uris: "[\"file:///C:/work\"]".to_string(),
                        parent_conversation_id: (*parent).to_string(),
                        agent_name: (*role).to_string(),
                        nesting_depth: i64::from(!parent.is_empty()),
                    },
                )
                .collect();
            cadre_daemon_support::antigravity::seed_conversation_summaries_for_test(
                &base.join("conversation_summaries.db"),
                &db_rows,
            )
            .expect("seed db");
        };
        seed_db(
            &cli_dir,
            &[
                (cli_root, "", ""),
                (cli_child, cli_root, "research"),
                (cli_grandchild, cli_child, "research"),
                (headless_root, "", ""),
                (headless_child, headless_root, "research"),
            ],
        );
        seed_db(&ide_dir, &[(ide_root, "", "")]);

        let manager = SessionManager::new(cadre_daemon::Deps::new(Arc::new(
            crate::adapters::create_adapter_registry(),
        )));
        let discovery = Arc::new(MirrorDiscovery::new(MirrorDiscoveryOptions {
            manager: Arc::new(ManagerMirrors(manager.clone())),
            sources: vec![
                source(Vendor::Gemini, cli_dir.join("brain")),
                source(Vendor::Gemini, ide_dir.join("brain")),
            ],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: MirrorTuning::default(),
            now_ms: None,
        }));
        discovery.scan_once().await;

        let mut rows: Vec<(String, Option<bool>, Option<SessionSpawnSource>)> = manager
            .list_session_summaries()
            .into_iter()
            .map(|s| (s.session_id, s.automated, s.spawn_source))
            .collect();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                (
                    cli_root.to_string(),
                    None,
                    Some(SessionSpawnSource::GeminiCli)
                ),
                (
                    cli_child.to_string(),
                    None,
                    Some(SessionSpawnSource::GeminiCli)
                ),
                (
                    cli_grandchild.to_string(),
                    None,
                    Some(SessionSpawnSource::GeminiCli)
                ),
                (
                    headless_root.to_string(),
                    Some(true),
                    Some(SessionSpawnSource::GeminiHeadless)
                ),
                (
                    headless_child.to_string(),
                    Some(true),
                    Some(SessionSpawnSource::GeminiHeadless)
                ),
                (
                    ide_root.to_string(),
                    None,
                    Some(SessionSpawnSource::GeminiDesktop)
                ),
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn antigravity_root_in_history_fails_open_when_ancestry_is_incomplete_or_cyclic() {
        use cadre_daemon_support::antigravity::AntigravitySummary;
        let row = |id: &str, parent: &str| {
            (
                id.to_string(),
                AntigravitySummary {
                    conversation_id: id.to_string(),
                    title: String::new(),
                    workspace_uris: String::new(),
                    parent_conversation_id: parent.to_string(),
                    agent_name: String::new(),
                    nesting_depth: i64::from(!parent.is_empty()),
                },
            )
        };
        let ids: std::sync::Arc<std::collections::HashSet<String>> =
            std::sync::Arc::new(["interactive-root".to_string()].into_iter().collect());
        let loaded = super::HistoryLookup::Loaded(ids);

        // Missing summaries DB: direct hit in history is interactive, absent ID fails open (`None`).
        assert_eq!(
            super::antigravity_root_in_history(None, "interactive-root", &loaded),
            Some(true)
        );
        assert_eq!(
            super::antigravity_root_in_history(None, "unknown-subagent", &loaded),
            None
        );

        // Broken parent link (parent row missing from DB) and cycles both fail open (`None`).
        let map: super::AntigravitySummaryMap = std::sync::Arc::new(
            [
                row("orphan-child", "missing-parent"),
                row("cycle-a", "cycle-b"),
                row("cycle-b", "cycle-a"),
                row("headless-root", ""),
            ]
            .into_iter()
            .collect(),
        );
        assert_eq!(
            super::antigravity_root_in_history(Some(&map), "orphan-child", &loaded),
            None
        );
        assert_eq!(
            super::antigravity_root_in_history(Some(&map), "cycle-a", &loaded),
            None
        );
        assert_eq!(
            super::antigravity_root_in_history(Some(&map), "headless-root", &loaded),
            Some(false)
        );
    }
}

#[cfg(test)]
mod scope_tests {
    use std::sync::Arc;

    use super::within;

    /// The whole point: a registered folder claims itself and its subtree, and nothing else.
    #[test]
    fn claims_the_folder_and_its_subtree() {
        assert!(within("C:/work/cadre", "C:/work/cadre"));
        assert!(within("C:/work/cadre", "C:/work/cadre/packages/client"));
        assert!(!within("C:/work/cadre", "C:/work"));
        assert!(!within("C:/work/cadre", "D:/other"));
    }

    /// **A sibling whose name merely begins with the root is not inside it.** The failure a string
    /// `starts_with` would produce, and the same one `source_for` documents for the vendor roots —
    /// here it would publish a folder nobody registered, which is the defect this exists to fix.
    #[test]
    fn does_not_claim_a_sibling_with_a_shared_prefix() {
        assert!(!within("C:/work/cadre", "C:/work/cadre-old"));
        assert!(!within("C:/work/cadre", "C:/work/cadre2/src"));
    }

    /// Separators and case both vary between what a person registers and what a vendor records, and
    /// neither difference means a different folder on Windows.
    #[test]
    fn ignores_separator_and_case_differences() {
        assert!(within(r"C:\work\cadre", "C:/work/cadre/crates"));
        assert!(within("C:/Work/Cadre", "c:/work/cadre"));
        assert!(within("C:/work/cadre/", "C:/work/cadre"));
    }

    /// An empty root claims **nothing**, rather than everything.
    ///
    /// The dangerous direction: a project row with a blank path would otherwise publish every
    /// conversation on the machine and look exactly like the bug being fixed.
    #[test]
    fn an_empty_root_claims_nothing() {
        assert!(!within("", "C:/work/cadre"));
        // A bare separator normalizes to no components at all, so it is the empty root in disguise
        // and must claim nothing for the same reason.
        assert!(!within("/", "C:/work/cadre"));
        assert!(!within(r"\", "C:/work/cadre"));
    }

    #[tokio::test]
    async fn discovers_antigravity_compact_transcript_ignoring_transcript_full() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("antigravity-cli");
        let id = "221a859c-be91-49b6-9d8a-099405791e24";
        let logs = data_dir
            .join("brain")
            .join(id)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let line = serde_json::json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": "2026-12-04T17:29:46Z",
            "content": "<USER_REQUEST>\nMirror this Antigravity session\n</USER_REQUEST>"
        });
        std::fs::write(logs.join("transcript.jsonl"), format!("{line}\n")).unwrap();
        std::fs::write(logs.join("transcript_full.jsonl"), format!("{line}\n")).unwrap();
        std::fs::write(
            data_dir.join("history.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({ "conversationId": id, "workspace": "D:\\cadre" })
            ),
        )
        .unwrap();

        let deps = cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        let manager = super::SessionManager::new(deps);
        let discovery = super::MirrorDiscovery::new(super::MirrorDiscoveryOptions {
            manager: Arc::new(super::ManagerMirrors(manager.clone())),
            sources: vec![super::source_with_roots(
                super::Vendor::Gemini,
                vec![data_dir.join("brain")],
            )],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: cadre_daemon_support::mirror::MirrorTuning::default(),
            now_ms: None,
        });

        discovery.scan_once().await;
        discovery.derive_titles().await;

        let list = manager.list_session_summaries();
        assert_eq!(list.len(), 1, "only transcript.jsonl should be adopted");
        assert_eq!(list[0].session_id, id);
        assert_eq!(list[0].vendor, super::Vendor::Gemini);
        assert_eq!(list[0].cwd, "D:\\cadre");
        assert_eq!(list[0].name, "Mirror this Antigravity session");
    }

    #[tokio::test]
    async fn claude_desktop_app_title_overrides_prompt_and_unavailable_ends_live_session() {
        let dir = tempfile::tempdir().unwrap();
        let projects = dir.path().join("projects").join("proj-a");
        let desktop_idx = dir
            .path()
            .join("claude-desktop")
            .join("acct-1")
            .join("org-1");
        std::fs::create_dir_all(&projects).unwrap();
        std::fs::create_dir_all(&desktop_idx).unwrap();

        let live_id = "11111111-1111-4111-8111-111111111111";
        let deleted_id = "22222222-2222-4222-8222-222222222222";
        for (id, prompt) in [
            (live_id, "Prompt derived fallback title"),
            (deleted_id, "Deleted conversation prompt"),
        ] {
            let line = serde_json::json!({
                "type": "user",
                "uuid": format!("u-{id}"),
                "sessionId": id,
                "cwd": "D:\\cadre",
                "message": { "role": "user", "content": prompt }
            });
            std::fs::write(projects.join(format!("{id}.jsonl")), format!("{line}\n")).unwrap();
        }
        std::fs::write(
            desktop_idx.join("local_aaaa.json"),
            serde_json::json!({
                "sessionId": "local_aaaa",
                "cliSessionId": live_id,
                "title": "Renamed in Claude Desktop",
                "titleSource": "user",
                "cwd": "D:\\cadre",
                "lastActivityAt": 1_800_000_000_000i64
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            desktop_idx.join("local_bbbb.json"),
            serde_json::json!({
                "sessionId": "local_bbbb",
                "cliSessionId": deleted_id,
                "title": "Should not be live",
                "titleSource": "auto",
                "transcriptUnavailable": true,
                "cwd": "D:\\cadre",
                "lastActivityAt": 1_800_000_000_000i64
            })
            .to_string(),
        )
        .unwrap();

        let deps = cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        let manager = super::SessionManager::new(deps);
        let discovery = super::MirrorDiscovery::new(super::MirrorDiscoveryOptions {
            manager: Arc::new(super::ManagerMirrors(manager.clone())),
            sources: vec![super::source_with_options(
                super::Vendor::Claude,
                vec![dir.path().join("projects")],
                Some(dir.path().join("claude-desktop")),
            )],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: cadre_daemon_support::mirror::MirrorTuning::default(),
            now_ms: None,
        });

        discovery.scan_once().await;

        let list = manager.list_session_summaries();
        let live = list
            .iter()
            .find(|s| s.session_id == live_id)
            .expect("live session");
        assert_eq!(live.name, "Renamed in Claude Desktop");
        assert_eq!(
            live.status,
            cadre_protocol::generated::SessionStatus::Running
        );

        let deleted = list
            .iter()
            .find(|s| s.session_id == deleted_id)
            .expect("deleted session");
        assert_eq!(
            deleted.status,
            cadre_protocol::generated::SessionStatus::Ended,
            "a session marked transcriptUnavailable: true must not surface as live"
        );
    }

    #[tokio::test]
    async fn codex_state_sqlite_threads_name_overrides_prompt_derived_title() {
        let dir = tempfile::tempdir().unwrap();
        let codex_home = dir.path().join(".codex");
        let sessions_dir = codex_home
            .join("sessions")
            .join("2026")
            .join("12")
            .join("07");
        std::fs::create_dir_all(&sessions_dir).unwrap();

        let thread_id = "019c0000-0000-7000-8000-000000000001";
        let meta = serde_json::json!({
            "timestamp": "2026-12-07T00:00:00.000Z",
            "type": "session_meta",
            "payload": {
                "id": thread_id,
                "cwd": "D:\\cadre",
                "originator": "Codex Desktop",
                "source": "vscode"
            }
        });
        let turn = serde_json::json!({
            "timestamp": "2026-12-07T00:00:01.000Z",
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "message": "Raw prompt text that should lose to state_5.sqlite"
            }
        });
        std::fs::write(
            sessions_dir.join(format!("rollout-2026-12-07T00-00-00-{thread_id}.jsonl")),
            format!("{meta}\n{turn}\n"),
        )
        .unwrap();
        cadre_daemon_support::app_titles::seed_codex_state_titles_for_test(
            &codex_home.join("state_5.sqlite"),
            &[(thread_id, Some("Codex SQLite App Title"), 1_800_000_000_000)],
        )
        .unwrap();

        let deps = cadre_daemon::Deps::new(Arc::new(crate::adapters::create_adapter_registry()));
        let manager = super::SessionManager::new(deps);
        let discovery = super::MirrorDiscovery::new(super::MirrorDiscoveryOptions {
            manager: Arc::new(super::ManagerMirrors(manager.clone())),
            sources: vec![super::source_with_roots(
                super::Vendor::Codex,
                vec![codex_home.join("sessions")],
            )],
            machine_id: "local".into(),
            binding_id: None,
            publish_scope: None,
            route: None,
            tuning: cadre_daemon_support::mirror::MirrorTuning::default(),
            now_ms: None,
        });

        discovery.scan_once().await;

        let list = manager.list_session_summaries();
        let row = list
            .iter()
            .find(|s| s.session_id == thread_id)
            .expect("codex thread");
        assert_eq!(row.name, "Codex SQLite App Title");
    }
}
