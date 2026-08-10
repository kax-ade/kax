import { z } from "zod";
import { SessionId } from "./primitives.js";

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
  /** The binding's terminal size (§7.3). Fixed for the life of the binding; viewers letterbox. */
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
 * The terminal size a `pty` binding is created with, when the caller does not name one.
 *
 * 80x24 is the DEC VT100 default every terminal emulator still starts from, and §7.3 makes the size
 * a property of the binding rather than of whoever happens to be watching — so a default is a real
 * decision, not a placeholder: it is what every viewer letterboxes against.
 */
export const DEFAULT_PTY_COLS = 80;
export const DEFAULT_PTY_ROWS = 24;
