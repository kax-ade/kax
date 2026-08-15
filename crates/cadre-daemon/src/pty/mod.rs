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
    DEFAULT_PTY_COALESCE_MS, DEFAULT_PTY_HIGH_WATER_BYTES, DEFAULT_PTY_IDLE_DEBOUNCE_MS,
    DEFAULT_PTY_MAX_PAUSE_MS, DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES, MAX_PENDING_BATCH_BYTES,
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
        Self::Agent { session_id: session_id.into() }
    }

    #[must_use]
    pub fn shell(terminal_id: impl Into<String>) -> Self {
        Self::Shell { terminal_id: terminal_id.into() }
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

/// Is this chunk **nothing but** terminal reports — i.e. did the emulator write it, rather than a
/// person (§7.2 R3)?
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
/// **Cursor Position Report (`CSI <row>;<col> R`) is deliberately absent**, and its absence is the
/// one interesting decision here. It is the single report a keyboard *can* also produce: xterm
/// encodes modified F3 as `CSI 1;2 R`, and nothing in the bytes distinguishes that keystroke from a
/// cursor at row 1, column 2. Admitting it would let one keypress bypass the turn lease.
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
    if bytes.is_empty() || bytes.len() > MAX_REPORT_BYTES {
        return false;
    }
    let mut rest = bytes;
    while !rest.is_empty() {
        let Some(consumed) = match_report(rest) else { return false };
        rest = &rest[consumed..];
    }
    true
}

/// One report at the head of `bytes`, and how long it was.
fn match_report(bytes: &[u8]) -> Option<usize> {
    match bytes {
        // `ESC [ I` / `ESC [ O` — focus in/out (DECSET 1004). The whole reason this exists.
        [0x1b, b'[', b'I' | b'O', ..] => Some(3),
        [0x1b, b'[', ..] => match_csi_report(bytes),
        // `DCS [01] $ r … ST` — DECRPSS, the reply to DECRQSS. The payload is restricted to the
        // characters the settings it can report are spelled with, so it cannot smuggle text.
        [0x1b, b'P', b'0' | b'1', b'$', b'r', ..] => {
            let mut i = 5;
            while let Some(byte) = bytes.get(i) {
                if matches!(byte, b'0'..=b'9' | b';' | b'"' | b'\'' | b' ' | b'p' | b'q' | b'r' | b'm') {
                    i += 1;
                } else {
                    break;
                }
            }
            (bytes.get(i) == Some(&0x1b) && bytes.get(i + 1) == Some(&b'\\')).then_some(i + 2)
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
                Some(0x07) => Some(i + 1),
                Some(0x1b) if bytes.get(i + 1) == Some(&b'\\') => Some(i + 2),
                _ => None,
            }
        }
        _ => None,
    }
}

/// The four CSI-shaped replies, told apart by their final byte.
///
/// Each arm carries the marker rule the TypeScript's alternation encodes positionally, and the rules
/// differ: a bare `CSI c` is the *request* for device attributes (a program sends it downstream), so
/// the reply **requires** a `?` or `>` marker, while `CSI <n> t` is a size report and admits none.
fn match_csi_report(bytes: &[u8]) -> Option<usize> {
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
    let params = bytes[i..].iter().take_while(|b| b.is_ascii_digit() || **b == b';').count();
    i += params;
    match bytes.get(i) {
        // Primary/Secondary Device Attributes replies. Params may be empty; the marker may not.
        Some(b'c') => marker.is_some().then_some(i + 1),
        // Device Status Report replies (`CSI 0 n`), private or not.
        Some(b'n') => (marker != Some(b'>') && first_param_is_digit).then_some(i + 1),
        // DECRPM, the reply to a DECRQM mode query.
        Some(b'$') if bytes.get(i + 1) == Some(&b'y') => {
            (marker != Some(b'>') && first_param_is_digit).then_some(i + 2)
        }
        // The window/cell/text-area size reports an emulator sends for `CSI 14/16/18 t`.
        Some(b't') => (marker.is_none() && first_param_is_digit).then_some(i + 1),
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
        // Cursor Position Report is deliberately absent: xterm encodes modified F3 as `CSI 1;2 R`,
        // so admitting it would let one keypress bypass the turn lease.
        assert!(!report("\u{1b}[1;2R"));
        assert!(!report("\u{1b}[24;80R"));
        // `CSI n` with no parameter is the request, not a reply.
        assert!(!report("\u{1b}[n"));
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
