import { z } from "zod";
import {
  Vendor,
  SessionId,
  UserId,
  MachineId,
  RequestId,
  ClientMsgId,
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

export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
]);
export type ClientCommandMsg = z.infer<typeof ClientCommand>;
