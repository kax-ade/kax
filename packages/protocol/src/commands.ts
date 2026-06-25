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

export const ClientCommand = z.discriminatedUnion("type", [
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
