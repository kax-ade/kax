//! `mirror/tail.ts` — tailing a growing newline-delimited file.
//!
//! The first poll starts `backfill_bytes` back from EOF (or at `start_offset`), **not** at byte 0;
//! later polls read only what was appended, in `max_chunk_bytes` chunks. Splitting happens on the
//! raw bytes and every emitted line is decoded independently. Partial trailing bytes are buffered
//! until their newline arrives.
//!
//! # Why polling and not a filesystem watcher
//!
//! It watches one known file whose writer appends. `notify`/`chokidar`-style watchers answer "did
//! something change" — which for an append is the same signal a 250 ms timer gives, at the cost of
//! a platform-specific event source, a debounce, and a fallback for network shares where the
//! events do not arrive at all. The TypeScript says "no chokidar because it watches one known
//! file"; the same holds with the crate names changed.
//!
//! # The two bounds that make an unwatched mirror affordable
//!
//! A daemon evicts an idle mirror's tailer and resumes it later from [`FileTailer::offset`]. In
//! between, the file can grow by hundreds of megabytes. `max_chunk_bytes` caps a single read so
//! the catch-up is incremental, and `backfill_lines` caps how much of a *first* window reaches the
//! wire — the most recent lines win, because a byte window alone gives unpredictable depth (an
//! observed transcript line reaches 1.3 MB).

use std::path::{Path, PathBuf};

use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};

use crate::queue::{self, EventSink, Events};

/// Interval for the background poll loop. 250 ms.
pub const DEFAULT_POLL_MS: u64 = 250;
/// How far back from EOF the first poll starts — roughly 200-1000 transcript lines of scrollback.
pub const DEFAULT_BACKFILL_BYTES: u64 = 1024 * 1024;
/// Ceiling on lines emitted from the backfill window; the most recent ones win.
pub const DEFAULT_BACKFILL_LINES: usize = 500;
/// Cap on any single read, so a mirror that grew by hundreds of MB while unwatched is still read
/// incrementally.
pub const DEFAULT_MAX_CHUNK_BYTES: u64 = 1024 * 1024;
/// A single line this long is not a transcript record; drop it rather than let the partial buffer
/// grow (and be re-copied) without bound. Observed maximum real line: 1.3 MB.
const MAX_PARTIAL_BYTES: usize = 8 * 1024 * 1024;

const LF: u8 = b'\n';
const CR: u8 = b'\r';

#[derive(Clone, Copy, Debug, Default)]
pub struct FileTailerOptions {
    pub poll_ms: Option<u64>,
    /// Resume point in bytes (from a previous tailer's offset). `None` derives the start from
    /// `backfill_bytes` on the first poll.
    pub start_offset: Option<u64>,
    pub backfill_bytes: Option<u64>,
    pub backfill_lines: Option<usize>,
    pub max_chunk_bytes: Option<u64>,
}

impl FileTailerOptions {
    /// Build tailer options from an adapter's `opts.args` — the daemon hands mirror tailers their
    /// poll interval, resume offset and backfill window this way.
    ///
    /// Read from the **raw** args rather than through a typed args struct: a `pollMs` filtered
    /// through a model of "the keys this adapter passes to the CLI" is silently dropped, and every
    /// binding then tails at the default from byte 0. That was a real defect on the `pty` path.
    #[must_use]
    pub fn from_args(args: &serde_json::Map<String, serde_json::Value>) -> Self {
        let num = |key: &str| -> Option<f64> {
            args.get(key)
                .and_then(serde_json::Value::as_f64)
                .filter(|n| n.is_finite())
        };
        Self {
            poll_ms: num("pollMs").map(|n| n.max(0.0) as u64),
            start_offset: num("startOffset").map(|n| n.max(0.0) as u64),
            backfill_bytes: num("backfillBytes").map(|n| n.max(0.0) as u64),
            backfill_lines: num("backfillLines").map(|n| n.max(0.0) as usize),
            max_chunk_bytes: num("maxChunkBytes").map(|n| n.max(1.0) as u64),
        }
    }
}

/// A tailer's mutable reading position. Split out so [`FileTailer::poll`] can be a plain `&mut
/// self` method and the background task can own the whole struct.
#[derive(Debug)]
pub struct FileTailer {
    path: PathBuf,
    opts: FileTailerOptions,
    lines: EventSink<String>,
    /// Bytes read from the file, including any still sitting in `partial`.
    position: u64,
    primed: bool,
    partial: Vec<u8>,
    /// Bytes before the first newline of the backfill window belong to a line whose head we never
    /// saw; drop them rather than emit a truncated JSON fragment.
    drop_fragment: bool,
    /// Ring of the backfill window's lines while the first poll runs; the tail of a window that
    /// exceeds `backfill_lines` is what a reader wants, not its head.
    backfill: Option<Vec<String>>,
    stopped: bool,
}

impl FileTailer {
    /// A tailer and the stream of lines it will produce.
    #[must_use]
    pub fn new(path: impl AsRef<Path>, opts: FileTailerOptions) -> (Self, Events<String>) {
        let (lines, stream) = queue::channel();
        let start = opts.start_offset.unwrap_or(0);
        let tailer = Self {
            path: path.as_ref().to_path_buf(),
            opts,
            lines,
            // Resuming: back up one byte and drop to the first newline, exactly as `prime` does.
            // If `start_offset` is a line boundary only the preceding newline is dropped; if it
            // landed inside a line whose head the previous tailer discarded, the rest of that line
            // is discarded too instead of being emitted as a JSON fragment.
            position: start.saturating_sub(1),
            primed: opts.start_offset.is_some(),
            partial: Vec::new(),
            drop_fragment: opts.start_offset.is_some() && start > 1,
            backfill: None,
            stopped: false,
        };
        (tailer, stream)
    }

    /// Resumable byte position: **consumed** bytes only, so a tailer constructed with this offset
    /// re-reads any buffered partial line rather than losing it.
    #[must_use]
    pub fn offset(&self) -> u64 {
        self.position - self.partial.len() as u64
    }

    /// One pass over whatever was appended.
    ///
    /// Not re-entrant by construction (`&mut self`), which is the property the TypeScript spends a
    /// `polling` flag on: position advances across awaits, so two overlapping runs would read the
    /// same chunk twice and skip the one after it.
    pub async fn poll(&mut self) {
        if self.stopped {
            return;
        }
        self.read_appended().await;
        self.flush_backfill();
    }

    async fn read_appended(&mut self) {
        // The file may not exist yet — a Claude transcript does not exist at all before the first
        // turn (measured: 24 s of idle TUI, no file). Try again next poll.
        let Ok(mut file) = tokio::fs::File::open(&self.path).await else {
            return;
        };
        let Ok(meta) = file.metadata().await else {
            return;
        };
        let size = meta.len();
        if !self.primed {
            self.prime(size);
        }
        if size < self.position {
            // Truncation or rotation. Everything buffered belongs to a file that no longer exists.
            self.position = 0;
            self.partial.clear();
            self.drop_fragment = false;
        }
        let chunk_bytes = self
            .opts
            .max_chunk_bytes
            .unwrap_or(DEFAULT_MAX_CHUNK_BYTES)
            .max(1);
        while size > self.position {
            let length = (size - self.position).min(chunk_bytes);
            if file
                .seek(std::io::SeekFrom::Start(self.position))
                .await
                .is_err()
            {
                return;
            }
            let mut buf = vec![0u8; length as usize];
            let read = match file.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            self.position += read as u64;
            buf.truncate(read);
            self.consume(&buf);
        }
    }

    /// Choose the first poll's starting byte. Backing up one extra byte lets the `drop_fragment`
    /// pass consume only the previous line's newline when the window happens to open exactly on a
    /// line boundary.
    fn prime(&mut self, size: u64) {
        self.primed = true;
        self.backfill = Some(Vec::new());
        let from = size.saturating_sub(self.opts.backfill_bytes.unwrap_or(DEFAULT_BACKFILL_BYTES));
        if from > 0 {
            self.position = from - 1;
            self.drop_fragment = true;
        }
    }

    fn consume(&mut self, chunk: &[u8]) {
        let buf: Vec<u8> = if self.partial.is_empty() {
            chunk.to_vec()
        } else {
            let mut joined = std::mem::take(&mut self.partial);
            joined.extend_from_slice(chunk);
            joined
        };
        let mut start = 0usize;
        while let Some(rel) = buf[start..].iter().position(|b| *b == LF) {
            let nl = start + rel;
            if self.drop_fragment {
                self.drop_fragment = false;
            } else {
                let end = if nl > start && buf[nl - 1] == CR {
                    nl - 1
                } else {
                    nl
                };
                if end > start {
                    // Decoded per line into a fresh `String`: unlike splitting a whole-file string,
                    // an emitted line never references the read buffer. Invalid UTF-8 becomes
                    // U+FFFD rather than dropping the line — a transcript record with one bad byte
                    // is still a record, and the normalizer downstream decides what it is worth.
                    self.emit(String::from_utf8_lossy(&buf[start..end]).into_owned());
                }
            }
            start = nl + 1;
        }
        if self.drop_fragment || start >= buf.len() {
            self.partial.clear();
            return;
        }
        if buf.len() - start > MAX_PARTIAL_BYTES {
            // Not a transcript record. Drop it (and the rest of its line) rather than re-copy a
            // growing buffer on every chunk.
            self.partial.clear();
            self.drop_fragment = true;
            return;
        }
        self.partial = buf[start..].to_vec();
    }

    fn emit(&mut self, line: String) {
        match &mut self.backfill {
            None => self.lines.push(line),
            Some(window) => {
                window.push(line);
                if window.len() > self.opts.backfill_lines.unwrap_or(DEFAULT_BACKFILL_LINES) {
                    window.remove(0);
                }
            }
        }
    }

    fn flush_backfill(&mut self) {
        let Some(window) = self.backfill.take() else {
            return;
        };
        for line in window {
            self.lines.push(line);
        }
    }

    /// True once the consumer of the line stream has gone. A poll loop reads it so a mirror nobody
    /// is watching stops opening the file, rather than discovering it one line at a time.
    #[must_use]
    pub fn is_orphaned(&self) -> bool {
        self.lines.is_closed()
    }

    /// Stop producing. Dropping the tailer does the same; this is for a caller that holds it.
    pub fn stop(&mut self) {
        self.stopped = true;
    }
}

/// A running tailer: the background poll loop, and the handle that stops it.
///
/// The TypeScript's `start()`/`stop()` pair, expressed as ownership — the loop owns the
/// [`FileTailer`], so nothing else can poll it concurrently, and the offset a caller needs after
/// eviction is published through a shared cell rather than by reaching into the loop's state.
#[derive(Debug)]
pub struct TailerHandle {
    stop: tokio::sync::watch::Sender<bool>,
    offset: std::sync::Arc<std::sync::atomic::AtomicU64>,
    join: tokio::task::JoinHandle<()>,
}

impl TailerHandle {
    /// Consumed byte offset, for a daemon evicting an idle mirror.
    #[must_use]
    pub fn offset(&self) -> u64 {
        self.offset.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Stop the loop. Idempotent, and safe after the loop has already ended.
    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }

    /// Stop and wait. Used by teardown paths that must not race a final poll.
    pub async fn shutdown(self) {
        self.stop();
        let _ = self.join.await;
    }
}

/// Poll `tailer` on a timer until stopped or orphaned.
///
/// The first poll runs **immediately** rather than after one interval: a mirror attaching to an
/// existing transcript would otherwise show nothing for a quarter of a second, and an attach is
/// exactly when a reader is looking.
#[must_use]
pub fn start(mut tailer: FileTailer) -> TailerHandle {
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let offset = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(tailer.offset()));
    let published = std::sync::Arc::clone(&offset);
    let interval = std::time::Duration::from_millis(tailer.opts.poll_ms.unwrap_or(DEFAULT_POLL_MS));
    let join = tokio::spawn(async move {
        loop {
            tailer.poll().await;
            published.store(tailer.offset(), std::sync::atomic::Ordering::Relaxed);
            if tailer.is_orphaned() {
                return;
            }
            tokio::select! {
                () = tokio::time::sleep(interval) => {}
                _ = stop_rx.changed() => return,
            }
            if *stop_rx.borrow() {
                return;
            }
        }
    });
    TailerHandle {
        stop: stop_tx,
        offset,
        join,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn write(path: &Path, text: &str) {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    #[tokio::test]
    async fn a_partial_line_is_held_until_its_newline_arrives() {
        // The property that keeps a torn write from reaching the normalizer as a JSON fragment.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        write(&path, "{\"a\":1}\n{\"b\":");
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                ..Default::default()
            },
        );
        tailer.poll().await;
        assert_eq!(lines.try_recv(), Some("{\"a\":1}".to_string()));
        assert_eq!(lines.try_recv(), None, "the half line must not be emitted");

        write(&path, "2}\n");
        tailer.poll().await;
        assert_eq!(lines.try_recv(), Some("{\"b\":2}".to_string()));
    }

    #[tokio::test]
    async fn the_offset_excludes_a_buffered_partial_so_a_resume_does_not_lose_it() {
        // `offset` is consumed bytes, not read bytes. A resume from a read-bytes offset would skip
        // the half line the previous tailer was holding.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        write(&path, "one\ntwo-half");
        let (mut tailer, _lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                ..Default::default()
            },
        );
        tailer.poll().await;
        assert_eq!(tailer.offset(), 4, "only `one\\n` has been consumed");

        write(&path, "\n");
        let (mut resumed, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(tailer.offset()),
                ..Default::default()
            },
        );
        resumed.poll().await;
        assert_eq!(lines.try_recv(), Some("two-half".to_string()));
    }

    #[tokio::test]
    async fn the_first_poll_opens_a_window_and_drops_the_line_it_lands_inside() {
        // A window opening mid-line would emit a truncated JSON fragment, which the client renders.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        //  bytes: 0..9 = 'a'*10, 10 = '\n', 11..14 = "bbbb", 15 = '\n', 16..19 = "cccc", 20 = '\n'
        write(&path, "aaaaaaaaaa\nbbbb\ncccc\n");
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                backfill_bytes: Some(8),
                ..Default::default()
            },
        );
        tailer.poll().await;
        // 8 bytes back from EOF (21) is byte 13, inside `bbbb`. Its head was never seen, so the
        // whole line goes rather than reaching the normalizer as `bb`.
        assert_eq!(lines.try_recv(), Some("cccc".to_string()));
        assert_eq!(lines.try_recv(), None);
    }

    #[tokio::test]
    async fn the_backfill_keeps_the_most_recent_lines_not_the_first_ones() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        for i in 0..10 {
            write(&path, &format!("line{i}\n"));
        }
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                backfill_lines: Some(3),
                ..Default::default()
            },
        );
        tailer.poll().await;
        let seen: Vec<String> = std::iter::from_fn(|| lines.try_recv()).collect();
        assert_eq!(seen, vec!["line7", "line8", "line9"]);
    }

    #[tokio::test]
    async fn a_truncated_file_restarts_rather_than_reading_past_the_end() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        write(&path, "one\ntwo\n");
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                ..Default::default()
            },
        );
        tailer.poll().await;
        let _ = std::iter::from_fn(|| lines.try_recv()).count();

        std::fs::write(&path, "fresh\n").unwrap();
        tailer.poll().await;
        assert_eq!(lines.try_recv(), Some("fresh".to_string()));
    }

    #[tokio::test]
    async fn crlf_line_endings_do_not_leave_a_carriage_return_on_the_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        write(&path, "one\r\ntwo\r\n");
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                ..Default::default()
            },
        );
        tailer.poll().await;
        assert_eq!(lines.try_recv(), Some("one".to_string()));
        assert_eq!(lines.try_recv(), Some("two".to_string()));
    }

    #[tokio::test]
    async fn a_missing_file_is_not_an_error_and_is_picked_up_later() {
        // A Claude transcript does not exist at all before the first turn.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("later.jsonl");
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                ..Default::default()
            },
        );
        tailer.poll().await;
        assert_eq!(lines.try_recv(), None);
        write(&path, "here\n");
        tailer.poll().await;
        assert_eq!(lines.try_recv(), Some("here".to_string()));
    }

    #[tokio::test]
    async fn a_large_append_is_read_in_chunks_without_losing_a_line_at_a_boundary() {
        // `max_chunk_bytes` is what makes a catch-up incremental; a line straddling two chunks is
        // the case that would silently corrupt.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.jsonl");
        let body: String = (0..50).map(|i| format!("record-{i}\n")).collect();
        write(&path, &body);
        let (mut tailer, mut lines) = FileTailer::new(
            &path,
            FileTailerOptions {
                start_offset: Some(0),
                max_chunk_bytes: Some(7),
                ..Default::default()
            },
        );
        tailer.poll().await;
        let seen: Vec<String> = std::iter::from_fn(|| lines.try_recv()).collect();
        assert_eq!(seen.len(), 50);
        assert_eq!(seen[49], "record-49");
    }

    #[test]
    fn args_are_read_from_the_raw_map_including_the_keys_a_typed_view_would_drop() {
        // The defect this exists to prevent: filtering `args` through a model of "the keys this
        // adapter passes to the CLI" silently dropped every one of these.
        let args: serde_json::Map<String, serde_json::Value> = serde_json::from_value(
            serde_json::json!({ "pollMs": 10, "startOffset": 42, "backfillLines": 3, "other": "x" }),
        )
        .unwrap();
        let opts = FileTailerOptions::from_args(&args);
        assert_eq!(opts.poll_ms, Some(10));
        assert_eq!(opts.start_offset, Some(42));
        assert_eq!(opts.backfill_lines, Some(3));
        assert_eq!(opts.backfill_bytes, None);
    }
}
