import { z } from "zod";
import { SessionId, MachineId, Timestamp, Vendor, UserId, DisplayName, RequestId, Role, ProjectId, WorktreeId, ConversationId } from "./primitives.js";
import { MachineCapabilitiesField, SessionMode } from "./binding.js";
import { PtyActivity, PtyOutput, PtySnapshot } from "./pty.js";
import {
  ShellActivity, ShellClosed, ShellError, ShellListResult, ShellOpened, ShellOutput, ShellSnapshot,
  ShellWriter,
} from "./shell.js";
import { BinaryEnvelope } from "./binary.js";
import {
  FsDeleteResult, FsListDirResult, FsMkdirResult, FsReadFileResult, FsRenameResult, FsRootsResult,
  FsStatResult, FsWriteFileResult,
} from "./fs.js";
import { ProjectInfo, WorktreeInfo, WorktreeStatus, FileStatusEntry } from "./vcs.js";

export const EventKind = z.enum([
  "assistant_text",
  "tool_call",
  "tool_result",
  "permission_request",
  "status",
  "error",
  "transcript_line",
  "user_message",
  "approval_resolved",
  /**
   * A `permission_request` that can no longer be answered — see {@link PermissionWithdrawnData}.
   *
   * Its own kind rather than an `approval_resolved` with a synthetic approver, and that is the whole
   * design decision. `approval_resolved` carries a `userId` and a `name`, and every row of it is
   * read — by a second viewer, by the audit trail, by the archive, forever — as *a person decided
   * this*. Manufacturing one for a request nobody answered would write a decision nobody made into
   * the permanent record, which is a strictly worse defect than the stale prompt it would clear.
   */
  "permission_withdrawn",
  /**
   * The conversation's binding changed (§4.2). In the *normalized log* rather than only on the
   * wire, so a rebind survives archival and replay-on-attach: a T1 restart must be visible to
   * someone reading the conversation later, not just to whoever had a view open at the time.
   */
  "binding_changed",
]);
export type EventKind = z.infer<typeof EventKind>;

/**
 * The `seq` of an event that does not belong to the session's ordered stream.
 *
 * Per-connection refusals ("observer role is read-only", "unknown session") are answers to a
 * *command*, not entries in the transcript: they never enter the replay ring, they are never
 * archived, and no two of them are ordered relative to each other. Stamping them 0 — which is what
 * the daemon did before this existed — put them at the position of the session's very first event,
 * so a refusal rendered next to the spawn banner instead of after the send it refused, and two of
 * them collided on one (seq, kind) pair so only the first was ever shown.
 *
 * A negative sentinel says "outside the stream" in a way no real event can claim, since
 * {@link Session} numbers from 0 upwards. A renderer must therefore keep these in arrival order and
 * place them **last**, rather than sorting them by `seq` with everything else.
 */
export const OUT_OF_BAND_SEQ = -1;

export const SessionEvent = z.object({
  type: z.literal("session.event"),
  sessionId: SessionId,
  /**
   * Position in the session's ordered event stream, from 0 — except for {@link OUT_OF_BAND_SEQ},
   * which marks an event that has no position at all. Hence `min(-1)` rather than `nonnegative()`.
   */
  seq: z.number().int().min(OUT_OF_BAND_SEQ),
  ts: Timestamp,
  event: z.object({
    kind: EventKind,
    data: z.unknown(),
  }),
  /**
   * The command this event answers, when it answers one — set today only on a spawn refusal, whose
   * {@link SessionSpawn} carried a `requestId`.
   *
   * On the envelope rather than inside `event.data` because it describes the *delivery* and not the
   * conversation: it is correlation metadata, it only ever appears on an {@link OUT_OF_BAND_SEQ}
   * event, and it must never reach the archive or a replay as though it were part of the log.
   *
   * This is the only thing that makes a pre-session refusal attributable. `sessionId` cannot be:
   * `cadred` mints one for the refusal and never registers it, so the id names nothing the caller
   * has ever heard of, and on a broadcast channel it is indistinguishable from another client's
   * failed spawn.
   */
  requestId: RequestId.optional(),
});
export type SessionEventMsg = z.infer<typeof SessionEvent>;

export const SessionStatus = z.enum(["running", "ended", "error"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionClass = z.enum(["app-managed", "human-started"]);
export type SessionClass = z.infer<typeof SessionClass>;

export const SessionSummary = z.object({
  sessionId: SessionId,
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string(),
  name: z.string().default(""),
  projectId: ProjectId.optional(),
  worktreeId: WorktreeId.optional(),
  status: SessionStatus,
  startedAt: Timestamp,
  /**
   * When the session was last *worked on* - the thing `claude --resume` and `codex resume` show.
   * For an app-managed session that is the daemon's clock at its last emitted event; for a
   * human-started mirror it is the transcript file's mtime, which is the only witness the daemon
   * has for work done outside it.
   *
   * Optional on purpose: a daemon older than this field omits it, and a client must fall back to
   * `startedAt` (plus whatever transcript it happens to hold) rather than showing nothing.
   */
  modifiedAt: Timestamp.optional(),
  lastSeq: z.number().int(), // -1 means no events emitted yet; not nonnegative by design
  class: SessionClass.default("app-managed"),
  /**
   * The durable conversation this live session executes (§2). Optional because a daemon older than
   * the split omits it, and because a client must keep treating `sessionId` as the handle it
   * attaches to either way — the id is additive information, not a replacement.
   */
  conversationId: ConversationId.optional(),
  /**
   * The live binding, flattened onto the summary so a roster row can say how a conversation is
   * being executed without a second round trip.
   *
   * `mode` is `.optional()` rather than defaulted: a daemon that predates the split omits it, and
   * defaulting would assert `sdk` for a mirror, which is the one value it is certainly not.
   */
  mode: SessionMode.optional(),
  model: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const SessionListResult = z.object({
  type: z.literal("session.list.result"),
  sessions: z.array(SessionSummary),
});
export type SessionListResultMsg = z.infer<typeof SessionListResult>;

export const SessionLifecycle = z.object({
  type: z.literal("session.lifecycle"),
  sessionId: SessionId,
  change: z.enum(["created", "ended", "error"]),
  summary: SessionSummary,
  /**
   * The `session.spawn` this `created` answers, when that spawn carried a `requestId`.
   *
   * The other half of the correlation: without it a caller matches "the next session created with
   * my vendor in my cwd", which two callers spawning at the same instant both satisfy — so one
   * attaches its terminal to a process the other launched. Only ever set on `created`, and only for
   * a session that came from a correlated spawn; a mirror, a takeover and a rebind's `created` carry
   * nothing, because no request is waiting on them.
   */
  requestId: RequestId.optional(),
});
export type SessionLifecycleMsg = z.infer<typeof SessionLifecycle>;

export const Viewer = z.object({
  userId: UserId,
  name: DisplayName,
});
export type Viewer = z.infer<typeof Viewer>;

export const PresenceViewer = Viewer.extend({
  role: Role.optional(),
  /** true = relay-authenticated principal; false = daemon-local self-declared (3a); absent = legacy local. */
  verified: z.boolean().optional(),
});
export type PresenceViewer = z.infer<typeof PresenceViewer>;

/**
 * One span of non-human material removed from a user turn's payload: an agent-completion notice, a
 * `<system-reminder>`, an AGENTS.md dump. `kind` is deliberately a free string rather than an enum
 * — the vendors add injected forms faster than this schema ships, and a client that cannot name a
 * kind should still be able to say *how much* was injected instead of failing to parse the event.
 */
export const InjectedSpan = z.object({
  kind: z.string().min(1),
  chars: z.number().int().nonnegative(),
});
export type InjectedSpan = z.infer<typeof InjectedSpan>;

/**
 * A human turn.
 *
 * `text` is what the person actually typed. That is not the same thing as what the model received:
 * a vendor CLI injects task notifications, slash-command markup, local command output and context
 * reminders into the *same* user turn, and rendering all of it as a chat bubble attributes machine
 * output to a person.
 *
 * So when the two differ, `fullText` carries the payload verbatim — nothing is dropped on the
 * wire, because somebody debugging an agent needs to see exactly what it was sent — and `injected`
 * says what was taken out to get from one to the other. Both are absent when the turn was human
 * end to end, which is the common case and keeps those events byte-identical to older daemons'.
 *
 * A client renders `text` as the bubble and puts `fullText` behind a disclosure. A turn that was
 * *entirely* injected is not a `user_message` at all: the adapter reclassifies it to a `status`
 * aside, since a notification drawn as somebody's speech is the bug this exists to fix.
 */
export const UserMessageData = z.object({
  userId: UserId,
  name: DisplayName,
  text: z.string(),
  /** The full content sent to the model. Present only when it differs from `text`. */
  fullText: z.string().optional(),
  /** What `fullText` holds and `text` does not, in source order. Present only with `fullText`. */
  injected: z.array(InjectedSpan).optional(),
});
export type UserMessageData = z.infer<typeof UserMessageData>;

export const ApprovalResolvedData = z.object({
  requestId: RequestId,
  userId: UserId,
  name: DisplayName,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
});
export type ApprovalResolvedData = z.infer<typeof ApprovalResolvedData>;

/**
 * Why a request can no longer be answered.
 *
 * Three values because three things retire a request without anyone deciding it, and a reader has
 * to be able to tell them apart: an unanswered question that was *refused* is not the same event as
 * one whose agent went away mid-question.
 *
 * - `expired` — a deadline answered for everyone. In `pty` mode the gate has already told the CLI
 *   **no** (`SessionApprovals`), so the tool call is refused, not merely forgotten.
 * - `session_ended` — the agent is gone: the CLI exited, or the session was stopped. Whatever the
 *   tool call was going to do, nothing is waiting on the answer any more.
 * - `rebound` — the conversation was rebound (§4.1 T1), so the process holding the question was
 *   replaced. The conversation continues; this particular question does not.
 *
 * **`cause` is the withdrawer's honest account, not a classification of the daemon's intent, and the
 * difference shows up on exactly one path.** When a `pty` binding is rebound, its own gate withdraws
 * first — on its way down, before the daemon's rebind sweep runs — and all it knows is that its
 * terminal session ended, so those withdrawals arrive as `session_ended` rather than `rebound`. That
 * is true (the process really did end) rather than a mislabelling, and it is preferred to the
 * alternatives: making the daemon sweep first would emit two withdrawals for one request, and
 * having the adapter guess at the daemon's reason would have it assert something it cannot know.
 * `rebound` is therefore reliable as *"a rebind caused this"* but not exhaustive of rebinds — a
 * client that renders a per-cause message must not treat the absence of `rebound` as proof that no
 * rebind happened. `reason` is what to show a human; `cause` is for coarse branching.
 */
export const PermissionWithdrawalCause = z.enum(["expired", "session_ended", "rebound"]);
export type PermissionWithdrawalCause = z.infer<typeof PermissionWithdrawalCause>;

/**
 * A `permission_request` that is no longer answerable, so a client can stop offering to answer it.
 *
 * **The defect this closes.** Nothing used to retire a request except a decision. When a gate's
 * deadline denied a call, when a CLI died with a question open, or when a rebind replaced the
 * process holding one, `cadred` kept the id in its pending ledger, an escalation could still be in
 * flight, and every attached client kept rendering an *actionable* Allow / Deny for a decision that
 * could no longer land. Clicking it was caught rather than believed — the adapter threw, the audit
 * entry was retracted — so nothing false survived; what a user got was a button that answered a
 * question already answered, and the explanation afterwards instead of before.
 *
 * **Deliberately carries no identity.** There is no `userId`, no `name` and no `decision`, and there
 * never may be: this event exists precisely because the alternative — an `approval_resolved` naming
 * a synthetic approver — would put a decision nobody made into the audit trail and the archive. A
 * withdrawal must stay distinguishable from a human decision for as long as the record exists.
 *
 * `reason` is display text composed by whoever withdrew it (the adapter's gate, or the daemon), so a
 * reader is told *why* rather than only *that*. `cause` is what a client should branch on.
 */
export const PermissionWithdrawnData = z.object({
  requestId: RequestId,
  cause: PermissionWithdrawalCause,
  reason: z.string(),
});
export type PermissionWithdrawnData = z.infer<typeof PermissionWithdrawnData>;

export const Presence = z.object({
  type: z.literal("presence"),
  sessionId: SessionId,
  viewers: z.array(PresenceViewer),
});
export type PresenceMsg = z.infer<typeof Presence>;

export const Turn = z.object({
  type: z.literal("turn"),
  sessionId: SessionId,
  holder: Viewer.nullable(),
  expiresAt: Timestamp.nullable(),
});
export type TurnMsg = z.infer<typeof Turn>;

export const ProjectListResult = z.object({ type: z.literal("project.list.result"), projects: z.array(ProjectInfo) });
export type ProjectListResultMsg = z.infer<typeof ProjectListResult>;

export const ProjectLifecycle = z.object({
  type: z.literal("project.lifecycle"),
  change: z.enum(["added", "removed", "health"]),
  project: ProjectInfo,
  requestId: RequestId.optional(),
});
export type ProjectLifecycleMsg = z.infer<typeof ProjectLifecycle>;

export const WorktreeListResult = z.object({ type: z.literal("worktree.list.result"), projectId: ProjectId, worktrees: z.array(WorktreeInfo) });
export type WorktreeListResultMsg = z.infer<typeof WorktreeListResult>;

export const WorktreeLifecycle = z.object({ type: z.literal("worktree.lifecycle"), change: z.enum(["created", "removed", "merged"]), worktree: WorktreeInfo });
export type WorktreeLifecycleMsg = z.infer<typeof WorktreeLifecycle>;

export const WorktreeStatusEvent = z.object({ type: z.literal("worktree.status"), worktreeId: WorktreeId, status: WorktreeStatus, files: z.array(FileStatusEntry).optional() });
export type WorktreeStatusEventMsg = z.infer<typeof WorktreeStatusEvent>;

/** A daemon's relay binding, ids and URLs only — never key material (§7.3). */
export const DaemonBindingInfo = z.object({
  bindingId: z.string().min(1),
  relayUrl: z.string().min(1),
  machineId: MachineId,
  workspaceId: z.string().min(1).optional(),
});
export type DaemonBindingInfoMsg = z.infer<typeof DaemonBindingInfo>;

export const DaemonInfoResult = z.object({
  type: z.literal("daemon.info.result"),
  pid: z.number().int().nonnegative(),
  /** The port actually bound, which differs from the requested one when `--port 0` was used. */
  port: z.number().int().nonnegative(),
  url: z.string().min(1),
  stateDir: z.string().min(1),
  logFile: z.string().min(1),
  /**
   * Minted once per boot. This is what lets a stale lock file be told from a live holder whose pid
   * the OS has since recycled, so the crash-recovery rule has a tie-breaker (§7.6).
   */
  nonce: z.string().min(1),
  cadreVersion: z.string().min(1),
  protocolVersion: z.string().min(1),
  nodeVersion: z.string().min(1),
  /** Gates exactly one thing: whether a client offers Stop. Otherwise display copy (§7.5). */
  /**
   * How this daemon came to exist. `login` means an OS mechanism started it — a Scheduled Task,
   * LaunchAgent or systemd user unit — which is distinct from `foreground` in a way that matters:
   * something is supervising it, so stopping it from a client achieves nothing because it comes
   * straight back. The correct action there is `cadre daemon disable`.
   */
  startedBy: z.enum(["app", "cli", "foreground", "login"]),
  startedAt: Timestamp,
  capabilities: z.array(Vendor),
  /**
   * The `(vendor, mode)` refinement of `capabilities` — which modes this daemon can actually execute.
   *
   * Optional so a client built against an older daemon still parses; absent means "not advertised",
   * not "none". See {@link MachineCapability}.
   */
  adapters: MachineCapabilitiesField,
  bindings: z.array(DaemonBindingInfo),
});
export type DaemonInfoResultMsg = z.infer<typeof DaemonInfoResult>;

export const DaemonShutdownAck = z.object({
  type: z.literal("daemon.shutdown.ack"),
  /** False when the daemon declined, with `reason` saying why (e.g. sessions still running). */
  accepted: z.boolean(),
  reason: z.string().min(1).optional(),
});
export type DaemonShutdownAckMsg = z.infer<typeof DaemonShutdownAck>;

/**
 * The daemon is refusing this connection because the client declared an incompatible protocol
 * version. Sent immediately before the socket is closed with
 * {@link PROTOCOL_MISMATCH_CLOSE_CODE}, so the refusal survives both a client that reads events and
 * one that only watches close codes.
 *
 * Carries **both** versions and the remediation, because the whole point of the gate is that the
 * failure names itself instead of surfacing later as an unrelated symptom.
 */
export const DaemonProtocolMismatch = z.object({
  type: z.literal("daemon.protocol.mismatch"),
  /** What the daemon speaks. */
  daemonVersion: z.string().min(1),
  /** What the client said it speaks, echoed back so a log line is self-contained. */
  clientVersion: z.string().min(1),
  /** Human-readable, names both versions and the rule that was applied. */
  reason: z.string().min(1),
  /** What to do about it. */
  hint: z.string().min(1),
});
export type DaemonProtocolMismatchMsg = z.infer<typeof DaemonProtocolMismatch>;

/** Acknowledges a `request.cancel`. `outcome: "unknown"` means nothing was in flight under that
 *  `requestId` — the work had already finished, or never started. Sent either way so a caller
 *  never waits on a cancel that raced its own result. */
export const RequestCancelled = z.object({
  type: z.literal("request.cancelled"),
  requestId: RequestId,
  machineId: MachineId.optional(),
  outcome: z.enum(["cancelled", "unknown"]),
  reason: z.string().optional(),
});
export type RequestCancelledMsg = z.infer<typeof RequestCancelled>;

export const DaemonEvent = z.discriminatedUnion("type", [
  DaemonInfoResult,
  DaemonShutdownAck,
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
  Presence,
  Turn,
  // The terminal channel of `pty` mode — its own stream, never `session.event` (I4).
  PtySnapshot,
  PtyOutput,
  // Broadcast, unlike the two above: it is what a chat-only view uses instead of subscribing.
  PtyActivity,
  // The shell terminal's own stream. Never `pty.*` with an absent session id: a shell's activity must
  // not be able to enter session bookkeeping, and a message that could name either object would.
  ShellOpened,
  ShellListResult,
  ShellSnapshot,
  ShellOutput,
  ShellActivity,
  ShellWriter,
  ShellClosed,
  ShellError,
  ProjectListResult,
  ProjectLifecycle,
  WorktreeListResult,
  WorktreeLifecycle,
  WorktreeStatusEvent,
  FsListDirResult,
  FsRootsResult,
  FsStatResult,
  FsReadFileResult,
  FsWriteFileResult,
  FsMkdirResult,
  FsDeleteResult,
  FsRenameResult,
  DaemonProtocolMismatch,
  RequestCancelled,
  // Daemon -> client bulk payload on a text-only transport; see BinaryEnvelope.
  BinaryEnvelope,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
