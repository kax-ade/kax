//! `conversation/vault.ts` — durability layers 1–3 (§2.2).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_protocol::generated::Vendor;
use tokio::io::AsyncSeekExt as _;

/// What Claude Code assumes when `cleanupPeriodDays` is absent from `settings.json`. Used only to
/// make the warning honest about *why* it fired; the sweep is the vendor's, not ours.
pub const DEFAULT_CLEANUP_PERIOD_DAYS: f64 = 30.0;

/// Per-read ceiling for a capture pass. A first capture of a real transcript is megabytes.
const CAPTURE_CHUNK_BYTES: u64 = 1024 * 1024;
/// How much of the boundary is compared before appending, to detect a recreated transcript.
const TAIL_CHECK_BYTES: u64 = 4096;

const DAY_MS: f64 = 86_400_000.0;

/// `cleanupPeriodDays` from a parsed `settings.json`, or `None` when it says nothing usable.
#[must_use]
pub fn read_cleanup_period_days(settings: &serde_json::Value) -> Option<f64> {
    // `typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0` — all three, and each one
    // matters: a string "45" is a config the user meant but did not write, and 0 or a negative
    // period would compute a countdown that has already expired for every transcript.
    let raw = settings.as_object()?.get("cleanupPeriodDays")?.as_f64()?;
    (raw.is_finite() && raw > 0.0).then_some(raw)
}

/// Read Claude Code's `cleanupPeriodDays` directly from `<vendor_home>/.claude/settings.json`.
///
/// Returns `None` when the file is absent, unreadable, invalid JSON, or omits a positive finite
/// `cleanupPeriodDays` (in which case [`cleanup_threat`] falls back to
/// [`DEFAULT_CLEANUP_PERIOD_DAYS`]).
#[must_use]
pub fn read_claude_cleanup_period_days(vendor_home: &Path) -> Option<f64> {
    let path = vendor_home.join(".claude").join("settings.json");
    let bytes = std::fs::read(path).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    read_cleanup_period_days(&value)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CleanupThreat {
    /// Days until the vendor's own sweep is entitled to delete this transcript. Never negative.
    pub days_left: f64,
    /// True when the sweep is close enough that a managed conversation should be defended.
    pub threatened: bool,
}

/// What [`cleanup_threat`] needs to know.
#[derive(Clone, Copy, Debug)]
pub struct CleanupInput {
    pub cleanup_period_days: Option<f64>,
    /// When the transcript was last written; the vendor sweeps on age since then.
    pub modified_at_ms: i64,
    pub now_ms: i64,
    /// How near the sweep counts as threatened. Default 7 days.
    pub warn_within_days: Option<f64>,
}

/// Durability layer 1 — **prevent** (§2.2): read the vendor's retention setting and say when it
/// threatens a managed conversation.
///
/// Cheapest of the three layers and the only one with zero duplication, but it is a knob the user
/// can revert, so it is never the only defence — layers 2 and 3 exist because of that.
#[must_use]
pub fn cleanup_threat(input: CleanupInput) -> CleanupThreat {
    let period = input
        .cleanup_period_days
        .unwrap_or(DEFAULT_CLEANUP_PERIOD_DAYS);
    #[allow(clippy::cast_precision_loss)]
    let age_days = f64::max(0.0, (input.now_ms - input.modified_at_ms) as f64 / DAY_MS);
    let days_left = f64::max(0.0, period - age_days);
    CleanupThreat {
        days_left,
        threatened: days_left <= input.warn_within_days.unwrap_or(7.0),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct CaptureResult {
    /// Bytes appended to the local copy by this pass.
    pub copied: u64,
    /// Total size of the local copy afterwards — which is also the next pass's read offset.
    pub size: u64,
    /// Set when the vendor transcript is *shorter* than the copy, or has diverged at the boundary.
    /// The copy is never truncated to match: it is the durable one, and a source that shrank was
    /// swept and recreated, not rewritten.
    pub source_shrank: bool,
}

/// Durability layers 2 and 3 (§2.2): a local mirror of *owned* vendor transcripts, and the ability
/// to put one back where the vendor keeps it.
///
/// Layer 3 is the one worth noticing — it means plain `claude --resume` works on conversations
/// older than the vendor's own retention window, so durability is a capability rather than
/// insurance, and it strengthens the anti-lock-in property instead of compromising it.
///
/// Two deliberate choices:
///
/// - **Byte copy, not an SDK hook.** §2.2 suggests the SDK hook for `sdk` mode, but §1.2's
///   portability rule says prefer the surface that ports. A byte copy of the vendor's own file is
///   one writer for every mode — `sdk`, `pty` and `mirror` alike — which is what "exactly one
///   writer per binding" is easiest to *prove*.
/// - **No offset state.** The copy's own size is the offset. There is nothing to persist, nothing
///   to get out of sync with the file, and an interrupted pass resumes exactly where it stopped.
pub struct TranscriptVault {
    root: PathBuf,
    now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl TranscriptVault {
    #[must_use]
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            now_ms: Arc::new(|| {
                i64::try_from(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis(),
                )
                .unwrap_or(i64::MAX)
            }),
        }
    }

    /// The default location, `~/.cadre/transcripts`.
    #[must_use]
    pub fn at_home() -> Self {
        Self::new(crate::home::home_dir().join(".cadre").join("transcripts"))
    }

    /// Injected so tests need no filesystem clock.
    #[must_use]
    pub fn with_clock(mut self, now_ms: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        self.now_ms = now_ms;
        self
    }

    /// Where this vendor transcript is mirrored. Mirrors the vendors' own naming so it stays
    /// greppable.
    #[must_use]
    pub fn copy_path(&self, vendor: Vendor, native_session_id: &str) -> PathBuf {
        // The protocol's table rather than a fourth hand-written `match`: the directory name here
        // *is* the vendor's wire spelling, and two independent spellings of one name is how a
        // mirrored transcript ends up in a directory nothing reads.
        let vendor = cadre_protocol::binding::vendor_wire_name(vendor);
        self.root
            .join(vendor)
            .join(format!("{native_session_id}.jsonl"))
    }

    /// Whether the vault already holds a non-empty mirrored copy of this vendor transcript
    /// (#998 §3 / #373).
    #[must_use]
    pub fn has_copy(&self, vendor: Vendor, native_session_id: &str) -> bool {
        std::fs::metadata(self.copy_path(vendor, native_session_id))
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    }

    /// Append everything the vendor has written since the last pass.
    ///
    /// Scope is `owned` artifacts only — a mirrored human-started session is not CADRE's to
    /// duplicate until it has been taken over (§2.2/§3.3) — which the caller enforces by not
    /// calling this for one.
    ///
    /// # Errors
    /// When the source cannot be read or the copy cannot be written. A *missing* source is not an
    /// error: it reads as size 0 and copies nothing, which is what a not-yet-created transcript
    /// should do.
    pub async fn capture(
        &self,
        vendor: Vendor,
        native_session_id: &str,
        source_path: &Path,
    ) -> std::io::Result<CaptureResult> {
        let target = self.copy_path(vendor, native_session_id);
        let mut size = size_of(&target).await;
        let source_size = size_of(source_path).await;
        if source_size < size {
            return Ok(CaptureResult {
                copied: 0,
                size,
                source_shrank: true,
            });
        }
        if source_size == size {
            return Ok(CaptureResult {
                copied: 0,
                size,
                source_shrank: false,
            });
        }

        let mut handle = tokio::fs::File::open(source_path).await?;
        // A source that grew past the copy is not automatically a continuation of it: a swept and
        // recreated transcript reuses the name, and appending its tail would splice two unrelated
        // histories into one file. Verify the bytes just before the offset still match.
        if size > 0 && !tails_match(&mut handle, &target, size).await? {
            return Ok(CaptureResult {
                copied: 0,
                size,
                source_shrank: true,
            });
        }
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let mut out = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target)
            .await?;

        let mut copied = 0u64;
        // Chunked rather than one allocation of the whole delta: a first capture of a real
        // transcript is megabytes, and a read may legally return short. Looping to the end also
        // means the final pass at teardown does not leave a tail behind.
        while size < source_size {
            let length = usize::try_from(CAPTURE_CHUNK_BYTES.min(source_size - size))
                .expect("chunk fits in usize");
            let mut buffer = vec![0u8; length];
            let read = read_at(&mut handle, &mut buffer, size).await?;
            if read == 0 {
                break;
            }
            use tokio::io::AsyncWriteExt as _;
            out.write_all(&buffer[..read]).await?;
            size += read as u64;
            copied += read as u64;
        }
        // Flushed before the size is reported: the next pass uses the copy's size as its offset,
        // and an unflushed tail would be re-copied — or, worse, reported as captured to a caller
        // about to shut the daemon down.
        {
            use tokio::io::AsyncWriteExt as _;
            out.flush().await?;
        }
        Ok(CaptureResult {
            copied,
            size,
            source_shrank: false,
        })
    }

    /// Durability layer 3 — **restore**: if the vendor transcript is gone, materialize it back from
    /// the copy so native resume can proceed unchanged.
    ///
    /// Returns true only when it actually wrote. An existing vendor file is never overwritten: the
    /// vendor directory stays authoritative (§2.2), and clobbering a live transcript with an older
    /// mirror would destroy exactly the turns the copy has not caught up with yet.
    ///
    /// # Errors
    /// When the copy cannot be read or the destination cannot be created for a reason other than
    /// already existing.
    pub async fn restore(
        &self,
        vendor: Vendor,
        native_session_id: &str,
        dest_path: &Path,
    ) -> std::io::Result<bool> {
        let source = self.copy_path(vendor, native_session_id);
        if size_of(&source).await == 0 {
            return Ok(false);
        }
        if let Some(parent) = dest_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        // `create_new` rather than a stat-then-copy: the vendor may create the file between the
        // two, and clobbering a live transcript with a copy that is behind it destroys exactly the
        // turns this mechanism exists to protect. The kernel decides, not a check that can go
        // stale. (`COPYFILE_EXCL` in the TypeScript; `tokio::fs::copy` has no exclusive mode, so
        // the exclusivity is taken on the destination handle and the bytes are streamed into it.)
        let mut dest = match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dest_path)
            .await
        {
            Ok(file) => file,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
            Err(err) => return Err(err),
        };
        let mut copy = tokio::fs::File::open(&source).await?;
        tokio::io::copy(&mut copy, &mut dest).await?;
        Ok(true)
    }

    /// Last-modified time of the local copy, in ms, or 0 when there is none.
    pub async fn copied_at(&self, vendor: Vendor, native_session_id: &str) -> i64 {
        let Ok(meta) = tokio::fs::metadata(self.copy_path(vendor, native_session_id)).await else {
            return 0;
        };
        meta.modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|delta| i64::try_from(delta.as_millis()).ok())
            .unwrap_or(0)
    }

    /// The vault's own clock, exposed so callers share one notion of "now" with it.
    #[must_use]
    pub fn clock(&self) -> i64 {
        (self.now_ms)()
    }
}

/// Do the last bytes before `offset` agree between the vendor file and the copy?
async fn tails_match(
    source: &mut tokio::fs::File,
    target: &Path,
    offset: u64,
) -> std::io::Result<bool> {
    let length = usize::try_from(TAIL_CHECK_BYTES.min(offset)).expect("tail fits in usize");
    let from = offset - length as u64;
    let mut a = vec![0u8; length];
    let read_source = read_at(source, &mut a, from).await?;
    let mut copy = tokio::fs::File::open(target).await?;
    let mut b = vec![0u8; length];
    let read_copy = read_at(&mut copy, &mut b, from).await?;
    if read_source != length || read_copy != length {
        return Ok(false);
    }
    Ok(a == b)
}

/// `FileHandle.read(buffer, 0, length, position)`.
///
/// There is no positional read on `tokio::fs::File`, so this is seek-then-read — safe because
/// every caller owns its handle exclusively. `read` may legally return short, so it loops: a
/// single `read` call here would silently compare or copy a partial buffer.
async fn read_at(file: &mut tokio::fs::File, buffer: &mut [u8], at: u64) -> std::io::Result<usize> {
    use tokio::io::AsyncReadExt as _;
    file.seek(std::io::SeekFrom::Start(at)).await?;
    let mut filled = 0;
    while filled < buffer.len() {
        let read = file.read(&mut buffer[filled..]).await?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    Ok(filled)
}

/// Size of a file, or 0 when there is none. A missing transcript and an empty one are the same
/// thing to every caller here.
async fn size_of(path: &Path) -> u64 {
    tokio::fs::metadata(path).await.map_or(0, |meta| meta.len())
}

/// One capture pass on a timer — **exactly one per binding** (§2.2).
///
/// The manager owns the instance and stops it before a rebind starts the next one, which is how
/// "never both paths at once" is enforced structurally rather than by convention.
pub struct CaptureLoop {
    pass: Arc<dyn Fn() -> futures::future::BoxFuture<'static, ()> + Send + Sync>,
    interval: Duration,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    stopped: Mutex<bool>,
    /// Wakes the timer early. See [`Self::poke`].
    wake: Arc<tokio::sync::Notify>,
}

impl CaptureLoop {
    #[must_use]
    pub fn new(
        pass: Arc<dyn Fn() -> futures::future::BoxFuture<'static, ()> + Send + Sync>,
        interval: Duration,
    ) -> Self {
        Self {
            pass,
            interval,
            task: Mutex::new(None),
            stopped: Mutex::new(false),
            wake: Arc::new(tokio::sync::Notify::new()),
        }
    }

    /// Run the next pass now rather than at the end of the interval.
    ///
    /// **The pass still runs on the loop's own task**, which is the point of waking it rather than
    /// calling the pass from outside: one task is the one writer, so an early pass can never
    /// overlap a timed one and append the same bytes twice. A poke before [`Self::start`] is kept
    /// and wakes the first wait; pokes that arrive while a pass runs collapse into one more pass.
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    pub fn start(&self) {
        let mut task = self.task.lock().expect("capture loop");
        if *self.stopped.lock().expect("capture loop") || task.is_some() {
            return;
        }
        let pass = Arc::clone(&self.pass);
        let interval = self.interval;
        let wake = Arc::clone(&self.wake);
        *task = Some(tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = tokio::time::sleep(interval) => {}
                    () = wake.notified() => {}
                }
                // The pass swallows its own failures: durability must never take the live session
                // down with it, and the next tick retries.
                pass().await;
            }
        }));
    }

    /// Stops the timer and runs one final pass, so the last turn is not lost to a race with
    /// teardown.
    pub async fn stop(&self) {
        *self.stopped.lock().expect("capture loop") = true;
        let task = self.task.lock().expect("capture loop").take();
        if let Some(task) = task {
            task.abort();
            // Awaited so the aborted pass cannot still be writing while the final one starts —
            // two writers appending to the same copy is the corruption "exactly one writer per
            // binding" exists to prevent.
            let _ = task.await;
        }
        (self.pass)().await;
    }
}
