import { z } from "zod";
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
  DisplayName,
  Role,
} from "./primitives.js";

export const SessionSpawn = z.object({
  type: z.literal("session.spawn"),
  machineId: MachineId,
  vendor: Vendor,
  cwd: z.string().min(1),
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

export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
  SessionTakeover,
  ClientHello,
  SessionDetach,
  TurnAcquire,
  TurnRelease,
  RoleGrant,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
