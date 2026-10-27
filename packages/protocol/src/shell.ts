import { z } from "./zod.js";
import { ProjectId, SessionId } from "./primitives.js";

/**
 * A plain shell terminal — a panel that runs a shell, not an agent
 * (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md`).
 *
 * This is a **second** terminal feature, not a setting on the first. A `pty`-mode session's terminal
 * *is* the agent's TUI: typing into it talks to `claude`, entering it restarts the agent, and its
 * size is fixed for the life of the binding (§7.3). None of that is what somebody means when they
 * ask where the terminal is. A shell has its own cwd, resizes freely, costs nothing to open, there
 * are several per project, and it is bound to no conversation at all.
 *
 * What it reuses is the **byte path** — the ring, the 8 ms coalescing window, the backpressure
 * policy, the negotiated binary frames (`daemon/src/pty/`). What it does *not* reuse is the key
 * lifecycle: relay encryption, subscription membership and replay authorization are all organised
 * around a session, and a sessionless terminal needs its own membership and revocation story before
 * it may cross a machine boundary. Increment one **refuses remote attach** rather than answering
 * that question (§2, §4).
 */

/**
 * Names one shell terminal. Server-minted, never client-supplied.
 *
 * Randomness is not an authorization check — §4 is explicit that "an identifier's randomness is not
 * an authorization check" — so nothing downstream may treat possession of one of these as
 * permission. It is an *address*, and every operation carrying it is authorized independently.
 *
 * **Bounded, like every other string on a pre-authorization path.** A terminal id is parsed before
 * `authorizeShell` has said anything, and it is reflected back in refusal messages — so an unbounded
 * one is a caller choosing how much this daemon allocates and logs per refused frame. 128 characters
 * is four times a UUID.
 */
export const TerminalId = z.string().min(1).max(128);

/**
 * What a terminal operation is addressed to: **a strict discriminated union, never two optional
 * fields** (§3).
 *
 * The failure this shape exists to make unrepresentable is authorizing against one object and
 * dispatching to another. With `{ sessionId?, terminalId? }` a caller can send both, or neither, and
 * every handler then has to agree on which one wins — a disagreement between the authorization check
 * and the lookup is exactly one bug away, and it is silent when it happens.
 *
 * `z.strictObject` rather than `z.object` is the half of that which is easy to miss: zod *strips*
 * unknown keys by default, so `{ kind: "shell", terminalId, sessionId }` would parse cleanly into a
 * shell target and the caller would never learn that the session id it also sent was ignored.
 * Mixed addressing is a statement of confusion, and it is answered with a refusal.
 */
export const AgentPtyTarget = z.strictObject({
  kind: z.literal("agent"),
  sessionId: SessionId,
});
export type AgentPtyTargetMsg = z.infer<typeof AgentPtyTarget>;

export const ShellPtyTarget = z.strictObject({
  kind: z.literal("shell"),
  terminalId: TerminalId,
});
export type ShellPtyTargetMsg = z.infer<typeof ShellPtyTarget>;

export const PtyTarget = z.discriminatedUnion("kind", [AgentPtyTarget, ShellPtyTarget]);
export type PtyTargetMsg = z.infer<typeof PtyTarget>;

export function agentTarget(sessionId: string): AgentPtyTargetMsg {
  return { kind: "agent", sessionId };
}

export function shellTarget(terminalId: string): ShellPtyTargetMsg {
  return { kind: "shell", terminalId };
}

/**
 * The key **every internal map gains** (§3), not merely what the outbound message is stamped with.
 *
 * The ring, the coalescer, the subscriber map, the backpressure state and the binary-frame
 * association are all `sessionId`-keyed today. A shell arriving as `undefined` in any of them
 * collides two namespaces: two terminals would share one bridge entry and one terminal's output
 * could be delivered into another's screen. Kinding the key is what keeps the namespaces apart.
 *
 * The separator needs no exotic character, and it is worth saying why rather than reaching for one.
 * `escalationKey` in the session manager uses NUL because *both* of its components are caller-supplied
 * and either may contain a colon, so a colliding pair is reachable. Here the first component is the
 * discriminant of a closed union, so two keys can only collide if they share a prefix — which means
 * they are the same kind, and then the ids themselves are equal. A colon is exact.
 */
export function ptyTargetKey(target: PtyTargetMsg): string {
  return target.kind === "agent" ? `agent:${target.sessionId}` : `shell:${target.terminalId}`;
}

/**
 * `BinaryFrameHeader.type` for a chunk of shell output.
 *
 * Distinct from `pty.output` deliberately. A receiver branches on `header.type` first, and the two
 * streams carry different addressing — `pty.output` names a session, this names a terminal — so
 * sharing the string would make a frame's target depend on which field the reader happened to read.
 */
export const SHELL_OUTPUT_BINARY_TYPE = "shell.output";

/**
 * `BinaryFrameHeader.type` for a terminal's **snapshot**, the shell half of
 * {@link PTY_SNAPSHOT_BINARY_TYPE}.
 *
 * Keeps the `shell.` prefix, which is load-bearing rather than cosmetic: `BinaryFrameHeader` refuses
 * a `sessionId` on any frame whose type starts with it, so a shell snapshot inherits that refusal
 * instead of having to remember it.
 */
export const SHELL_SNAPSHOT_BINARY_TYPE = "shell.snapshot";

/**
 * The `requestId` a shell's byte stream travels under.
 *
 * The `shell:` prefix cannot collide with {@link ptyStreamRequestId}'s `pty:` however a session or a
 * terminal is named, which is the property that matters: a binary frame must be bound to the same
 * immutable target it was negotiated for (§3), and a stream id that two kinds could both produce
 * would let one be read as the other.
 */
export function shellStreamRequestId(terminalId: string): string {
  return `shell:${terminalId}`;
}

/**
 * Terminal geometry, with **finite integer bounds** (§6).
 *
 * Unbounded would be a defect on two counts: `node-pty` allocates a screen buffer from these, so a
 * caller asking for 2^31 columns is asking the daemon to allocate on demand from a pre-authorization
 * code path; and a zero or negative size is rejected by the OS in a way that surfaces as a dead
 * terminal rather than as a refusal. 1000x1000 is far past any real display and small enough to be
 * harmless.
 */
export const MAX_TERMINAL_COLS = 1000;
export const MAX_TERMINAL_ROWS = 1000;
const Cols = z.number().int().min(1).max(MAX_TERMINAL_COLS);
const Rows = z.number().int().min(1).max(MAX_TERMINAL_ROWS);

/** 80x24 is the VT100 default; a shell that opened at some other size would surprise a `stty` reader. */
export const DEFAULT_SHELL_COLS = 80;
export const DEFAULT_SHELL_ROWS = 24;

/** Same bound and same reason as `PtyInput.dataB64`: an unbounded `Buffer.from` before authorization. */
const MAX_SHELL_INPUT_B64 = 64 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Open a shell.
 *
 * `cwd` is where it starts, not a containment boundary — a shell can `cd` anywhere its OS user can
 * reach, and pretending otherwise would be theatre. `projectId` is what the **per-project** limit
 * (§5) counts against and what the client groups panels by; a shell with no project counts only
 * against the per-principal and global limits.
 */
export const ShellOpen = z.object({
  type: z.literal("shell.open"),
  requestId: z.string().min(1).optional(),
  projectId: ProjectId.optional(),
  // 4096 is past every filesystem's own path limit (Linux `PATH_MAX` is 4096, Windows extended
  // paths stop at 32767 but no real directory approaches it), and it is here for the same reason
  // `TerminalId` is bounded: this is parsed before anything has been authorized.
  cwd: z.string().min(1).max(4096).optional(),
  cols: Cols.optional(),
  rows: Rows.optional(),
});
export type ShellOpenMsg = z.infer<typeof ShellOpen>;

/**
 * List the terminals this caller may see.
 *
 * **Authorized, like every other operation** (§4). Refusing `shell.open` while leaving `list`
 * reachable is the approval bypass this feature was meant to prevent: an agent lists an existing
 * terminal and writes to it. Authorization also governs what this returns, because omitting a
 * terminal from a client's UI is not a boundary.
 */
export const ShellList = z.object({
  type: z.literal("shell.list"),
  requestId: z.string().min(1).optional(),
});
export type ShellListMsg = z.infer<typeof ShellList>;

export const ShellAttach = z.object({
  type: z.literal("shell.attach"),
  target: ShellPtyTarget,
  /** Same negotiation as `pty.attach.binary`: the client answers whether it can receive raw frames. */
  binary: z.boolean().optional(),
});
export type ShellAttachMsg = z.infer<typeof ShellAttach>;

export const ShellDetach = z.object({
  type: z.literal("shell.detach"),
  target: ShellPtyTarget,
});
export type ShellDetachMsg = z.infer<typeof ShellDetach>;

export const ShellInput = z.object({
  type: z.literal("shell.input"),
  target: ShellPtyTarget,
  dataB64: z.string().max(MAX_SHELL_INPUT_B64).regex(BASE64),
});
export type ShellInputMsg = z.infer<typeof ShellInput>;

/**
 * Resize the shell — the thing an agent PTY cannot do (§3).
 *
 * Nothing in the technology prevented that; `SIGWINCH` exists. CADRE made size a property of the
 * *binding*, so changing it is a rebind. A shell has no binding, so it resizes like any terminal —
 * and follows the writer (§6), so several views cannot fight over the geometry.
 */
export const ShellResize = z.object({
  type: z.literal("shell.resize"),
  target: ShellPtyTarget,
  cols: Cols,
  rows: Rows,
});
export type ShellResizeMsg = z.infer<typeof ShellResize>;

/**
 * Re-send the snapshot without changing the subscription.
 *
 * The one command name that is also an event name. They travel in opposite directions and are parsed
 * by disjoint unions (`ClientCommand` on the daemon, `DaemonEvent` on the client), exactly as
 * `binary.frame` already appears in both — and the alternative, inventing a second word for the
 * operation §8 names "snapshot", would make the authorization surface harder to audit rather than
 * easier.
 */
export const ShellSnapshotCmd = z.object({
  type: z.literal("shell.snapshot"),
  target: ShellPtyTarget,
});
export type ShellSnapshotCmdMsg = z.infer<typeof ShellSnapshotCmd>;

/**
 * Take the keyboard for this terminal (§6).
 *
 * Writer arbitration is **explicit** rather than inherited. Inheriting `pty.input`'s path would
 * either skip authorization where a session id is absent, or let several views race one prompt — and
 * it must never be the agent turn lease, because a shell renewing a lease would mark a conversation
 * active that nobody touched.
 */
export const ShellClaim = z.object({
  type: z.literal("shell.claim"),
  target: ShellPtyTarget,
});
export type ShellClaimMsg = z.infer<typeof ShellClaim>;

export const ShellClose = z.object({
  type: z.literal("shell.close"),
  target: ShellPtyTarget,
});
export type ShellCloseMsg = z.infer<typeof ShellClose>;

/** What a client is told about one terminal. Never carries the owning principal's identity to anyone. */
export const ShellInfo = z.object({
  terminalId: TerminalId,
  cwd: z.string(),
  projectId: ProjectId.optional(),
  cols: Cols,
  rows: Rows,
  /** The program actually launched, for a panel title. Display text, never a command to re-run. */
  shell: z.string(),
  createdAt: z.string(),
  /** True on the connection that currently holds the keyboard (§6). Per-recipient, not global. */
  controlling: z.boolean(),
});
export type ShellInfoMsg = z.infer<typeof ShellInfo>;

export const ShellOpened = z.object({
  type: z.literal("shell.opened"),
  requestId: z.string().min(1).optional(),
  terminal: ShellInfo,
});
export type ShellOpenedMsg = z.infer<typeof ShellOpened>;

export const ShellListResult = z.object({
  type: z.literal("shell.list.result"),
  requestId: z.string().min(1).optional(),
  terminals: z.array(ShellInfo),
});
export type ShellListResultMsg = z.infer<typeof ShellListResult>;

export const ShellSnapshot = z.object({
  type: z.literal("shell.snapshot"),
  terminalId: TerminalId,
  cols: Cols,
  rows: Rows,
  seq: z.number().int(),
  dataB64: z.string(),
  truncated: z.boolean().default(false),
});
export type ShellSnapshotMsg = z.infer<typeof ShellSnapshot>;

export const ShellOutput = z.object({
  type: z.literal("shell.output"),
  terminalId: TerminalId,
  seq: z.number().int().nonnegative(),
  dataB64: z.string(),
});
export type ShellOutputMsg = z.infer<typeof ShellOutput>;

/**
 * "This terminal is working" / "it went quiet".
 *
 * Its own message rather than `pty.activity`, and that separation is a requirement rather than
 * tidiness (§6): a shell's activity **must not enter session bookkeeping**. Carrying it on
 * `pty.activity` with an absent `sessionId` invites exactly the renewal a shell must never perform.
 */
export const ShellActivity = z.object({
  type: z.literal("shell.activity"),
  terminalId: TerminalId,
  idle: z.boolean(),
});
export type ShellActivityMsg = z.infer<typeof ShellActivity>;

/** Who holds the keyboard, as seen by the recipient. Broadcast to the terminal's authorized viewers. */
export const ShellWriter = z.object({
  type: z.literal("shell.writer"),
  terminalId: TerminalId,
  controlling: z.boolean(),
});
export type ShellWriterMsg = z.infer<typeof ShellWriter>;

export const ShellClosedReason = z.enum(["closed", "exited", "daemon-stopping", "revoked"]);
export type ShellClosedReasonMsg = z.infer<typeof ShellClosedReason>;

export const ShellClosed = z.object({
  type: z.literal("shell.closed"),
  terminalId: TerminalId,
  reason: ShellClosedReason,
  exitCode: z.number().int().optional(),
});
export type ShellClosedMsg = z.infer<typeof ShellClosed>;

/**
 * A refusal, or a failure, for a terminal operation.
 *
 * Its own event rather than a `session.event` of kind `error`, because a shell has no session and a
 * refusal routed through session bookkeeping would have to invent one. `terminalId` is absent when
 * the refusal is about an operation that never named a valid terminal (an unauthorized `open`, or a
 * `list`).
 */
export const ShellError = z.object({
  type: z.literal("shell.error"),
  requestId: z.string().min(1).optional(),
  terminalId: TerminalId.optional(),
  message: z.string(),
});
export type ShellErrorMsg = z.infer<typeof ShellError>;
