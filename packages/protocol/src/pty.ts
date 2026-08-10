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
});
export type PtyAttachMsg = z.infer<typeof PtyAttach>;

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
 * The terminal size a `pty` binding is created with, when the caller does not name one.
 *
 * 80x24 is the DEC VT100 default every terminal emulator still starts from, and §7.3 makes the size
 * a property of the binding rather than of whoever happens to be watching — so a default is a real
 * decision, not a placeholder: it is what every viewer letterboxes against.
 */
export const DEFAULT_PTY_COLS = 80;
export const DEFAULT_PTY_ROWS = 24;
