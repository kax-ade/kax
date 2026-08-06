import { z } from "zod";
import { FsListDirCmd, FsRootsCmd } from "./fs.js";
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
  DisplayName,
  Role,
  ProjectId,
  WorktreeId,
} from "./primitives.js";

export const SpawnTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("worktree.new"), projectId: ProjectId, ref: z.string().optional(), base: z.string().optional() }),
  z.object({ kind: z.literal("worktree.existing"), worktreeId: WorktreeId }),
  z.object({ kind: z.literal("project"), projectId: ProjectId }),
]);
export type SpawnTargetMsg = z.infer<typeof SpawnTarget>;

export const SessionSpawn = z.object({
  type: z.literal("session.spawn"),
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string().min(1).optional(),
  target: SpawnTarget.optional(),
  args: z.record(z.unknown()).default({}),
});
export type SessionSpawnMsg = z.infer<typeof SessionSpawn>;

export const SessionInput = z.object({
  type: z.literal("session.input"),
  sessionId: SessionId,
  userId: UserId,
  text: z.string(),
  clientMsgId: ClientMsgId,
});
export type SessionInputMsg = z.infer<typeof SessionInput>;

export const PermissionDecision = z.object({
  type: z.literal("permission.decision"),
  sessionId: SessionId,
  requestId: RequestId,
  userId: UserId,
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]),
});
export type PermissionDecisionMsg = z.infer<typeof PermissionDecision>;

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
});
export type SessionTakeoverMsg = z.infer<typeof SessionTakeover>;

export const ClientHello = z.object({
  type: z.literal("client.hello"),
  userId: UserId,
  name: DisplayName,
  /**
   * Loopback capability token. Optional: a daemon started without one accepts any local client,
   * which is the pre-existing behaviour, and older clients keep connecting to a daemon that does
   * require one only if they were told the token out of band. See the bundled-daemon design §12.3.
   */
  token: z.string().min(1).optional(),
});
export type ClientHelloMsg = z.infer<typeof ClientHello>;

export const SessionDetach = z.object({
  type: z.literal("session.detach"),
  sessionId: SessionId,
});
export type SessionDetachMsg = z.infer<typeof SessionDetach>;

export const SessionRename = z.object({ type: z.literal("session.rename"), sessionId: SessionId, name: z.string().min(1) });
export type SessionRenameMsg = z.infer<typeof SessionRename>;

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
export const ProjectAddCmd = z.object({
  type: z.literal("project.add"),
  machineId: MachineId,
  path: z.string().min(1),
  requestId: RequestId.optional(),
});
export const ProjectRemoveCmd = z.object({ type: z.literal("project.remove"), projectId: ProjectId });
export const ProjectReconnectCmd = z.object({ type: z.literal("project.reconnect"), projectId: ProjectId });
export const WorktreeListCmd = z.object({ type: z.literal("worktree.list"), projectId: ProjectId });
export const WorktreeCreateCmd = z.object({ type: z.literal("worktree.create"), projectId: ProjectId, ref: z.string().min(1), base: z.string().optional() });
export const WorktreeRemoveCmd = z.object({ type: z.literal("worktree.remove"), worktreeId: WorktreeId, deleteRef: z.boolean().optional() });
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
 * Ask the daemon to exit cleanly. A request rather than a signal because Windows has no portable
 * graceful-termination signal for a detached process, and because the daemon must flush archives
 * before it goes. Only ever sent to a daemon the sender started (§7.5).
 */
export const DaemonShutdownCmd = z.object({ type: z.literal("daemon.shutdown") });
export type DaemonShutdownCmdMsg = z.infer<typeof DaemonShutdownCmd>;

export const ClientCommand = z.discriminatedUnion("type", [
  DaemonInfoCmd,
  DaemonShutdownCmd,
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
  SessionTakeover,
  ClientHello,
  SessionDetach,
  SessionRename,
  TurnAcquire,
  TurnRelease,
  RoleGrant,
  ProjectListCmd,
  ProjectAddCmd,
  ProjectRemoveCmd,
  ProjectReconnectCmd,
  WorktreeListCmd,
  WorktreeCreateCmd,
  WorktreeRemoveCmd,
  WorktreeMergeCmd,
  WorktreeOpenReviewCmd,
  FsListDirCmd,
  FsRootsCmd,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
