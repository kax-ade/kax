//! `packages/daemon/src/pty/ring.ts` — the late-joiner store for a PTY binding (design §7.4).
//!
//! §7.4 asks for "a server-side headless VT emulator maintaining screen state plus a bounded
//! scrollback ring, sending a snapshot then deltas". **This implements the ring and the sequence
//! tracking, and deliberately not the emulator.** The reason is the constraint that outranks it: a
//! snapshot shaped like a screen — cells, attributes, cursor — makes the daemon's protocol depend on
//! one renderer's model, and then has to be serialized *back* into bytes for every consumer that
//! owns a terminal already (`xterm.js`'s `write()`, a VS Code `Pseudoterminal`'s `onDidWrite`, a raw
//! stdout in `cadre attach`). A cell grid would be a rendering concern leaking into the daemon.
//!
//! So the snapshot is a **byte prefix chosen to be coherent**, which needs three things a naive
//! "replay everything retained" does not have:
//!
//! 1. **A boundary the screen agrees with.** Everything written before the last full-screen erase is
//!    invisible, so the snapshot starts there — but *only* once the stream has also established an
//!    absolute cursor position. An erase leaves the cursor where it was, so replaying from a bare
//!    `ESC[2J` puts the following text at column 0 in the joiner and wherever the cursor happened to
//!    be in the session. Requiring the cursor to be set makes the boundary self-contained; when it
//!    is not set, the older boundary stands, which only ever means replaying *more* bytes.
//! 2. **The terminal modes in effect at that boundary.** Alt screen, bracketed paste, cursor keys,
//!    mouse reporting and autowrap are sticky, and a terminal that missed `ESC[?7l` renders the
//!    following bytes differently. The state is captured *when the boundary is chosen*, not when the
//!    snapshot is taken, because the retained bytes replay every change made after it themselves.
//! 3. **Alt-screen bracketing.** `ESC[?1049h` hides the main screen, so it is a boundary;
//!    `ESC[?1049l` restores it, so the boundary reverts to whatever it was before the switch and the
//!    joiner replays through the whole episode. Its own terminal then saves and restores the same
//!    content.
//!
//! [`PtySnapshotBytes::truncated`] says when eviction has taken the chosen boundary away, so the
//! snapshot is a best effort rather than an exact reproduction.
//!
//! # Two shapes that changed, and one that did not
//!
//! - **The clock is `i64` epoch milliseconds rather than a `Date.now()` closure returning a
//!   `number`.** Same seam, same injection, and the age bound is driven by hand in the tests exactly
//!   as the TypeScript drives it.
//! - **`snapshot()` takes `&mut self`.** It always mutated — `evictAged` runs there, and that is
//!   load-bearing rather than incidental: a terminal that stopped producing output is precisely the
//!   case the age bound exists for, since nothing would call `append` again to expire the token
//!   somebody printed an hour ago. Rust makes the mutation visible in the signature; the TypeScript
//!   hides it.
//! - **The scanner is byte-for-byte the same state machine**, including the incremental carry across
//!   chunk boundaries. That is not a stylistic choice: a read boundary inside an escape sequence is
//!   routine, and the two sequences that matter most (a redraw's clear, an alt-screen switch) are
//!   exactly the ones a per-chunk scanner would miss.

use std::collections::VecDeque;
use std::sync::Arc;

/// 256 KiB: deep enough for a full TUI redraw plus scrollback, small enough to hold per session.
pub const DEFAULT_PTY_RING_BYTES: usize = 256 * 1024;

/// How long a chunk may be retained, when the caller asks for an age bound as well as a byte one.
///
/// **"No transcript" was misleading** (spec §7). There is no *conversation* transcript, but this
/// ring is retained output, and shell output routinely contains secrets: a printed token, a
/// `git remote` with credentials in the URL, an `env` dump. A byte bound alone retains those for as
/// long as the terminal stays quiet — which for a shell is most of the time, since nothing redraws
/// it while nobody is typing. So a shell's ring is bounded by bytes *and* age, and 5 minutes is the
/// window in which a snapshot is still describing the screen somebody is looking at rather than
/// something they ran before lunch.
///
/// Off by default (`None`), because an agent binding's ring is a *screen* whose bytes are the only
/// description of it: evicting them by age would blank a TUI that has simply not redrawn.
pub const DEFAULT_SHELL_RING_AGE_MS: i64 = 5 * 60_000;

/// Chunk-count ceiling, independent of the byte cap.
///
/// The byte cap alone is not a bound on bookkeeping: a stream of very small writes costs one entry
/// each while barely moving `retained`, and the newest chunk is always kept.
const MAX_CHUNKS: usize = 4096;

/// An unterminated CSI longer than this is not one; stop tracking it.
const MAX_PENDING_CSI: usize = 64;
/// An OSC string can legitimately be long (a window title is a full command line), but it cannot be
/// unbounded: without a cap, a truncated OSC — no BEL, no ST — would leave the scanner inside a
/// string forever and every later clear and mode change would be invisible.
const MAX_PENDING_OSC: usize = 4096;

const ESC: u8 = 0x1b;
const CSI_INTRO: u8 = b'[';
const OSC_INTRO: u8 = b']';
const PRIVATE: u8 = b'?';
const BEL: u8 = 0x07;
const BACKSLASH: u8 = b'\\';
const ED: u8 = b'J';
const CUP: u8 = b'H';
/// The same operation as [`CUP`] under a different final byte.
const HVP: u8 = b'f';
const SET: u8 = b'h';
const RESET: u8 = b'l';
const ALT_SCREEN: i64 = 1049;

/// Epoch milliseconds. Injected so the age bound is testable without waiting for it.
pub type RingClock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// What [`PtyRing::snapshot`] hands a late joiner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PtySnapshotBytes {
    /// Mode preamble followed by the retained bytes since the chosen boundary.
    pub bytes: Vec<u8>,
    /// Sequence number of the last chunk folded in; the next frame a client expects is `seq + 1`.
    pub seq: i64,
    /// True when the ring dropped bytes the snapshot would otherwise have started from.
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScanState {
    Ground,
    Esc,
    Csi,
    Osc,
    OscEsc,
}

/// A boundary and the sticky mode state that was in effect when it was chosen.
#[derive(Clone, Debug)]
struct Boundary {
    at: u64,
    modes: Vec<(i64, bool)>,
}

struct Chunk {
    bytes: Vec<u8>,
    at: i64,
}

/// How a ring is bounded, and by what clock.
#[derive(Clone)]
pub struct PtyRingOptions {
    /// Retained bytes. Default [`DEFAULT_PTY_RING_BYTES`].
    pub limit_bytes: usize,
    /// Retained age. `None` — the default — is no age bound; see [`DEFAULT_SHELL_RING_AGE_MS`] for
    /// who wants one.
    pub max_age_ms: Option<i64>,
    pub now: RingClock,
}

impl std::fmt::Debug for PtyRingOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtyRingOptions")
            .field("limit_bytes", &self.limit_bytes)
            .field("max_age_ms", &self.max_age_ms)
            .finish_non_exhaustive()
    }
}

impl Default for PtyRingOptions {
    fn default() -> Self {
        Self {
            limit_bytes: DEFAULT_PTY_RING_BYTES,
            max_age_ms: None,
            now: Arc::new(|| chrono::Utc::now().timestamp_millis()),
        }
    }
}

pub struct PtyRing {
    chunks: VecDeque<Chunk>,
    retained: usize,
    next_seq: i64,
    /// Absolute offset (in bytes ever appended) of the first byte still retained.
    first_abs: u64,
    /// Total bytes ever appended — the absolute position just past the newest byte.
    total_abs: u64,
    /// The boundary in force. `at: 0` means "the beginning of the stream".
    boundary: Boundary,
    /// A clear or alt-screen switch that has not yet been confirmed by an absolute cursor position.
    /// Promoted to [`Self::boundary`] when one arrives, discarded when printable output arrives
    /// first.
    candidate: Option<Boundary>,
    /// The boundary to return to when the alternate screen is left.
    before_alt: Option<Boundary>,

    // Scanner state, carried across chunk boundaries: an escape sequence is routinely split by a
    // read.
    state: ScanState,
    sequence_start_abs: u64,
    params: String,
    private_mode: bool,
    pending_length: usize,
    /// DEC private modes in the order they were **first** seen, each holding its latest value. A
    /// `Vec` and not a map for the reason [`crate::state::OrderedMap`] is one: the order is
    /// observable (it is the order the preamble replays them in) and both a hash map and a B-tree
    /// would quietly substitute a different rule.
    modes: Vec<(i64, bool)>,

    limit_bytes: usize,
    max_age_ms: Option<i64>,
    now: RingClock,
}

impl std::fmt::Debug for PtyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PtyRing")
            .field("seq", &self.seq())
            .field("retained", &self.retained)
            .field("chunks", &self.chunks.len())
            .field("boundary_at", &self.boundary.at)
            .finish_non_exhaustive()
    }
}

impl Default for PtyRing {
    fn default() -> Self {
        Self::new(PtyRingOptions::default())
    }
}

impl PtyRing {
    #[must_use]
    pub fn new(options: PtyRingOptions) -> Self {
        Self {
            chunks: VecDeque::new(),
            retained: 0,
            next_seq: 0,
            first_abs: 0,
            total_abs: 0,
            boundary: Boundary {
                at: 0,
                modes: Vec::new(),
            },
            candidate: None,
            before_alt: None,
            state: ScanState::Ground,
            sequence_start_abs: 0,
            params: String::new(),
            private_mode: false,
            pending_length: 0,
            modes: Vec::new(),
            limit_bytes: options.limit_bytes,
            max_age_ms: options.max_age_ms,
            now: options.now,
        }
    }

    /// A ring bounded by bytes and nothing else — the shape most call sites want.
    #[must_use]
    pub fn with_limit(limit_bytes: usize) -> Self {
        Self::new(PtyRingOptions {
            limit_bytes,
            ..PtyRingOptions::default()
        })
    }

    /// Forget everything retained, keeping the sequence numbering.
    ///
    /// Called on close and on revocation (spec §7). Keeping `next_seq` is what makes it safe: a
    /// subscriber that is still attached sees the numbering continue rather than restart, so a
    /// post-clear frame cannot be mistaken for one it already rendered.
    pub fn clear(&mut self) {
        self.first_abs += self.retained as u64;
        self.retained = 0;
        self.chunks.clear();
        // The boundary is now level with everything retained, which is deliberately *not* the
        // `truncated` case: there is nothing left to replay and nothing was dropped from under a
        // boundary a viewer could have used. A snapshot after a clear is an empty screen, honestly.
        self.boundary = Boundary {
            at: self.first_abs,
            modes: Vec::new(),
        };
        self.candidate = None;
        self.before_alt = None;
    }

    /// Sequence number of the newest chunk, or -1 before anything has been appended.
    #[must_use]
    pub fn seq(&self) -> i64 {
        self.next_seq - 1
    }

    #[must_use]
    pub fn bytes_retained(&self) -> usize {
        self.retained
    }

    #[must_use]
    pub fn chunk_count(&self) -> usize {
        self.chunks.len()
    }

    /// DEC private modes and their current state, in the order they were first seen. Exposed for
    /// tests.
    #[must_use]
    pub fn mode_state(&self) -> Vec<(i64, bool)> {
        self.modes.clone()
    }

    /// Absolute offset the next snapshot will start from. Exposed for tests.
    #[must_use]
    pub fn boundary_at(&self) -> u64 {
        self.boundary.at
    }

    /// Bytes accumulated for the escape sequence currently being parsed.
    ///
    /// Exposed because it is the only externally visible statement of what the length caps are
    /// *for*: recovery from a malformed sequence is provided by the ESC restart, so the caps exist
    /// to stop an unterminated CSI or OSC accumulating parameters without bound.
    #[must_use]
    pub fn pending_sequence_bytes(&self) -> usize {
        if self.state == ScanState::Ground {
            0
        } else {
            self.pending_length
        }
    }

    /// Append a chunk of terminal output. Returns the sequence number assigned to it.
    pub fn append(&mut self, chunk: &[u8]) -> i64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.scan(chunk);
        let at = (self.now)();
        self.chunks.push_back(Chunk {
            bytes: chunk.to_vec(),
            at,
        });
        self.retained += chunk.len();
        self.total_abs += chunk.len() as u64;
        self.evict();
        seq
    }

    pub fn snapshot(&mut self) -> PtySnapshotBytes {
        // Age is evicted here as well as on append, because a terminal that stopped producing output
        // is exactly the case the age bound exists for: nothing would call `append` again to expire
        // the token somebody printed an hour ago, and `snapshot` is the only path that would hand it
        // out.
        self.evict_aged();
        let truncated = self.boundary.at < self.first_abs;
        let from = self.boundary.at.max(self.first_abs);
        // At an intact boundary the retained bytes replay every mode change made after it, so the
        // preamble is the state *there*. When the boundary was evicted there is no such guarantee
        // and the current state is the best available answer — which is what `truncated` is warning
        // about.
        let mut bytes = mode_preamble(if truncated {
            &self.modes
        } else {
            &self.boundary.modes
        });
        let mut cursor = self.first_abs;
        for chunk in &self.chunks {
            let end = cursor + chunk.bytes.len() as u64;
            if end > from {
                let skip = from.saturating_sub(cursor) as usize;
                bytes.extend_from_slice(&chunk.bytes[skip.min(chunk.bytes.len())..]);
            }
            cursor = end;
        }
        PtySnapshotBytes {
            bytes,
            seq: self.seq(),
            truncated,
        }
    }

    fn evict(&mut self) {
        while (self.retained > self.limit_bytes || self.chunks.len() > MAX_CHUNKS)
            && self.chunks.len() > 1
        {
            if !self.drop_oldest() {
                return;
            }
        }
        self.evict_aged();
    }

    /// Drop everything older than the age bound — **including the newest chunk**, unlike the byte
    /// cap.
    ///
    /// The byte cap keeps one chunk because a ring emptied by size still describes a screen, and a
    /// snapshot of nothing is worse than a snapshot of the last write. Age is the opposite argument:
    /// the bound exists so that retained output stops being retained, and a "keep at least one"
    /// exception would keep the last line of an `env` dump indefinitely, which is the one line most
    /// likely to be the secret.
    fn evict_aged(&mut self) {
        let Some(max_age_ms) = self.max_age_ms else {
            return;
        };
        let cutoff = (self.now)() - max_age_ms;
        while self.chunks.front().is_some_and(|chunk| chunk.at <= cutoff) {
            if !self.drop_oldest() {
                return;
            }
        }
    }

    fn drop_oldest(&mut self) -> bool {
        let Some(dropped) = self.chunks.pop_front() else {
            return false;
        };
        self.retained -= dropped.bytes.len();
        self.first_abs += dropped.bytes.len() as u64;
        true
    }

    /// Byte-wise scan for the two things a coherent snapshot needs. Incremental on purpose: chunk
    /// boundaries fall inside escape sequences constantly, and a scanner that restarted per chunk
    /// would miss exactly the sequences that matter most (a redraw's clear, an alt-screen switch).
    ///
    /// OSC strings are skipped rather than scanned, because a terminal in an OSC string consumes
    /// bytes until BEL or ST — so what looks like an erase in a window title is title *text* to the
    /// renderer, and the ring must agree with the renderer about where sequences begin.
    fn scan(&mut self, chunk: &[u8]) {
        let base = self.total_abs;
        for (i, byte) in chunk.iter().copied().enumerate() {
            let at = base + i as u64;
            match self.state {
                ScanState::Ground => {
                    if byte == ESC {
                        self.begin_sequence(at);
                    } else if byte >= 0x20 {
                        // printable output before a cursor set
                        self.candidate = None;
                    }
                }
                ScanState::Esc => {
                    self.pending_length += 1;
                    if byte == CSI_INTRO {
                        self.state = ScanState::Csi;
                        self.params.clear();
                        self.private_mode = false;
                    } else if byte == OSC_INTRO {
                        self.state = ScanState::Osc;
                    } else if byte == ESC {
                        // A fresh ESC restarts the sequence rather than being consumed as its
                        // second byte.
                        self.begin_sequence(at);
                    } else {
                        self.state = ScanState::Ground;
                    }
                }
                ScanState::Csi => {
                    self.pending_length += 1;
                    if byte == ESC {
                        // An ESC aborts the CSI *and* starts the next one. Dropping to ground
                        // without reprocessing it would swallow the sequence that follows —
                        // routinely the clear.
                        self.begin_sequence(at);
                    } else if self.pending_length > MAX_PENDING_CSI {
                        self.state = ScanState::Ground;
                    } else if byte == PRIVATE && self.params.is_empty() {
                        self.private_mode = true;
                    } else if byte.is_ascii_digit() || byte == b';' {
                        self.params.push(byte as char);
                    } else if (0x40..=0x7e).contains(&byte) {
                        self.finish_csi(byte);
                        self.state = ScanState::Ground;
                    } else if byte < 0x20 {
                        // A control character aborts the sequence, exactly as a real terminal
                        // treats it.
                        self.state = ScanState::Ground;
                    }
                }
                ScanState::Osc => {
                    self.pending_length += 1;
                    if byte == BEL {
                        self.state = ScanState::Ground;
                    } else if byte == ESC {
                        self.state = ScanState::OscEsc;
                    } else if self.pending_length > MAX_PENDING_OSC {
                        self.state = ScanState::Ground;
                    }
                }
                ScanState::OscEsc => {
                    self.pending_length += 1;
                    // `ESC \` is ST and ends the string; a second ESC could still begin one, so
                    // stay here.
                    if byte == BACKSLASH {
                        self.state = ScanState::Ground;
                    } else if byte != ESC {
                        self.state = ScanState::Osc;
                    }
                }
            }
        }
    }

    fn begin_sequence(&mut self, at: u64) {
        self.state = ScanState::Esc;
        self.sequence_start_abs = at;
        self.pending_length = 1;
    }

    fn finish_csi(&mut self, final_byte: u8) {
        let values: Vec<i64> = self
            .params
            .split(';')
            .map(|part| {
                if part.is_empty() {
                    0
                } else {
                    part.parse::<i64>().unwrap_or(0)
                }
            })
            .collect();
        if self.private_mode && (final_byte == SET || final_byte == RESET) {
            let set = final_byte == SET;
            for mode in values {
                set_mode(&mut self.modes, mode, set);
                if mode != ALT_SCREEN {
                    continue;
                }
                if set {
                    self.enter_alt_screen();
                } else {
                    self.leave_alt_screen();
                }
            }
            return;
        }
        if self.private_mode {
            return;
        }
        // An absolute cursor position is what makes a pending clear replayable: it is the byte that
        // tells the joiner's terminal where the following output goes.
        if final_byte == CUP || final_byte == HVP {
            if let Some(candidate) = self.candidate.take() {
                self.boundary = candidate;
            }
            return;
        }
        // `ESC[2J` erases the display. `ESC[3J` erases *saved* lines (xterm) and leaves the screen
        // alone, so it is not a boundary — treating it as one would drop bytes that are still on
        // screen.
        if final_byte == ED && values.contains(&2) {
            self.candidate = Some(Boundary {
                at: self.sequence_start_abs,
                modes: self.modes.clone(),
            });
        }
    }

    /// Entering the alternate screen hides the main one, so it is a boundary — pending a cursor set.
    fn enter_alt_screen(&mut self) {
        if self.before_alt.is_none() {
            self.before_alt = Some(self.boundary.clone());
        }
        self.candidate = Some(Boundary {
            at: self.sequence_start_abs,
            modes: self.modes.clone(),
        });
    }

    /// Leaving it restores the main screen's contents, which only the bytes *before* the switch
    /// describe — so the boundary reverts and a joiner replays through the whole alt-screen episode.
    /// Its terminal saves and restores the same content, so the result matches; the alternative
    /// (starting at the switch) renders the restored screen as blank while every other viewer sees
    /// it.
    fn leave_alt_screen(&mut self) {
        let Some(before) = self.before_alt.take() else {
            return;
        };
        self.boundary = before;
        self.candidate = None;
    }
}

/// Set a mode, keeping the position it was **first** seen at. `Map.set` semantics, by hand.
fn set_mode(modes: &mut Vec<(i64, bool)>, mode: i64, set: bool) {
    match modes.iter_mut().find(|(existing, _)| *existing == mode) {
        Some(slot) => slot.1 = set,
        None => modes.push((mode, set)),
    }
}

/// `ESC[?<n>h` / `ESC[?<n>l` for every mode whose state was ever set, in observation order.
///
/// Resets are replayed as well as sets: some modes (autowrap, `ESC[?7h`) are *on* by default, so a
/// stream that turned one off must say so or the joiner renders with it on. Replaying a mode the
/// body also sets is harmless — they are idempotent.
fn mode_preamble(modes: &[(i64, bool)]) -> Vec<u8> {
    let mut out = Vec::new();
    for (mode, set) in modes {
        out.extend_from_slice(format!("\u{1b}[?{mode}{}", if *set { 'h' } else { 'l' }).as_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const E: &str = "\u{1b}";

    fn text(bytes: &[u8]) -> String {
        String::from_utf8_lossy(bytes).into_owned()
    }

    /// Feed a stream to the ring one chunk at a time, as a PTY read loop would.
    fn fill(ring: &mut PtyRing, chunks: &[&str]) {
        for chunk in chunks {
            ring.append(chunk.as_bytes());
        }
    }

    /// A clock a test moves by hand, plus the ring options that read it.
    fn clocked(
        limit_bytes: usize,
        max_age_ms: Option<i64>,
    ) -> (PtyRing, Arc<std::sync::Mutex<i64>>) {
        let now = Arc::new(std::sync::Mutex::new(1_000_i64));
        let read = Arc::clone(&now);
        let ring = PtyRing::new(PtyRingOptions {
            limit_bytes,
            max_age_ms,
            now: Arc::new(move || *read.lock().unwrap()),
        });
        (ring, now)
    }

    #[test]
    fn numbers_chunks_from_zero_and_reports_the_newest() {
        let mut ring = PtyRing::default();
        assert_eq!(ring.seq(), -1);
        assert_eq!(ring.append(b"a"), 0);
        assert_eq!(ring.append(b"b"), 1);
        assert_eq!(ring.seq(), 1);
        assert_eq!(ring.snapshot().seq, 1);
    }

    #[test]
    fn starts_the_snapshot_at_the_last_full_screen_clear_not_at_the_beginning() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &["scrolled away", &format!("{E}[2J{E}[1;1H"), "on screen"],
        );
        // Everything before the erase has left the screen, so replaying it would show a joiner
        // history that the viewer beside them cannot see.
        assert_eq!(
            text(&ring.snapshot().bytes),
            format!("{E}[2J{E}[1;1Hon screen")
        );
    }

    #[test]
    fn waits_for_the_cursor_to_be_placed_before_trusting_a_clear_as_a_boundary() {
        let mut bare = PtyRing::default();
        fill(&mut bare, &["abc", &format!("{E}[2J"), "x"]);
        assert_eq!(text(&bare.snapshot().bytes), format!("abc{E}[2Jx"));
        assert_eq!(bare.boundary_at(), 0);

        let mut placed = PtyRing::default();
        fill(
            &mut placed,
            &["abc", &format!("{E}[2J"), &format!("{E}[4;7H"), "x"],
        );
        assert_eq!(text(&placed.snapshot().bytes), format!("{E}[2J{E}[4;7Hx"));
    }

    #[test]
    fn does_not_treat_an_erase_of_the_scrollback_as_a_screen_clear() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &["still visible", &format!("{E}[3J{E}[1;1H"), "more"],
        );
        assert!(text(&ring.snapshot().bytes).contains("still visible"));
    }

    #[test]
    fn treats_entering_the_alternate_screen_as_a_boundary_too() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                "main screen text",
                &format!("{E}[?1049h"),
                &format!("{E}[1;1H"),
                "TUI",
            ],
        );
        let snapshot = text(&ring.snapshot().bytes);
        assert!(snapshot.contains(&format!("{E}[?1049h")));
        assert!(!snapshot.contains("main screen text"));
    }

    #[test]
    fn goes_back_to_the_pre_alt_boundary_when_the_alternate_screen_is_left() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                &format!("{E}[2J{E}[1;1H"),
                "main content",
                &format!("{E}[?1049h"),
                &format!("{E}[1;1H"),
                "TUI",
            ],
        );
        assert!(!text(&ring.snapshot().bytes).contains("main content"));
        fill(&mut ring, &[&format!("{E}[?1049l")]);
        let snapshot = text(&ring.snapshot().bytes);
        assert!(snapshot.contains("main content"));
        assert!(snapshot.contains(&format!("{E}[?1049h")));
        assert!(snapshot.contains(&format!("{E}[?1049l")));
    }

    #[test]
    fn replays_the_sticky_modes_in_effect_including_ones_that_were_turned_off() {
        let mut ring = PtyRing::default();
        // 7 (autowrap) is on by default, so a stream that turned it off must say so or the joiner
        // wraps.
        fill(
            &mut ring,
            &[
                &format!("{E}[?2004h{E}[?7l"),
                &format!("{E}[2J{E}[1;1H"),
                "body",
            ],
        );
        let snapshot = text(&ring.snapshot().bytes);
        assert!(snapshot.starts_with(&format!("{E}[?2004h{E}[?7l")));
        assert_eq!(ring.mode_state(), vec![(2004, true), (7, false)]);
    }

    #[test]
    fn replays_the_modes_as_they_were_at_the_boundary_not_as_they_are_now() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                &format!("{E}[2J{E}[1;1H"),
                "written with wrap on",
                &format!("{E}[?7l"),
                "and off after",
            ],
        );
        let snapshot = text(&ring.snapshot().bytes);
        assert!(snapshot.starts_with(&format!("{E}[2J")));
        // The reset is in the body where it belongs, and not hoisted in front of the earlier text.
        assert!(
            snapshot.find(&format!("{E}[?7l")) > snapshot.find("written with wrap on"),
            "the reset was hoisted in front of text written before it: {snapshot:?}"
        );
        assert_eq!(ring.mode_state(), vec![(7, false)]);
    }

    #[test]
    fn tracks_the_latest_state_of_a_mode_that_was_toggled() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[&format!("{E}[?25l"), "x", &format!("{E}[?25h")],
        );
        assert_eq!(ring.mode_state(), vec![(25, true)]);
    }

    #[test]
    fn reassembles_an_escape_sequence_split_across_chunks() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                "before",
                &format!("{E}["),
                "2",
                "J",
                &format!("{E}[1;1H"),
                "after",
            ],
        );
        assert_eq!(text(&ring.snapshot().bytes), format!("{E}[2J{E}[1;1Hafter"));
        let mut split = PtyRing::default();
        fill(&mut split, &["x", &format!("{E}[?10"), "49h", "TUI"]);
        assert_eq!(split.mode_state(), vec![(1049, true)]);
    }

    #[test]
    fn restarts_on_an_esc_that_interrupts_a_sequence_rather_than_swallowing_the_next_one() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                "before",
                &format!("{E}[1;"),
                &format!("{E}[2J{E}[1;1H"),
                "after",
            ],
        );
        assert_eq!(text(&ring.snapshot().bytes), format!("{E}[2J{E}[1;1Hafter"));
    }

    #[test]
    fn recovers_from_an_osc_string_that_is_never_terminated() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                &format!("{E}]0;{}", "a".repeat(5000)),
                &format!("{E}[2J{E}[1;1H"),
                "after",
            ],
        );
        assert_eq!(text(&ring.snapshot().bytes), format!("{E}[2J{E}[1;1Hafter"));
    }

    #[test]
    fn ends_an_osc_on_a_string_terminator_that_follows_a_stray_esc() {
        let mut ring = PtyRing::default();
        fill(
            &mut ring,
            &[
                &format!("{E}]0;title{E}{E}\\"),
                &format!("{E}[2J{E}[1;1H"),
                "after",
            ],
        );
        assert_eq!(text(&ring.snapshot().bytes), format!("{E}[2J{E}[1;1Hafter"));
    }

    #[test]
    fn bounds_its_bookkeeping_as_well_as_its_bytes() {
        let mut ring = PtyRing::with_limit(64 * 1024);
        for _ in 0..6000 {
            ring.append(b".");
        }
        // A stream of one-byte writes stays far under the byte cap while costing an entry each.
        assert!(ring.bytes_retained() < 64 * 1024);
        assert!(ring.chunk_count() <= MAX_CHUNKS);
    }

    #[test]
    fn does_not_read_the_inside_of_an_osc_string_as_a_control_sequence() {
        let mut ring = PtyRing::default();
        // ConPTY sets the window title on every command. A terminal in an OSC string consumes bytes
        // until BEL or ST, so what looks like an erase in there is *title text* to the renderer.
        fill(
            &mut ring,
            &[
                "keep me",
                &format!("{E}]0;title {E}[2J still title\u{7}"),
                "and me",
            ],
        );
        let snapshot = text(&ring.snapshot().bytes);
        assert!(snapshot.contains("keep me"));
        assert!(snapshot.contains("and me"));
    }

    #[test]
    fn abandons_a_runaway_sequence_rather_than_accumulating_it_forever() {
        let mut ring = PtyRing::default();
        fill(&mut ring, &[&format!("{E}[{}", "1;".repeat(5000))]);
        assert!(ring.pending_sequence_bytes() <= MAX_PENDING_CSI + 1);
        let mut osc = PtyRing::default();
        fill(&mut osc, &[&format!("{E}]0;{}", "a".repeat(50_000))]);
        assert!(osc.pending_sequence_bytes() <= MAX_PENDING_OSC + 1);
        // And the clear that follows is still found.
        fill(&mut ring, &[&format!("{E}[2J{E}[1;1H"), "ok"]);
        assert_eq!(text(&ring.snapshot().bytes), format!("{E}[2J{E}[1;1Hok"));
    }

    #[test]
    fn bounds_what_it_retains_and_says_so_when_the_boundary_was_evicted() {
        let mut ring = PtyRing::with_limit(16);
        fill(
            &mut ring,
            &[&format!("{E}[2J"), "aaaaaaaa", "bbbbbbbb", "cccccccc"],
        );
        assert!(ring.bytes_retained() <= 16);
        let snapshot = ring.snapshot();
        assert!(snapshot.truncated);
        assert!(!text(&snapshot.bytes).contains("aaaaaaaa"));
    }

    #[test]
    fn reports_an_intact_snapshot_as_not_truncated() {
        let mut ring = PtyRing::with_limit(1024);
        fill(&mut ring, &[&format!("{E}[2J"), "small"]);
        assert!(!ring.snapshot().truncated);
    }

    #[test]
    fn keeps_the_newest_chunk_even_when_it_alone_exceeds_the_cap() {
        let mut ring = PtyRing::with_limit(4);
        fill(&mut ring, &["aaaa", "a much longer chunk"]);
        assert!(text(&ring.snapshot().bytes).contains("a much longer chunk"));
    }

    #[test]
    fn hands_an_empty_snapshot_to_a_viewer_who_arrives_before_any_output() {
        let mut ring = PtyRing::default();
        let snapshot = ring.snapshot();
        assert_eq!(
            (snapshot.seq, snapshot.bytes.len(), snapshot.truncated),
            (-1, 0, false)
        );
    }

    // ------------------------------------------------------- age bound (shell)

    #[test]
    fn evicts_everything_older_than_the_bound_even_when_the_terminal_has_gone_quiet() {
        let (mut ring, now) = clocked(DEFAULT_PTY_RING_BYTES, Some(5_000));
        ring.append(b"export TOKEN=sk-secret");
        assert!(text(&ring.snapshot().bytes).contains("sk-secret"));
        // Quiet, and nothing appends again — exactly the case a byte cap cannot reach, because
        // eviction there only ever happens on the *next* write.
        *now.lock().unwrap() += 5_001;
        assert_eq!(text(&ring.snapshot().bytes), "");
        assert_eq!(ring.bytes_retained(), 0);
    }

    #[test]
    fn keeps_what_is_still_inside_the_window() {
        let (mut ring, now) = clocked(DEFAULT_PTY_RING_BYTES, Some(5_000));
        ring.append(b"old");
        *now.lock().unwrap() += 4_000;
        ring.append(b"new");
        *now.lock().unwrap() += 1_500; // "old" is 5.5s, "new" is 1.5s
        assert_eq!(text(&ring.snapshot().bytes), "new");
    }

    #[test]
    fn drops_even_the_newest_chunk_unlike_the_byte_cap() {
        let (mut ring, now) = clocked(4, Some(1_000));
        ring.append(b"a much longer chunk than the byte cap");
        assert_eq!(ring.chunk_count(), 1);
        *now.lock().unwrap() += 1_001;
        ring.snapshot();
        assert_eq!(ring.chunk_count(), 0);
    }

    #[test]
    fn has_no_age_bound_unless_one_is_asked_for() {
        let (mut ring, now) = clocked(DEFAULT_PTY_RING_BYTES, None);
        ring.append(b"still on screen");
        *now.lock().unwrap() += 60 * 60_000;
        assert_eq!(text(&ring.snapshot().bytes), "still on screen");
    }

    // ------------------------------------------------------------------ clear

    #[test]
    fn clear_forgets_the_retained_bytes_while_keeping_the_numbering() {
        let mut ring = PtyRing::default();
        ring.append(b"export TOKEN=sk-secret");
        ring.clear();
        assert_eq!(text(&ring.snapshot().bytes), "");
        assert_eq!(ring.bytes_retained(), 0);
        // The numbering continues, so a subscriber that is still attached cannot mistake a
        // post-clear frame for one it has already rendered.
        assert_eq!(ring.append(b"after"), 1);
        assert_eq!(text(&ring.snapshot().bytes), "after");
    }

    #[test]
    fn clear_is_idempotent_and_reports_the_empty_screen_as_intact() {
        let mut ring = PtyRing::default();
        ring.append(format!("{E}[2J{E}[H").as_bytes());
        ring.append(b"secret");
        ring.clear();
        ring.clear();
        // Not `truncated`: nothing was dropped from under a boundary anybody could still use, so
        // the honest report is an intact (empty) screen. The TypeScript's test *name* says the
        // opposite of what its own assertion checks — see the defect list in the port notes.
        assert!(!ring.snapshot().truncated);
        ring.append(b"x");
        assert_eq!(text(&ring.snapshot().bytes), "x");
    }

    // ------------------------------------------- a late joiner renders the same screen (§7.4, §9)

    /// A screen model, **in the test only**.
    ///
    /// §9 asks that "a viewer joining mid-turn renders the same screen as one attached from the
    /// start", which is a claim about what a terminal does with the bytes — so proving it needs *a*
    /// terminal. The daemon deliberately has none (see the module header), so the reference emulator
    /// lives here: enough of VT to place text, move the cursor, erase, and switch screens. Its job
    /// is to be a second, independent reading of the same stream, not to be complete.
    struct Screen {
        grid: Vec<Vec<char>>,
        alt: Option<Vec<Vec<char>>>,
        row: usize,
        col: usize,
        cols: usize,
        rows: usize,
        /// DECAWM (`ESC[?7h`/`l`), on by default — a sticky mode whose effect is visible in output.
        wrap: bool,
    }

    impl Screen {
        fn new() -> Self {
            Self {
                grid: blank(20, 5),
                alt: None,
                row: 0,
                col: 0,
                cols: 20,
                rows: 5,
                wrap: true,
            }
        }

        fn render(&self) -> String {
            self.grid
                .iter()
                .map(|line| line.iter().collect::<String>().trim_end().to_string())
                .collect::<Vec<_>>()
                .join("\n")
        }

        fn write(&mut self, data: &[u8]) {
            let source: Vec<char> = String::from_utf8_lossy(data).chars().collect();
            let mut i = 0;
            while i < source.len() {
                let ch = source[i];
                if ch == '\r' {
                    self.col = 0;
                    i += 1;
                    continue;
                }
                if ch == '\n' {
                    self.row = (self.row + 1).min(self.rows - 1);
                    i += 1;
                    continue;
                }
                if ch != '\u{1b}' {
                    self.put(ch);
                    i += 1;
                    continue;
                }
                match parse_csi(&source[i..]) {
                    None => {
                        i += 1;
                    }
                    Some((params, final_ch, len)) => {
                        i += len;
                        self.csi(&params, final_ch);
                    }
                }
            }
        }

        fn csi(&mut self, params: &str, final_ch: char) {
            let is_private = params.starts_with('?');
            let body = if is_private { &params[1..] } else { params };
            let values: Vec<i64> = body
                .split(';')
                .map(|p| {
                    if p.is_empty() {
                        0
                    } else {
                        p.parse().unwrap_or(0)
                    }
                })
                .collect();
            if is_private && (final_ch == 'h' || final_ch == 'l') {
                if values.contains(&7) {
                    self.wrap = final_ch == 'h';
                }
                if !values.contains(&1049) {
                    return;
                }
                if final_ch == 'h' && self.alt.is_none() {
                    self.alt = Some(std::mem::replace(
                        &mut self.grid,
                        blank(self.cols, self.rows),
                    ));
                    self.row = 0;
                    self.col = 0;
                } else if final_ch == 'l' {
                    if let Some(main) = self.alt.take() {
                        self.grid = main;
                    }
                }
                return;
            }
            if final_ch == 'J' && (values.contains(&2) || values.contains(&3)) {
                self.grid = blank(self.cols, self.rows);
                return;
            }
            if final_ch == 'H' {
                self.row =
                    (values.first().copied().unwrap_or(1).max(1) as usize - 1).min(self.rows - 1);
                self.col =
                    (values.get(1).copied().unwrap_or(1).max(1) as usize - 1).min(self.cols - 1);
            }
        }

        fn put(&mut self, ch: char) {
            if self.col >= self.cols {
                if self.wrap {
                    self.col = 0;
                    self.row = (self.row + 1).min(self.rows - 1);
                } else {
                    // overwrite the last column, as a real terminal does
                    self.col = self.cols - 1;
                }
            }
            self.grid[self.row][self.col] = ch;
            self.col += 1;
        }
    }

    /// `^\u{1b}\[([?0-9;]*)([A-Za-z])`, by hand — the emulator's own reading of a sequence.
    fn parse_csi(source: &[char]) -> Option<(String, char, usize)> {
        if source.first() != Some(&'\u{1b}') || source.get(1) != Some(&'[') {
            return None;
        }
        let mut params = String::new();
        let mut i = 2;
        while let Some(&ch) = source.get(i) {
            if ch == '?' || ch == ';' || ch.is_ascii_digit() {
                params.push(ch);
                i += 1;
            } else if ch.is_ascii_alphabetic() {
                return Some((params, ch, i + 1));
            } else {
                return None;
            }
        }
        None
    }

    fn blank(cols: usize, rows: usize) -> Vec<Vec<char>> {
        vec![vec![' '; cols]; rows]
    }

    /// The stream a session produced: a first screen, a redraw, and work after it.
    fn stream() -> Vec<String> {
        vec![
            format!("{E}[?2004h"),
            format!("{E}[2J{E}[1;1H"),
            "welcome to the old screen".to_string(),
            format!("{E}[2J{E}[1;1H"),
            "prompt> ".to_string(),
            format!("{E}[2;1Hthinking"),
            format!("{E}[3;1Hdone"),
        ]
    }

    #[test]
    fn a_late_joiner_matches_a_viewer_attached_from_the_start() {
        let mut from_start = Screen::new();
        let mut ring = PtyRing::default();
        for chunk in stream() {
            ring.append(chunk.as_bytes());
            from_start.write(chunk.as_bytes());
        }
        let mut joiner = Screen::new();
        joiner.write(&ring.snapshot().bytes);
        assert_eq!(joiner.render(), from_start.render());
        // And the screen is a screen, not a replay: the pre-redraw content is gone from both.
        assert!(!from_start.render().contains("old screen"));
        assert!(joiner.render().contains("prompt>"));
    }

    #[test]
    fn a_late_joiner_stays_in_step_when_it_joins_mid_turn() {
        let mut from_start = Screen::new();
        let mut ring = PtyRing::default();
        let all = stream();
        for chunk in &all[..5] {
            ring.append(chunk.as_bytes());
            from_start.write(chunk.as_bytes());
        }
        let mut joiner = Screen::new();
        let snapshot = ring.snapshot();
        joiner.write(&snapshot.bytes);
        for chunk in &all[5..] {
            let seq = ring.append(chunk.as_bytes());
            assert!(seq > snapshot.seq);
            joiner.write(chunk.as_bytes());
            from_start.write(chunk.as_bytes());
        }
        assert_eq!(joiner.render(), from_start.render());
    }

    #[test]
    fn a_late_joiner_renders_in_the_sticky_mode_the_session_set_even_after_eviction() {
        let mut from_start = Screen::new();
        // A ring small enough that the mode change itself is evicted. The preamble is then the
        // *only* carrier of the mode, and a bare byte replay renders the following text differently
        // — here, a long line wraps in the joiner and does not in the session it mirrors.
        let mut ring = PtyRing::with_limit(24);
        let chunks = [
            format!("{E}[?7l"),
            format!("{E}[1;1H"),
            "a line much longer than twenty columns".to_string(),
        ];
        for chunk in &chunks {
            ring.append(chunk.as_bytes());
            from_start.write(chunk.as_bytes());
        }
        assert!(ring.snapshot().truncated);
        let mut joiner = Screen::new();
        let bytes = ring.snapshot().bytes;
        joiner.write(&bytes);
        assert_eq!(joiner.render(), from_start.render());
        // And the render really does depend on the mode: with wrap on, the text spills onto a
        // second row.
        assert_eq!(
            from_start
                .render()
                .lines()
                .filter(|l| !l.is_empty())
                .count(),
            1,
            "the reference emulator did not honour DECAWM, so this test proves nothing"
        );
    }
}
