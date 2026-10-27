import { z } from "./zod.js";
import { SessionId } from "./primitives.js";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "./shell.js";

/**
 * The terminal channel of `pty` mode (design §7.2, §7.3, §7.4).
 *
 * **Deliberately not `EventKind`.** Invariant I4 says the normalized log has exactly one writer per
 * mode and that "PTY bytes are a display channel only and never enter the log". Adding a
 * `pty_output` event kind would put every keystroke echo into the replay ring and the encrypted
 * archive, which is both the wrong content and an unbounded one. So the byte stream is its own pair
 * of top-level messages, with its own sequence space, and the transcript tail remains the sole
 * writer of the log.
 *
 * **Deliberately byte-shaped rather than screen-shaped.** Nothing here describes cells, colours,
 * cursors or scrollback lines. A front-end feeds {@link PtySnapshot}`.dataB64` and every following
 * {@link PtyOutput}`.dataB64` into whatever terminal it already has — `xterm.js`'s `write()`, a VS
 * Code `Pseudoterminal`'s `onDidWrite`, or a raw stdout in `cadre attach` — and sends keystrokes
 * back as {@link PtyInput}. That is the whole surface; a cell-grid snapshot would make the daemon's
 * protocol depend on one renderer's model.
 */

/**
 * Subscribe this connection to a session's terminal bytes.
 *
 * Separate from `session.attach` because the two streams are separate: a chat-only view wants the
 * normalized log and not several hundred kilobytes of escape sequences, and a `cadre attach`
 * terminal wants the opposite. Answered with exactly one {@link PtySnapshot}, after which
 * {@link PtyOutput} frames flow until `pty.detach` or the connection closes.
 */
export const PtyAttach = z.object({
  type: z.literal("pty.attach"),
  sessionId: SessionId,
  /**
   * "Send me {@link PtyOutput} as a CADRE binary frame instead of a text one."
   *
   * **Negotiated, never assumed.** Base64 costs ~33% of a byte stream that a busy TUI produces
   * continuously, and the binary frame layout (`CDR1`, uint32 BE headerLen, JSON header, raw
   * payload) already exists — but a client that cannot receive a binary message must keep working,
   * and whether it can is not something the daemon can infer: `MultiMachineTransport` exposes
   * `onBinary` unconditionally and still has nothing behind it until a machine joins, which is
   * exactly why `SessionTransport.canReceiveBinary()` exists. So the client answers that question
   * here, and absence means the text path — the encoding every client shipped so far speaks.
   *
   * The daemon may still answer with text when this is true: over the relay a binary frame is
   * re-encoded as base64 inside the sealed envelope anyway, so choosing bytes there would pay for a
   * second wrapper and save nothing. Bytes are used only when the reply channel carries them raw.
   * Either way `seq` numbering is one space, so a client mixes the two without a gap.
   */
  binary: z.boolean().optional(),
});
export type PtyAttachMsg = z.infer<typeof PtyAttach>;

/**
 * `BinaryFrameHeader.type` for a chunk of terminal output.
 *
 * The same string as the text message it replaces, deliberately: one operation, two encodings, and
 * a reader that logs `header.type` sees the name it already knows.
 */
export const PTY_OUTPUT_BINARY_TYPE = "pty.output";

/**
 * `BinaryFrameHeader.type` for a session's terminal **snapshot**.
 *
 * Same string as the text message, on the same principle as {@link PTY_OUTPUT_BINARY_TYPE}. It rides
 * the same `requestId` as the output stream ({@link ptyStreamRequestId}) because it is the head of
 * that stream, not a separate one — `seq` continues into the deltas that follow, and a receiver that
 * branches on `type` gets a screen and then its updates on one correlation id.
 *
 * `cols`, `rows` and `truncated` travel in the header (see `BinaryFrameHeader`); the payload is the
 * snapshot bytes, which is the whole saving — a snapshot is a ring-load, and base64 costs a third of
 * it.
 */
export const PTY_SNAPSHOT_BINARY_TYPE = "pty.snapshot";

/**
 * The `requestId` a session's terminal stream travels under.
 *
 * `BinaryFrameHeader.requestId` is documented as "correlates with the text command that requested
 * this payload", and a terminal stream has no such command: `pty.attach` carries no `requestId`, and
 * the bytes keep coming long after it. So the field names the *stream* instead — stable for the life
 * of the binding, and enough for a receiver to route a chunk without reading `sessionId` twice.
 *
 * **`type` is the discriminator, not this.** `RequestId` is any non-empty string, so nothing stops a
 * caller choosing `"pty:s-1"` for an `fs.readFile` as well; what keeps the two streams apart is that
 * every consumer of a binary frame branches on `header.type` first (`FsManager.handleBinary` drops
 * anything that is not `fs.writeFile.chunk`, and a client correlates a read inside its own request
 * registry). The prefix is here so a stream is legible in a log and cannot be confused with a
 * generated request id by accident — not as a security boundary it could not enforce anyway.
 */
export function ptyStreamRequestId(sessionId: string): string {
  return `pty:${sessionId}`;
}

export const PtyDetach = z.object({
  type: z.literal("pty.detach"),
  sessionId: SessionId,
});
export type PtyDetachMsg = z.infer<typeof PtyDetach>;

/**
 * Keystrokes for the terminal, base64 of the raw bytes.
 *
 * Base64 rather than a string because this is a byte channel: a client sending `\x03` or a partial
 * UTF-8 sequence must be able to say so exactly, and both relay paths carry text only
 * (`RelayFrame.ciphertext` is a string and `secretboxSeal` seals UTF-8), so raw bytes would have to
 * be re-encoded there anyway.
 *
 * **Gated by the turn lease in `cadred`, never in the client** (§7.2 R3). A write from a connection
 * that does not hold the lease is answered with an `error` session event and reaches no process.
 */
/**
 * The largest keystroke payload a client may send at once, in base64 characters.
 *
 * 64 KiB of base64 is ~48 KiB of bytes — far more than any keystroke or paste a terminal handles in
 * one write, and small enough that a hostile client cannot make the daemon allocate on demand.
 * Unbounded here would mean an unbounded `Buffer.from` on a *pre-authorization* code path.
 */
const MAX_PTY_INPUT_B64 = 64 * 1024;
/** RFC 4648 §4, with padding. Enforced because `Buffer.from(…, "base64")` silently drops junk. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const PtyInput = z.object({
  type: z.literal("pty.input"),
  sessionId: SessionId,
  dataB64: z.string().max(MAX_PTY_INPUT_B64).regex(BASE64),
});
export type PtyInputMsg = z.infer<typeof PtyInput>;

/**
 * Fit the binding's terminal to the pane that is driving it.
 *
 * **This message is a reversal of §7.3's original answer, and the reversal is the point.** The size
 * used to be fixed when the binding was created: changing it meant a new binding, which the daemon
 * prices as a T1 restart, and every viewer letterboxed against whatever the creator picked. Nothing
 * in the technology required that — `SIGWINCH` exists, and `shell.resize` has always used it — so
 * what it bought was one settled geometry for several viewers, and what it cost was a restart of the
 * agent to change a number nobody could predict in advance. A TUI laid out for 80 columns inside a
 * 200-column pane is the ordinary case, and it was unfixable without killing the process.
 *
 * So the size follows the pane, and the arbitration that used to be "there is only one size, chosen
 * once" becomes the arbitration `shell.resize` already uses: **the writer drives**. Concretely, in
 * `cadred`, a resize is applied when the caller may write (never an observer) and the turn lease is
 * either free or theirs. That is deliberately the same rule that decides who may *type*, because
 * these are the same act: a person working in a terminal shapes the screen they are working in, and
 * a viewer who is only watching must not reflow a TUI under the person mid-sentence.
 *
 * Everybody else still letterboxes — the screen is one screen, and a viewer whose pane is a
 * different shape scales it. What changed is only who may say what shape it is.
 *
 * The daemon re-broadcasts a {@link PtySnapshot} at the new geometry afterwards, which is how the
 * other viewers learn to letterbox against something else. There is no reply: a resize that was
 * refused leaves the screen exactly as it was, which is what the caller already sees.
 */
export const PtyResize = z.object({
  type: z.literal("pty.resize"),
  sessionId: SessionId,
  cols: z.number().int().min(1).max(MAX_TERMINAL_COLS),
  rows: z.number().int().min(1).max(MAX_TERMINAL_ROWS),
});
export type PtyResizeMsg = z.infer<typeof PtyResize>;

/**
 * One *report* a terminal emulator sends upstream on its own initiative — an answer, not a keystroke.
 *
 * Every alternative below is unreachable from a keyboard, which is the property that makes this
 * classification safe to act on (see {@link isTerminalReportOnly}):
 *
 * - `CSI I` / `CSI O` — **focus in/out** (DECSET 1004). The whole reason this function exists: the
 *   TUI turns focus reporting *on*, xterm.js reports focus through the same `onData` as a keystroke,
 *   and the daemon then read "somebody is typing".
 *
 *   This entry used to say focus reports were *all* a terminal view sends unsolicited, and
 *   `packages/client/e2e/pty-live-sync.spec.ts` falsified it against the same CLI it was measured on.
 *   `claude` 2.1.218 through the shipping client sends `ESC[1;1R`, `ESC[I`, `ESC[1;1R`, `ESC[I`,
 *   `ESC[I` — a **Cursor Position Report** among them, which this list excludes on purpose. A TUI
 *   asking for the cursor is **today**, not a hypothetical future one.
 *
 *   That measurement is unchanged by issue #295: the client still sends exactly those five frames,
 *   and this function still refuses the CPR among them. What changed is what `cadred` does with the
 *   refusal — see the note below.
 * - `CSI ? … c` / `CSI > … c` — Primary/Secondary Device Attributes **replies**. The private-marker
 *   prefix is required: a bare `CSI c` is the *request*, which a program sends downstream.
 * - `CSI <digits> n`, `CSI ? <digits> n` — Device Status Report replies (`CSI 0 n`).
 * - `CSI [?]<digits> $ y` — DECRPM, the reply to a DECRQM mode query.
 * - `CSI <digits> t` — the window/cell/text-area size reports xterm.js sends for `CSI 14/16/18 t`.
 * - `DCS [01] $ r … ST` — DECRPSS, the reply to DECRQSS. The payload is restricted to the characters
 *   the settings it can report are spelled with, so the sequence cannot smuggle arbitrary text.
 * - `OSC <n> ; rgb:… ST` — the colour report for an `OSC 10/11/…` query.
 *
 * **Cursor Position Report (`CSI <row> ; <col> R`) is deliberately absent**, and its absence is the
 * one interesting decision here. It is the single report a keyboard *can* also produce: xterm encodes
 * modified F3 as `CSI 1 ; 2 R`, and nothing in the bytes distinguishes that keystroke from a cursor at
 * row 1, column 2. **No function that sees only the chunk can classify it**, which is why it is out of
 * this allowlist and why the allowlist is an allowlist rather than "anything that starts with ESC".
 *
 * **`cadred` resolves it with context instead, and this list is unaffected** (issue #295). A report is
 * a report only if something asked for it: the daemon counts the `ESC[6n` queries a binding sends
 * downstream and admits exactly that many cursor reports back, so opening a terminal view to read it
 * no longer claims the lease *and* an unsolicited `CSI 1;2R` still claims it, as the modified F3 it
 * might be. That correlation needs the *output* stream, which exists in `cadred` and not in a page —
 * so this function keeps its narrower, shape-only meaning and stays exactly as strict. A browser
 * cannot enforce §7.2 R3 anyway; a client's word about its own keystrokes is worth nothing.
 */
/**
 * Above this, a chunk is not an answer whatever it looks like.
 *
 * The longest report the grammar admits is a few dozen bytes, and a terminal emits them one or two
 * at a time. The cap is what keeps this cheap on the path it actually sits on: `pty.input` carries
 * pastes of up to 48 KiB, and a chunk that size can be rejected on its length instead of being
 * decoded and scanned. It is a second bound as well as an optimisation — nothing large can be
 * *shaped* like an answer, however many reports it concatenates.
 */
const MAX_REPORT_BYTES = 256;

const TERMINAL_REPORT = new RegExp(
  "^(?:"
  + "\\x1b\\[[IO]"
  + "|\\x1b\\[[?>][0-9;]*c"
  + "|\\x1b\\[\\??[0-9][0-9;]*n"
  + "|\\x1b\\[\\??[0-9][0-9;]*\\$y"
  + "|\\x1b\\[[0-9][0-9;]*t"
  + "|\\x1bP[01]\\$r[0-9;\"' pqrm]*\\x1b\\\\"
  + "|\\x1b\\][0-9]{1,3};rgb:[0-9a-fA-F/]+(?:\\x1b\\\\|\\x07)"
  + ")",
);

/**
 * Is this chunk **nothing but** terminal reports — i.e. did the emulator write it, rather than a
 * person (§7.2 R3)?
 *
 * The question matters because `pty.input` carries both. A terminal view opened to *read* still
 * answers the program's questions, and `cadred` used to take that as an act of typing: the reader
 * took the turn lease without touching the keyboard, every other participant was refused for the
 * next 70 seconds, and the status bar claimed "You hold the keyboard" about something they did not
 * do. Arbitrating writers is the whole point of R3, so counting the emulator as a writer defeats it.
 *
 * **Whole-chunk, and that is the security property.** One non-report byte anywhere — a `\r` appended
 * to a focus report, a keystroke batched behind it — makes the whole chunk ordinary input again, so
 * nothing can ride in behind a report. Everything the grammar admits is unreachable from a keyboard:
 * a client that lies here cannot type a character, press Return, or send a control code.
 *
 * **What it *can* do, stated rather than implied.** Nothing *here* correlates an answer with a
 * question. So a participant who is already allowed to write (an observer is refused before this is
 * consulted) can deliver an *unsolicited* answer while somebody else holds the keyboard: a fabricated
 * terminal size, a fabricated colour, a device-attributes reply for a query nobody made. A TUI may act
 * on one — redraw at the wrong width, say. That is a nuisance available only to a collaborator, who
 * can take the turn legitimately anyway; the alternative, admitting only the one report a `claude`
 * was measured to send, re-creates the original defect for every other CLI and emulator.
 *
 * The narrowing that would remove it is query correlation, and `cadred` now does exactly that — but
 * only for the **cursor** report, which is the only one whose shape a keyboard can also produce and
 * therefore the only one where the correlation buys a decision rather than a restriction (#295). The
 * reports above are unreachable from a keyboard whether or not anybody asked for them, so correlating
 * them would trade a nuisance for a *new* failure: a report the daemon happened not to see the query
 * for would become somebody's keystroke.
 *
 * Empty is **not** a report: an empty write is not an answer to anything, and treating it as one
 * would hand every client a free "does this session exist" probe that skips the lease.
 */
export function isTerminalReportOnly(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > MAX_REPORT_BYTES) return false;
  // One char per byte, by hand rather than through `Buffer` (this package is imported by the browser
  // client) or `TextDecoder` (which would fold invalid UTF-8 into U+FFFD and could merge two bytes
  // into one character). The grammar is pure ASCII, so a 1:1 mapping is both exact and sufficient:
  // anything above 0x7f simply fails to match, which is the answer it should get.
  let rest = "";
  for (const byte of bytes) rest += String.fromCharCode(byte);
  while (rest.length > 0) {
    const match = TERMINAL_REPORT.exec(rest);
    if (match === null) return false;
    rest = rest.slice(match[0].length);
  }
  return true;
}

/**
 * What a late joiner needs to render a coherent screen (§7.4).
 *
 * `dataB64` is a byte prefix chosen so that replaying it into a fresh terminal reproduces the
 * screen a viewer attached from the start is looking at: the terminal modes currently in effect,
 * followed by every retained byte since the last full-screen clear. It is **not** a replay from the
 * beginning of the session, and it is not a screen model.
 *
 * `seq` is the sequence number of the last {@link PtyOutput} chunk folded into `dataB64`; the next
 * frame a client should see is `seq + 1`. A gap means it missed frames and should re-attach.
 *
 * `truncated` says the ring dropped bytes that the snapshot would otherwise have started from — so
 * the screen is a best effort rather than an exact reproduction, and a client may say so.
 */
export const PtySnapshot = z.object({
  type: z.literal("pty.snapshot"),
  sessionId: SessionId,
  /**
   * The terminal's size *now*.
   *
   * No longer fixed for the life of the binding — {@link PtyResize} moves it, and the daemon
   * re-broadcasts this message at the new geometry so every viewer learns the new shape from the
   * same frame it would learn a fresh screen from. Viewers still letterbox against it; what a
   * viewer must not do is cache it as a constant of the binding.
   */
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  seq: z.number().int(),
  dataB64: z.string(),
  truncated: z.boolean().default(false),
});
export type PtySnapshotMsg = z.infer<typeof PtySnapshot>;

export const PtyOutput = z.object({
  type: z.literal("pty.output"),
  sessionId: SessionId,
  /** Monotonic per session, in its own space — unrelated to `session.event.seq` (I4). */
  seq: z.number().int().nonnegative(),
  dataB64: z.string(),
});
export type PtyOutputMsg = z.infer<typeof PtyOutput>;

/**
 * "The terminal is working" / "the terminal went quiet", for a view that never asked for the bytes
 * (§7.2 R1).
 *
 * A chat view wants the *affordance* — a spinner, a dot, an "agent is typing" line — and not several
 * hundred kilobytes of escape sequences it would decode and discard to derive it. `pty.attach` is
 * the wrong instrument for that: it makes the connection a byte subscriber, which is precisely the
 * cost being avoided. So the signal is its own message, and it is **broadcast** like
 * `session.lifecycle` rather than fanned out to subscribers — a client learns it from
 * `session.attach` alone.
 *
 * **Edge-triggered: emitted only on a transition.** `idle: false` when bytes start flowing after
 * quiet, `idle: true` after a debounce with no bytes at all. That is what makes it free at typing
 * speed — a keystroke echo inside an already-busy stretch emits nothing — and why it needs no
 * throttle of its own. It carries no timestamp and no rate: a client that wants to animate does so
 * from `idle: false` until `idle: true`, and a client that misses a transition is re-told the current
 * state on its next attach (an immediate `pty.activity`, never folded into {@link PtySnapshot} —
 * the snapshot is a byte-channel message and this signal exists for clients that ask for no bytes).
 *
 * Deliberately **not** derived from the turn lease or from `session.event`: the lease says who may
 * type, not whether the agent is doing anything, and a TUI's work is visible only as output.
 */
export const PtyActivity = z.object({
  type: z.literal("pty.activity"),
  sessionId: SessionId,
  idle: z.boolean(),
});
export type PtyActivityMsg = z.infer<typeof PtyActivity>;

/**
 * The terminal size a `pty` binding is **created** with, before any viewer has measured a pane.
 *
 * 80x24 is the DEC VT100 default every terminal emulator still starts from. It matters less than it
 * used to: {@link PtyResize} means the first viewer to drive the terminal fits it to their pane
 * within a frame of opening it, so this is the size the child is *born* at rather than the size it
 * lives at. It is still a real decision — a TUI lays out on its first draw, and a nonsense initial
 * geometry would make that first draw wrong.
 */
export const DEFAULT_PTY_COLS = 80;
export const DEFAULT_PTY_ROWS = 24;
