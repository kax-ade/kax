//! `projects/worktree-watcher.ts` — re-run `status` when a checkout changes on disk.
//!
//! # This is the crate's one real chokidar→notify swap
//!
//! Mirror discovery stopped using chokidar in `bb1a50a`; this file is the only place in
//! `packages/daemon` that still imports it (`worktree-watcher.ts:74`). So the impedance question
//! the port evaluation raised applies *here*, and the answer is not the one the briefing
//! expected.
//!
//! ### The debounce is ours, on both sides
//!
//! `scheduleRefresh` (`worktree-watcher.ts:91`) already restarts a 250 ms timer on every event
//! and only then runs `status`. chokidar's `awaitWriteFinish` is **off** (the options are
//! `{ ignored, ignoreInitial }` and nothing else), so what chokidar delivers is raw `add`/
//! `change`/`unlink` events and the trailing-edge debounce on top of them is the daemon's own.
//! notify delivers raw events too. Both collapse to one `status` run per quiet period, and the
//! *observable* behaviour — an event storm produces exactly one `worktree.status` — is
//! reproduced exactly, because the part that produces it was never chokidar's.
//!
//! ### The exclusion list changes character, and it is worth reading twice
//!
//! chokidar's `ignored` is a **registration** filter: an ignored directory is never watched, and
//! that is the whole point of [`UNWATCHED_DIRS`] — a recursive watch costs one handle per
//! directory, `node_modules` in this repo alone is 1.1 GB, and
//! `2026-08-06-mirror-indexing-footprint-design.md` §10.6 flags this exact watcher as the next
//! instance of the 51 MB / 2,226-path bug.
//!
//! `notify` has **no** registration filter: `watch(path, Recursive)` is all there is. The
//! consequence differs by platform, and both halves matter:
//!
//! * **Windows (measured here).** `ReadDirectoryChangesW` watches a whole tree from **one**
//!   handle, so there is nothing per-directory to save — the footprint concern §10.6 raises
//!   simply does not exist, and the exclusion becomes what it is below: an *event* filter that
//!   keeps a `node_modules` write from triggering a `git status` it cannot affect.
//! * **Linux.** notify's inotify backend walks the tree and adds a watch per directory, exactly
//!   as chokidar does — and because there is no filter hook, it adds them for `node_modules` too.
//!   **That is a regression against the TypeScript on Linux, and it is not fixable inside this
//!   file.** The shape of the fix is to watch each non-excluded top-level entry separately
//!   instead of the root, which changes what happens when a *new* top-level directory appears,
//!   and is a behaviour change this port declines to smuggle in. Recorded here, and in the
//!   report, as the one place the swap costs something.
//!
//! Filtering at event time is strictly *safer* than filtering at registration in one respect,
//! which is worth stating since it is the direction the port had no choice about: a path that
//! chokidar never watched can never be reported, whereas one notify reports and this filter drops
//! is a decision made against the same [`is_unwatched`] predicate the tests pin.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::{ProjectInfo, WorktreeInfo, WorktreeStatusEvent};
use cadre_vcs::VcsProvider;
use notify::Watcher as _;

use super::{FileStatusSlot, ProjectError};

/// Directories a status watcher must not act on.
///
/// `.git` was always excluded; the rest matter for the same reason mirror discovery had to stop
/// using chokidar at depth 4. Everything here is either generated or dependency-installed, so git
/// already ignores it and a change inside cannot alter the status this watcher reports.
pub const UNWATCHED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "dist-engine",
    "build",
    "target",
    ".venv",
    "__pycache__",
    ".next",
    ".turbo",
    "coverage",
];

/// Does any whole path *segment* name an excluded directory, on either separator?
///
/// The TypeScript builds a `RegExp` for this; here it is a segment scan, which is what the regex
/// is spelling. **Segment, not substring** is the entire subtlety: `src/distribute.ts` contains
/// `dist` and must not match, and `worktree-watcher.test.ts` pins five such cases.
#[must_use]
pub fn is_unwatched(path: &str) -> bool {
    path.split(['/', '\\'])
        .any(|segment| UNWATCHED_DIRS.contains(&segment))
}

pub type StatusSink = Arc<dyn Fn(WorktreeStatusEvent) + Send + Sync>;

pub struct WorktreeWatcherOptions {
    pub provider: Arc<dyn VcsProvider>,
    pub project: ProjectInfo,
    pub worktree: WorktreeInfo,
    pub on_status: StatusSink,
    pub debounce: Duration,
    /// A plugin's per-file status, asked before `provider.file_statuses`. See [`FileStatusSlot`].
    pub file_status: FileStatusSlot,
}

impl WorktreeWatcherOptions {
    /// The TypeScript's `debounceMs ?? 250`.
    pub const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(250);
}

/// What `ProjectManager` needs a watcher to be.
///
/// A trait because the TypeScript takes `createWatcher` as an injectable dependency and
/// `project-manager.test.ts` passes an inert one for every case that is not about watching. A
/// port that hard-wired [`WorktreeWatcher`] would start a real filesystem watch in each of those.
#[async_trait::async_trait]
pub trait ProjectWorktreeWatcher: Send + Sync {
    async fn start(&self) -> Result<(), ProjectError>;
    async fn stop(&self);
}

pub struct WorktreeWatcher {
    options: Arc<WorktreeWatcherOptions>,
    running: Mutex<Option<Running>>,
}

struct Running {
    _watcher: notify::RecommendedWatcher,
    task: tokio::task::JoinHandle<()>,
}

impl WorktreeWatcher {
    #[must_use]
    pub fn new(options: WorktreeWatcherOptions) -> Self {
        Self {
            options: Arc::new(options),
            running: Mutex::new(None),
        }
    }

    /// Run `status` (and `fileStatuses`, where the provider has them) and publish the result.
    ///
    /// # Errors
    /// When the provider cannot report status.
    pub async fn refresh(&self) -> Result<(), ProjectError> {
        let event = refresh_once(&self.options).await?;
        (self.options.on_status)(event);
        Ok(())
    }
}

async fn refresh_once(
    options: &WorktreeWatcherOptions,
) -> Result<WorktreeStatusEvent, ProjectError> {
    let status = options
        .provider
        .status(
            Path::new(&options.worktree.path),
            options.project.default_ref.as_deref(),
            options.project.vcs.config.as_ref(),
        )
        .await?;
    let root = Path::new(&options.worktree.path);
    // A plugin that claims this kind answers first (owner, 2026-10-21). One that claims it and fails
    // leaves the list out rather than substituting the built-in provider's view.
    let from_plugin = match options.file_status.get() {
        Some(source) => {
            source
                .file_statuses(&options.project.vcs.kind, root, false)
                .await
        }
        None => None,
    };
    let files = match from_plugin {
        Some(Ok(files)) => Some(files),
        Some(Err(_)) => None,
        None if options.provider.capabilities().file_status => Some(
            options
                .provider
                .file_statuses(root, options.project.vcs.config.as_ref())
                .await?,
        ),
        None => None,
    };
    Ok(WorktreeStatusEvent {
        r#type: WorktreeStatusEvent::TYPE.to_string(),
        worktree_id: options.worktree.worktree_id.clone(),
        status,
        files,
    })
}

#[async_trait::async_trait]
impl ProjectWorktreeWatcher for WorktreeWatcher {
    async fn start(&self) -> Result<(), ProjectError> {
        if self.running.lock().expect("watcher").is_some() {
            return Ok(());
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let mut watcher =
            notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                let Ok(event) = res else { return };
                // `ignoreInitial: true` has no notify counterpart because notify has no initial
                // scan — it reports changes from the moment it is armed and nothing about what was
                // already there. Same outcome, one fewer option.
                if event
                    .paths
                    .iter()
                    .any(|path| !is_unwatched(&path.to_string_lossy()))
                {
                    let _ = tx.send(());
                }
            })?;
        watcher.watch(
            Path::new(&self.options.worktree.path),
            notify::RecursiveMode::Recursive,
        )?;

        let options = Arc::clone(&self.options);
        let debounce = self.options.debounce;
        let task = tokio::spawn(async move {
            // Trailing-edge debounce, which is what `clearTimeout` + `setTimeout` on every event
            // *is*: wait for something to happen, then wait for it to stop happening, then act
            // once. An event storm produces exactly one `status` run, as it does today.
            while rx.recv().await.is_some() {
                loop {
                    match tokio::time::timeout(debounce, rx.recv()).await {
                        Ok(Some(())) => {}  // another event: restart the quiet period
                        Ok(None) => return, // the watcher went away
                        Err(_) => break,    // quiet for `debounce`
                    }
                }
                if let Ok(event) = refresh_once(&options).await {
                    (options.on_status)(event);
                }
                // A failed refresh is dropped: a `git status` that fails because the worktree was
                // just deleted must not take the daemon down, and the next event will retry.
            }
        });

        *self.running.lock().expect("watcher") = Some(Running {
            _watcher: watcher,
            task,
        });
        Ok(())
    }

    async fn stop(&self) {
        if let Some(running) = self.running.lock().expect("watcher").take() {
            running.task.abort();
        }
    }
}

/// Builds a watcher for one worktree. `createWatcher` in the TypeScript.
pub type CreateWorktreeWatcher =
    Arc<dyn Fn(WorktreeWatcherOptions) -> Arc<dyn ProjectWorktreeWatcher> + Send + Sync>;

/// The default: a real [`WorktreeWatcher`].
#[must_use]
pub fn default_create_watcher() -> CreateWorktreeWatcher {
    Arc::new(|options| Arc::new(WorktreeWatcher::new(options)))
}

/// Where a watcher watches. Used by the tests, and by anything diagnosing a missing refresh.
#[must_use]
pub fn watched_path(worktree: &WorktreeInfo) -> PathBuf {
    PathBuf::from(&worktree.path)
}
