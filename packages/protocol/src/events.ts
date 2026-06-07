import { z } from "zod";
import { SessionId, Timestamp } from "./primitives.js";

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

export const DaemonEvent = z.discriminatedUnion("type", [SessionEvent]);
export type DaemonEventMsg = z.infer<typeof DaemonEvent>;
