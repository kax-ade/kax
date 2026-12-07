//! The recursive watch over each vendor root, and what changed when it stopped being Node's.
//!
//! # What the TypeScript does
//!
//! `mirror-discovery.ts:211` uses **native** `fs.watch(root, { recursive: true })`. It has not
//! used chokidar since `bb1a50a` ("perf(cadred): stop indexing every fresh transcript at boot"),
//! and the comment it left behind records why: chokidar tracks each path individually — *2,226
//! watched paths, +51.4 MB* on the machine measured — where the native recursive watch costs
//! *+0.1 MB* (`2026-08-06-mirror-indexing-footprint-design.md` §2.2, §3.5). chokidar survives in
//! `projects/worktree-watcher.ts` and nowhere else in the daemon.
//!
//! So the interesting comparison here is **`fs.watch` vs `notify`**, not chokidar vs notify: both
//! sit on `ReadDirectoryChangesW` on Windows, so this is close to a like-for-like swap. It is not
//! an exact one, and the three differences measured on this machine (Windows 11, notify 8.2.0)
//! are:
//!
//! ### 1. A buffer overflow is silent, where Node reports it
//!
//! **This is the one that matters, and the port compensates for it.**
//!
//! `ReadDirectoryChangesW` completes with `ERROR_SUCCESS` and *zero bytes written* when its
//! 16 KiB buffer overflows — the kernel's way of saying "you missed some, go look yourself".
//! libuv checks for it (`uv_process_fs_event_req`: `if (req->u.io.overlapped.InternalHigh > 0)
//! … else handle->cb(handle, NULL, UV_CHANGE, 0)`) and Node surfaces it as `filename === null`,
//! which `mirror-discovery.ts:214` turns into `pendingSweep = true` — a full `findJsonl` pass
//! instead of a targeted one.
//!
//! notify 8.2.0's Windows backend ignores `_bytes_written` entirely
//! (`notify-8.2.0/src/windows.rs:332`). Its per-read buffer is zero-initialised, so on overflow
//! it parses a zeroed `FILE_NOTIFY_INFORMATION`: `Action == 0` matches none of the five
//! `FILE_ACTION_*` constants and falls through the `match`'s `_ => ()` arm, and
//! `NextEntryOffset == 0` ends the loop. **No event, no error, no `Flag::Rescan`.** notify *has*
//! a rescan flag and sets it on inotify queue overflow (`inotify.rs:213`) and on FSEvents'
//! `MustScanSubDirs` (`fsevent.rs:117`); the Windows backend never sets it.
//!
//! Mitigation, in order of load-bearing-ness:
//!
//! * The periodic `rescanMs` sweep is the safety net in the TypeScript too — the watcher only
//!   ever *accelerates* discovery. An overflow therefore costs latency (up to `rescanMs`), not
//!   correctness, on both sides. This is why the port does not try to detect overflow itself.
//! * Where notify *does* report it, [`RootWatcher`] maps `Flag::Rescan` onto exactly the
//!   `pendingSweep` path Node's `filename === null` drives, so Linux and macOS keep the
//!   behaviour Windows has to do without.
//!
//! ### 2. Paths arrive absolute, and there is no null-filename case to handle
//!
//! Node hands the callback a filename *relative to the watched root*, which is why the
//! TypeScript writes `join(root, name)`. notify joins the root itself
//! (`windows.rs:398-401`), so the port does not. The `filename === null` branch has no notify
//! counterpart on Windows at all — see above.
//!
//! ### 3. Registration failure is an error value, not an exception
//!
//! `watcher.watch(missing_root, Recursive)` returns `Err(notify::Error)` where `fs.watch` throws.
//! Same handling, same fallback to [`super::FALLBACK_RESCAN`]; it just is not a `catch`.
//!
//! # What is *not* different, having been checked rather than assumed
//!
//! * **Event volume per append.** The evaluation's worry was that chokidar's debounce/stability
//!   semantics differ from notify's raw events. They do — but mirror discovery does not use
//!   chokidar, and `fs.watch` is raw too. `mirror-discovery.ts:73` already owns its debounce
//!   (`WATCH_DEBOUNCE_MS = 200`) and its re-entrancy guard, so both sides collapse a burst of
//!   raw events into one flush. The impedance really is small — see `tests.rs`
//!   `windows_watch_behaviour` for the measured event counts.
//! * **A watcher on a root that disappears.** `watcher.on("error", () => {})` in the TypeScript
//!   ("a root that disappears must not take the daemon down"); here an `Err` on the event channel
//!   is dropped for the same reason.

use std::path::PathBuf;
use std::sync::Arc;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};

/// What one watcher wakeup asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Wakeup {
    /// This exact path changed. `join(root, name)` in the TypeScript; already joined here.
    Path(PathBuf),
    /// The watcher could not say what changed, so the answer is a full sweep. Node's
    /// `filename === null`; notify's `Flag::Rescan`, which Windows never sets (see the module
    /// docs).
    Sweep,
}

/// One recursive watcher per vendor root, holding the `notify` handle alive.
///
/// Dropping this stops the watch — which is `watcher.close()` in the TypeScript, and is why
/// `MirrorDiscovery::stop` only has to clear the vector.
pub(crate) struct RootWatcher {
    _inner: RecommendedWatcher,
}

impl RootWatcher {
    /// Watch `root` recursively, calling `on_wakeup` from notify's own thread.
    ///
    /// The callback must not block: it runs on the thread notify drains its backend with, and on
    /// Windows that thread is also the one servicing the completion routine. [`super::MirrorDiscovery`]
    /// gives it a set insert and a `Notify::notify_one`, both wait-free in practice.
    ///
    /// # Errors
    ///
    /// When the root does not exist, or the platform/filesystem has no recursive watch. Both are
    /// the TypeScript's `catch` branch, and both mean the caller falls back to a faster rescan.
    pub(crate) fn start(
        root: PathBuf,
        on_wakeup: Arc<dyn Fn(Wakeup) + Send + Sync>,
    ) -> notify::Result<Self> {
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                // "a root that disappears must not take the daemon down" — the TypeScript's
                // `watcher.on("error", () => {})`. Nothing here can act on the error, and the
                // rescan sweep covers whatever it cost us.
                return;
            };
            if event.need_rescan() {
                on_wakeup(Wakeup::Sweep);
                return;
            }
            for path in event.paths {
                // The `.jsonl` filter lives here rather than in the caller for the same reason it
                // is inline in the TypeScript callback: a vendor root under active use produces
                // events for lock files, temp files and directory mtimes, and the cheapest place
                // to drop them is before they reach a shared set behind a mutex.
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".jsonl"))
                {
                    on_wakeup(Wakeup::Path(path));
                }
            }
        })?;
        watcher.watch(&root, RecursiveMode::Recursive)?;
        Ok(Self { _inner: watcher })
    }
}

/// One filesystem watcher over a vendor app-title index directory (#998 §4).
///
/// Separate from [`RootWatcher`] so index updates trigger a lightweight title/availability pass
/// rather than a transcript sweep, and missing index directories fail silently.
pub(crate) struct IndexWatcher {
    _inner: RecommendedWatcher,
}

impl IndexWatcher {
    pub(crate) fn start(
        root: PathBuf,
        recursive: bool,
        matches: Arc<dyn Fn(&std::path::Path) -> bool + Send + Sync>,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> notify::Result<Self> {
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            if event.need_rescan() || event.paths.iter().any(|path| matches(path)) {
                on_change();
            }
        })?;
        let mode = if recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        watcher.watch(&root, mode)?;
        Ok(Self { _inner: watcher })
    }
}
