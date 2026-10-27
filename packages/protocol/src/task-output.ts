import { z } from "./zod.js";
import { MachineId, RequestId, SessionId } from "./primitives.js";

/**
 * # `session.taskOutput` — a window of a background shell's output
 *
 * When Claude Code runs a `Bash` call in the background, the command's stdout and stderr go to a
 * file under Claude's temp directory (`<tmpdir>/claude/<slug>/<sessionId>/tasks/<taskId>.output`)
 * and the transcript names the task on the call's result (`backgroundTaskId`). This command reads
 * that file, by session and task, so a client can show what the command printed — live while it
 * runs, whole once it has finished. See
 * `docs/superpowers/specs/2026-09-07-claude-shells-design.md`.
 *
 * ## Stateless on purpose
 *
 * A read with an `offset`, not a subscription. Relay viewers have no disconnect signal the daemon
 * hears, so a per-subscriber tailer would leak whenever a browser tab closed; a pane that asks once
 * a second while its row is running costs one small frame per second per open pane and needs no
 * cleanup path. The reply carries the next `offset` and the file's `size`, so a caller knows when
 * it has caught up.
 *
 * ## Shape
 *
 * The request/reply pair of `history.ts`: `requestId` + `machineId` out, both echoed back, and a
 * failure travels as a field on the reply rather than as a dropped frame. A daemon that predates
 * the command answers nothing, so the client's per-request deadline is what says "this machine
 * cannot read shell output".
 *
 * ## The path is the daemon's to derive
 *
 * The client names a session and a task id; it never sends a path. The daemon knows where the
 * session's transcript is and builds the output path from that, so a caller can read exactly the
 * output files of a session it may attach to, and nothing else.
 */

/* ------------------------------------------------------------------ *
 * Bounds
 * ------------------------------------------------------------------ */

/** Ceiling on one window, and the default when the client names none. */
export const TASK_OUTPUT_MAX_BYTES = 512 * 1024;
export const TASK_OUTPUT_MAX_BYTES_DEFAULT = 128 * 1024;
/** How far before EOF a read with no `offset` starts: the tail a pane opens on. */
export const TASK_OUTPUT_TAIL_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ *
 * Command
 * ------------------------------------------------------------------ */

export const SessionTaskOutputCmd = z.object({
  type: z.literal("session.taskOutput"),
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  /** Claude's background task id — the `backgroundTaskId` on the `Bash` result, the file's stem. */
  taskId: z.string().min(1).max(64),
  /**
   * Byte offset to read from: the previous reply's `offset`, verbatim. Absent means "the tail" —
   * the daemon starts {@link TASK_OUTPUT_TAIL_BYTES} before the end of the file.
   */
  offset: z.number().int().nonnegative().optional(),
  /** Bytes this window may return. Clamped to {@link TASK_OUTPUT_MAX_BYTES}. */
  maxBytes: z.number().int().min(1).max(TASK_OUTPUT_MAX_BYTES).optional(),
});
export type SessionTaskOutputCmdMsg = z.infer<typeof SessionTaskOutputCmd>;

/* ------------------------------------------------------------------ *
 * Reply
 * ------------------------------------------------------------------ */

export const SessionTaskOutputResult = z.object({
  type: z.literal("session.taskOutput.result"),
  requestId: RequestId,
  machineId: MachineId,
  sessionId: SessionId,
  taskId: z.string().min(1),
  /**
   * The window, decoded as UTF-8. The daemon backs the window off a partial trailing multibyte
   * sequence, so no reply ends mid-character and the next `offset` accounts for it. Empty is a
   * legitimate answer: nothing new since `offset`.
   */
  text: z.string(),
  /** Where the next read should start. `offset === size` means caught up. */
  offset: z.number().int().nonnegative(),
  /** The file's length when it was read. */
  size: z.number().int().nonnegative(),
  /** Flattened failure summary, in the manner of `session.history.result`. */
  error: z.string().optional(),
});
export type SessionTaskOutputResultMsg = z.infer<typeof SessionTaskOutputResult>;
