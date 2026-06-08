import { z } from "zod";
import { SessionId, Timestamp, Vendor } from "./primitives.js";

export const EventKind = z.enum([
  "assistant_text",
  "tool_call",
  "tool_result",
  "permission_request",
  "status",
  "error",
  "transcript_line",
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

export const SessionSummary = z.object({
  sessionId: SessionId,
  machineId: SessionId, // reuses the SessionId primitive shape (string min 1)
  vendor: Vendor,
  cwd: z.string(),
  status: SessionStatus,
  startedAt: Timestamp,
  lastSeq: z.number().int(), // -1 means no events emitted yet; not nonnegative by design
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

export const DaemonEvent = z.discriminatedUnion("type", [
  SessionEvent,
  SessionListResult,
  SessionLifecycle,
]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
