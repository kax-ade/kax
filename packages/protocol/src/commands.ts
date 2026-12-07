import { SessionContext } from "./context-controls.js";
import { ReplyCommandInput, ReplyCommandResize, ReplyCommandRun, ReplyCommandAttach, ReplyCommandStop, ReplyCommandDetach } from "./reply-command.js";
import {
  MachineProviderAccountsReadCmd, MachineProviderAccountsCreateCmd,
  MachineProviderAccountsSelectCmd, MachineProviderAccountsRetireCmd,
  MachineProviderAccountsQuotaCmd,
} from "./provider-accounts.js";
import { z } from "./zod.js";
import { PluginTurnOrigin } from "./events.js";
import { BinaryEnvelope } from "./binary.js";
import {
  FsDeleteCmd, FsListDirCmd, FsMkdirCmd, FsOpenNativeCmd, FsReadFileCmd, FsRenameCmd, FsRootsCmd,
  FsStatCmd, FsWriteFileCmd,
} from "./fs.js";
import { CustomModelInput, ModelEffort, PermissionMode, ProviderAuthMode, ProviderExecutableMethod, ProviderProfileInput, RebindTarget, RebindTier, SpawnArgs } from "./binding.js";
import { MentionRef } from "./mentions.js";
import { PtyAttach, PtyDetach, PtyInput, PtyResize } from "./pty.js";
import { SessionSearchCmd } from "./search.js";
import { SessionHistoryCmd } from "./history.js";
import { SessionRoundsCmd } from "./round-history.js";
import { SessionBranch, SessionBranchExport } from "./branch.js";
import { SessionRewind } from "./rewind.js";
import { SessionTaskOutputCmd } from "./task-output.js";
import { VcsDiffCmd, VcsRemoteCmd, VcsStatusRequest, VcsSummaryCmd } from "./vcs.js";
// `events.ts` does not import this module, so this direction forms no cycle. The two request enums
// live there beside the statuses they narrow, which is the only place the subset relation is visible.
import { GoalStatusRequest, LoopSchedule, LoopStatusRequest } from "./events.js";
import {
  MachinePluginsAssetReadCmd,
  MachinePluginsConfigReadCmd,
  MachinePluginsConfigWriteCmd,
  MachinePluginsInstallCmd,
  MachinePluginsReadCmd,
  MachinePluginsSetEnabledCmd,
  MachinePluginsUninstallCmd,
  PluginCall,
  PluginMessage,
} from "./plugins.js";
import { MachineNodeInstallCmd, MachineNodeReadCmd, MachineNodeWriteCmd } from "./node-runtime.js";
import {
  MachineComputerUseGrantCmd,
  MachineComputerUseInstallCmd,
  MachineComputerUseReadCmd,
  MachineComputerUseWriteCmd,
} from "./computer-use.js";
import { MachineEnvironmentCheckCmd, MachineEnvironmentFixCmd, MachineEnvironmentUndoCmd } from "./environment.js";
import { MachineCodexDaemonRestartCmd } from "./codex-daemon.js";
import { MachineProviderCliPlanCmd, MachineProviderCliUpdateCmd } from "./provider-cli.js";
import {
  MachinePromptEnhancementReadCmd,
  MachinePromptEnhancementWriteCmd,
  PromptEnhanceCancelCmd,
  PromptEnhanceCmd,
} from "./prompt-enhance.js";
import {
  ShellAttach, ShellClaim, ShellClose, ShellDetach, ShellInput, ShellList, ShellOpen, ShellResize,
  ShellSnapshotCmd,
} from "./shell.js";
import {
  Vendor,
  SessionId,
  SessionPeerAccess,
  SessionPeerMode,
  ConversationId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
  QueuedMessageId,
  DisplayName,
  Role,
  ProjectId,
  WorktreeId,
} from "./primitives.js";

// One exported const per branch, as every other discriminated union here declares them:
// an anonymous object literal inline in the union emits as an inline JSON Schema object,
// which a struct generator has no name to give. See schema/unions.test.ts.
export const SpawnTargetWorktreeNew = z.object({ kind: z.literal("worktree.new"), projectId: ProjectId, ref: z.string().optional(), base: z.string().optional() });
export const SpawnTargetWorktreeExisting = z.object({ kind: z.literal("worktree.existing"), worktreeId: WorktreeId });
export const SpawnTargetProject = z.object({ kind: z.literal("project"), projectId: ProjectId });

export const SpawnTarget = z.discriminatedUnion("kind", [
  SpawnTargetWorktreeNew,
  SpawnTargetWorktreeExisting,
  SpawnTargetProject,
]);
export type SpawnTargetMsg = z.infer<typeof SpawnTarget>;

export const SessionSpawn = z.object({
  type: z.literal("session.spawn"),
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string().min(1).optional(),
  target: SpawnTarget.optional(),
  /**
   * Adapter arguments. Still an open record — vendor-specific keys (`resume`, `resumeThreadId`,
   * `forkSession`, …) must keep flowing through untouched — but the four keys that make up the
   * binding now carry a declared shape. See {@link SpawnArgs}.
   */
  args: SpawnArgs.prefault({}),
  /**
   * Continue an existing durable conversation (§2) instead of starting one. Absent means "new
   * conversation", which is every spawn today; the daemon mints an id.
   */
  conversationId: ConversationId.optional(),
  /**
   * Correlates the daemon's answer with this request.
   *
   * Without it a spawn has **no identity until it succeeds**, and that costs two things. A refusal
   * raised before the session exists is stamped with an id the daemon minted for the refusal and
   * never registered, so no client can tell whose spawn it answers — it arrives for a session
   * nothing has a row, a panel or a transcript for. And every daemon event is broadcast to every
   * connection, so two callers spawning the same vendor in the same cwd at the same instant cannot
   * tell their answers apart at all: the second one adopts the first one's session, or shows the
   * first one's refusal as its own.
   *
   * Echoed back on {@link SessionEvent} for a refusal and on {@link SessionLifecycle} for the
   * `created` that answers a successful spawn — one answer per request, whichever it is. Optional
   * because a daemon older than this ignores it and a client older than it never sends one; both
   * fall back to the heuristics they used before.
   */
  requestId: RequestId.optional(),
});
export type SessionSpawnMsg = z.infer<typeof SessionSpawn>;

/**
 * Change the model of a running conversation.
 *
 * A narrow front door for the T0 case (§4.1), kept separate from {@link SessionRebind} because it
 * is the one rebind that is *never* a restart when the adapter supports it, so a client offering a
 * model picker needs no tier machinery. The daemon still refuses rather than silently restarting
 * when the adapter cannot do it in place — see `SessionRebind.acceptTier`.
 */
export const SessionResume = z.object({
  type: z.literal("session.resume"),
  sessionId: SessionId,
  clientMsgId: z.string(),
});
export type SessionResumeMsg = z.infer<typeof SessionResume>;

export const SessionSetModel = z.object({
  type: z.literal("session.setModel"),
  sessionId: SessionId,
  model: z.string().min(1),
});
export type SessionSetModelMsg = z.infer<typeof SessionSetModel>;

/**
 * Change how much of the approval gate is off, on a running conversation.
 *
 * A narrow front door beside {@link SessionSetModel}, for its reason and one more of its own. The
 * shared reason: a `permissionMode` change is always T0 ({@link rebindTier}), so a client offering
 * a picker needs no tier machinery to use it.
 *
 * The reason of its own is that this is the only command in this file that **widens what an agent
 * may do without being asked**, so the daemon gates it on more than the ability to send. A viewer
 * who cannot answer a permission prompt cannot switch the prompt off either, and `bypass`
 * additionally needs the right to write on the machine — the two checks the daemon already
 * resolves, applied to the control that would otherwise route around both of them.
 *
 * `userId` for the reason `PermissionDecision` carries one: an auto-allowed request is recorded
 * against **the person who set the mode**, because the ledger's value is that every row names
 * somebody who really decided, and a synthetic approver spends it.
 */
export const SessionSetPermissionMode = z.object({
  type: z.literal("session.setPermissionMode"),
  sessionId: SessionId,
  userId: UserId,
  mode: PermissionMode,
});
export type SessionSetPermissionModeMsg = z.infer<typeof SessionSetPermissionMode>;

/**
 * Move a conversation onto a different binding (§4).
 *
 * `acceptTier` is the mechanism that makes "T1 restarts the process" enforceable rather than
 * advisory: the daemon computes the real tier and **refuses** anything above what the caller
 * consented to. A client that has not told the user "this restarts the agent" cannot accidentally
 * cause a restart, because it will not have sent `acceptTier: "T1"`. Omitting it means `T0` — the
 * safest reading of a caller that did not think about cost.
 */
export const SessionRebind = z.object({
  type: z.literal("session.rebind"),
  sessionId: SessionId,
  to: RebindTarget,
  acceptTier: RebindTier.default("T0"),
  /**
   * Rebind requires idle (§4.2). When the conversation is mid-turn this either blocks (default) or,
   * with `interrupt`, stops the turn first — the explicit confirmation the rule calls for.
   */
  interrupt: z.boolean().default(false),
});
export type SessionRebindMsg = z.infer<typeof SessionRebind>;

/**
 * Stop the turn in progress without ending the session.
 *
 * Every adapter has implemented `interrupt()` since the contract was written and
 * `AgentOperation::Interrupt` has always dispatched to it, but until now nothing outside
 * `cadre-adapter`'s own tests could reach it: the only caller was the rebind path, which interrupts
 * as a *precondition* for moving the binding rather than as a thing a person asked for. So a turn
 * that had gone wrong could be waited out or the session could be stopped, and there was nothing in
 * between. This is that.
 *
 * Deliberately **not** a flag on {@link SessionInput} or a second meaning for
 * {@link SessionRebind}`.interrupt`. Those two interrupt in order to do something else; this one
 * interrupts because that is the whole request, and the daemon reports it as
 * `stopReason: "cancelled"` rather than as the side effect of a rebind nobody asked for.
 *
 * `userId` for the same reason {@link SessionInput} carries one: stopping someone else's turn is a
 * write, so it is role-checked, and over the relay the stamped identity wins.
 */
export const SessionInterrupt = z.object({
  type: z.literal("session.interrupt"),
  sessionId: SessionId,
  userId: UserId,
});
export type SessionInterruptMsg = z.infer<typeof SessionInterrupt>;

/**
 * Stop one subagent, leaving the session and every other agent running.
 *
 * The same right as {@link SessionInterrupt}: anyone who may stop the session may stop one of its
 * agents, and an observer may do neither. `subagentId` is the `subagentId` of a `subagent` event.
 * A refusal comes back to the sender only; success is the agent's next `subagent` event saying
 * `cancelled`. Claude answers with `stop_task`; a session that cannot stop one agent on its own
 * refuses, and its `subagent` events say so beforehand with `canStop: false`.
 */
export const SessionSubagentStop = z.object({
  type: z.literal("session.subagent.stop"),
  sessionId: SessionId,
  userId: UserId,
  subagentId: z.string().min(1),
});
export type SessionSubagentStopMsg = z.infer<typeof SessionSubagentStop>;

/**
 * Move a foreground subagent to the background, so the turn that spawned it carries on without
 * waiting — the terminal's Ctrl+B. Gated as {@link SessionSubagentStop} is. `toolCallId` is the
 * spawning tool call (`subagent.toolCallId`), which is what the vendor addresses.
 */
export const SessionSubagentBackground = z.object({
  type: z.literal("session.subagent.background"),
  sessionId: SessionId,
  userId: UserId,
  toolCallId: z.string().min(1),
});
export type SessionSubagentBackgroundMsg = z.infer<typeof SessionSubagentBackground>;

/**
 * Send a direct user message to one subagent, addressed through its parent session (#999).
 *
 * The same right as {@link SessionSubagentStop}: anyone who may write to the parent session may
 * message one of its subagents, and an observer may do neither. `subagentId` is the `subagentId`
 * of a `subagent` event. A refusal comes back to the sender only; a session that cannot accept
 * direct input for a child (such as Claude, or Codex multi-agent v2) refuses, and its `subagent`
 * events say so beforehand by leaving `canInput` false or absent.
 */
export const SessionSubagentInput = z.object({
  type: z.literal("session.subagent.input"),
  sessionId: SessionId,
  userId: UserId,
  subagentId: z.string().min(1),
  text: z.string().min(1),
});
export type SessionSubagentInputMsg = z.infer<typeof SessionSubagentInput>;

/**
 * Grant one session (`sessionId`) peer access (`read` or `write`) to another session
 * (`targetSessionId`) on the same daemon (#2063).
 *
 * Requires write authority (non-observer) on both sessions, refuses self-grants and read-only
 * subagents, and never crosses relay bindings.
 */
export const SessionPeerGrant = z.object({
  type: z.literal("session.peer.grant"),
  sessionId: SessionId,
  userId: UserId,
  targetSessionId: SessionId,
  access: SessionPeerAccess,
});
export type SessionPeerGrantMsg = z.infer<typeof SessionPeerGrant>;

/** Revoke `sessionId`'s peer access to `targetSessionId` (#2063). */
export const SessionPeerRevoke = z.object({
  type: z.literal("session.peer.revoke"),
  sessionId: SessionId,
  userId: UserId,
  targetSessionId: SessionId,
});
export type SessionPeerRevokeMsg = z.infer<typeof SessionPeerRevoke>;

/**
 * Send a fire-and-forget session-to-session message from `sessionId` to `targetSessionId` (#2063).
 *
 * - `mode: "fork"` (default when omitted): forks the target session (requires read access), starts
 *   the fork with zero peer grants and `hop + 1`, and delivers `text` as its initial prompt.
 * - `mode: "write"`: requires an explicit `write` peer grant from `sessionId` to `targetSessionId`
 *   and queues `text` into the live target session attributed to `sessionId`.
 *
 * Both modes enforce the daemon's hop limit (`MAX_SESSION_PEER_HOPS = 4`) to prevent loops.
 */
export const SessionPeerSend = z.object({
  type: z.literal("session.peer.send"),
  requestId: z.string().min(1),
  sessionId: SessionId,
  userId: UserId,
  targetSessionId: SessionId,
  mode: SessionPeerMode.optional(),
  text: z.string().min(1),
  cwd: z.string().min(1).optional(),
});
export type SessionPeerSendMsg = z.infer<typeof SessionPeerSend>;

/**
 * Ask the vendor for this session's MCP roster again.
 *
 * A **re-query, not a reconnect**, and the distinction is the whole reason this message is small.
 * It reports where the servers stand right now; a server that failed to start is still failed
 * afterwards, only freshly so. What relaunches a failed server is a restart, which is
 * {@link RebindTarget.restart} and is priced accordingly — this one costs a request.
 *
 * **Session-wide, with no server name on it.** Both vendors that report a roster report all of it
 * at once (codex's `mcpServerStatus/list`; claude's `init` frame), so a name here would be a
 * parameter the daemon could only ignore — and a field that is ignored is a promise the wire does
 * not keep. A UI that puts the control on one row is welcome to; it is asking about the list.
 *
 * `userId` for the reason {@link SessionInterrupt} carries one: acting on someone else's session is
 * a write, so it is role-checked, and over the relay the stamped identity wins.
 *
 * Refused, never silently ignored, on a vendor that cannot be asked twice — see
 * `vendorCanRequeryMcp`, which lets a client know that before the click rather than after it.
 */
export const SessionMcpRefresh = z.object({
  type: z.literal("session.mcp.refresh"),
  sessionId: SessionId,
  userId: UserId,
});
export type SessionMcpRefreshMsg = z.infer<typeof SessionMcpRefresh>;

export const SessionInput = z.object({
  type: z.literal("session.input"),
  sessionId: SessionId,
  userId: UserId,
  text: z.string(),
  clientMsgId: ClientMsgId,
  /**
   * The people this message names, and the reason it might not reach the agent at all.
   *
   * A non-empty list makes the message **held**: the daemon logs it and badges the people named, but
   * does not hand it to the agent, because it was addressed to a colleague rather than to the model.
   * The next message that names nobody carries the held ones into its turn as labelled context. See
   * `docs/superpowers/specs/2026-08-27-at-mentions-design.md`.
   *
   * **Only what a picker chose belongs here.** The daemon never parses `@name` out of `text`, so a
   * message reading `ping ops@example.com` mentions nobody and goes to the agent like any other.
   * Matching prose would make display names — which are neither unique nor free of spaces — decide
   * whether somebody's message was delivered.
   *
   * Defaulted, so every client built before this field existed keeps sending exactly what it sent.
   */
  mentions: z.array(MentionRef).default([]),
  /**
   * Whether this message may wait for a turn boundary instead of being sent into a running turn.
   *
   * `true` asks the daemon to **queue** the message when the session is `running` or
   * `requires_action`, and to release it at the next `end_turn` — the behaviour both vendor CLIs
   * implement natively. `false`, which is the default and therefore what every existing caller
   * keeps meaning, hands it to the agent immediately whatever the agent is doing.
   *
   * **Opt-in rather than a daemon-wide policy**, for one reason worth stating: a client that does
   * not render {@link QueueState} would show nothing at all between the send and the flush, so a
   * message would appear to vanish. Making the queue something a client asks for is what keeps an
   * older client's behaviour exactly what it was.
   *
   * It is an *upper bound on waiting*, not a guarantee of it: an idle session sends through, and a
   * queue is drained by the next delivered message as well as by the turn boundary. See
   * `docs/superpowers/specs/2026-09-01-message-queueing-design.md`.
   */
  queueWhenBusy: z.boolean().default(false),
  /**
   * Whether a message sent into a running turn should **steer** it rather than wait for its end
   * (#1443).
   *
   * Only meaningful beside `queueWhenBusy: true`. When the session's agent can steer
   * ({@link SessionCommands.canSteer}), the daemon hands the message to the agent at once and the
   * agent reads it at its next tool-call gap, without the turn being interrupted. Until the agent
   * reports reading it, the message stays in {@link QueueState} marked `steering`, so a person can
   * still take it back or defer it to the turn's end; once read, it is logged as a `user_message`
   * with {@link UserMessageData.steer} where it actually landed.
   *
   * When the agent cannot steer — an older CLI, a vendor without the capability — this is ignored
   * and the message queues exactly as `queueWhenBusy` alone would. Defaulted, so every client built
   * before this field keeps meaning what it meant.
   */
  steer: z.boolean().default(false),
  /**
   * **The plugin that asked for this turn, when one did.**
   *
   * A plugin acts over the signed-in person's own connection, so at the daemon this command is
   * indistinguishable from that person typing: the claim cannot be inferred from the socket and has
   * to be made by the client that dispatched it. It is then written into the `user_message` this
   * command produces ({@link UserMessageData.pluginOrigin}), which is what makes the attribution
   * survive reaching another viewer and a restart — the point of paying for a protocol change
   * rather than decorating the sender's own view.
   *
   * # What the daemon does and does not do with it
   *
   * It **carries** it, and it is deliberately not a permission: nothing here decides whether the
   * plugin was allowed to send. That decision is the client's delegation rule (a gesture in
   * host-owned UI) and the daemon's own share-role gate, both of which have already run by the time
   * this field exists. Treating it as an authorization would put a *claim* where a *check* belongs.
   *
   * It is also not verified, and cannot be: any client may put a plugin id here. What it buys is
   * honesty about a turn the user *did* consent to, not a defence against a client that lies —
   * which is why a reader renders it as attribution rather than treating it as provenance.
   *
   * Optional, so every client built before this field keeps sending exactly what it sent.
   */
  pluginOrigin: PluginTurnOrigin.optional(),
  /**
   * The reasoning effort this message is sent at, as the composer's picker chose it.
   *
   * Applied by the daemon just before the message reaches the agent — immediately, or when a queued
   * message is released — and only when it differs from the level last applied, so a client may send
   * it on every message. It then holds for later turns, as the vendors' own `/effort` does. `default`
   * hands the choice back to the vendor. Absent changes nothing, which is what every client built
   * before this field sends.
   */
  effort: ModelEffort.optional(),
  /**
   * The language the sender wants the agent to reply in, as the client's settings name it — for
   * example `"Simplified Chinese (简体中文)"` (#1383).
   *
   * **Restated on every turn, not set once**, because "once" is what failed: a project's
   * `CLAUDE.md` saying "always reply in Chinese" sat in a long conversation's context and the model
   * still drifted into English. The daemon appends a short instruction to the turn the agent
   * receives (`reply_language` in {@link UserMessageData.injected}), so the reminder is always the
   * most recent thing in context. The bubble keeps what the person typed.
   *
   * Absent sends nothing extra, which is what every client built before this field sends. The daemon
   * flattens it to one line and caps it, since it becomes prompt text.
   */
  replyLanguage: z.string().trim().min(1).max(80).optional(),
});
export type SessionInputMsg = z.infer<typeof SessionInput>;

/**
 * Drop one of **your own** queued messages.
 *
 * Own, rather than anyone's: a queued message is a thing a person is waiting to say, and removing
 * a colleague's is both invisible to them and unnecessary — the queue drains on its own. The turn
 * lease arbitrates writing; it has nothing to say about withdrawing something already accepted.
 *
 * Silent when the id is unknown. A `remove` races the flush that would have delivered it, and the
 * loser of that race asked for something that has already happened.
 */
export const SessionQueueRemove = z.object({
  type: z.literal("session.queue.remove"),
  sessionId: SessionId,
  userId: UserId,
  queuedId: QueuedMessageId,
});
export type SessionQueueRemoveMsg = z.infer<typeof SessionQueueRemove>;

/** Drop every message **you** have queued on this session. Silent when you have none. */
export const SessionQueueClear = z.object({
  type: z.literal("session.queue.clear"),
  sessionId: SessionId,
  userId: UserId,
});
export type SessionQueueClearMsg = z.infer<typeof SessionQueueClear>;

/**
 * Send the queue **now**: interrupt the turn in progress, then deliver everything queued.
 *
 * This is the gesture both vendor CLIs already have — Claude binds it to Enter on an empty
 * composer (`input_send_queued_now`, which calls `interruptRunningTurn` first), Codex to Esc
 * ("press esc to interrupt and send immediately"). It is deliberately **not** a flag on
 * {@link SessionInterrupt}: an interrupt with nothing queued must keep meaning exactly what it
 * means today, and in a shared session one person's Stop must not fire another's queued message.
 *
 * The interrupt is skipped when nothing is running, so this is also how a queue held by a
 * `cancelled` or `error` settle is released.
 */
export const SessionQueueFlush = z.object({
  type: z.literal("session.queue.flush"),
  sessionId: SessionId,
  userId: UserId,
});
export type SessionQueueFlushMsg = z.infer<typeof SessionQueueFlush>;

/**
 * Steer the running turn with one waiting message **now**, without interrupting it (#1443).
 *
 * The 立即引导 button. The message is handed to the agent, which reads it at its next tool-call gap;
 * it stays in {@link QueueState} marked `steering` until it has been read. Own messages only, like
 * {@link SessionQueueRemove}. Refused when the agent cannot steer; silent when the id is unknown —
 * the turn may have ended and the queue flushed meanwhile.
 */
export const SessionQueueSteer = z.object({
  type: z.literal("session.queue.steer"),
  sessionId: SessionId,
  userId: UserId,
  queuedId: QueuedMessageId,
});
export type SessionQueueSteerMsg = z.infer<typeof SessionQueueSteer>;

/**
 * Take a steering message back and send it **after this turn ends** instead (#1443).
 *
 * The 等这一轮结束再发 button. If the agent has not read the message yet it is withdrawn from the
 * agent and waits in the queue for the turn boundary. If the agent read it first, the steer has
 * already happened and the daemon says so with an `error` reply naming the message — it cannot be
 * un-said. Own messages only; silent when the id is unknown.
 */
export const SessionQueueDefer = z.object({
  type: z.literal("session.queue.defer"),
  sessionId: SessionId,
  userId: UserId,
  queuedId: QueuedMessageId,
});
export type SessionQueueDeferMsg = z.infer<typeof SessionQueueDefer>;

export const PermissionDecision = z.object({
  type: z.literal("permission.decision"),
  sessionId: SessionId,
  requestId: RequestId,
  userId: UserId,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
});
export type PermissionDecisionMsg = z.infer<typeof PermissionDecision>;

/**
 * Answer — or deliberately skip — an `agent_question`.
 *
 * **Not a `permission.decision` with extra fields**, for the reason `agent_question` is its own
 * event kind: an answer is not a permission, and the two must not share an audit row.
 *
 * # Two things it does differently from an approval, both deliberate
 *
 * **Authorization is `write`, and the turn lease is *not* required.** An approval needs the lease
 * because it decides what runs; a question decides what the agent *chooses*, and a writable
 * colleague watching a question sit unanswered is worse than a bystander answering one. This is a
 * second authorization rule rather than a reuse of the first, and it is written down here so it
 * does not later read as an oversight. An observer is still refused.
 *
 * **First answer wins, and the daemon claims rather than checks.** With no lease serialising the
 * answerers, two people answering at the same instant is ordinary rather than freak; the loser is
 * refused before anything reaches the vendor, so one question can never produce two
 * `question_answered` rows naming two different people.
 */
export const QuestionAnswer = z.object({
  type: z.literal("question.answer"),
  sessionId: SessionId,
  requestId: RequestId,
  userId: UserId,
  /** `skipped` sends the agent a stated reason to proceed; it never sends an empty answer. */
  outcome: z.enum(["answered", "skipped"]),
  /**
   * May answer a subset of the ask's questions. Rejected rather than sanitised when it names a
   * question that was not asked, picks an option that was not offered, gives several options to a
   * single-select, or carries `other` where the question did not allow one — a malformed answer
   * that reached the vendor would either produce nonsense tool input or silently answer a different
   * question than the one asked.
   */
  answers: z.array(z.object({
    questionId: z.string(),
    optionIds: z.array(z.string()).default([]),
    other: z.string().optional(),
  })).default([]),
  notes: z.string().optional(),
});
export type QuestionAnswerMsg = z.infer<typeof QuestionAnswer>;

export const SessionList = z.object({
  type: z.literal("session.list"),
});
export type SessionListMsg = z.infer<typeof SessionList>;

export const SessionAttach = z.object({
  type: z.literal("session.attach"),
  sessionId: SessionId,
  fromSeq: z.number().int().nonnegative().default(0),
});
export type SessionAttachMsg = z.infer<typeof SessionAttach>;

export const SessionTakeover = z.object({
  type: z.literal("session.takeover"),
  sessionId: SessionId,
  userId: UserId,
  clientMsgId: ClientMsgId,
  /**
   * Proceed even though it takes something from somebody who has not finished with it.
   *
   * Required for exactly one case: an `alive` session whose turn lease is **unexpired** and held by
   * another person. That lease is a person mid-sentence, so the daemon refuses without this and
   * names the holder in the refusal, which is what makes the client ask before it takes rather
   * than after. An expired lease, a lease the requester already holds, a `dead` session and an
   * `occupied` one all proceed without it — none of them interrupts anyone.
   *
   * Deliberately **not** a general override: it does not force a process that will not stop, and
   * `stop`'s refusal ignores it. That is {@link SessionTakeover}'s `kill`.
   */
  force: z.boolean().default(false),
  /**
   * End the occupying process **forcibly** when it will not stop when asked (`TerminateProcess` on
   * Windows, `SIGKILL` elsewhere).
   *
   * Sent only after a take-over came back refused with `takeover: "stopFailed"` and the person
   * confirmed a warning that the process is ended mid-write. On Windows that refusal is the only
   * answer a graceful stop can get - there is no polite request a console process answers - so
   * without this an occupied conversation there could never be taken over. It escalates nothing
   * else: a refusal that is not `stopFailed` (the pid is no longer the process CADRE saw, a Codex
   * app-server running other conversations) is refused again with it set.
   */
  kill: z.boolean().default(false),
});
export type SessionTakeoverMsg = z.infer<typeof SessionTakeover>;

export const ClientHello = z.object({
  type: z.literal("client.hello"),
  userId: UserId,
  name: DisplayName,
  /**
   * Loopback capability token, from `daemon.lock`. Optional in the schema because relay-mode
   * clients never carry one (the relay stamps their identity) - but a local daemon **requires** it
   * by default (#746), and refuses every command but `daemon.info` from a connection that has not
   * presented it. Only a daemon started with `CADRE_REQUIRE_TOKEN=0` accepts a hello without it.
   * See DESIGN.md §10.
   */
  token: z.string().min(1).optional(),
  /**
   * The protocol version this client speaks, so skew is caught at *connection* time rather than at
   * probe time. `daemon.info.protocolVersion` already reports the daemon's, but that is a
   * diagnostic a client may never run and cannot be a gate: it answers before authentication and
   * the client is free to ignore it.
   *
   * **Optional, and its absence means "accept".** Every client shipped before this field existed
   * omits it, and refusing them would be a breaking change to make an additive one — so an
   * unversioned client is grandfathered in, exactly as it behaves today. The daemon may be
   * configured to require it (`TransportServerOptions.requireProtocolVersion`), which is off by
   * default and is the migration lever for the release that stops grandfathering.
   */
  protocolVersion: z.string().min(1).optional(),
  /**
   * The plugin contribution `kind` values this client's parser understands (typically
   * {@link PLUGIN_CONTRIBUTION_KINDS}).
   *
   * **Open strings, optional.** Kept as plain strings (not a closed enum) so a newer client naming
   * a future contribution kind is never refused by an older daemon's `client.hello` validator, and
   * optional so pre-capability clients omit it and stay accepted.
   *
   * When present, the daemon filters `machine.plugins.result` replies and broadcasts for this peer:
   * any package declaring a contribution `kind` outside this set is excluded from `plugins` and
   * reported as present-but-unloadable in `unreadable` with `reason: "unknown-contribution"`
   * (#1122, #1067 §3.2 option 1), so an older client loses that package alone rather than failing
   * the whole roster parse.
   */
  supportedContributionKinds: z.array(z.string().min(1).max(64)).max(64).optional(),
});
export type ClientHelloMsg = z.infer<typeof ClientHello>;

/**
 * Abandon an in-flight request. Additive companion to the `requestId` that already threads through
 * the fs commands.
 *
 * A timeout is a poor substitute: it fires on a fixed schedule whether the answer is still wanted
 * or not, it cannot tell the daemon to stop working, and it leaves the reply to arrive later
 * against a request nobody is listening for. A cancel says "stop, I have moved on" — which is what
 * a collapsed tree node or a closed panel actually means.
 */
export const RequestCancel = z.object({
  type: z.literal("request.cancel"),
  requestId: RequestId,
  machineId: MachineId.optional(),
  /** Free-form, for logs only. */
  reason: z.string().max(200).optional(),
});
export type RequestCancelMsg = z.infer<typeof RequestCancel>;

export const SessionDetach = z.object({
  type: z.literal("session.detach"),
  sessionId: SessionId,
});
export type SessionDetachMsg = z.infer<typeof SessionDetach>;

/**
 * Give a conversation the name a person typed.
 *
 * `requestId` is optional and carries the same meaning it does on {@link SessionSetDone}: it is what
 * lets a refusal be attributed to *this* rename rather than to renaming in general. That became
 * load-bearing when the rename was permission-gated — an observer's rename is now refused, and
 * without a correlation key the client cannot tell which of two in-flight renames the daemon turned
 * down, so it cannot hand the right draft back. Optional rather than required because a client that
 * predates the field must keep renaming.
 */
export const SessionRename = z.object({
  type: z.literal("session.rename"),
  sessionId: SessionId,
  name: z.string().min(1),
  requestId: RequestId.optional(),
});
export type SessionRenameMsg = z.infer<typeof SessionRename>;

/**
 * Declare a conversation finished, or take that back — the `Done` gesture.
 *
 * **States the value rather than toggling it**, and that is the point: this crosses a relay, so a
 * retried toggle flips twice and lands on the opposite of what the user asked for. A caller that says
 * what it wants is safe to retry and safe to send twice from two clients.
 *
 * A *write*, so the daemon refuses an observer through the same `refuse_observer` gate as every other
 * write. Setting `done: true` on a running session is also refused — filing something that is
 * actively editing your repo hides work in progress. Clearing it is always allowed, because that is
 * the recovery path when a filed session gets awakened.
 *
 * Nothing about the encrypted transcript archive (`/archives/*`); see
 * `docs/superpowers/specs/2026-08-22-session-done-design.md` §1.
 */
export const SessionSetDone = z.object({
  type: z.literal("session.setDone"),
  sessionId: SessionId,
  done: z.boolean(),
  requestId: RequestId.optional(),
});
export type SessionSetDoneMsg = z.infer<typeof SessionSetDone>;

/**
 * Copy a dead session's vendor transcript into the local transcript vault (durability layers 2–3)
 * so the vendor's retention sweep cannot delete it (#998 §3 / #373).
 */
export const SessionKeepCopy = z.object({
  type: z.literal("session.keepCopy"),
  sessionId: SessionId,
  requestId: RequestId.optional(),
});
export type SessionKeepCopyMsg = z.infer<typeof SessionKeepCopy>;

/**
 * Set the session's standing objective — `/goal <condition>`.
 *
 * **Replaces any goal already set**, which is what both vendor CLIs do and the only sane answer to
 * "what does a second goal mean": a session pursuing two conditions at once has no defined stopping
 * point. A caller wanting the old one back re-sends it.
 *
 * `objective` is capped at 4000 characters, the one vendor bound worth keeping — past that the
 * evaluator is being handed a document rather than a condition, and a condition is what it can check.
 *
 * `tokenBudget` and `maxTurns` are this feature's only ceilings, and both are optional because a
 * goal without either is what the vendor CLIs give you by default. Omitting both is legitimate and
 * means "run until met", so a client that wants a guard has to ask for one.
 *
 * A *write*: refused for the observer role and requires the turn lease, through the same gate as
 * {@link SessionInput}. See `docs/superpowers/specs/2026-09-01-goal-loop-design.md` §5.
 */
export const SessionGoalSet = z.object({
  type: z.literal("session.goal.set"),
  sessionId: SessionId,
  objective: z.string().min(1).max(4000),
  tokenBudget: z.number().int().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
  requestId: RequestId.optional(),
});
export type SessionGoalSetMsg = z.infer<typeof SessionGoalSet>;

/**
 * Pause, resume or clear the goal — `/goal clear` and the strip's controls.
 *
 * **States the target status rather than naming an action**, for the reason {@link SessionSetDone}
 * gives: this crosses a relay, and a retried `pause`/`resume` toggle lands on the opposite of what
 * was asked. `status` is safe to send twice and safe to send from two clients.
 *
 * The type is {@link GoalStatusRequest}, not `GoalStatus`: `achieved` and `failed` are verdicts the
 * engine mints and no client may claim one.
 */
export const SessionGoalSetStatus = z.object({
  type: z.literal("session.goal.setStatus"),
  sessionId: SessionId,
  status: GoalStatusRequest,
  requestId: RequestId.optional(),
});
export type SessionGoalSetStatusMsg = z.infer<typeof SessionGoalSetStatus>;

/**
 * Set the session's loop — `/loop <interval> <prompt>`, or `/loop <prompt>` to self-pace.
 *
 * Replaces any existing loop, for the same reason a goal does.
 *
 * The cadence is a {@link LoopSchedule}: a period is the user choosing it, a delay is the agent
 * choosing it, and the union makes both-or-neither unrepresentable rather than merely rejected.
 */
export const SessionLoopSet = z.object({
  type: z.literal("session.loop.set"),
  sessionId: SessionId,
  prompt: z.string().min(1).max(4000),
  schedule: LoopSchedule,
  maxFires: z.number().int().positive().optional(),
  requestId: RequestId.optional(),
});
export type SessionLoopSetMsg = z.infer<typeof SessionLoopSet>;

/** Pause, resume or clear the loop. States the target status, as {@link SessionGoalSetStatus} does. */
export const SessionLoopSetStatus = z.object({
  type: z.literal("session.loop.setStatus"),
  sessionId: SessionId,
  status: LoopStatusRequest,
  requestId: RequestId.optional(),
});
export type SessionLoopSetStatusMsg = z.infer<typeof SessionLoopSetStatus>;

export const TurnAcquire = z.object({
  type: z.literal("turn.acquire"),
  sessionId: SessionId,
});
export type TurnAcquireMsg = z.infer<typeof TurnAcquire>;

export const TurnRelease = z.object({
  type: z.literal("turn.release"),
  sessionId: SessionId,
});
export type TurnReleaseMsg = z.infer<typeof TurnRelease>;

export const RoleGrant = z.object({
  type: z.literal("role.grant"),
  sessionId: SessionId,
  userId: UserId,
  role: Role,
});
export type RoleGrantMsg = z.infer<typeof RoleGrant>;

export const ProjectListCmd = z.object({ type: z.literal("project.list") });
/** Read-only owner-only preview of registration and game roots. Runs no project hooks. */
export const ProjectInspectCmd = z.object({
  type: z.literal("project.inspect"), machineId: MachineId,
  path: z.string().min(1).max(32768), requestId: RequestId,
});
export const ProjectAddCmd = z.object({
  type: z.literal("project.add"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId.optional(),
  /**
   * File the folder under this project (the local workspace's "add folder to project", #914).
   *
   * A folder already registered is **moved**: it leaves whichever project held it, and a project
   * left with no folder of its own disappears with it. Absent leaves an existing folder's filing as it
   * is, so the idempotent re-add a spawn performs never un-files anything.
   */
  parentProjectId: ProjectId.optional(),
});
/**
 * Ask a machine which of these folders are worth offering as a project, **before** importing them
 * (#1382). Read-only: nothing is registered, and the answer is `project.vetFolders.result`.
 *
 * The import page lists the folders local sessions ran in, and those include the home directory,
 * temporary folders, CADRE's own install folder, Codex's dated scratch folders and folders deleted
 * since. Only the machine can tell which is which — the client knows neither the home directory nor
 * the temp directory, and cannot see whether a path still exists — so the page asks before it ticks.
 *
 * Additive: a daemon that predates it answers nothing, and the client's deadline reads that as "no
 * verdicts", which leaves the list as it was before this command existed.
 */
export const ProjectVetFoldersCmd = z.object({
  type: z.literal("project.vetFolders"),
  /** Which machine to ask. The paths are that machine's. */
  machineId: MachineId,
  /** At most 500: a list page, not a crawl. */
  paths: z.array(z.string().min(1)).max(500),
  requestId: RequestId,
});
export type ProjectVetFoldersCmdMsg = z.infer<typeof ProjectVetFoldersCmd>;
export const ProjectRemoveCmd = z.object({ type: z.literal("project.remove"), projectId: ProjectId });
export const ProjectReconnectCmd = z.object({ type: z.literal("project.reconnect"), projectId: ProjectId });
/**
 * List a project's checkouts. `sizes` also measures each **idle** checkout's directory and reports it
 * as `WorktreeInfo.diskBytes` (#1385) — a walk of the tree, so asked for by the cleanup that shows it
 * rather than by every listing. Absent measures nothing.
 */
export const WorktreeListCmd = z.object({ type: z.literal("worktree.list"), projectId: ProjectId, sizes: z.boolean().optional() });
/**
 * Cut a linked worktree on `ref` (created from `base`, `HEAD` when absent, unless the branch already
 * exists, in which case it is checked out as it is).
 *
 * `requestId`, when present, is echoed on the `worktree.lifecycle{created}` that answers it **and** on
 * the `session.event{sessionId: "vcs"}` error that refuses it — so the dialog that asked can settle on
 * its own answer instead of reading a global notice (#1138). Absent is the old, uncorrelated command.
 */
export const WorktreeCreateCmd = z.object({
  type: z.literal("worktree.create"),
  projectId: ProjectId,
  ref: z.string().min(1),
  base: z.string().optional(),
  requestId: RequestId.optional(),
});
/**
 * Remove a linked worktree. **The main checkout is always refused**, by the daemon, whatever is sent.
 *
 * - `deleteRef` also deletes its branch — force-deleted, merged or not. Absent keeps it.
 * - `force` removes a checkout that has uncommitted or untracked files, which git otherwise refuses.
 *   Those changes are gone; there is no undo. Absent means a dirty worktree is refused, which is the
 *   non-destructive answer and the one every older client gets (#1138).
 * - `requestId`: as on {@link WorktreeCreateCmd}.
 *
 * The daemon also refuses while a **running** session is in the worktree, `force` or not: deleting the
 * directory under a live agent is not a thing any flag should mean.
 */
export const WorktreeRemoveCmd = z.object({
  type: z.literal("worktree.remove"),
  worktreeId: WorktreeId,
  deleteRef: z.boolean().optional(),
  force: z.boolean().optional(),
  /**
   * Remove it **only if it is still idle** (see `WorktreeInfo.idle`), judged again by the daemon at
   * the moment of removal: a conversation started, a file written or a commit made since the listing
   * is a refusal naming what would be lost (#1385). What a cleanup of idle worktrees sends.
   *
   * It takes the place of `force`, which is ignored beside it: the daemon removes the checkout with
   * git's `--force` only when the checkout holds initialised submodules — which git refuses to remove
   * any other way — and only after it has found nothing in them to lose. A detached checkout's
   * `deleteRef` is ignored, since there is no branch to delete.
   */
  onlyIfIdle: z.boolean().optional(),
  requestId: RequestId.optional(),
});
export const WorktreeMergeCmd = z.object({ type: z.literal("worktree.merge"), worktreeId: WorktreeId, into: z.string().optional() });
export const WorktreeOpenReviewCmd = z.object({ type: z.literal("worktree.openReview"), worktreeId: WorktreeId });

/**
 * Identify the daemon behind a local socket. Answered by the transport rather than the session
 * core, because the app asks it before it trusts the process with anything: it is how "something is
 * listening on 7878" becomes "a cadred of this version, this pid, with these logs". See the
 * bundled-daemon design §7.3 for why `session.list` cannot serve instead.
 */
export const DaemonInfoCmd = z.object({ type: z.literal("daemon.info") });
export type DaemonInfoCmdMsg = z.infer<typeof DaemonInfoCmd>;

/**
 * Ask the daemon to prove it holds the loopback token **before** the client sends it (#995 §1).
 *
 * The client mints `nonce` (32 random bytes, base64) per connection and expects
 * `daemon.challenge.result` carrying `HMAC-SHA256(token, "cadre-daemon-identity:v1:<port>:<nonce>")`.
 * Answered by the transport before authentication, at most once per connection, and answering it
 * authenticates nothing. A daemon that predates it drops the frame, which is how a client tells an
 * older daemon apart (see `docs/superpowers/specs/2026-10-26-daemon-identity-and-key-binding-proofs.md`).
 */
export const DaemonChallengeCmd = z.object({
  type: z.literal("daemon.challenge"),
  nonce: z.string().min(16).max(128),
});
export type DaemonChallengeCmdMsg = z.infer<typeof DaemonChallengeCmd>;

/**
 * Ask the daemon to exit cleanly. A request rather than a signal because Windows has no portable
 * graceful-termination signal for a detached process, and because the daemon must flush archives
 * before it goes. Only ever sent to a daemon the sender started (§7.5).
 */
export const DaemonShutdownCmd = z.object({ type: z.literal("daemon.shutdown") });
export type DaemonShutdownCmdMsg = z.infer<typeof DaemonShutdownCmd>;

/**
 * Read this machine's model advertisement, vendor-supplied entries and user-added ids together.
 *
 * Redundant with `daemon.info.result.models` on purpose, and the redundancy is what makes the pair
 * usable. `daemon.info` is a boot-time identification of the process; this is the read half of a
 * setting a user is editing, so it must be askable again after a write without re-identifying the
 * daemon — and it must be askable **over a relay**, where `daemon.info` is not answered at all
 * (a remote client learns capabilities from `uplink.hello` instead).
 */
export const MachineModelsReadCmd = z.object({
  type: z.literal("machine.models.read"),
  /**
   * Which machine to ask, in the sense {@link ProjectAddCmd}'s `machineId` has: it addresses the
   * command, and the daemon that receives it does not check it against its own id — a daemon can
   * only answer for itself.
   *
   * Required rather than optional, and that is what makes the pair routable. `MultiMachineTransport`
   * dispatches a sessionless command by its `machineId` and broadcasts the ones that carry none
   * (`packages/transport/src/multi-machine.ts`); broadcasting a *write* would configure every
   * machine in the pool with one machine's model list.
   */
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineModelsReadCmdMsg = z.infer<typeof MachineModelsReadCmd>;

/**
 * Ask this machine to harvest its vendors' model lists again, **starting a process to do it**.
 *
 * The one command here that is not a memo read, and the exception is deliberate. A model list is
 * harvested from a session's own handshake and memoised on the vendor executable's size and mtime —
 * so `claude`, which upgrades itself in place, *correctly* invalidates the entry the moment it
 * updates. What refills it is the next session, and until one runs the machine advertises only the
 * built-in floor. Opening machine settings after an upgrade is exactly when a reader looks and
 * exactly when nothing has run.
 *
 * So this exists for the two moments where paying for a process is the right trade: a person
 * pressing Refresh, and a settings page that opened onto a list the vendor's own upgrade had just
 * emptied. Everywhere else the rule in `crates/cadre-adapter/src/models.rs` still holds — nothing
 * probes eagerly, and nothing probes on a critical path.
 *
 * Answered with the same `machine.models.result` a read is, so a caller needs no second round trip
 * and two clients watching one machine converge on the daemon's answer.
 */
export const MachineModelsRefreshCmd = z.object({
  type: z.literal("machine.models.refresh"),
  /** Which machine to ask. See {@link MachineModelsReadCmd}, whose routing rule this shares. */
  machineId: MachineId,
  /**
   * Which vendor to harvest, or every vendor this daemon has an adapter for when absent.
   *
   * Optional because the two callers want different things: a Refresh button beside one vendor's
   * list names it, while a settings page recovering from an upgrade does not know which vendor went
   * stale until it has asked.
   */
  vendor: Vendor.optional(),
  requestId: RequestId.optional(),
});
export type MachineModelsRefreshCmdMsg = z.infer<typeof MachineModelsRefreshCmd>;

/**
 * What a composer with **no session yet** may offer under `/`.
 *
 * A draft is written before `session.spawn`, so there is no `session.commands` to attach to. The
 * daemon answers with exactly the merge a session of this vendor in this directory would be
 * advertised: CADRE's own commands (with `/model` refused where the adapter cannot switch in place)
 * ahead of the vendor's, read from disk because no agent is running to be asked. See
 * `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §3.4.
 *
 * `machineId` is required for the reason {@link MachineModelsReadCmd}'s is: a sessionless command
 * routes by it under fan-out. `cwd` is the draft's chosen folder — project commands live there.
 */
export const CommandsList = z.object({
  type: z.literal("commands.list"),
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string().min(1),
  requestId: RequestId,
});
export type CommandsListMsg = z.infer<typeof CommandsList>;

/**
 * Replace the user-added model ids for one vendor in `~/.cadre/config.json`.
 *
 * **A whole-list replace rather than an add/remove pair**, for two reasons. The file is the source
 * of truth and is editable by hand, so an incremental command would have to reason about a list it
 * did not last write; and a replace is idempotent, which matters because this crosses a relay and
 * a retried command must not append a second copy of the same id.
 *
 * **This command is required, not a convenience.** `config.json` is read once at daemon start
 * (`crates/cadred/src/paths.rs`), so a GUI that edited the file directly would need a daemon
 * restart to see its own change — and a machine reached only over a relay has no filesystem the
 * editing client can touch at all.
 *
 * Ids are **not validated against the vendor**, because nothing here can: claude accepts an unknown
 * model id and fails only when a turn runs. See {@link MachineModel} for why that is acceptable.
 *
 * **A replace on its own loses the other editor's addition**, which is what {@link
 * MachineModelsWriteCmd.expectedVersion} is for (#370). It does not make the command incremental —
 * the two properties above are unchanged — it makes the replace *conditional*.
 */
export const MachineModelsWriteCmd = z.object({
  type: z.literal("machine.models.write"),
  /** Which machine to configure. See {@link MachineModelsReadCmd}. */
  machineId: MachineId,
  vendor: Vendor,
  /**
   * The complete set of user-added ids for `vendor`. An empty array removes them all.
   *
   * **Still required, and still the same list {@link MachineModelsWriteCmd.models} carries.** A
   * client sends both; see that field for why.
   */
  ids: z.array(z.string().min(1)),
  /**
   * The same list, **with a name per entry** — and the field that lets a custom row look like every
   * other one.
   *
   * A harvested model arrives with a `label` a picker shows ({@link MachineModel.label}), and a
   * hand-added id had none: the daemon filled `label` with the id, so `claude-fable-5-1` rendered as
   * a bare slug beside "Sonnet 5". This is the name, stored beside the id in `config.json` and read
   * back as that same `label`, so one code path renders both.
   *
   * # Why a second field rather than widening `ids`
   *
   * Because `ids` is on a wire the Go relay and the Rust daemon decode field by field from an emitted
   * JSON Schema. Turning its items into a `string | object` union would make every consumer of the
   * artifact parse a `oneOf` — for a field whose old form still has to work — and {@link ModelSource}
   * has already refused exactly that shape of change once (#406). Two fields degrade in both
   * directions instead, which is the property that matters:
   *
   * - a **newer client** against an **older daemon** sends both; the daemon ignores this one and
   *   stores the ids, which is precisely what it did before the field existed;
   * - an **older client** against a **newer daemon** sends `ids` alone, and the daemon stores them
   *   unnamed. No name is invented for them.
   *
   * When it is present it is **authoritative**, and a daemon that reads it ignores `ids` — sending
   * disagreeing lists is a client bug, and picking the richer one is the reading that loses nothing.
   *
   * A `name` is optional per entry, because an id is a perfectly good thing to call a model and
   * forcing a name would make the add form refuse a paste.
   */
  models: z.array(CustomModelInput).optional(),
  /**
   * The `modelVersions` entry for `vendor` that came with the list this replace was computed from.
   *
   * Present: the daemon writes **only** if the stored list is still the one that token describes,
   * and otherwise refuses and changes nothing. Absent: the daemon writes unconditionally, which is
   * what shipped before this field and is what an older client will always send.
   *
   * **A retry is still safe.** The daemon accepts a stale token whose write is a no-op — i.e. when
   * the stored list already *is* `ids` — so a relay that delivers the same frame twice gets a
   * success both times rather than a spurious conflict on the second. That is the whole reason this
   * is a token rather than an add/remove pair: idempotence across a retry was the property the
   * whole-list replace was chosen for, and it is not being traded away for merge-safety.
   *
   * See {@link MachineModelVersion} for why the token is opaque and derived from the file.
   *
   * **It covers {@link MachineModelsWriteCmd.defaultModel} too.** The token is a digest of the
   * whole `models` section for that vendor, so two people setting different defaults race exactly
   * as two people adding different ids do, and the loser is refused rather than silently dropped.
   */
  expectedVersion: z.string().min(1).optional(),
  /**
   * The model this machine should start `vendor` with when a spawn names none —
   * {@link MachineModelDefault}, as a write.
   *
   * **Three states, and absence is not the clearing one.** This command is a whole-list replace of
   * `ids`, and every caller older than this field sends exactly that; if absence cleared the
   * default, adding one model id would silently discard it. So:
   *
   * - **absent** — keep whatever the machine has stored. What an older client always sends.
   * - **`""`** — clear it, so the vendor resolves its own default again. The distinction absence
   *   cannot express, and the reason this is not `z.string().min(1)`.
   * - **anything else** — store it verbatim, with one normalisation: `"default"` is CADRE's
   *   sentinel rather than a model id, so it is stored as *no default* (see
   *   {@link MachineModelDefault}).
   *
   * The same shape, for the same reason, as {@link ProviderProfileInput}'s `token`.
   *
   * **Not validated, and it cannot be.** `set_model` answers success for an id no vendor serves and
   * only the turn fails, and which ids work is a property of the endpoint rather than of the
   * machine — so this stores an intent, never a guarantee.
   */
  defaultModel: z.string().optional(),
  requestId: RequestId.optional(),
});
export type MachineModelsWriteCmdMsg = z.infer<typeof MachineModelsWriteCmd>;

/**
 * Read one machine's whole **Providers** page in one round trip: how each vendor authenticates,
 * what the vendor's own installation says, the model list, and what became of the last harvest.
 *
 * **One command rather than three, because the page is one page.** `models` and `harvest` have to
 * describe the same instant — a list read before a harvest landed beside an outcome read after it
 * would report "the last attempt succeeded" over a list that predates the success — and the auth
 * half is read on the same mount. `machine.models.read` stays exactly as it is for callers that
 * want the menu alone.
 */
/**
 * Read this machine's **default name** — the one it advertises to every relay it is bound to, and
 * which every workspace that has not renamed it follows.
 *
 * Not folded into `daemon.info` for the reason {@link MachineModelsReadCmd} is not: this is the read
 * half of a setting somebody is editing, so it has to be askable again after a write without
 * re-identifying the process.
 */
export const MachineNameReadCmd = z.object({
  type: z.literal("machine.name.read"),
  /** Which machine to ask. Required, for the reason {@link MachineModelsReadCmd} gives. */
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineNameReadCmdMsg = z.infer<typeof MachineNameReadCmd>;

/**
 * Set or clear this machine's default name.
 *
 * **`null` clears it, and clearing is not "revert to hostname".** A daemon with no configured name
 * advertises none, which leaves every relay's stored default exactly where it is. Clearing means
 * "stop steering", not "rename everything back" — see the design note on {@link MachineNameReadCmd}'s
 * sibling in `relay.ts`, `UplinkMachineName`.
 *
 * An empty string is refused rather than read as `null`, so a cleared text box and a deliberate
 * reset stay distinguishable.
 */
export const MachineNameWriteCmd = z.object({
  type: z.literal("machine.name.write"),
  /** Which machine to configure. See {@link MachineModelsReadCmd}. */
  machineId: MachineId,
  /** The new default name, or `null` to stop advertising one. */
  name: z.string().min(1).nullable(),
  /**
   * The `version` that came with the value this write was computed from, with exactly the semantics
   * {@link MachineModelsWriteCmd.expectedVersion} has: present means write only if the stored value
   * is still the one that token describes, absent means write unconditionally, and a stale token
   * whose write is a no-op is accepted so a relay retry does not raise a spurious conflict.
   */
  expectedVersion: z.string().min(1).optional(),
  requestId: RequestId.optional(),
});
export type MachineNameWriteCmdMsg = z.infer<typeof MachineNameWriteCmd>;

export const MachineProvidersReadCmd = z.object({
  type: z.literal("machine.providers.read"),
  /** Which machine to ask. Required, for the reason {@link MachineModelsReadCmd} gives. */
  machineId: MachineId,
  requestId: RequestId.optional(),
});
export type MachineProvidersReadCmdMsg = z.infer<typeof MachineProvidersReadCmd>;

/**
 * Replace one vendor's provider configuration in **CADRE's own** `~/.cadre/config.json`.
 *
 * **This command writes nothing a vendor owns.** Not `~/.claude/settings.json`, not
 * `~/.codex/config.toml`, not `~/.codex/auth.json`. `mode: "cli"` and `mode: "settings-file"` are
 * statements about which of the vendor's own credentials a session should use, stored on CADRE's
 * side; they are not instructions to go and edit that vendor's files. See {@link ProviderReference}
 * for the two measured reasons that rule exists.
 *
 * A **whole-list replace** of `profiles`, for the reasons {@link MachineModelsWriteCmd} gives:
 * `config.json` is hand-editable and a relay may retry, so a replace is the only idempotent shape.
 * The token is the one exception to "send back what you read" — see {@link ProviderProfileInput},
 * whose absent `token` means *keep the stored one*, which is what lets a client that has never
 * received a secret send a profile list back without erasing it.
 */
export const MachineProvidersWriteCmd = z.object({
  type: z.literal("machine.providers.write"),
  /** Which machine to configure. See {@link MachineModelsReadCmd}. */
  machineId: MachineId,
  vendor: Vendor,
  mode: ProviderAuthMode,
  /** Which profile `mode: "profile"` means; absent clears the selection. */
  activeProfileId: z.string().optional(),
  /** The complete set of profiles for `vendor`. An empty array removes them all. */
  profiles: z.array(ProviderProfileInput),
  /**
   * The `providerVersions` entry for `vendor` that came with the configuration this write was
   * computed from (#419).
   *
   * Present: the daemon writes **only** if the stored configuration is still the one that token
   * describes, and otherwise refuses and changes nothing. Absent: it writes unconditionally, which
   * is what shipped before this field and is what an older client will always send.
   *
   * The same field, with the same retry guarantee, as {@link MachineModelsWriteCmd.expectedVersion}
   * — a stale token whose write is a no-op is accepted, so a relay that delivers this frame twice
   * gets a success both times. What is at stake here is larger: a replace that lands on a
   * configuration somebody else moved does not lose a model id, it loses a profile and the
   * credential in it.
   *
   * **A refusal does not collapse `token` absent into `token: ""`.** Nothing is written at all, so
   * the merge rule {@link ProviderProfileInput} documents applies unchanged to the write that
   * follows the re-read.
   */
  expectedVersion: z.string().min(1).optional(),
  requestId: RequestId.optional(),
});
export type MachineProvidersWriteCmdMsg = z.infer<typeof MachineProvidersWriteCmd>;

/**
 * **Choose how one vendor's program is found on a machine** — the Providers page's first section.
 *
 * Its own command rather than fields on {@link MachineProvidersWriteCmd}: that one is a whole-list
 * replace of credentials under a compare-and-swap, and a path is neither — tying the two together
 * would let a stale profile list refuse an executable fix, or the reverse.
 *
 * Answered with an ordinary `machine.providers.result`, re-resolved after the write, so the reply
 * already says whether what was chosen can be launched. Owner only, like every provider write.
 */
export const MachineProviderExecutableWriteCmd = z.object({
  type: z.literal("machine.providers.executable.write"),
  machineId: MachineId,
  vendor: Vendor,
  method: ProviderExecutableMethod,
  /**
   * The absolute path `path` launches. Kept when another method is chosen, so switching away and
   * back restores it; absent keeps the stored one, and an empty string clears it.
   */
  path: z.string().optional(),
  /** {@link ProviderExecutable.configVersion}, with {@link MachineNameWriteCmd.expectedVersion}'s semantics. */
  expectedVersion: z.string().min(1).optional(),
  requestId: RequestId.optional(),
});
export type MachineProviderExecutableWriteCmdMsg = z.infer<typeof MachineProviderExecutableWriteCmd>;

/**
 * **Turn one vendor's live subagent progress summaries on or off on a machine** — see
 * {@link MachineProvider.progressSummaries}. Claude only; any other vendor is refused.
 *
 * Its own command for {@link MachineProviderExecutableWriteCmd}'s reason: it is not a credential,
 * and tying it to that list's compare-and-swap would let one refuse the other. No version token:
 * the write is a whole value, so two racing writes leave whichever came last, which is what each
 * person asked for. Answered with an ordinary `machine.providers.result`. Owner only, like every
 * provider write.
 */
export const MachineProviderProgressSummariesWriteCmd = z.object({
  type: z.literal("machine.providers.progressSummaries.write"),
  machineId: MachineId,
  vendor: Vendor,
  enabled: z.boolean(),
  requestId: RequestId.optional(),
});
export type MachineProviderProgressSummariesWriteCmdMsg = z.infer<typeof MachineProviderProgressSummariesWriteCmd>;

/**
 * **Ask one profile's endpoint which model ids it serves** — the `GET {baseUrl}/v1/models` behind
 * the Providers page's "Ask the endpoint" button.
 *
 * # Why this exists at all
 *
 * CADRE otherwise learns a machine's ids two ways and, on a proxied endpoint, both are wrong. The
 * built-in floor is the *vendor's* published catalogue and the harvest is what the *vendor CLI*
 * advertises; neither has ever spoken to the endpoint a profile names. Measured on 2026-08-27
 * against the endpoint in this machine's `ANTHROPIC_BASE_URL`: it serves 22 models, of which the
 * only Claude ids are `claude-fable-5` and `claude-opus-5` — so four of the floor's five Claude ids
 * are not served there, and one that is served is in no catalogue CADRE ships. A profile already
 * holds the base URL and the token, so it can *ask*.
 *
 * # Three properties, each of which is a rule rather than a nicety
 *
 * - **Nothing is ever on a critical path.** This is its own command precisely so that no spawn, no
 *   boot and no page render can be behind a request to a third-party host. It is sent when a person
 *   presses a button and at no other time — the same rule `MachineModelHarvest` keeps for the
 *   vendor probe.
 * - **It writes nothing.** The answer is {@link MachineProviderModelsDiscovered}, and storing the
 *   ids is a separate, ordinary {@link MachineProvidersWriteCmd} carrying `expectedVersion`. So the
 *   #419 compare-and-swap is the only thing that ever writes a profile, there is no second write
 *   path to keep in step with it, and a fetch that fails cannot leave a half-populated list.
 * - **Owner only.** Not because the list is sensitive — it is not — but because sending it spends
 *   the machine owner's credential against a third-party host. Same rule, same resolver, as a
 *   provider *write*.
 */
export const MachineProviderModelsDiscoverCmd = z.object({
  type: z.literal("machine.providers.discover"),
  /** Which machine to ask from. The request leaves *that* machine, never this client. */
  machineId: MachineId,
  vendor: Vendor,
  /**
   * Which profile's endpoint to ask, by {@link ProviderProfile.id}.
   *
   * The id and not the URL, and that is the point: the client never names a host. The daemon
   * resolves the profile and asks the endpoint **that profile stores**, so nothing here can direct
   * a machine's credential at a URL the user has not configured on it.
   */
  profileId: z.string().min(1),
  requestId: RequestId.optional(),
});
export type MachineProviderModelsDiscoverCmdMsg = z.infer<typeof MachineProviderModelsDiscoverCmd>;

/**
 * **Spend one trivial turn to find out whether a vendor actually works on this machine.**
 *
 * The answer is a {@link ProviderProbe} on the vendor's {@link MachineProvider}, so it arrives
 * through the `machine.providers.read` a client already makes and caches — one source for the open
 * box, the new-chat provider picker and the Providers page, and one press of Test updates every open
 * window.
 *
 * # Why a command and not something the daemon does at boot
 *
 * Because a turn costs money and a headless `cadre up` on a build box has nobody to spend it for. A
 * client asks; a cached verdict answers free, so the three surfaces above all asking on mount costs
 * at most one probe per vendor.
 *
 * # What it may not do
 *
 * It is not a session and must not look like one. It takes no session id, emits no `session.*`
 * event, appears in no chat list and writes no archive; its permissions are denied outright (`hi`
 * needs no tool, so a tool call is a failed assumption rather than something to allow) and its cwd
 * is a scratch directory rather than one of the machine's registered folders.
 *
 * **Owner only**, for the reason {@link MachineProviderModelsDiscoverCmd} is: sending it spends the
 * machine owner's credential against a third-party host.
 */
export const MachineProvidersProbeCmd = z.object({
  type: z.literal("machine.providers.probe"),
  /** Which machine to probe *on*. The turn leaves that machine, never this client. */
  machineId: MachineId,
  /**
   * Which vendors to check. Absent means every vendor the machine says it can launch — which is
   * what the three auto-asking surfaces send, because "check what is here" is the question they have.
   */
  vendors: z.array(Vendor).optional(),
  /**
   * Ignore a cached verdict and spend a turn regardless. What **Test** sends, and the only thing
   * that does: an automatic ask must be answerable for free or a page render would bill somebody.
   */
  force: z.boolean().optional(),
  requestId: RequestId.optional(),
});
export type MachineProvidersProbeCmdMsg = z.infer<typeof MachineProvidersProbeCmd>;

export const ClientCommand = z.discriminatedUnion("type", [
  DaemonInfoCmd,
  DaemonShutdownCmd,
  // Additive (#995 §1): a daemon that predates it drops it, and the client falls back to the
  // pre-auth nonce comparison for that daemon.
  DaemonChallengeCmd,
  // Additive: a daemon that predates them drops what it cannot parse, and a client that gets no
  // `machine.models.result` learns this machine cannot be configured from here.
  MachineModelsReadCmd,
  MachineModelsRefreshCmd,
  MachineModelsWriteCmd,
  // Additive: a daemon that predates it answers nothing, and a draft's `/` menu offers CADRE's
  // own commands alone — which is what the session composer did before any of this existed.
  CommandsList,
  // Additive again: a daemon that predates a configurable name answers nothing, and the client
  // hides the field rather than offering a setting that would silently do nothing.
  MachineNameReadCmd,
  MachineNameWriteCmd,
  // Additive for the same reason, and the failure mode is the same: a daemon that predates the
  // Providers page answers nothing, and the client's timeout is what says so.
  MachineProvidersReadCmd,
  MachineProvidersWriteCmd,
  // Additive: an older daemon answers nothing and the client's timeout says so, as for the pair above.
  MachineProviderExecutableWriteCmd,
  // Additive, as the executable write is: an older daemon answers nothing and the client's timeout
  // says so, and no session is started with summaries it did not ask for.
  MachineProviderProgressSummariesWriteCmd,
  // Additive again, and here the older daemon's silence is *safe* rather than merely legible: a
  // daemon that cannot discover simply never asks an endpoint anything, and the client's timeout
  // says so.
  MachineProviderModelsDiscoverCmd,
  // Additive, and the client's fallback is a *decision* rather than a timeout: a daemon that
  // predates this reports no `probe` on any provider at all, which the picker reads as "no verdict
  // is coming" and leaves every vendor selectable. Reading that silence as a failure would disable
  // every vendor on every older daemon, with no control anywhere able to fix it.
  MachineProvidersProbeCmd,
  SessionSpawn,
  // Additive (#1027): a daemon that predates branching drops both, and the client's deadline says
  // this machine cannot branch — the source session is untouched either way.
  SessionBranch,
  SessionBranchExport,
  SessionRewind,
  SessionSetModel,
  SessionResume,
  // Additive: a daemon that predates it drops what it cannot parse, and a client that never sees
  // the mode move in `binding_changed` learns the gate here is not switchable — which is the safe
  // way round, because the gate it could not switch off is still on.
  SessionSetPermissionMode,
  SessionRebind,
  // Additive: a daemon that predates it drops what it cannot parse, and a client that gets no
  // `state_update` back learns the turn was not stopped here.
  SessionInterrupt,
  SessionSubagentStop,
  SessionSubagentBackground,
  SessionSubagentInput,
  SessionPeerGrant,
  SessionPeerRevoke,
  SessionPeerSend,
  // Additive: a daemon that predates it drops what it cannot parse, and a client that gets no
  // fresh `mcp_status` back learns this machine cannot re-query — which is the safe way round,
  // because the roster it could not refresh is the one it was already showing.
  SessionMcpRefresh,
  SessionContext,
  MachineProviderAccountsReadCmd,
  MachineProviderAccountsCreateCmd,
  MachineProviderAccountsSelectCmd,
  MachineProviderAccountsRetireCmd,
  MachineProviderAccountsQuotaCmd,
  SessionInput,
  // Additive: a daemon that predates them drops what it cannot parse, and a client whose
  // `queueWhenBusy` was likewise ignored never has a queue to remove anything from.
  SessionQueueRemove,
  SessionQueueClear,
  SessionQueueFlush,
  // Additive (#1443): a daemon that predates them drops what it cannot parse, and never advertised
  // `canSteer`, so a client has no reason to send them.
  SessionQueueSteer,
  SessionQueueDefer,
  PermissionDecision,
  // Additive: a daemon that predates it drops what it cannot parse, and a client whose answer is
  // never acknowledged by a `question_answered` learns this machine cannot answer questions —
  // which is the safe way round, because the question simply stays open.
  QuestionAnswer,
  SessionList,
  SessionAttach,
  SessionTakeover,
  ClientHello,
  SessionDetach,
  SessionRename,
  SessionSetDone,
  SessionKeepCopy,
  // Additive: a daemon that predates them drops what it cannot parse, and a client that gets no
  // `goal`/`loop` event back learns this machine's daemon has no automation engine.
  SessionGoalSet,
  SessionGoalSetStatus,
  SessionLoopSet,
  SessionLoopSetStatus,
  TurnAcquire,
  TurnRelease,
  RoleGrant,
  // The terminal channel of `pty` mode. Additive: a daemon that predates it drops what it cannot
  // parse, and a client that gets no `pty.snapshot` learns the mode is unsupported there.
  PtyAttach,
  PtyDetach,
  PtyInput,
  PtyResize,
  // A plain shell terminal: its own family, because a shell is not a session and every one of these
  // is authorized independently. Additive — a daemon that predates them drops what it cannot parse,
  // and a client that gets no answer learns shells are unsupported there.
  ReplyCommandInput,
  ReplyCommandResize,
  ReplyCommandRun,
  ReplyCommandAttach,
  ReplyCommandStop,
  ReplyCommandDetach,
  ShellOpen,
  ShellList,
  ShellAttach,
  ShellDetach,
  ShellInput,
  ShellResize,
  ShellSnapshotCmd,
  ShellClaim,
  ShellClose,
  ProjectListCmd,
  ProjectInspectCmd,
  ProjectAddCmd,
  // Additive (#1382): a daemon that predates it answers nothing, and the import page's deadline
  // reads that as "no verdicts" — the list it drew before this command existed.
  ProjectVetFoldersCmd,
  ProjectRemoveCmd,
  ProjectReconnectCmd,
  WorktreeListCmd,
  WorktreeCreateCmd,
  WorktreeRemoveCmd,
  WorktreeMergeCmd,
  WorktreeOpenReviewCmd,
  FsListDirCmd,
  FsRootsCmd,
  // D1: root-scoped filesystem operations. Additive — an older daemon drops what it cannot parse,
  // and a client that receives no reply learns the operation is unsupported there.
  FsStatCmd,
  FsReadFileCmd,
  FsWriteFileCmd,
  FsMkdirCmd,
  FsDeleteCmd,
  FsRenameCmd,
  // Additive (#1378): an older daemon drops it and the client's deadline reports the silence.
  FsOpenNativeCmd,
  // Search across a machine's whole conversation history. Additive, and its older-daemon
  // failure mode is silence rather than a refusal: `SessionManager::handle` drops a command it
  // does not know, so the client's per-request deadline is what reports "this machine cannot
  // search" — which is why the reply carries a coverage report instead of only hits.
  SessionSearchCmd,
  // Backward paging into history older than the replay ring holds. Additive, and its
  // older-daemon failure mode is the same silence `session.search` has: the client's deadline
  // is what reports "this machine cannot page history", and a reader who gets no answer keeps
  // the dead-end scroll-up they have today rather than seeing a broken one.
  SessionHistoryCmd,
  SessionRoundsCmd,
  // A window of a background shell's output, by session and task. Additive, with the same
  // older-daemon silence as `session.history`: the client's deadline reports it.
  SessionTaskOutputCmd,
  // A session's git info: the repository, the branch, recent commits and uncommitted changes
  // (`vcs.summary`); one target's diff (`vcs.diff`); and the origin remote with any open pull
  // request for the branch (`vcs.remote`). Additive, with the same older-daemon silence.
  VcsSummaryCmd,
  VcsDiffCmd,
  VcsRemoteCmd,
  VcsStatusRequest,
  RequestCancel,
  // Additive: a daemon that predates the plugin system drops what it cannot parse, and a
  // client that gets no `machine.plugins.result` learns this machine has no plugin roster.
  MachinePluginsReadCmd,
  MachinePluginsSetEnabledCmd,
  MachinePluginsConfigReadCmd,
  MachinePluginsConfigWriteCmd,
  // Additive: a daemon that predates packages drops it, and the client that asked for a frame
  // document gets no chunks — the same silence as a roster it never receives.
  MachinePluginsAssetReadCmd,
  // Additive, with the same silence: a daemon that cannot install a package drops these, and the
  // Store's per-request deadline is what tells the person this machine cannot install rather than
  // that their install failed.
  MachinePluginsInstallCmd,
  MachinePluginsUninstallCmd,
  PluginCall,
  PluginMessage,
  // Additive, with the same failure mode as the roster: a daemon without a Node runtime store
  // drops these, and the Settings section that asked simply does not appear.
  MachineNodeReadCmd,
  MachineNodeWriteCmd,
  MachineNodeInstallCmd,
  // Additive, with the same failure mode: a daemon that predates computer use drops these, and the
  // Settings page that asked says the machine does not offer it.
  MachineComputerUseReadCmd,
  MachineComputerUseWriteCmd,
  MachineComputerUseInstallCmd,
  MachineComputerUseGrantCmd,
  // Additive (#1380): a daemon that predates them answers nothing, and Home's deadline reads that
  // as "this machine does not run the check" -- the panel it drew before they existed.
  MachineEnvironmentCheckCmd,
  MachineEnvironmentFixCmd,
  MachineEnvironmentUndoCmd,
  MachineCodexDaemonRestartCmd,
  // Additive: a daemon that predates CLI updates drops these and the client's request times out.
  MachineProviderCliPlanCmd,
  MachineProviderCliUpdateCmd,
  // Additive (#1001): a daemon that predates prompt enhancement drops these, and a client that
  // gets no `machine.promptEnhancement.result` simply never shows the composer's Enhance action.
  MachinePromptEnhancementReadCmd,
  MachinePromptEnhancementWriteCmd,
  PromptEnhanceCmd,
  PromptEnhanceCancelCmd,
  // Client -> daemon bulk payload on a text-only transport (relay socket, WebRTC data channel).
  // On a direct WebSocket the same frame rides as raw bytes and never appears in this union.
  BinaryEnvelope,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
