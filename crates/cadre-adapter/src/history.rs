//! `session.history` — one bounded byte window of a transcript, resolved forward.
//!
//! ## The algorithm is not new, and that is the design
//!
//! [`FileTailer::prime`](crate::mirror::tail::FileTailer) already seeks to `size - backfill_bytes`,
//! drops the line it landed inside, and feeds what remains to [`ClaudeThread::flush`]. Everything
//! this module adds is the ability for a *caller* to move that window's size and position, plus the
//! bookkeeping a client needs to page with it: an ordering key and a cursor.
//!
//! Nothing here walks Claude's `parentUuid` graph backwards. That was measured and rejected — a
//! tip-walk reaches 62.11% of records across a 40-transcript corpus because `/compact` starts a
//! fresh root with no link across the boundary, and an ancestor path is not the live thread anyway
//! (an assistant turn with N tool calls is N chained records). See
//! `docs/superpowers/specs/2026-08-28-long-session-windowed-loading-design.md`.
//!
//! ## Why it is synchronous
//!
//! The same reason [`crate::search`] is: one seek, one read, then CPU-bound JSON parsing and
//! normalizing. The caller wraps it in `tokio::task::spawn_blocking`, which also makes every test
//! below a plain `#[test]` over a `tempfile` fixture with no runtime.

use std::io::{BufRead as _, Read as _, Seek as _, SeekFrom};
use std::path::Path;

use cadre_protocol::generated::{SessionHistoryEvent, SessionHistoryEventEvent, Vendor};
use serde_json::Value;

use crate::claude_tail::{
    normalize_claude_transcript_line, normalize_claude_transcript_record, ClaudeThread, ThreadItem,
};
use crate::codex_tail::{normalize_codex_rollout, normalize_codex_rollout_record};
use crate::gemini_tail::{normalize_antigravity_record, normalize_antigravity_transcript};
use crate::mirror::transcript::TranscriptNormalizeOptions;
use crate::timestamps::iso_of;
use crate::types::NormalizedEvent;

/// Mirrors `HISTORY_MAX_BYTES_*` / `HISTORY_MAX_LINES_*` in `packages/protocol/src/history.ts`.
///
/// Restated rather than generated, for the reason [`crate::search::SEARCH_LIMIT_MAX`] gives: they
/// are TypeScript `const`s and not schema members, so the emitted artifact carries them as a
/// `maximum` on the field and the generator turns that into a plain `i64`.
pub const HISTORY_MAX_BYTES_MAX: u64 = 8 * 1024 * 1024;
/// See [`HISTORY_MAX_BYTES_MAX`].
pub const HISTORY_MAX_BYTES_DEFAULT: u64 = 1024 * 1024;
/// See [`HISTORY_MAX_BYTES_MAX`].
pub const HISTORY_MAX_LINES_MAX: usize = 5000;
/// See [`HISTORY_MAX_BYTES_MAX`].
pub const HISTORY_MAX_LINES_DEFAULT: usize = 500;

/* ------------------------------------------------------------------ *
 * The cursor
 * ------------------------------------------------------------------ */

/// Where a window began, so the next call can read the stretch below it.
///
/// `"<byteOffset>:<sessionId>"`, and opaque to the client by contract — the discipline
/// [`crate::search`]'s cursor follows, for the same two reasons.
///
/// The **offset is absolute**, not a distance from EOF, and that is what makes it survive a
/// transcript that grew between two pages: a vendor appends, so byte 4,096 is the same record
/// whatever the file's length is now. A distance-from-EOF cursor would slide backwards under an
/// active session and hand the reader a page they had already seen.
///
/// The **session id** is carried for the same reason it is carried in a search cursor: to catch a
/// cursor being replayed against a different conversation. Here the mismatch is a refusal rather
/// than a fallback, because there is no honest reinterpretation — an offset into someone else's
/// file names an arbitrary record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoryCursor {
    pub offset: u64,
    pub session: String,
}

impl HistoryCursor {
    #[must_use]
    pub fn encode(&self) -> String {
        format!("{}:{}", self.offset, self.session)
    }

    /// Parse a cursor, or `None` for anything this build cannot read.
    ///
    /// `None` is *not* "start from the newest window" — the caller reports it as an error. A cursor
    /// is only ever a string the daemon itself issued, so an unreadable one is a client that
    /// invented or mangled it, and silently answering with the newest page would look to that
    /// client like the history repeating itself forever.
    ///
    /// `splitn(2, ..)` so a session id containing a colon arrives whole.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        let mut parts = raw.splitn(2, ':');
        let offset = parts.next()?.parse::<u64>().ok()?;
        Some(Self {
            offset,
            session: parts.next().unwrap_or_default().to_owned(),
        })
    }
}

/* ------------------------------------------------------------------ *
 * Inputs and outputs
 * ------------------------------------------------------------------ */

/// One window's bounds. Bytes first, lines second — see the protocol's `HISTORY_MAX_BYTES_MAX`.
#[derive(Clone, Copy, Debug)]
pub struct HistoryRequest {
    /// Read the stretch **below** this absolute byte offset. `None` reads back from EOF.
    pub before: Option<u64>,
    pub max_bytes: u64,
    pub max_lines: usize,
}

impl Default for HistoryRequest {
    fn default() -> Self {
        Self {
            before: None,
            max_bytes: HISTORY_MAX_BYTES_DEFAULT,
            max_lines: HISTORY_MAX_LINES_DEFAULT,
        }
    }
}

/// What one window resolved to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryWindow {
    /// Oldest first, as the file has them.
    pub events: Vec<SessionHistoryEvent>,
    /// The absolute offset this window's first kept line begins at — the next page's `before`.
    pub start: u64,
    /// There is transcript below `start` that another call would reach — **and therefore this
    /// window opens mid-conversation**, which is what the client's seam marker reads.
    ///
    /// One field and not two. A `seam: bool` shipped beside this in #479 computed from the same
    /// expression, so it carried no information and advertised a `!has_more && seam` state that
    /// cannot occur. See `packages/protocol/src/history.ts` for the two candidate divergences that
    /// were checked and rejected.
    pub has_more: bool,
}

/// Why a window could not be read at all. Everything softer than this is absorbed: an unparseable
/// line is skipped, a missing timestamp falls back, and an empty window is a legitimate answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HistoryError {
    /// The transcript is not there, or cannot be opened.
    Unreadable,
    /// A Codex rollout whose line 0 is not a `session_meta` record. See [`read_window`].
    NotARollout,
    /// The vendor has no transcript normalizer in this crate.
    UnsupportedVendor(Vendor),
}

impl std::fmt::Display for HistoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unreadable => f.write_str("the transcript could not be read"),
            Self::NotARollout => {
                f.write_str("this file does not open with a Codex session_meta record")
            }
            Self::UnsupportedVendor(vendor) => {
                write!(f, "history is not available for {vendor:?} transcripts")
            }
        }
    }
}

/* ------------------------------------------------------------------ *
 * The read
 * ------------------------------------------------------------------ */

/// One bounded window of `path`, resolved forward through the vendor's own normalizer.
///
/// # The partial first line
///
/// A window that begins mid-file begins mid-record, and half a JSON record either fails to parse or
/// parses to something shorter that is not what the file says. So the first line is dropped —
/// **and only when the window really started mid-file**, which is the rule
/// `crate::mirror::title::tail_lines` states: a read from byte 0 has no partial first line, and
/// dropping one there would lose the only record of a one-line transcript.
///
/// The *last* line is dropped on the same reasoning when the window runs to EOF and the file does
/// not end on a newline: the vendor is mid-write. A window that stops at a cursor never has this
/// problem, because a cursor is always a line boundary.
///
/// # Codex reads line 0 as well
///
/// A rollout's lines are independent — [`normalize_codex_rollout`] does no thread reconstruction,
/// deliberately — so a suffix loses nothing that renders. But `session_meta` is always line 0 and
/// appears nowhere else, and `locate_codex` refuses a file whose first line is not one. This keeps
/// that invariant on the paging path: line 0 is read and checked before the window is, so a window
/// is never resolved out of a file that is not the rollout it was supposed to be. It contributes no
/// events of its own (the normalizer drops `session_meta`), which is why the check is the point.
pub fn read_window(
    path: &Path,
    vendor: Vendor,
    req: &HistoryRequest,
) -> Result<HistoryWindow, HistoryError> {
    let (lines, start, floor, modified_ms) = read_window_lines(path, vendor, req)?;
    let events = match vendor {
        Vendor::Claude => resolve_claude(&lines, modified_ms),
        Vendor::Codex => resolve_codex(&lines, modified_ms),
        Vendor::Gemini => resolve_gemini(&lines, modified_ms),
    };
    Ok(HistoryWindow {
        events,
        has_more: start > floor,
        start,
    })
}

/// Bounded tail read for [`session.rounds`] opening previews (`recent:opening`).
///
/// Uses the same byte/line framing as [`read_window`], but parses each record through
/// [`CompactIndexValue`] + [`compact_index_record`] so multi-megabyte tool outputs, diffs,
/// reasoning blobs, and compaction histories are skipped directly in the JSON scanner instead
/// of allocated and discarded.
pub fn read_opening_window(
    path: &Path,
    vendor: Vendor,
    req: &HistoryRequest,
) -> Result<HistoryWindow, HistoryError> {
    let (lines, start, floor, modified_ms) = read_window_lines(path, vendor, req)?;
    let events = match vendor {
        Vendor::Claude => {
            let compacted: Vec<WindowLine> = lines
                .into_iter()
                .filter_map(|line| {
                    let mut record = serde_json::from_str::<CompactIndexValue>(&line.text)
                        .ok()?
                        .0;
                    compact_index_record(&mut record);
                    Some(WindowLine {
                        offset: line.offset,
                        text: record.to_string(),
                    })
                })
                .collect();
            resolve_claude(&compacted, modified_ms)
        }
        Vendor::Codex | Vendor::Gemini => {
            let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
            let mut seq = SeqCursor::default();
            let mut out = Vec::new();
            for line in &lines {
                let Ok(mut record) =
                    serde_json::from_str::<CompactIndexValue>(&line.text).map(|v| v.0)
                else {
                    continue;
                };
                compact_index_record(&mut record);
                let normalized = match vendor {
                    Vendor::Codex => normalize_codex_rollout_record(&record, &line.text, &opts),
                    Vendor::Gemini => normalize_antigravity_record(&record, &line.text, &opts),
                    Vendor::Claude => Vec::new(),
                };
                for event in &normalized {
                    out.push(wire_event(seq.at(line.offset), event, modified_ms));
                }
            }
            out
        }
    };
    Ok(HistoryWindow {
        events,
        has_more: start > floor,
        start,
    })
}

fn read_window_lines(
    path: &Path,
    vendor: Vendor,
    req: &HistoryRequest,
) -> Result<(Vec<WindowLine>, u64, u64, i64), HistoryError> {
    let (mut file, size, floor, modified_ms) = open_history(path, vendor)?;
    let upper = req.before.unwrap_or(size).min(size);
    let max_bytes = req.max_bytes.clamp(1, HISTORY_MAX_BYTES_MAX);
    let raw_start = upper.saturating_sub(max_bytes).max(floor);
    // **One byte before the window, when there is a byte to spare** — `FileTailer::prime`'s trick,
    // and copying it is what makes the head rule correct rather than merely usually correct.
    //
    // The rule below is "discard everything up to the first newline", which is right when the
    // window opened mid-record and wrong when it opened exactly *on* a record boundary: there the
    // first line is whole, and discarding it loses a record from every page whose budget happens to
    // land on a boundary — permanently, since the cursor then names the record after it. Starting
    // one byte earlier makes the aligned case carry the previous record's newline at index 0, so
    // "up to the first newline" discards a single byte and the whole record survives.
    let read_from = if raw_start > floor {
        raw_start - 1
    } else {
        raw_start
    };
    let mut buf = vec![0u8; usize::try_from(upper.saturating_sub(read_from)).unwrap_or(0)];
    if !buf.is_empty() {
        file.seek(SeekFrom::Start(read_from))
            .map_err(|_| HistoryError::Unreadable)?;
        file.read_exact(&mut buf)
            .map_err(|_| HistoryError::Unreadable)?;
    }

    // Where the first *complete* record starts inside `buf`. Zero at the floor, because a read that
    // began there began on a boundary — `floor` is byte 0 for Claude and the byte after the Codex
    // `session_meta`'s newline — and dropping there would lose the only record of a one-line
    // transcript, which is the rule `crate::mirror::title::tail_lines` states.
    let head = if read_from < raw_start {
        // No newline at all in the window means it fell entirely inside one enormous record; there
        // is nothing complete here, and `buf.len()` yields the empty window that says so.
        buf.iter()
            .position(|byte| *byte == b'\n')
            .map_or(buf.len(), |at| at + 1)
    } else {
        0
    };
    let mut lines = split_lines(&buf[head..], read_from + head as u64);
    // And mid-write at the tail: a record the vendor is still appending is not a record. Only when
    // the window ran to EOF — a window that stops at a cursor stops on a boundary by construction.
    if upper == size && buf.last() != Some(&b'\n') && !lines.is_empty() {
        lines.pop();
    }
    // The newest lines win, exactly as the tailer's backfill ring chooses them: a reader scrolling
    // up wants the stretch nearest what is already on screen, not the far end of the byte budget.
    let max_lines = req.max_lines.clamp(1, HISTORY_MAX_LINES_MAX);
    if lines.len() > max_lines {
        lines.drain(..lines.len() - max_lines);
    }

    // `raw_start` and not `upper` when nothing survived: an empty window has not covered anything,
    // and reporting `upper` as the resume point would page over the same stretch forever.
    let start = lines.first().map_or(raw_start, |line| line.offset);
    Ok((lines, start, floor, modified_ms))
}

fn open_history(
    path: &Path,
    vendor: Vendor,
) -> Result<(std::fs::File, u64, u64, i64), HistoryError> {
    let mut file = std::fs::File::open(path).map_err(|_| HistoryError::Unreadable)?;
    let metadata = file.metadata().map_err(|_| HistoryError::Unreadable)?;
    let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| {
            i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
        });
    let floor = if vendor == Vendor::Codex {
        let (line, end) = first_line(&mut file)?;
        let record = serde_json::from_str::<Value>(line.trim()).ok();
        if record
            .as_ref()
            .and_then(|r| r.get("type"))
            .and_then(Value::as_str)
            != Some("session_meta")
        {
            return Err(HistoryError::NotARollout);
        }
        end
    } else {
        0
    };
    Ok((file, metadata.len(), floor, modified_ms))
}

/// Read forward from an indexed record boundary, returning the first unread record's offset.
/// A record crossing the byte budget is left whole for the next page.
/// Claude branch selection comes from the whole-transcript index, not this page.
pub fn read_round_page_forward(
    path: &Path,
    vendor: Vendor,
    start: u64,
    end: u64,
    max_lines: usize,
) -> Result<(Vec<SessionHistoryEvent>, u64), HistoryError> {
    let (mut file, size, floor, modified_ms) = open_history(path, vendor)?;
    if start < floor || end > size || start > end {
        return Err(HistoryError::Unreadable);
    }
    if start > floor {
        file.seek(SeekFrom::Start(start - 1))
            .map_err(|_| HistoryError::Unreadable)?;
        let mut previous = [0];
        file.read_exact(&mut previous)
            .map_err(|_| HistoryError::Unreadable)?;
        if previous[0] != b'\n' {
            return Err(HistoryError::Unreadable);
        }
    }
    file.seek(SeekFrom::Start(start))
        .map_err(|_| HistoryError::Unreadable)?;
    let mut reader = std::io::BufReader::new(file.take((end - start).min(HISTORY_MAX_BYTES_MAX)));
    let mut buf = Vec::new();
    for _ in 0..max_lines.clamp(1, HISTORY_MAX_LINES_MAX) {
        let boundary = buf.len();
        if reader
            .read_until(b'\n', &mut buf)
            .map_err(|_| HistoryError::Unreadable)?
            == 0
        {
            break;
        }
        if buf.last() != Some(&b'\n') {
            buf.truncate(boundary);
            break;
        }
    }
    let lines = split_lines(&buf, start);
    let events = match vendor {
        Vendor::Claude => {
            let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
            let mut seq = SeqCursor::default();
            let mut events = Vec::new();
            for line in &lines {
                for event in &normalize_claude_transcript_line(&line.text, &opts) {
                    events.push(wire_event(seq.at(line.offset), event, modified_ms));
                }
            }
            events
        }
        Vendor::Codex => resolve_codex(&lines, modified_ms),
        Vendor::Gemini => resolve_gemini(&lines, modified_ms),
    };
    Ok((events, start + buf.len() as u64))
}

/// One line of a transcript and where it sits in the file.
#[derive(Clone, Debug)]
pub(crate) struct WindowLine {
    /// Absolute byte offset of this line's first byte.
    pub(crate) offset: u64,
    pub(crate) text: String,
}

/// `buf` split on newlines, each piece carrying its absolute offset.
///
/// Blank lines are dropped — nothing normalizes them — but the offsets of what remains are the real
/// ones, because they are computed from the byte positions rather than by accumulating kept lengths.
/// Decoded per line, so a bad byte costs one record rather than the window.
fn split_lines(buf: &[u8], base: u64) -> Vec<WindowLine> {
    let mut out = Vec::new();
    let mut start = 0usize;
    loop {
        let end = buf[start..]
            .iter()
            .position(|b| *b == b'\n')
            .map(|rel| start + rel);
        let stop = end.unwrap_or(buf.len());
        let mut body = &buf[start..stop];
        if body.last() == Some(&b'\r') {
            body = &body[..body.len() - 1];
        }
        if !body.is_empty() {
            out.push(WindowLine {
                offset: base + start as u64,
                text: String::from_utf8_lossy(body).into_owned(),
            });
        }
        match end {
            Some(nl) => start = nl + 1,
            None => return out,
        }
    }
}

/* ------------------------------------------------------------------ *
 * Sequencing
 * ------------------------------------------------------------------ */

/// Assigns the byte-offset `seq` of every event a window produces.
///
/// The rule is `seq = max(record_offset, previous + 1)`, and both halves earn their place:
///
/// - **Anchoring on the record's offset** is what makes a `seq` a property of the *file* rather
///   than of the window. The same record carries the same number in every window that contains it,
///   which is what lets a client prepend a page without renumbering — and renumbering churns every
///   message id (`convert.ts` derives them from `seq`), forcing a remount and losing the scroll
///   position that scroll-up exists to preserve.
/// - **`previous + 1`** is what keeps it injective when a record emits more events than it has
///   bytes. In practice that cannot happen — the cheapest Claude content block is ~25 bytes of
///   JSON, and at most three markers precede any record — so the clamp never fires on a real
///   transcript and `seq` is exactly `offset + index`. It is here because the alternative to a
///   monotone counter is two events sharing a number, and two events sharing a number is two
///   messages sharing a React key.
#[derive(Debug, Default)]
struct SeqCursor {
    next: i64,
}

impl SeqCursor {
    /// The `seq` for an event whose record begins at `offset`.
    fn at(&mut self, offset: u64) -> i64 {
        let anchor = i64::try_from(offset).unwrap_or(i64::MAX);
        let seq = anchor.max(self.next);
        self.next = seq.saturating_add(1);
        seq
    }

    /// The `seq` for a synthetic event that belongs to no record — a thread marker.
    fn synthetic(&mut self) -> i64 {
        self.at(0)
    }
}

/* ------------------------------------------------------------------ *
 * Per-vendor resolution
 * ------------------------------------------------------------------ */

/// Claude: the whole window through one fresh [`ClaudeThread`], then normalized record by record.
///
/// Fresh per call and idempotent: there is no incremental thread state to keep correct across
/// pages, which is the property that makes re-resolving a suffix cheap to reason about. The cost is
/// the documented residual — a rewind whose winning sibling lies above the window yields the loser
/// — and that is what [`HistoryWindow::has_more`] exists to declare.
fn resolve_claude(lines: &[WindowLine], modified_ms: i64) -> Vec<SessionHistoryEvent> {
    resolve_claude_tagged(lines, modified_ms)
        .into_iter()
        .map(|(event, _)| event)
        .collect()
}

/// [`resolve_claude`], each event paired with the `uuid` of the record it came from — the chain
/// entry `--resume-session-at` names (#1027). `None` for a marker, and for a record with no uuid.
fn resolve_claude_tagged(
    lines: &[WindowLine],
    modified_ms: i64,
) -> Vec<(SessionHistoryEvent, Option<String>)> {
    let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
    let mut thread = ClaudeThread::new(lines.len().max(4096));
    for line in lines {
        thread.push(line.text.clone());
    }

    // Matching a resolved record back to the byte it came from, by walking the input **forwards**
    // in step with the output.
    //
    // `ClaudeThread` reorders nothing: it emits the surviving records in file order, drops the
    // pruned ones, and inserts markers between them. So a cursor that only ever moves forward finds
    // each record at or after where the last one was found, and the records it skips over are
    // exactly the pruned ones. A map from line text to offset would be shorter and wrong — a pruned
    // record's offset would stay in the map and be handed to the next byte-identical line.
    //
    // **The residual, and its bound.** The scan matches on line *text*, so if a pruned record is
    // byte-identical to a surviving one further down, the scan stops at the pruned copy and anchors
    // the survivor a little early. An independent review found this; the reason it is accepted
    // rather than fixed is what the bound guarantees. Two byte-identical Claude records carry the
    // same `uuid`, which is the key `ClaudeThread` builds its graph on, so the input is already
    // degenerate — and the consequence is a `seq` that is *slightly wrong*, never a `seq` that is
    // duplicated: `SeqCursor` takes `max(anchor, previous + 1)`, so the numbering stays strictly
    // increasing whatever the anchor says. Uniqueness is the property the client's message ids rest
    // on; exactness of the anchor only shifts where a page's ids sit, and both pages of a
    // degenerate file would shift them the same way, since the scan is deterministic.
    let mut cursor = 0usize;
    let mut offset_of = |line: &str| -> u64 {
        while cursor < lines.len() && lines[cursor].text != line {
            cursor += 1;
        }
        match lines.get(cursor) {
            Some(found) => {
                cursor += 1;
                found.offset
            }
            // Unreachable for a record that came out of the lines pushed in: the scan is exhaustive
            // and the order is preserved. Answering 0 rather than panicking keeps a reconstruction
            // that surprises us costing an ordering key instead of the daemon.
            None => 0,
        }
    };

    let mut seq = SeqCursor::default();
    let mut out = Vec::new();
    for item in thread.flush() {
        match item {
            ThreadItem::Marker { phase, detail } => {
                let data = match &detail {
                    None => serde_json::json!({ "phase": phase.as_str() }),
                    Some(detail) => {
                        serde_json::json!({ "phase": phase.as_str(), "detail": detail })
                    }
                };
                // A marker is the reconstruction's own commentary, not a record, so it has no
                // timestamp of its own: it takes the file's mtime, exactly as an undated record
                // does. `SubagentStart`/`End` bracket a lane and `Rewound` explains a prune.
                out.push((
                    wire_event(
                        seq.synthetic(),
                        &NormalizedEvent::new(cadre_protocol::generated::EventKind::Status, data),
                        modified_ms,
                    ),
                    None,
                ));
            }
            ThreadItem::Record { line, record } => {
                let offset = offset_of(&line);
                let events = match &record {
                    // A line the reconstruction could not parse goes through the line-based entry
                    // point, which is the one that tells "<unparseable>" from "<non-object>".
                    None => normalize_claude_transcript_line(&line, &opts),
                    Some(record) => normalize_claude_transcript_record(record, &line, &opts),
                };
                let uuid = record
                    .as_ref()
                    .and_then(|r| r.get("uuid"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                for event in &events {
                    out.push((wire_event(seq.at(offset), event, modified_ms), uuid.clone()));
                }
            }
        }
    }
    out
}

/// Codex: line by line, because a rollout's records are independent by construction.
fn resolve_codex(lines: &[WindowLine], modified_ms: i64) -> Vec<SessionHistoryEvent> {
    resolve_codex_tagged(lines, modified_ms)
        .into_iter()
        .map(|(event, _)| event)
        .collect()
}

/// Antigravity (`Vendor::Gemini`): line by line, append-only steps with stateless tool pairing.
fn resolve_gemini(lines: &[WindowLine], modified_ms: i64) -> Vec<SessionHistoryEvent> {
    let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
    let mut seq = SeqCursor::default();
    let mut out = Vec::new();
    for line in lines {
        for event in &normalize_antigravity_transcript(&line.text, &opts) {
            out.push(wire_event(seq.at(line.offset), event, modified_ms));
        }
    }
    out
}

/// [`resolve_codex`], each event paired with the id of the turn it belongs to — what
/// `thread/fork.lastTurnId` names (#1027). A rollout opens every turn with an `event_msg`
/// `task_started` and a `turn_context`, both carrying `turn_id`; everything after belongs to it.
fn resolve_codex_tagged(
    lines: &[WindowLine],
    modified_ms: i64,
) -> Vec<(SessionHistoryEvent, Option<String>)> {
    let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
    let mut seq = SeqCursor::default();
    let mut out = Vec::new();
    let mut turn: Option<String> = None;
    for line in lines {
        if let Some(opened) = codex_turn_opened(&line.text) {
            turn = Some(opened);
        }
        for event in &normalize_codex_rollout(&line.text, &opts) {
            out.push((
                wire_event(seq.at(line.offset), event, modified_ms),
                turn.clone(),
            ));
        }
    }
    out
}

/// The `turn_id` a rollout line opens, if it is a `task_started` or a `turn_context`.
fn codex_turn_opened(line: &str) -> Option<String> {
    // Cheap pre-check: most lines are neither, and parsing every one twice is not free.
    if !line.contains("turn_id") {
        return None;
    }
    let record: Value = serde_json::from_str(line.trim()).ok()?;
    let payload = record.get("payload")?;
    let opens = match record.get("type").and_then(Value::as_str) {
        Some("turn_context") => true,
        Some("event_msg") => payload.get("type").and_then(Value::as_str) == Some("task_started"),
        _ => false,
    };
    if !opens {
        return None;
    }
    payload
        .get("turn_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/* ------------------------------------------------------------------ *
 * Whole-transcript reads (#1027)
 * ------------------------------------------------------------------ */

/// Ceiling on a whole-transcript read. Far above any conversation a branch could carry, and there
/// so a pathological file costs a refusal instead of the daemon's memory.
pub const FULL_READ_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Scan the whole DAG without retaining tool inputs, outputs or reasoning bodies.
#[derive(Clone, Debug)]
pub struct RoundIndexEvent {
    pub event: SessionHistoryEvent,
    pub record_start: u64,
    pub record_end: u64,
    pub stop_reason: Option<String>,
    pub timestamp_fallback: bool,
}

pub fn read_round_index_events(
    path: &Path,
    vendor: Vendor,
) -> Result<Vec<RoundIndexEvent>, HistoryError> {
    let file = std::fs::File::open(path).map_err(|_| HistoryError::Unreadable)?;
    let metadata = file.metadata().map_err(|_| HistoryError::Unreadable)?;
    if metadata.len() > FULL_READ_MAX_BYTES {
        return Err(HistoryError::Unreadable);
    }
    let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |at| i64::try_from(at.as_millis()).unwrap_or(i64::MAX));
    let mut reader = std::io::BufReader::with_capacity(256 * 1024, file.take(metadata.len()));
    let mut lines = Vec::new();
    let mut records = Vec::new();
    let mut codex_events = Vec::new();
    let mut codex_seq = SeqCursor::default();
    let opts = TranscriptNormalizeOptions::raw(false).with_reporter(|_| {});
    let mut offset = 0u64;
    let mut buffer = String::new();
    loop {
        buffer.clear();
        let bytes = reader
            .read_line(&mut buffer)
            .map_err(|_| HistoryError::Unreadable)?;
        if bytes == 0 || !buffer.ends_with('\n') {
            break;
        }
        let parsed = serde_json::from_str::<CompactIndexValue>(&buffer).map(|v| v.0);
        if vendor == Vendor::Codex && offset == 0 {
            if parsed
                .as_ref()
                .ok()
                .and_then(|r| r.get("type"))
                .and_then(Value::as_str)
                != Some("session_meta")
            {
                return Err(HistoryError::NotARollout);
            }
        } else if let Ok(mut record) = parsed {
            let stop_reason = record
                .get("message")
                .and_then(|m| m.get("stop_reason"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let timestamp_fallback = crate::mirror::transcript::vendor_timestamp(&record).is_none();
            compact_index_record(&mut record);
            if matches!(vendor, Vendor::Codex | Vendor::Gemini) {
                // Rollout / Antigravity records are independent. Use the already-parsed record
                // instead of retaining a second copy and parsing it again after the scan.
                let normalized = match vendor {
                    Vendor::Codex => normalize_codex_rollout_record(&record, &buffer, &opts),
                    Vendor::Gemini => normalize_antigravity_record(&record, &buffer, &opts),
                    Vendor::Claude => Vec::new(),
                };
                for event in normalized {
                    codex_events.push(RoundIndexEvent {
                        event: wire_event(codex_seq.at(offset), &event, modified_ms),
                        record_start: offset,
                        record_end: offset + bytes as u64,
                        stop_reason: stop_reason.clone(),
                        timestamp_fallback,
                    });
                }
                offset += bytes as u64;
                continue;
            }
            records.push((
                offset,
                offset + bytes as u64,
                stop_reason,
                timestamp_fallback,
            ));
            lines.push(WindowLine {
                offset,
                text: record.to_string(),
            });
        }
        offset += bytes as u64;
    }
    let events = match vendor {
        Vendor::Claude => resolve_claude(&lines, modified_ms),
        Vendor::Codex | Vendor::Gemini => return Ok(codex_events),
    };
    Ok(events
        .into_iter()
        .filter_map(|event| {
            let position = records
                .partition_point(|(start, _, _, _)| *start <= event.seq as u64)
                .checked_sub(1)?;
            let (record_start, record_end, stop_reason, timestamp_fallback) = &records[position];
            Some(RoundIndexEvent {
                event,
                record_start: *record_start,
                record_end: *record_end,
                stop_reason: stop_reason.clone(),
                timestamp_fallback: *timestamp_fallback,
            })
        })
        .collect())
}

/// Streaming JSON-to-`Value` deserializer that skips multi-megabyte discarded transcript fields
/// (`output`, `aggregated_output`, `encrypted_content`, `signature`, `toolUseResult`, `arguments`,
/// `guardian_history`, `replacement_history`, `parsed_cmd`, token usage metadata, and string-valued
/// `input`) directly in the JSON scanner via `serde::de::IgnoredAny` without allocating heap
/// strings/trees for them.
struct CompactIndexValue(Value);

/// Skips string-valued `input` (e.g. Codex `custom_tool_call` patch/script bodies) while still
/// deserializing object-valued `input` (needed by Claude `TodoWrite` promotion).
struct CompactInputValue(Value);

impl<'de> serde::Deserialize<'de> for CompactInputValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct InputVisitor;
        impl<'de> serde::de::Visitor<'de> for InputVisitor {
            type Value = Value;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any valid JSON input value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(Value::Number(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(Value::Number(v.into()))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number))
            }
            fn visit_str<E>(self, _v: &str) -> Result<Self::Value, E> {
                Ok(Value::String(String::new()))
            }
            fn visit_string<E>(self, _v: String) -> Result<Self::Value, E> {
                Ok(Value::String(String::new()))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(Value::Null)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(Value::Array(Vec::new()))
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut obj = serde_json::Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    let val = map.next_value::<CompactIndexValue>()?.0;
                    obj.insert(key, val);
                }
                Ok(Value::Object(obj))
            }
        }
        deserializer
            .deserialize_any(InputVisitor)
            .map(CompactInputValue)
    }
}

impl<'de> serde::Deserialize<'de> for CompactIndexValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct CompactVisitor;
        impl<'de> serde::de::Visitor<'de> for CompactVisitor {
            type Value = Value;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any valid JSON value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(Value::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(Value::Number(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(Value::Number(v.into()))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number))
            }
            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(Value::String(v.to_owned()))
            }
            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(Value::String(v))
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(Value::Null)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(Value::Null)
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                let mut vec = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(64));
                while let Some(elem) = seq.next_element::<CompactIndexValue>()? {
                    vec.push(elem.0);
                }
                Ok(Value::Array(vec))
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut obj = serde_json::Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "output" | "aggregated_output" | "encrypted_content" | "signature"
                        | "toolUseResult" => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            obj.insert(key, Value::String(String::new()));
                        }
                        "guardian_history"
                        | "replacement_history"
                        | "parsed_cmd"
                        | "internal_chat_message_metadata_passthrough"
                        | "rate_limits"
                        | "thread_token_usage"
                        | "turn_token_usage" => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                        }
                        "arguments" => {
                            let _ = map.next_value::<serde::de::IgnoredAny>()?;
                            obj.insert(key, Value::String("{}".to_owned()));
                        }
                        "input" => {
                            let val = map.next_value::<CompactInputValue>()?.0;
                            obj.insert(key, val);
                        }
                        _ => {
                            let val = map.next_value::<CompactIndexValue>()?.0;
                            obj.insert(key, val);
                        }
                    }
                }
                Ok(Value::Object(obj))
            }
        }
        deserializer
            .deserialize_any(CompactVisitor)
            .map(CompactIndexValue)
    }
}

fn compact_index_record(value: &mut Value) {
    match value {
        Value::Object(object) => {
            let tool_result = matches!(
                object.get("type").and_then(Value::as_str),
                Some("tool_result" | "GENERIC")
            );
            let todo = matches!(
                object.get("name").and_then(Value::as_str),
                Some("TodoWrite" | "update_steps")
            );
            for (key, child) in object.iter_mut() {
                if ((key == "input" || key == "args") && !todo)
                    || matches!(key.as_str(), "output" | "signature" | "toolUseResult")
                    || (tool_result && key == "content")
                {
                    *child = if key == "input" || key == "args" {
                        serde_json::json!({})
                    } else {
                        Value::String(String::new())
                    };
                } else if key == "arguments" {
                    *child = Value::String("{}".to_owned());
                } else if key == "thinking" {
                    if let Some(text) = child.as_str() {
                        *child = Value::String(text.chars().next().into_iter().collect());
                    }
                } else {
                    compact_index_record(child);
                }
            }
        }
        Value::Array(values) => values.iter_mut().for_each(compact_index_record),
        _ => {}
    }
}

/// One normalized event of a whole transcript, with the vendor ids a branch cut needs.
#[derive(Clone, Debug)]
pub struct TranscriptEntry {
    /// The event, with the same `seq` a `session.history` window gives it.
    pub event: SessionHistoryEvent,
    /// Claude: the `uuid` of the record this event came from.
    pub record_id: Option<String>,
    /// Codex: the id of the turn this event belongs to.
    pub turn_id: Option<String>,
}

/// A whole transcript, resolved.
#[derive(Clone, Debug, Default)]
pub struct FullTranscript {
    pub entries: Vec<TranscriptEntry>,
    /// Codex: the thread id from `session_meta` — what `thread/fork` names. Claude: `None`.
    pub thread_id: Option<String>,
}

/// Read and resolve the **whole** transcript, oldest first.
///
/// The same normalizers and the same `seq` rule as [`read_window`], so an event a client received
/// from a history page carries the same `seq` here — which is what lets a branch point named in
/// that space be found. A record the vendor is still appending is dropped, as there.
///
/// # Errors
///
/// [`HistoryError`] as [`read_window`], and [`HistoryError::Unreadable`] past
/// [`FULL_READ_MAX_BYTES`].
pub fn read_full(path: &Path, vendor: Vendor) -> Result<FullTranscript, HistoryError> {
    read_full_lines(path, vendor).map(|(full, _, _)| full)
}

/// A whole transcript as the portable transcript reads it: the history, and what the vendor
/// recorded beside it that its events do not carry.
#[derive(Clone, Debug)]
pub struct PortableSource {
    pub full: FullTranscript,
    /// Images and files. See [`crate::media`].
    pub media: Vec<crate::media::RecordMedia>,
    /// The CLI's version, each call's token usage, the subagents spawned. See [`crate::facts`].
    pub facts: crate::facts::Facts,
}

/// [`read_full`], and everything the portable transcript carries beyond the events, collected
/// from the same lines in the same read and keyed to the records the events came from.
///
/// The normalizers drop a pasted image, replace a tool's image output with a marker, forward a
/// generated image's path rather than its bytes, and ignore usage and subagent bookkeeping — all
/// correctly, for a live transcript. The portable transcript is the one reader that wants them.
///
/// # Errors
///
/// As [`read_full`].
pub fn read_portable_source(path: &Path, vendor: Vendor) -> Result<PortableSource, HistoryError> {
    read_portable_source_inner(path, vendor, None)
}

/// Read local media only after the caller authorizes each resolved path. Missing/refused user
/// media remains explicit and makes rewind recovery fail rather than silently omitting it.
///
/// # Errors
///
/// As [`read_portable_source`].
pub fn read_portable_source_authorized(
    path: &Path,
    vendor: Vendor,
    authorize: &dyn Fn(&Path) -> bool,
) -> Result<PortableSource, HistoryError> {
    read_portable_source_inner(path, vendor, Some(authorize))
}

fn read_portable_source_inner(
    path: &Path,
    vendor: Vendor,
    authorize: Option<&dyn Fn(&Path) -> bool>,
) -> Result<PortableSource, HistoryError> {
    let (full, lines, meta) = read_full_lines(path, vendor)?;
    let base = path.parent();
    let (media, facts) = match vendor {
        Vendor::Claude => (
            crate::media::claude(&lines),
            crate::facts::claude(&lines, path),
        ),
        Vendor::Codex => (
            match authorize {
                Some(authorize) => crate::media::codex_authorized(&lines, base, Some(authorize)),
                None => crate::media::codex(&lines, base),
            },
            crate::facts::codex(&lines, meta.as_ref(), path),
        ),
        Vendor::Gemini => (Vec::new(), crate::facts::Facts::default()),
    };
    Ok(PortableSource { full, media, facts })
}

fn read_full_bytes(
    reader: impl std::io::Read,
    limit: u64,
    expected_size: u64,
) -> Result<Vec<u8>, HistoryError> {
    let mut buf = Vec::with_capacity(usize::try_from(expected_size.min(limit)).unwrap_or(0));
    reader
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|_| HistoryError::Unreadable)?;
    if buf.len() as u64 > limit {
        return Err(HistoryError::Unreadable);
    }
    Ok(buf)
}

/// The whole file, resolved, with the lines it was resolved from — and, for Codex, the
/// `session_meta` record those lines no longer include.
fn read_full_lines(
    path: &Path,
    vendor: Vendor,
) -> Result<(FullTranscript, Vec<WindowLine>, Option<Value>), HistoryError> {
    let mut file = std::fs::File::open(path).map_err(|_| HistoryError::Unreadable)?;
    let size = file.metadata().map_err(|_| HistoryError::Unreadable)?.len();
    if size > FULL_READ_MAX_BYTES {
        return Err(HistoryError::Unreadable);
    }
    let modified_ms = file
        .metadata()
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| {
            i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
        });
    file.seek(SeekFrom::Start(0))
        .map_err(|_| HistoryError::Unreadable)?;
    let buf = read_full_bytes(file, FULL_READ_MAX_BYTES, size)?;
    let mut lines = split_lines(&buf, 0);
    if buf.last() != Some(&b'\n') && !lines.is_empty() {
        lines.pop();
    }
    let mut thread_id = None;
    let mut session_meta = None;
    if vendor == Vendor::Codex {
        let meta = lines
            .first()
            .and_then(|line| serde_json::from_str::<Value>(line.text.trim()).ok())
            .filter(|r| r.get("type").and_then(Value::as_str) == Some("session_meta"))
            .ok_or(HistoryError::NotARollout)?;
        thread_id = meta
            .get("payload")
            .and_then(|p| p.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        session_meta = Some(meta);
        // `read_window` never resolves line 0 (its floor), so neither does this.
        lines.remove(0);
    }
    let entries = match vendor {
        Vendor::Claude => resolve_claude_tagged(&lines, modified_ms)
            .into_iter()
            .map(|(event, record_id)| TranscriptEntry {
                event,
                record_id,
                turn_id: None,
            })
            .collect(),
        Vendor::Codex => resolve_codex_tagged(&lines, modified_ms)
            .into_iter()
            .map(|(event, turn_id)| TranscriptEntry {
                event,
                record_id: None,
                turn_id,
            })
            .collect(),
        Vendor::Gemini => resolve_gemini(&lines, modified_ms)
            .into_iter()
            .map(|event| TranscriptEntry {
                event,
                record_id: None,
                turn_id: None,
            })
            .collect(),
    };
    Ok((FullTranscript { entries, thread_id }, lines, session_meta))
}

/// A normalized event as it goes on the wire.
///
/// `ts` comes from the **vendor's** own stamp wherever there is one — issue #455's rule, and the
/// reason a history read is worth doing at all: a three-week-old conversation resolved today with
/// today's clock on every message leaves the transcript's day separators nothing to find. The
/// normalizers already carry it as `NormalizedEvent::occurred_at`; the file's mtime is the last
/// resort, matching what `crate::search` does with an undated line.
fn wire_event(seq: i64, event: &NormalizedEvent, modified_ms: i64) -> SessionHistoryEvent {
    SessionHistoryEvent {
        event: SessionHistoryEventEvent {
            data: Some(event.data.clone()),
            kind: event.kind,
        },
        seq,
        ts: event
            .occurred_at
            .clone()
            .unwrap_or_else(|| iso_of(modified_ms)),
    }
}

/// The file's first line and the offset just past its newline.
///
/// Bounded: a "line" longer than this is not a `session_meta` record, and reading an unbounded one
/// to find that out is the failure mode the check exists to prevent.
///
/// **Four times `crate::mirror::first_line`'s 64 KiB, which is deliberate and is what keeps the two
/// consistent.** An independent review read the ceiling as a new restriction on valid rollouts; it
/// is the opposite. `locate_codex` reads its `session_meta` through that 64 KiB window, so any file
/// that reached this module as a Codex target has already passed a *stricter* test than this one,
/// and a rollout whose line 0 exceeded 64 KiB would never have been adopted as a session at all.
/// The margin is for the one path that does not go through discovery — `LocateTranscript`, for a
/// CADRE-spawned session — and 256 KiB is the same budget `locate_claude`'s `HEAD_BUDGET` spends on
/// the same question. A real `session_meta` payload is `{ id, cwd, originator, source, … }`: bytes,
/// not kilobytes.
const FIRST_LINE_BUDGET: usize = 256 * 1024;

fn first_line(file: &mut std::fs::File) -> Result<(String, u64), HistoryError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| HistoryError::Unreadable)?;
    let mut buf = vec![0u8; FIRST_LINE_BUDGET];
    let mut filled = 0usize;
    while filled < buf.len() {
        let read = file
            .read(&mut buf[filled..])
            .map_err(|_| HistoryError::Unreadable)?;
        if read == 0 {
            break;
        }
        filled += read;
        if buf[..filled].contains(&b'\n') {
            break;
        }
    }
    let body = &buf[..filled];
    let nl = body.iter().position(|b| *b == b'\n');
    let end = nl.map_or(filled, |at| at + 1);
    Ok((
        String::from_utf8_lossy(&body[..nl.unwrap_or(filled)]).into_owned(),
        end as u64,
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn transcript_growth_cannot_bypass_the_full_read_limit() {
        let mut reader = std::io::Cursor::new(vec![b'x'; 128]);
        assert!(super::read_full_bytes(&mut reader, 32, 0).is_err());
        assert_eq!(reader.position(), 33, "stop after a single overflow byte");
        let bytes = super::read_full_bytes(std::io::Cursor::new(b"short"), 32, 0).unwrap();
        assert_eq!(bytes, b"short");
    }

    use super::*;
    use cadre_protocol::generated::EventKind;
    use std::io::Write as _;

    /// `2026-08-20T12:00:00.000Z`
    const T: i64 = 1_787_313_600_000;

    fn iso(ms: i64) -> String {
        iso_of(ms)
    }

    fn write(dir: &Path, name: &str, lines: &[String]) -> std::path::PathBuf {
        let path = dir.join(name);
        let mut file = std::fs::File::create(&path).expect("fixture");
        for line in lines {
            writeln!(file, "{line}").expect("fixture");
        }
        path
    }

    /// A `user` record, chained so `ClaudeThread` treats the file as one linear conversation.
    fn claude_user(i: usize, text: &str) -> String {
        serde_json::json!({
            "type": "user",
            "uuid": format!("u-{i}"),
            "parentUuid": if i == 0 { Value::Null } else { serde_json::json!(format!("u-{}", i - 1)) },
            "timestamp": iso(T + i as i64),
            "message": { "role": "user", "content": text },
        })
        .to_string()
    }

    fn texts(window: &HistoryWindow) -> Vec<String> {
        window
            .events
            .iter()
            .filter(|e| e.event.kind == EventKind::UserMessage)
            .map(|e| {
                e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            })
            .collect()
    }

    fn req(max_bytes: u64) -> HistoryRequest {
        HistoryRequest {
            max_bytes,
            ..HistoryRequest::default()
        }
    }

    /* -------------------------------------------------------------- *
     * The window
     * -------------------------------------------------------------- */

    /// **The whole point: paging backwards reaches history no other command can.**
    ///
    /// Twelve records, a window too small to hold them, and the pages walk back to byte 0 covering
    /// every message exactly once.
    #[test]
    fn pages_walk_backwards_and_cover_the_whole_history_exactly_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..12)
            .map(|i| claude_user(i, &format!("message {i}")))
            .collect();
        let path = write(dir.path(), "s.jsonl", &lines);

        let mut seen: Vec<String> = Vec::new();
        let mut before: Option<u64> = None;
        let mut pages = 0;
        loop {
            let window = read_window(
                &path,
                Vendor::Claude,
                &HistoryRequest { before, ..req(400) },
            )
            .expect("a window");
            pages += 1;
            assert!(pages < 20, "paging never terminated");
            let mut page = texts(&window);
            page.extend(seen);
            seen = page;
            if !window.has_more {
                break;
            }
            assert!(
                window.start < before.unwrap_or(u64::MAX),
                "a page must move: {} vs {before:?}",
                window.start
            );
            before = Some(window.start);
        }
        assert!(
            pages > 2,
            "the fixture must need several pages to prove anything: {pages}"
        );
        assert_eq!(
            seen,
            (0..12).map(|i| format!("message {i}")).collect::<Vec<_>>(),
            "every message, once, in order"
        );
    }

    /// **A window opening mid-file drops the record it landed inside — and says so in its cursor.**
    ///
    /// The dropped fragment is invisible in the events (an unparseable line normalizes to nothing
    /// with `raw_unknown_lines` off, which it is here), so the assertion that matters is on
    /// `start`: it must name a **record boundary**, because it is the next page's upper bound. A
    /// cursor landing mid-record makes the page below it end mid-record too, and the straddled
    /// record is then a head fragment in one page and a tail fragment in the other — dropped by
    /// both, and gone from the conversation. Delete the `lines.remove(0)` and this goes red, as
    /// does `pages_walk_backwards_and_cover_the_whole_history_exactly_once`, which is that loss
    /// observed end to end.
    #[test]
    fn the_partial_first_line_is_dropped_but_only_when_the_window_started_mid_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines = vec![claude_user(0, "first"), claude_user(1, "second")];
        let path = write(dir.path(), "s.jsonl", &lines);
        let size = std::fs::metadata(&path).expect("meta").len();
        let second_begins = lines[0].len() as u64 + 1;

        // A budget that lands inside the first record.
        let mid = read_window(&path, Vendor::Claude, &req(size - 10)).expect("a window");
        assert_eq!(
            texts(&mid),
            vec!["second"],
            "the straddled record goes whole"
        );
        assert!(mid.has_more, "and the reader is told history is missing");
        assert_eq!(
            mid.start, second_begins,
            "the cursor names the first whole record, not the byte the budget happened to reach"
        );

        // The same file read from 0 keeps both — a one-line transcript would otherwise vanish.
        let whole = read_window(&path, Vendor::Claude, &req(size * 4)).expect("a window");
        assert_eq!(texts(&whole), vec!["first", "second"]);
        assert!(!whole.has_more);
    }

    /// **A budget that lands exactly on a record boundary keeps that record.**
    ///
    /// Raised by an independent review, and it was right: the head rule is "discard up to the first
    /// newline", which is correct for a window that opened mid-record and loses a whole record for
    /// one that opened *on* a boundary — permanently, because the cursor then names the record after
    /// the one that vanished. Drop the `raw_start - 1` in `read_window` and this goes red on both
    /// assertions: `m1` disappears from the window and the cursor skips past it.
    ///
    /// The fixture makes the alignment exact rather than hoping for it: the budget is the byte
    /// length of the last two records, so `upper - max_bytes` is precisely where the second begins.
    #[test]
    fn a_window_whose_budget_lands_on_a_record_boundary_keeps_that_record() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..3).map(|i| claude_user(i, &format!("m{i}"))).collect();
        let path = write(dir.path(), "s.jsonl", &lines);
        // Every line is written with a trailing newline, so record 1 begins at len(0)+1 and the
        // window below asks for exactly the bytes from there to EOF.
        let m1_begins = lines[0].len() as u64 + 1;
        let exact = lines[1].len() as u64 + 1 + lines[2].len() as u64 + 1;

        let window = read_window(&path, Vendor::Claude, &req(exact)).expect("a window");
        assert_eq!(
            texts(&window),
            vec!["m1", "m2"],
            "the record the budget landed on is whole, so it belongs to this window"
        );
        assert_eq!(
            window.start, m1_begins,
            "and the cursor names it rather than skipping it"
        );
        assert!(window.has_more, "m0 is still below");

        // And the page below reaches m0 with nothing lost between the two.
        let next = read_window(
            &path,
            Vendor::Claude,
            &HistoryRequest {
                before: Some(window.start),
                ..req(HISTORY_MAX_BYTES_DEFAULT)
            },
        )
        .expect("a window");
        assert_eq!(texts(&next), vec!["m0"]);
        assert!(!next.has_more);
    }

    /// A window that fell entirely inside one enormous record has nothing complete in it, and says
    /// so by advancing rather than by returning a fragment.
    #[test]
    fn a_window_with_no_newline_in_it_at_all_is_empty_rather_than_a_fragment() {
        let dir = tempfile::tempdir().expect("tempdir");
        let huge = "x".repeat(8192);
        let path = write(
            dir.path(),
            "s.jsonl",
            &[claude_user(0, "below"), claude_user(1, &huge)],
        );
        let window = read_window(&path, Vendor::Claude, &req(64)).expect("a window");
        assert!(window.events.is_empty(), "{:?}", window.events.len());
        assert!(window.has_more);
    }

    /// A record the vendor is still writing is not a record.
    #[test]
    fn a_trailing_line_with_no_newline_is_not_resolved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("s.jsonl");
        std::fs::write(
            &path,
            format!(
                "{}\n{}",
                claude_user(0, "settled"),
                claude_user(1, "still being written")
            ),
        )
        .expect("fixture");
        let window =
            read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).expect("a window");
        assert_eq!(texts(&window), vec!["settled"]);
    }

    /// The line cap is the secondary bound, and it keeps the *newest* lines.
    #[test]
    fn the_line_cap_keeps_the_newest_lines_and_moves_the_cursor_with_them() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..10).map(|i| claude_user(i, &format!("m{i}"))).collect();
        let path = write(dir.path(), "s.jsonl", &lines);

        let window = read_window(
            &path,
            Vendor::Claude,
            &HistoryRequest {
                before: None,
                max_bytes: HISTORY_MAX_BYTES_DEFAULT,
                max_lines: 3,
            },
        )
        .expect("a window");
        assert_eq!(texts(&window), vec!["m7", "m8", "m9"]);
        assert!(window.has_more, "seven lines were left below the cap");
        // And the cursor names where those three began, so the next page starts at m6 with no gap.
        let next = read_window(
            &path,
            Vendor::Claude,
            &HistoryRequest {
                before: Some(window.start),
                max_bytes: HISTORY_MAX_BYTES_DEFAULT,
                max_lines: 3,
            },
        )
        .expect("a window");
        assert_eq!(
            texts(&next),
            vec!["m4", "m5", "m6"],
            "no line falls between the two pages"
        );
    }

    /* -------------------------------------------------------------- *
     * The ordering key
     * -------------------------------------------------------------- */

    /// **A record's `seq` is the same number in every window that contains it.**
    ///
    /// This is the property the client's message ids rest on: `convert.ts` derives an id from
    /// `seq`, so a `seq` that depended on where the window opened would churn every id on every
    /// prepend, remount the whole transcript, and lose the scroll position. Make `SeqCursor` count
    /// from zero per window instead of anchoring on the offset and this goes red.
    #[test]
    fn a_records_seq_does_not_depend_on_where_the_window_opened() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..6).map(|i| claude_user(i, &format!("m{i}"))).collect();
        let path = write(dir.path(), "s.jsonl", &lines);
        let size = std::fs::metadata(&path).expect("meta").len();

        let whole = read_window(&path, Vendor::Claude, &req(size * 4)).expect("a window");
        let tail = read_window(&path, Vendor::Claude, &req(size / 2)).expect("a window");
        assert!(
            tail.events.len() < whole.events.len(),
            "the fixture must actually be windowed"
        );

        let seq_of = |window: &HistoryWindow, text: &str| -> Option<i64> {
            window
                .events
                .iter()
                .find(|e| {
                    e.event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("text"))
                        .and_then(Value::as_str)
                        == Some(text)
                })
                .map(|e| e.seq)
        };
        for i in 0..6 {
            let text = format!("m{i}");
            if let Some(from_tail) = seq_of(&tail, &text) {
                assert_eq!(
                    Some(from_tail),
                    seq_of(&whole, &text),
                    "{text} moved between a full read and a windowed one"
                );
            }
        }
    }

    /// Monotone and injective — two events sharing a `seq` are two messages sharing a React key.
    #[test]
    fn seqs_are_strictly_increasing_across_a_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        // A multi-block assistant record, so one line produces several events.
        let assistant = serde_json::json!({
            "type": "assistant",
            "uuid": "a-1",
            "parentUuid": "u-0",
            "timestamp": iso(T + 100),
            "message": { "role": "assistant", "content": [
                { "type": "text", "text": "one" },
                { "type": "text", "text": "two" },
                { "type": "text", "text": "three" },
            ] },
        })
        .to_string();
        let path = write(
            dir.path(),
            "s.jsonl",
            &[claude_user(0, "hello"), assistant, claude_user(2, "bye")],
        );
        let window =
            read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).expect("a window");
        assert!(window.events.len() >= 5, "{:?}", window.events.len());
        for pair in window.events.windows(2) {
            assert!(
                pair[0].seq < pair[1].seq,
                "{} then {}",
                pair[0].seq,
                pair[1].seq
            );
        }
        assert!(window.events[0].seq >= 0);
    }

    /// The vendor's own stamp reaches the wire, not the clock the file was read at.
    #[test]
    fn an_events_timestamp_is_the_one_the_vendor_recorded() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(dir.path(), "s.jsonl", &[claude_user(0, "hello")]);
        let window =
            read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).expect("a window");
        assert_eq!(window.events[0].ts, iso(T), "the record's own timestamp");
    }

    /* -------------------------------------------------------------- *
     * The DAG
     * -------------------------------------------------------------- */

    /// A rewind resolved **inside** the window prunes exactly, which is what makes the seam the
    /// `has_more` bar draws an honest bound rather than an excuse.
    #[test]
    fn a_rewind_inside_the_window_is_pruned_exactly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = serde_json::json!({
            "type": "attachment", "uuid": "root", "parentUuid": Value::Null,
        })
        .to_string();
        let draft = serde_json::json!({
            "type": "user", "uuid": "draft", "parentUuid": "root",
            "timestamp": iso(T), "message": { "role": "user", "content": "first try" },
        })
        .to_string();
        let sent = serde_json::json!({
            "type": "user", "uuid": "sent", "parentUuid": "root",
            "timestamp": iso(T + 1), "message": { "role": "user", "content": "second try" },
        })
        .to_string();
        let path = write(dir.path(), "s.jsonl", &[root, draft, sent]);
        let window =
            read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).expect("a window");
        assert_eq!(
            texts(&window),
            vec!["second try"],
            "the abandoned draft never renders"
        );
    }

    /* -------------------------------------------------------------- *
     * Codex
     * -------------------------------------------------------------- */

    fn rollout(dir: &Path, tail: &[String]) -> std::path::PathBuf {
        let mut lines = vec![serde_json::json!({
            "timestamp": iso(T),
            "type": "session_meta",
            "payload": { "id": "c-1", "cwd": "/repo", "originator": "cli" },
        })
        .to_string()];
        lines.extend(tail.iter().cloned());
        write(dir, "rollout-2026-08-20-c1.jsonl", &lines)
    }

    fn codex_user(i: i64, text: &str) -> String {
        serde_json::json!({
            "timestamp": iso(T + i),
            "type": "event_msg",
            "payload": { "type": "user_message", "message": text },
        })
        .to_string()
    }

    #[test]
    fn codex_round_index_keeps_original_byte_positions_after_skipped_records() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = codex_user(0, "first");
        let second = codex_user(1, "second");
        let path = rollout(
            dir.path(),
            &[first.clone(), "broken json".into(), second.clone()],
        );
        let records = read_round_index_events(&path, Vendor::Codex).expect("index");
        let file = std::fs::read_to_string(path).expect("rollout");
        assert_eq!(records.len(), 2);
        for (record, source) in records.iter().zip([first, second]) {
            assert_eq!(record.event.event.kind, EventKind::UserMessage);
            assert_eq!(record.event.seq as u64, record.record_start);
            assert_eq!(
                &file[record.record_start as usize..record.record_end as usize],
                format!("{source}\n")
            );
            assert!(!record.timestamp_fallback);
        }
    }

    /// **A Codex window is bounded below by line 0, not by byte 0.**
    ///
    /// `session_meta` is always line 0 and appears nowhere else, and it normalizes to nothing — so
    /// the value of reading it is the check, and the value of the check is that a window is never
    /// resolved out of a file that is not the rollout it claimed to be.
    #[test]
    fn a_codex_window_stops_at_line_zero_and_that_line_is_checked() {
        let dir = tempfile::tempdir().expect("tempdir");
        let tail: Vec<String> = (0..8).map(|i| codex_user(i, &format!("c{i}"))).collect();
        let path = rollout(dir.path(), &tail);
        let size = std::fs::metadata(&path).expect("meta").len();

        // Page all the way back. The floor is the end of line 0, so `has_more` clears there.
        let mut before = None;
        let mut seen: Vec<String> = Vec::new();
        for _ in 0..20 {
            let window = read_window(
                &path,
                Vendor::Codex,
                &HistoryRequest {
                    before,
                    ..req(size / 4)
                },
            )
            .expect("a window");
            let mut page: Vec<String> = window
                .events
                .iter()
                .filter(|e| e.event.kind == EventKind::UserMessage)
                .map(|e| {
                    e.event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect();
            page.extend(seen);
            seen = page;
            if !window.has_more {
                break;
            }
            before = Some(window.start);
        }
        assert_eq!(seen, (0..8).map(|i| format!("c{i}")).collect::<Vec<_>>());
    }

    /// A file whose line 0 is not a `session_meta` is refused rather than windowed.
    ///
    /// Drop the check in `read_window` and this returns a window over an arbitrary file.
    #[test]
    fn a_file_that_does_not_open_with_session_meta_is_not_a_rollout() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "rollout-2026-08-20-c1.jsonl",
            &[codex_user(0, "hi")],
        );
        assert_eq!(
            read_window(&path, Vendor::Codex, &req(HISTORY_MAX_BYTES_DEFAULT)),
            Err(HistoryError::NotARollout)
        );
        // And the same file read as Claude is not refused: the rule is Codex's, not a file check.
        assert!(read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).is_ok());
    }

    /* -------------------------------------------------------------- *
     * The edges
     * -------------------------------------------------------------- */

    #[test]
    fn a_missing_transcript_is_an_error_rather_than_an_empty_history() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(
            read_window(&dir.path().join("nope.jsonl"), Vendor::Claude, &req(1024)),
            Err(HistoryError::Unreadable)
        );
    }

    #[test]
    fn gemini_reads_antigravity_windows_rounds_and_full_transcripts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "transcript.jsonl",
            &[
                serde_json::json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-04T17:29:46Z",
                    "content": "<USER_REQUEST>\nhello antigravity\n</USER_REQUEST>"
                })
                .to_string(),
                serde_json::json!({
                    "step_index": 1,
                    "source": "MODEL",
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "created_at": "2026-12-04T17:29:47Z",
                    "content": "hi there"
                })
                .to_string(),
            ],
        );
        let window = read_window(&path, Vendor::Gemini, &req(4096)).expect("window");
        assert_eq!(window.events.len(), 2);
        assert_eq!(window.events[0].event.kind, EventKind::UserMessage);
        assert_eq!(window.events[1].event.kind, EventKind::AssistantText);
        let indexed = read_round_index_events(&path, Vendor::Gemini).expect("rounds");
        assert_eq!(indexed.len(), 2);
        assert!(!indexed[0].timestamp_fallback);
        let full = read_full(&path, Vendor::Gemini).expect("full");
        assert_eq!(full.entries.len(), 2);
    }

    #[test]
    fn an_empty_transcript_is_an_empty_window_and_not_an_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("s.jsonl");
        std::fs::write(&path, "").expect("fixture");
        let window = read_window(&path, Vendor::Claude, &req(1024)).expect("a window");
        assert!(window.events.is_empty());
        assert!(!window.has_more);
    }

    /// A corrupt line costs that line, not the window.
    #[test]
    fn an_unparseable_line_does_not_end_the_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = write(
            dir.path(),
            "s.jsonl",
            &[
                "{not json".to_owned(),
                String::new(),
                claude_user(1, "survives"),
            ],
        );
        let window =
            read_window(&path, Vendor::Claude, &req(HISTORY_MAX_BYTES_DEFAULT)).expect("a window");
        assert!(texts(&window).contains(&"survives".to_owned()));
    }

    /// **An empty window still moves the cursor.**
    ///
    /// A window whose whole budget was one straddled record resolves to nothing, and reporting the
    /// *upper* bound as the resume point would hand the caller the cursor it came in with — a
    /// client paging that reply would never advance. Return `upper` instead of `raw_start` from the
    /// `map_or` in `read_window` and this goes red.
    #[test]
    fn a_window_that_resolved_nothing_still_advances() {
        let dir = tempfile::tempdir().expect("tempdir");
        let long = "x".repeat(4096);
        let path = write(
            dir.path(),
            "s.jsonl",
            &[claude_user(0, "far below"), claude_user(1, &long)],
        );
        let size = std::fs::metadata(&path).expect("meta").len();
        // A budget that lands inside the last record and holds nothing else.
        let window = read_window(&path, Vendor::Claude, &req(64)).expect("a window");
        assert!(window.events.is_empty(), "{:?}", window.events.len());
        assert!(window.has_more);
        assert!(
            window.start < size,
            "the cursor must be below the window's upper bound"
        );
        // And the next page reaches the record the first one straddled.
        let next = read_window(
            &path,
            Vendor::Claude,
            &HistoryRequest {
                before: Some(window.start),
                ..req(HISTORY_MAX_BYTES_DEFAULT)
            },
        )
        .expect("a window");
        assert!(texts(&next).contains(&"far below".to_owned()));
    }

    /* -------------------------------------------------------------- *
     * The cursor
     * -------------------------------------------------------------- */

    #[test]
    fn a_cursor_round_trips_and_a_mangled_one_is_refused() {
        let cursor = HistoryCursor {
            offset: 4096,
            session: "s:with:colons".to_owned(),
        };
        assert_eq!(HistoryCursor::parse(&cursor.encode()), Some(cursor));
        assert_eq!(HistoryCursor::parse("not-a-number:s1"), None);
        assert_eq!(HistoryCursor::parse(""), None);
        // A cursor from a build that carried no session id still names its offset.
        assert_eq!(
            HistoryCursor::parse("12"),
            Some(HistoryCursor {
                offset: 12,
                session: String::new()
            })
        );
    }

    /* -------------------------------------------------------------- *
     * Whole-transcript reads (#1027)
     * -------------------------------------------------------------- */

    /// A whole read numbers every event exactly as a window does — the branch point a client names
    /// from a history page is found by that number — and tags each with the record's uuid.
    #[test]
    fn a_full_read_matches_the_window_seqs_and_carries_claude_uuids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lines: Vec<String> = (0..6).map(|i| claude_user(i, &format!("m{i}"))).collect();
        let path = write(dir.path(), "s.jsonl", &lines);
        let window = read_window(&path, Vendor::Claude, &req(1 << 20)).expect("window");
        let full = read_full(&path, Vendor::Claude).expect("full");
        let window_seqs: Vec<i64> = window.events.iter().map(|e| e.seq).collect();
        let full_seqs: Vec<i64> = full.entries.iter().map(|e| e.event.seq).collect();
        assert_eq!(window_seqs, full_seqs);
        let ids: Vec<Option<&str>> = full
            .entries
            .iter()
            .map(|e| e.record_id.as_deref())
            .collect();
        assert_eq!(ids.last().copied().flatten(), Some("u-5"));
        assert!(full.thread_id.is_none());
    }

    /// Codex: every event carries the turn a `task_started` / `turn_context` opened, and the thread
    /// id comes from `session_meta` — the two things `thread/fork` names.
    #[test]
    fn a_full_codex_read_tags_turns_and_names_the_thread() {
        let dir = tempfile::tempdir().expect("tempdir");
        let opens = |turn: &str| {
            serde_json::json!({
                "timestamp": iso(T), "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": turn },
            })
            .to_string()
        };
        let path = rollout(
            dir.path(),
            &[
                opens("turn-a"),
                codex_user(1, "first"),
                opens("turn-b"),
                codex_user(2, "second"),
            ],
        );
        let full = read_full(&path, Vendor::Codex).expect("full");
        assert_eq!(full.thread_id.as_deref(), Some("c-1"));
        let users: Vec<(Option<&str>, i64)> = full
            .entries
            .iter()
            .filter(|e| e.event.event.kind == EventKind::UserMessage)
            .map(|e| (e.turn_id.as_deref(), e.event.seq))
            .collect();
        assert_eq!(users.len(), 2, "{users:?}");
        assert_eq!(users[0].0, Some("turn-a"));
        assert_eq!(users[1].0, Some("turn-b"));
        let window = read_window(&path, Vendor::Codex, &req(1 << 20)).expect("window");
        let window_seqs: Vec<i64> = window.events.iter().map(|e| e.seq).collect();
        let full_seqs: Vec<i64> = full.entries.iter().map(|e| e.event.seq).collect();
        assert_eq!(window_seqs, full_seqs);
    }

    #[test]
    fn compact_index_deserializer_skips_heavy_fields_while_preserving_index_semantics() {
        let dir = tempfile::tempdir().expect("tempdir");
        let giant = "Z".repeat(256 * 1024);

        // Codex: drops huge output/arguments/encrypted_content while keeping fileChange changes and text.
        let codex_path = rollout(
            dir.path(),
            &[
                codex_user(1, "fix it"),
                serde_json::json!({
                    "timestamp": iso(T + 1),
                    "type": "response_item",
                    "payload": {
                        "type": "reasoning",
                        "summary": [{"type": "summary_text", "text": "thinking"}],
                        "encrypted_content": giant,
                    }
                })
                .to_string(),
                serde_json::json!({
                    "timestamp": iso(T + 2),
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "call_id": "call-1",
                        "name": "exec_command",
                        "arguments": format!("{{\"cmd\":\"{}\"}}", giant),
                    }
                })
                .to_string(),
                serde_json::json!({
                    "timestamp": iso(T + 3),
                    "type": "response_item",
                    "payload": {
                        "type": "function_call_output",
                        "call_id": "call-1",
                        "output": giant,
                    }
                })
                .to_string(),
                serde_json::json!({
                    "timestamp": iso(T + 4),
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "done codex"}],
                    }
                })
                .to_string(),
            ],
        );
        let codex_events =
            read_round_index_events(&codex_path, Vendor::Codex).expect("codex index events");
        assert!(codex_events
            .iter()
            .any(|e| e.event.event.kind == EventKind::UserMessage));
        assert!(codex_events
            .iter()
            .any(|e| e.event.event.kind == EventKind::ToolCall));
        let codex_answer = codex_events
            .iter()
            .find(|e| e.event.event.kind == EventKind::AssistantText)
            .expect("assistant answer");
        assert_eq!(
            codex_answer
                .event
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("text"))
                .and_then(|v| v.as_str()),
            Some("done codex")
        );

        // Claude: drops signature & toolUseResult while keeping TodoWrite input and assistant text.
        let claude_path = write(
            dir.path(),
            "claude-compact.jsonl",
            &[
                serde_json::json!({
                    "type": "user",
                    "uuid": "u-1",
                    "parentUuid": null,
                    "timestamp": iso(T),
                    "message": { "role": "user", "content": "plan work" },
                    "toolUseResult": { "stdout": giant }
                })
                .to_string(),
                serde_json::json!({
                    "type": "assistant",
                    "uuid": "a-1",
                    "parentUuid": "u-1",
                    "timestamp": iso(T + 1),
                    "message": {
                        "role": "assistant",
                        "model": "claude",
                        "stop_reason": "end_turn",
                        "content": [
                            { "type": "thinking", "thinking": "brief", "signature": giant },
                            {
                                "type": "tool_use",
                                "id": "todo-1",
                                "name": "TodoWrite",
                                "input": { "todos": [{ "content": "Ship", "status": "completed", "activeForm": "Shipping" }] }
                            },
                            {
                                "type": "tool_use",
                                "id": "bash-1",
                                "name": "Bash",
                                "input": { "command": giant }
                            },
                            { "type": "text", "text": "done claude" }
                        ]
                    }
                })
                .to_string(),
            ],
        );
        let claude_events =
            read_round_index_events(&claude_path, Vendor::Claude).expect("claude index events");
        let todo_call = claude_events
            .iter()
            .find(|e| {
                e.event.event.kind == EventKind::ToolCall
                    && e.event
                        .event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("name"))
                        .and_then(|v| v.as_str())
                        == Some("TodoWrite")
            })
            .expect("TodoWrite call preserved");
        assert!(
            todo_call
                .event
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("input"))
                .and_then(|i| i.get("todos"))
                .is_some(),
            "TodoWrite input must be preserved by streaming compact reader"
        );
        let bash_call = claude_events
            .iter()
            .find(|e| {
                e.event.event.kind == EventKind::ToolCall
                    && e.event
                        .event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("name"))
                        .and_then(|v| v.as_str())
                        == Some("Bash")
            })
            .expect("Bash call present");
        let bash_input_len = bash_call
            .event
            .event
            .data
            .as_ref()
            .and_then(|d| d.get("input"))
            .map(|v| v.to_string().len())
            .unwrap_or(0);
        assert!(
            bash_input_len < 64,
            "non-TodoWrite tool input should be dropped, got {bash_input_len} bytes"
        );
        let claude_answer = claude_events
            .iter()
            .find(|e| e.event.event.kind == EventKind::AssistantText)
            .expect("claude answer");
        assert_eq!(
            claude_answer
                .event
                .event
                .data
                .as_ref()
                .and_then(|d| d.get("text"))
                .and_then(|v| v.as_str()),
            Some("done claude")
        );
    }

    #[test]
    fn opening_window_and_compact_index_skip_heavy_codex_payloads_while_preserving_edits_and_text()
    {
        let dir = tempfile::tempdir().unwrap();
        let giant = "Z".repeat(64 * 1024);
        let path = write(
            dir.path(),
            "codex-heavy-opening.jsonl",
            &[
                serde_json::json!({
                    "type": "session_meta",
                    "timestamp": iso(T),
                    "payload": { "id": "t-heavy", "cwd": "/repo" }
                })
                .to_string(),
                serde_json::json!({
                    "type": "event_msg",
                    "timestamp": iso(T + 1),
                    "payload": {
                        "type": "item_completed",
                        "item": {
                            "type": "UserMessage",
                            "id": "u-1",
                            "content": [{ "type": "input_text", "text": "fix build" }]
                        }
                    }
                })
                .to_string(),
                serde_json::json!({
                    "type": "compacted",
                    "timestamp": iso(T + 2),
                    "payload": {
                        "message": "compacted summary",
                        "guardian_history": [{ "content": giant }],
                        "replacement_history": [{ "content": giant }]
                    }
                })
                .to_string(),
                serde_json::json!({
                    "type": "response_item",
                    "timestamp": iso(T + 3),
                    "payload": {
                        "type": "custom_tool_call",
                        "call_id": "c-1",
                        "name": "exec",
                        "input": giant
                    }
                })
                .to_string(),
                serde_json::json!({
                    "type": "event_msg",
                    "timestamp": iso(T + 4),
                    "payload": {
                        "type": "item_completed",
                        "item": {
                            "type": "CommandExecution",
                            "id": "exec-1",
                            "command": ["cargo", "test"],
                            "parsed_cmd": [{ "cmd": giant }],
                            "status": "completed",
                            "exit_code": 0,
                            "aggregated_output": giant
                        }
                    }
                })
                .to_string(),
                serde_json::json!({
                    "type": "event_msg",
                    "timestamp": iso(T + 5),
                    "payload": {
                        "type": "item_completed",
                        "item": {
                            "type": "FileChange",
                            "id": "exec-fc-1",
                            "status": "completed",
                            "changes": {
                                "src/lib.rs": { "type": "update", "unified_diff": "+ok\n", "move_path": null }
                            }
                        }
                    }
                })
                .to_string(),
                serde_json::json!({
                    "type": "response_item",
                    "timestamp": iso(T + 6),
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": "all green" }]
                    }
                })
                .to_string(),
            ],
        );

        let indexed = read_round_index_events(&path, Vendor::Codex).expect("codex index");
        // Verify FileChange changes survive compact deserialization while heavy aggregated_output & input are skipped.
        let file_change_result = indexed
            .iter()
            .find(|e| {
                e.event.event.kind == EventKind::ToolResult
                    && e.event
                        .event
                        .data
                        .as_ref()
                        .and_then(|d| d.get("changes"))
                        .is_some()
            })
            .expect("FileChange ToolResult preserved");
        assert!(file_change_result
            .event
            .event
            .data
            .as_ref()
            .unwrap()
            .to_string()
            .contains("src/lib.rs"));
        for e in &indexed {
            let serialized = serde_json::to_string(&e.event).unwrap();
            assert!(
                serialized.len() < 4096,
                "heavy payload leaked into compact index event ({} bytes)",
                serialized.len()
            );
        }

        let opening = read_opening_window(&path, Vendor::Codex, &HistoryRequest::default())
            .expect("opening window");
        let full_window =
            read_window(&path, Vendor::Codex, &HistoryRequest::default()).expect("full window");
        // Same event count, kinds, and seqs as `read_window` (including CommandExecution call+result).
        assert_eq!(opening.events.len(), full_window.events.len());
        for (a, b) in opening.events.iter().zip(full_window.events.iter()) {
            assert_eq!(a.seq, b.seq);
            assert_eq!(a.event.kind, b.event.kind);
        }
        assert!(opening.events.iter().any(|e| {
            e.event.kind == EventKind::UserMessage
                && e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(|v| v.as_str())
                    == Some("fix build")
        }));
        assert!(opening.events.iter().any(|e| {
            e.event.kind == EventKind::AssistantText
                && e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(|v| v.as_str())
                    == Some("all green")
        }));

        // Claude DAG with rewind branch + heavy signature/toolUseResult: opening window prunes
        // the abandoned branch and preserves the surviving prompt/answer without megabyte blobs.
        let claude_path = write(
            dir.path(),
            "claude-opening-dag.jsonl",
            &[
                serde_json::json!({
                    "type": "user", "uuid": "u-1", "parentUuid": null, "timestamp": iso(T),
                    "message": { "role": "user", "content": "first try" }
                })
                .to_string(),
                serde_json::json!({
                    "type": "assistant", "uuid": "a-abandoned", "parentUuid": "u-1", "timestamp": iso(T + 1),
                    "message": { "role": "assistant", "content": [{ "type": "text", "text": "abandoned draft" }] }
                })
                .to_string(),
                serde_json::json!({
                    "type": "user", "uuid": "u-2", "parentUuid": "u-1", "timestamp": iso(T + 2),
                    "toolUseResult": { "stdout": giant },
                    "message": { "role": "user", "content": "kept follow-up" }
                })
                .to_string(),
                serde_json::json!({
                    "type": "assistant", "uuid": "a-kept", "parentUuid": "u-2", "timestamp": iso(T + 3),
                    "message": {
                        "role": "assistant", "stop_reason": "end_turn",
                        "content": [
                            { "type": "thinking", "thinking": "plan", "signature": giant },
                            { "type": "text", "text": "surviving answer" }
                        ]
                    }
                })
                .to_string(),
            ],
        );
        let claude_opening =
            read_opening_window(&claude_path, Vendor::Claude, &HistoryRequest::default())
                .expect("claude opening");
        let claude_texts: Vec<&str> = claude_opening
            .events
            .iter()
            .filter_map(|e| {
                e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(|v| v.as_str())
            })
            .collect();
        assert!(claude_texts.contains(&"surviving answer"));
        assert!(!claude_texts.contains(&"abandoned draft"));

        // Gemini / Antigravity transcript: opening window matches prompt + answer + tool pairing.
        let gemini_path = write(
            dir.path(),
            "gemini-opening.jsonl",
            &[
                serde_json::json!({
                    "step_index": 0, "source": "USER", "type": "USER_INPUT", "status": "DONE",
                    "created_at": iso(T), "content": "<USER_REQUEST>ship it</USER_REQUEST>"
                })
                .to_string(),
                serde_json::json!({
                    "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
                    "created_at": iso(T + 1), "model": "gemini",
                    "content": "shipped cleanly",
                    "tool_calls": [{ "name": "run_command", "args": { "cmd": giant } }]
                })
                .to_string(),
                serde_json::json!({
                    "step_index": 2, "source": "TOOL", "type": "GENERIC", "status": "DONE",
                    "created_at": iso(T + 2), "content": giant
                })
                .to_string(),
            ],
        );
        let gemini_opening =
            read_opening_window(&gemini_path, Vendor::Gemini, &HistoryRequest::default())
                .expect("gemini opening");
        assert!(gemini_opening.events.iter().any(|e| {
            e.event.kind == EventKind::UserMessage
                && e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(|v| v.as_str())
                    == Some("ship it")
        }));
        assert!(gemini_opening.events.iter().any(|e| {
            e.event.kind == EventKind::AssistantText
                && e.event
                    .data
                    .as_ref()
                    .and_then(|d| d.get("text"))
                    .and_then(|v| v.as_str())
                    == Some("shipped cleanly")
        }));
    }
}
