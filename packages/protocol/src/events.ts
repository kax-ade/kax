import { z } from "zod";
import { SessionId, MachineId, Timestamp, Vendor, UserId, DisplayName, RequestId, Role, ProjectId, WorktreeId } from "./primitives.js";
import { FsListDirResult, FsRootsResult } from "./fs.js";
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
]);
export type EventKind = z.infer<typeof EventKind>;

export const SessionEvent = z.object({
  type: z.literal("session.event"),
  sessionId: SessionId,
  seq: z.number().int().nonnegative(),
  ts: Timestamp,
  event: z.object({
    kind: EventKind,
    data: z.unknown(),
  }),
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
  lastSeq: z.number().int(), // -1 means no events emitted yet; not nonnegative by design
  class: SessionClass.default("app-managed"),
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

export const UserMessageData = z.object({
  userId: UserId,
  name: DisplayName,
  text: z.string(),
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

export const DaemonEvent = z.discriminatedUnion("type", [
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
  Presence,
  Turn,
  ProjectListResult,
  ProjectLifecycle,
  WorktreeListResult,
  WorktreeLifecycle,
  WorktreeStatusEvent,
  FsListDirResult,
  FsRootsResult,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
