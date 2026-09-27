//! The terminal byte channel — `packages/daemon/src/pty/{ring,bridge}.ts`, plus the two helpers the
//! `pty.*` command paths need.
//!
//! # Reading order
//!
//! 1. [`ring`] — why a snapshot is a *byte prefix chosen to be coherent* rather than a screen model,
//!    and the three things that choice needs.
//! 2. [`bridge`] — the fan-out, the coalescer, the activity edge, and the backpressure policy.
//! 3. [`is_terminal_report_only`] — why a terminal answering the program is not a person typing, and
//!    what a lying client can and cannot buy with it.
//! 4. [`classify_pty_input`] — the one answer whose *shape* settles nothing, because a keyboard
//!    spells it too, and what the daemon looks at instead (issue #295).
//!
//! # Where these two helpers "should" live
//!
//! In TypeScript `isTerminalReportOnly` and `ptyStreamRequestId` are in `@cadre/protocol`, because
//! the browser client imports the first for an end-to-end assertion. The Rust protocol crate carries
//! the generated artifact plus one hand-written module (`binding`), and nothing in this workspace
//! outside the daemon consumes either helper — so they are here, next to their only caller, rather
//! than in a crate whose boundary was not this task's to move. If a Rust client ever needs the
//! classification, this is the function to lift.

pub mod bridge;
pub mod ring;

pub use bridge::{
    BacklogProbe, BinarySender, EventSender, PtyBridge, PtyBridgeOptions, PtySubscriber,
    CURSOR_REQUEST_TTL_MS, DEFAULT_PTY_COALESCE_MS, DEFAULT_PTY_HIGH_WATER_BYTES,
    DEFAULT_PTY_IDLE_DEBOUNCE_MS, DEFAULT_PTY_MAX_PAUSE_MS, DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES,
    MAX_PENDING_BATCH_BYTES,
};
pub use ring::{
    PtyRing, PtyRingOptions, PtySnapshotBytes, DEFAULT_PTY_RING_BYTES, DEFAULT_SHELL_RING_AGE_MS,
};

/// `BinaryFrameHeader.type` for a chunk of terminal output.
///
/// The same string as the text message it replaces, deliberately: one operation, two encodings, and
/// a reader that logs `header.type` sees the name it already knows.
pub const PTY_OUTPUT_BINARY_TYPE: &str = "pty.output";

/// `BinaryFrameHeader.type` for a session's terminal **snapshot**. Same string as the text message,
/// on the same principle as [`PTY_OUTPUT_BINARY_TYPE`].
pub const PTY_SNAPSHOT_BINARY_TYPE: &str = "pty.snapshot";

/// `BinaryFrameHeader.type` for a chunk of **shell** output — `packages/protocol/src/shell.ts`.
///
/// Distinct from [`PTY_OUTPUT_BINARY_TYPE`] deliberately. A receiver branches on `header.type`
/// first, and the two streams carry different addressing — `pty.output` names a session, this names
/// a terminal — so sharing the string would make a frame's target depend on which field the reader
/// happened to read.
pub const SHELL_OUTPUT_BINARY_TYPE: &str = "shell.output";

/// `BinaryFrameHeader.type` for a shell's **snapshot**, on the same principle.
pub const SHELL_SNAPSHOT_BINARY_TYPE: &str = "shell.snapshot";

/// The `requestId` a session's terminal stream travels under.
///
/// `BinaryFrameHeader.requestId` is documented as "correlates with the text command that requested
/// this payload", and a terminal stream has no such command: `pty.attach` carries no `requestId`,
/// and the bytes keep coming long after it. So the field names the *stream* instead — stable for the
/// life of the binding, and enough for a receiver to route a chunk without reading `sessionId`
/// twice.
///
/// **`type` is the discriminator, not this.** The prefix is here so a stream is legible in a log and
/// cannot be confused with a generated request id by accident — not as a boundary it could not
/// enforce anyway.
#[must_use]
pub fn pty_stream_request_id(session_id: &str) -> String {
    format!("pty:{session_id}")
}

/// The `requestId` a **shell's** byte stream travels under — `shellStreamRequestId`.
///
/// The `shell:` prefix cannot collide with `pty:` however a session or a terminal is named, which is
/// the property that matters: a binary frame must stay bound to the target it was negotiated for.
#[must_use]
pub fn shell_stream_request_id(terminal_id: &str) -> String {
    format!("shell:{terminal_id}")
}

/// What a bridge is a terminal *of*, **kinded** — `PtyTarget` in `packages/protocol/src/shell.ts`.
///
/// Not a bare id, and that is spec §3: every internal key gains the kind, not merely the stamped
/// message. The failure this shape exists to make unrepresentable is authorizing against one object
/// and dispatching to another — with `{ session_id: Option, terminal_id: Option }` a caller can set
/// both, or neither, and every reader then has to agree on which one wins.
///
/// The observable consequence for [`PtyBridge`] is that **one enum decides four things at once**:
/// the `type` of every text message, the field the id is written into, the `type` and `requestId` of
/// every binary frame, and — the one that is a protocol rule rather than a rename — whether the
/// frame carries a `sessionId` at all. `BinaryFrameHeader` *refuses* a session id on any frame whose
/// `type` starts with `shell.` (`cadre_transport::binary_frame`'s `superRefine`), so a shell frame
/// that kept one would be dropped by the decoder at the far end: a terminal that renders nothing,
/// with nothing logged anywhere. Deriving all four from one discriminant is what makes that
/// unrepresentable rather than merely tested.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PtyTarget {
    /// A session's terminal: `pty.*`, keyed by `sessionId`.
    Agent { session_id: String },
    /// A plain shell terminal: `shell.*`, keyed by `terminalId`.
    Shell { terminal_id: String },
}

impl PtyTarget {
    #[must_use]
    pub fn agent(session_id: impl Into<String>) -> Self {
        Self::Agent {
            session_id: session_id.into(),
        }
    }

    #[must_use]
    pub fn shell(terminal_id: impl Into<String>) -> Self {
        Self::Shell {
            terminal_id: terminal_id.into(),
        }
    }

    /// The id, whichever kind it is — for a log line or a `Debug`, never for addressing a message.
    #[must_use]
    pub fn id(&self) -> &str {
        match self {
            Self::Agent { session_id } => session_id,
            Self::Shell { terminal_id } => terminal_id,
        }
    }

    /// The `requestId` this target's byte stream travels under.
    #[must_use]
    pub fn stream_request_id(&self) -> String {
        match self {
            Self::Agent { session_id } => pty_stream_request_id(session_id),
            Self::Shell { terminal_id } => shell_stream_request_id(terminal_id),
        }
    }
}

/// A bare id is an **agent** binding.
///
/// Deliberate, and the same allowance the TypeScript makes: every existing caller in this crate
/// names a session, and rewriting them all would be churn that hides the one thing that matters —
/// that a *shell* must arrive kinded and can never be spelled as a bare id.
impl From<&str> for PtyTarget {
    fn from(session_id: &str) -> Self {
        Self::agent(session_id)
    }
}

impl From<String> for PtyTarget {
    fn from(session_id: String) -> Self {
        Self::agent(session_id)
    }
}

/// Above this, a chunk is not an answer whatever it looks like.
///
/// The longest report the grammar admits is a few dozen bytes, and a terminal emits them one or two
/// at a time. The cap is what keeps this cheap on the path it actually sits on: `pty.input` carries
/// pastes of up to 48 KiB, and a chunk that size is rejected on its length instead of being scanned.
/// It is a second bound as well as an optimisation — nothing large can be *shaped* like an answer,
/// however many reports it concatenates.
const MAX_REPORT_BYTES: usize = 256;

/// The query a program sends **downstream** to ask where the cursor is — `CSI 6 n`, DSR-CPR.
///
/// The one byte sequence in this module that travels the *other* way: everything else here reads
/// `pty.input`, and this is read out of `pty.output`. It is what makes a Cursor Position Report
/// classifiable at all — see [`classify_pty_input`].
pub const CURSOR_POSITION_REQUEST: &[u8] = b"\x1b[6n";

/// How many cursor-position queries this **output** chunk carries.
///
/// Substring counting rather than a parse, because that is all the question needs: `CSI 6 n` has no
/// parameters and no variants, so a match is exact. The two near misses that must *not* count are
/// both excluded by requiring the four bytes contiguous — `CSI ? 6 n` (DECXCPR, whose reply carries
/// a `?` this module does not admit at all) has a marker byte in the way, and `CSI 16 n` has a digit
/// where the `[` would have to be.
///
/// Non-overlapping and saturating: this runs on every byte a TUI produces, and the count it feeds is
/// capped anyway.
///
/// # The spellings it does not recognise, and why that is the safe direction
///
/// A CSI parameter is a number, so `CSI 0 6 n` is DSR-6 as well, and a terminal that speaks 8-bit C1
/// controls would accept `0x9b 6 n`. Neither is counted here. Both were looked for and neither is
/// what anything reaching this code emits — a program writes `\e[6n`, and a raw `0x9b` cannot appear
/// in the UTF-8 a TUI produces — so widening the matcher would be adding untested surface to the
/// hottest path in the channel on a guess.
///
/// It matters that the miss is in the harmless direction: a query that goes uncounted licenses
/// nothing, so its answer claims the turn — which is exactly what *every* answer did before #295.
/// Being wrong here costs the fix, never the lease. The opposite error, counting something that was
/// not a query, is what would hand out a licence nobody asked for, and that is why this is an exact
/// four-byte match rather than a lenient parse.
#[must_use]
pub fn count_cursor_requests(bytes: &[u8]) -> u32 {
    let mut count = 0u32;
    let mut i = 0;
    while i + CURSOR_POSITION_REQUEST.len() <= bytes.len() {
        if &bytes[i..i + CURSOR_POSITION_REQUEST.len()] == CURSOR_POSITION_REQUEST {
            count = count.saturating_add(1);
            i += CURSOR_POSITION_REQUEST.len();
        } else {
            i += 1;
        }
    }
    count
}

/// The bytes at the end of `scan` that could still **grow into** a query, and nothing else.
///
/// A PTY read splits wherever the OS pipe happened to fill, so `CSI 6 n` can arrive as `ESC [` and
/// then `6 n`. A caller that scanned each read on its own would miss that query, and the answer to
/// it would then claim the turn lease — the defect, back intermittently, which is the worst kind.
/// So the caller carries this suffix into the next scan.
///
/// Deliberately *only* a proper prefix of the query, never "the last three bytes": a completed match
/// ends in `[6n`, which is not a prefix of `ESC[6n`, so nothing already counted is ever carried
/// forward and no query can be counted twice. At most three bytes, so it is not a second unbounded
/// buffer.
#[must_use]
pub(crate) fn partial_cursor_request(scan: &[u8]) -> &[u8] {
    for len in (1..CURSOR_POSITION_REQUEST.len()).rev() {
        if scan.len() >= len && scan[scan.len() - len..] == CURSOR_POSITION_REQUEST[..len] {
            return &scan[scan.len() - len..];
        }
    }
    &[]
}

/// What a `pty.input` chunk is, as far as its **bytes** can say.
///
/// The third state the old boolean could not express is the whole of issue #295: a Cursor Position
/// Report is an emulator answer *and* a keystroke, and which one it is depends on something outside
/// the chunk. So the shape classification stops at "this chunk is nothing but answers, `n` of which
/// need a question to have been asked", and the correlation happens where the question was seen —
/// [`bridge::PtyBridge::admit_cursor_reports`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PtyInputKind {
    /// A person typed. Everything that is not wholly emulator answers, including a chunk with one
    /// stray byte appended to a genuine report.
    Keystrokes,
    /// Nothing but emulator answers.
    Answers {
        /// How many of them were Cursor Position Reports — the one shape a keyboard can also
        /// produce, so the one that is an answer only if something asked. `0` means the chunk is
        /// unconditionally an answer, which is exactly [`is_terminal_report_only`].
        cursor_reports: u32,
    },
}

/// Is this chunk **nothing but** terminal reports — i.e. did the emulator write it, rather than a
/// person (§7.2 R3)?
///
/// The **shape-only** answer, and the twin of `isTerminalReportOnly` in `@cadre/protocol` — a
/// browser has nothing else to go on. The daemon's own gate asks [`classify_pty_input`] instead,
/// because it does have something else to go on; this is where the reasoning that both share lives.
///
/// The question matters because `pty.input` carries both. A terminal view opened to *read* still
/// answers the program's questions, and `cadred` used to take that as an act of typing: measured
/// against a real `claude` 2.1.218 through the shipping client, opening a terminal view sends two
/// `ESC [ I` focus reports and nothing else — and the reader then took the 70-second turn lease
/// without touching a key, every other participant was refused, and the status bar announced "You
/// hold the keyboard" about an act that never happened. Arbitrating *writers* is the whole point of
/// R3, so counting the emulator as a writer defeats it.
///
/// **Whole-chunk, and that is the security property.** One non-report byte anywhere — a `\r`
/// appended to a focus report, a keystroke batched behind it — makes the whole chunk ordinary input
/// again, so nothing can ride in behind a report. Everything the grammar admits is unreachable from
/// a keyboard: a client that lies here cannot type a character, press Return, or send a control
/// code.
///
/// **What it *can* do, stated rather than implied.** Nothing here correlates an answer with a
/// question, because nothing in this process saw the question — the query went to the emulators, not
/// through the daemon. So a participant who is already allowed to write (an observer is refused
/// before this is consulted) can deliver an *unsolicited* answer while somebody else holds the
/// keyboard: a fabricated terminal size, a fabricated colour, a device-attributes reply for a query
/// nobody made. That is a nuisance available only to a collaborator, who can take the turn
/// legitimately anyway.
///
/// **Cursor Position Report (`CSI <row>;<col> R`) is deliberately absent *here***, and it is the one
/// report whose classification needs more than its shape. It is the single report a keyboard can
/// also produce: xterm encodes modified F3 as `CSI 1;2 R`, and nothing in the bytes distinguishes
/// that keystroke from a cursor at row 1, column 2. So this function — which answers from the bytes
/// alone — must refuse it, and does. [`classify_pty_input`] is the function with somewhere to put
/// the third answer.
///
/// Empty is **not** a report: an empty write is not an answer to anything, and treating it as one
/// would hand every client a free "does this session exist" probe that skips the lease.
///
/// # Divergence: a hand-written matcher, not a regex
///
/// The TypeScript is one anchored alternation applied repeatedly. `regex` is not a dependency of
/// this crate and would be a build-time cost for eight fixed shapes; `match_report` is the same
/// grammar as a scanner, and the alternation's arms are distinguishable by their **final** byte, so
/// there is no backtracking to reproduce.
#[must_use]
pub fn is_terminal_report_only(bytes: &[u8]) -> bool {
    matches!(
        classify_pty_input(bytes),
        PtyInputKind::Answers { cursor_reports: 0 }
    )
}

/// [`is_terminal_report_only`], with the Cursor Position Report counted instead of refused.
///
/// # Why a CPR cannot be decided here, and what decides it
///
/// `CSI 1 ; 2 R` is **both** a cursor at row 1 column 2 and xterm's encoding of modified F3, and no
/// amount of looking at those bytes will separate them. The two ways to resolve that by shape alone
/// are both wrong in a stated direction, which is why neither is taken:
///
/// - **Refuse it** (what this module did until #295): the `claude` CADRE ships against asks for the
///   cursor while drawing its TUI, xterm.js answers on the viewer's behalf through the same
///   `onData` a keystroke arrives on, and *opening a terminal view to read it* therefore took the
///   70-second turn lease with nobody having typed.
/// - **Admit it**: fixes that, and silently swallows a genuine modified-F3 press for everyone,
///   because a keypress classified as an emulator answer never claims the turn it should have.
///
/// So the third state: a report is a report **only if something asked for it**. The question is
/// visible on the *output* side of the same binding ([`CURSOR_POSITION_REQUEST`]), so
/// [`bridge::PtyBridge`] counts the queries it carries downstream and admits exactly that many
/// answers back — see [`bridge::PtyBridge::admit_cursor_reports`] for the bound and the expiry. This
/// function only counts; it takes no view on whether the count is licensed.
///
/// **The ambiguity does not disappear, it moves.** With a query outstanding, a modified-F3 press
/// that arrives before the emulator's answer is spent against that query and does not claim the
/// turn. That is the residue of the trade, and it is strictly smaller than either alternative: it
/// needs a TUI to have asked for the cursor within the expiry window, where "admit it" swallowed
/// modified F3 unconditionally and forever.
///
/// **The whole-chunk rule is unchanged and still the security property.** A CPR with a `\r` after it
/// is [`PtyInputKind::Keystrokes`] before any of this is consulted, so nothing rides in behind an
/// answer however many queries are outstanding.
#[must_use]
pub fn classify_pty_input(bytes: &[u8]) -> PtyInputKind {
    if bytes.is_empty() || bytes.len() > MAX_REPORT_BYTES {
        return PtyInputKind::Keystrokes;
    }
    let mut rest = bytes;
    let mut cursor_reports = 0u32;
    while !rest.is_empty() {
        let Some(matched) = match_report(rest) else {
            return PtyInputKind::Keystrokes;
        };
        if matched.cursor_position {
            cursor_reports += 1;
        }
        rest = &rest[matched.len..];
    }
    PtyInputKind::Answers { cursor_reports }
}

/// One report at the head of a chunk: how long it was, and whether it was the ambiguous one.
#[derive(Clone, Copy)]
struct Matched {
    len: usize,
    /// A Cursor Position Report — an answer only if something asked. See [`classify_pty_input`].
    cursor_position: bool,
}

impl Matched {
    /// A report whose shape is answer-only, so nothing outside the chunk is needed to judge it.
    const fn unambiguous(len: usize) -> Option<Self> {
        Some(Self {
            len,
            cursor_position: false,
        })
    }
}

/// One report at the head of `bytes`, and how long it was.
fn match_report(bytes: &[u8]) -> Option<Matched> {
    match bytes {
        // `ESC [ I` / `ESC [ O` — focus in/out (DECSET 1004). The whole reason this exists.
        [0x1b, b'[', b'I' | b'O', ..] => Matched::unambiguous(3),
        [0x1b, b'[', ..] => match_csi_report(bytes),
        // `DCS [01] $ r … ST` — DECRPSS, the reply to DECRQSS. The payload is restricted to the
        // characters the settings it can report are spelled with, so it cannot smuggle text.
        [0x1b, b'P', b'0' | b'1', b'$', b'r', ..] => {
            let mut i = 5;
            while let Some(byte) = bytes.get(i) {
                if matches!(
                    byte,
                    b'0'..=b'9' | b';' | b'"' | b'\'' | b' ' | b'p' | b'q' | b'r' | b'm'
                ) {
                    i += 1;
                } else {
                    break;
                }
            }
            (bytes.get(i) == Some(&0x1b) && bytes.get(i + 1) == Some(&b'\\')).then(|| Matched {
                len: i + 2,
                cursor_position: false,
            })
        }
        // `OSC <n> ; rgb:… ST` — the colour report for an `OSC 10/11/…` query.
        [0x1b, b']', ..] => {
            let mut i = 2;
            let digits = bytes[i..].iter().take_while(|b| b.is_ascii_digit()).count();
            if !(1..=3).contains(&digits) {
                return None;
            }
            i += digits;
            if bytes.get(i) != Some(&b';') {
                return None;
            }
            i += 1;
            if bytes.get(i..i + 4) != Some(b"rgb:") {
                return None;
            }
            i += 4;
            let body = bytes[i..]
                .iter()
                .take_while(|b| b.is_ascii_hexdigit() || **b == b'/')
                .count();
            if body == 0 {
                return None;
            }
            i += body;
            match bytes.get(i) {
                Some(0x07) => Matched::unambiguous(i + 1),
                Some(0x1b) if bytes.get(i + 1) == Some(&b'\\') => Matched::unambiguous(i + 2),
                _ => None,
            }
        }
        _ => None,
    }
}

/// The five CSI-shaped replies, told apart by their final byte.
///
/// Each arm carries the marker rule the TypeScript's alternation encodes positionally, and the rules
/// differ: a bare `CSI c` is the *request* for device attributes (a program sends it downstream), so
/// the reply **requires** a `?` or `>` marker, while `CSI <n> t` is a size report and admits none.
fn match_csi_report(bytes: &[u8]) -> Option<Matched> {
    let mut i = 2;
    let marker = match bytes.get(i) {
        Some(b'?') => {
            i += 1;
            Some(b'?')
        }
        Some(b'>') => {
            i += 1;
            Some(b'>')
        }
        _ => None,
    };
    let first_param_is_digit = bytes.get(i).is_some_and(u8::is_ascii_digit);
    let params = bytes[i..]
        .iter()
        .take_while(|b| b.is_ascii_digit() || **b == b';')
        .count();
    i += params;
    match bytes.get(i) {
        // Primary/Secondary Device Attributes replies. Params may be empty; the marker may not.
        Some(b'c') => marker.is_some().then(|| Matched {
            len: i + 1,
            cursor_position: false,
        }),
        // Device Status Report replies (`CSI 0 n`), private or not.
        Some(b'n') => (marker != Some(b'>') && first_param_is_digit).then(|| Matched {
            len: i + 1,
            cursor_position: false,
        }),
        // DECRPM, the reply to a DECRQM mode query.
        Some(b'$') if bytes.get(i + 1) == Some(&b'y') => {
            (marker != Some(b'>') && first_param_is_digit).then(|| Matched {
                len: i + 2,
                cursor_position: false,
            })
        }
        // The window/cell/text-area size reports an emulator sends for `CSI 14/16/18 t`.
        Some(b't') => (marker.is_none() && first_param_is_digit).then(|| Matched {
            len: i + 1,
            cursor_position: false,
        }),
        // **The Cursor Position Report, matched and flagged rather than admitted.** No marker: the
        // `?`-prefixed form is DECXCPR's reply, which nothing in this grammar admits and which no
        // key produces either — narrowing that is a separate decision from this one, and #295 was
        // measured on the unmarked form. Counted here so [`classify_pty_input`] can say how many
        // questions this chunk claims to answer; whether it may is decided elsewhere.
        Some(b'R') => (marker.is_none() && first_param_is_digit).then(|| Matched {
            len: i + 1,
            cursor_position: true,
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(text: &str) -> bool {
        is_terminal_report_only(text.as_bytes())
    }

    #[test]
    fn admits_exactly_the_reports_an_emulator_writes_on_its_own_initiative() {
        // Focus in/out — the pair a real `claude` 2.1.218 session was measured sending.
        assert!(report("\u{1b}[I"));
        assert!(report("\u{1b}[O"));
        // Several concatenated are still nothing but reports.
        assert!(report("\u{1b}[I\u{1b}[O"));
        // Primary and secondary device attributes *replies*.
        assert!(report("\u{1b}[?1;2c"));
        assert!(report("\u{1b}[>0;276;0c"));
        // Device status report, and DECRPM.
        assert!(report("\u{1b}[0n"));
        assert!(report("\u{1b}[?2004;1$y"));
        // The text-area size report.
        assert!(report("\u{1b}[8;36;120t"));
        // DECRPSS and an OSC colour report.
        assert!(report("\u{1b}P1$r0;1m\u{1b}\\"));
        assert!(report("\u{1b}]11;rgb:1e1e/1e1e/2e2e\u{7}"));
        assert!(report("\u{1b}]10;rgb:ffff/ffff/ffff\u{1b}\\"));
    }

    #[test]
    fn one_non_report_byte_makes_the_whole_chunk_input_again() {
        // The forgery the whole-chunk rule closes: a genuine report with a Return appended.
        assert!(!report("\u{1b}[I\r"));
        assert!(!report("\r\u{1b}[I"));
        assert!(!report("ls"));
        assert!(!report("\u{3}"));
    }

    #[test]
    fn refuses_the_request_forms_and_the_one_report_a_keyboard_can_also_produce() {
        // A bare `CSI c` is the device-attributes *request*, which a program sends downstream.
        assert!(!report("\u{1b}[c"));
        assert!(!report("\u{1b}[0c"));
        // Cursor Position Report is not a report *by shape*: xterm encodes modified F3 as
        // `CSI 1;2 R`, so this function — which sees only the bytes — must refuse it. Whether one is
        // an answer is `classify_pty_input`'s question and the bridge's decision.
        assert!(!report("\u{1b}[1;2R"));
        assert!(!report("\u{1b}[24;80R"));
        // `CSI n` with no parameter is the request, not a reply.
        assert!(!report("\u{1b}[n"));
    }

    #[test]
    fn counts_the_cursor_reports_a_chunk_claims_to_carry() {
        use PtyInputKind::{Answers, Keystrokes};
        // The measured chunk: an answer nothing in its bytes distinguishes from modified F3.
        assert_eq!(
            classify_pty_input(b"\x1b[1;1R"),
            Answers { cursor_reports: 1 }
        );
        assert_eq!(
            classify_pty_input(b"\x1b[1;2R"),
            Answers { cursor_reports: 1 }
        );
        // Mixed with the reports that need no question, and several of them.
        assert_eq!(
            classify_pty_input(b"\x1b[1;1R\x1b[I"),
            Answers { cursor_reports: 1 }
        );
        assert_eq!(
            classify_pty_input(b"\x1b[1;1R\x1b[2;2R"),
            Answers { cursor_reports: 2 }
        );
        // A chunk with no CPR is unconditionally an answer — the old boolean, unchanged.
        assert_eq!(
            classify_pty_input(b"\x1b[I\x1b[O"),
            Answers { cursor_reports: 0 }
        );
        // The whole-chunk rule comes first: one keystroke byte and none of this applies, however
        // many questions are outstanding.
        assert_eq!(classify_pty_input(b"\x1b[1;1R\r"), Keystrokes);
        assert_eq!(classify_pty_input(b"x\x1b[1;1R"), Keystrokes);
        assert_eq!(classify_pty_input(b""), Keystrokes);
        // A `?` marker is DECXCPR's reply, which this grammar does not admit at all.
        assert_eq!(classify_pty_input(b"\x1b[?1;1;0R"), Keystrokes);
        // `CSI R` with no parameter is not a position.
        assert_eq!(classify_pty_input(b"\x1b[R"), Keystrokes);
    }

    #[test]
    fn counts_the_cursor_queries_an_output_chunk_carries() {
        assert_eq!(count_cursor_requests(b"\x1b[6n"), 1);
        assert_eq!(count_cursor_requests(b"drawing\x1b[6n and more\x1b[6n"), 2);
        assert_eq!(count_cursor_requests(b"nothing here"), 0);
        // The two near misses. `CSI ? 6 n` is DECXCPR — a *different* query, whose reply carries a
        // marker this module refuses — and `CSI 16 n` is a printer-status request.
        assert_eq!(count_cursor_requests(b"\x1b[?6n"), 0);
        assert_eq!(count_cursor_requests(b"\x1b[16n"), 0);
    }

    #[test]
    fn carries_only_a_partial_query_across_a_split_read() {
        // A PTY read can end mid-query; these are the three prefixes worth carrying.
        assert_eq!(partial_cursor_request(b"redraw\x1b"), b"\x1b");
        assert_eq!(partial_cursor_request(b"redraw\x1b["), b"\x1b[");
        assert_eq!(partial_cursor_request(b"redraw\x1b[6"), b"\x1b[6");
        // A *completed* query is never carried — its tail `[6n` is not a prefix of `ESC[6n`, which
        // is what keeps one query from being counted twice.
        assert_eq!(partial_cursor_request(b"\x1b[6n"), b"");
        assert_eq!(partial_cursor_request(b"plain output"), b"");
        assert_eq!(partial_cursor_request(b""), b"");
    }

    #[test]
    fn empty_and_oversized_are_not_reports() {
        // An empty write is not an answer to anything; treating it as one would hand every client a
        // free "does this session exist" probe that skips the lease.
        assert!(!is_terminal_report_only(b""));
        let many = "\u{1b}[I".repeat(100); // 300 bytes of genuine reports
        assert!(many.len() > MAX_REPORT_BYTES);
        assert!(!report(&many));
    }

    #[test]
    fn refuses_a_truncated_report_rather_than_reading_past_the_chunk() {
        assert!(!report("\u{1b}["));
        assert!(!report("\u{1b}[?1;2"));
        assert!(!report("\u{1b}P1$r0;1m"));
        assert!(!report("\u{1b}]11;rgb:1e1e"));
        assert!(!report("\u{1b}]11;"));
    }

    #[test]
    fn a_stream_request_id_names_the_stream_and_not_a_command() {
        assert_eq!(pty_stream_request_id("s-1"), "pty:s-1");
    }
}
