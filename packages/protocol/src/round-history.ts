import { z } from "./zod.js";
import { MachineId, RequestId, SessionId, Timestamp } from "./primitives.js";
import { SessionHistoryEvent } from "./history.js";

/** Lightweight round index, independent of the daemon's replay ring. */
export const SessionRoundSummary = z.object({
  id: z.string(),
  /** Stable across appends; changes if canonical work is removed by a rewind. */
  revision: z.string().optional(),
  head: SessionHistoryEvent,
  /** Last normalized record, for locating the live replay seam even when timestamps tie. */
  tail: SessionHistoryEvent,
  prompt: SessionHistoryEvent.optional(),
  response: SessionHistoryEvent.optional(),
  /** A final reply split across text blocks, in original order. */
  responses: z.array(SessionHistoryEvent).optional(),
  /** Recent session/compaction summaries stay visible without fetching tool work. */
  notices: z.array(SessionHistoryEvent).optional(),
  startedAt: Timestamp,
  endedAt: Timestamp,
  /** Vendor-measured duration for a completed turn, in milliseconds. */
  durationMs: z.number().int().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative(),
  complete: z.boolean(),
  outcome: z.enum(["done", "cancelled", "failed", "unknown"]).optional(),
  /** A preview was shortened; expanding reads the original record. */
  truncated: z.boolean(),
});
export type SessionRoundSummaryMsg = z.infer<typeof SessionRoundSummary>;

export const SessionRoundsCmd = z.object({
  type: z.literal("session.rounds"),
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  /** Absent reads the index; present reads only this round's original events. */
  roundId: z.string().optional(),
  /** Opaque cursor for the next index page or an older page of this round's details. */
  cursor: z.string().optional(),
});
export type SessionRoundsCmdMsg = z.infer<typeof SessionRoundsCmd>;

export const SessionRoundsResult = z.object({
  type: z.literal("session.rounds.result"),
  machineId: MachineId,
  requestId: RequestId,
  sessionId: SessionId,
  roundId: z.string().optional(),
  count: z.number().int().nonnegative(),
  rounds: z.array(SessionRoundSummary),
  events: z.array(SessionHistoryEvent),
  cursor: z.string().optional(),
  hasMore: z.boolean(),
  error: z.string().optional(),
});
export type SessionRoundsResultMsg = z.infer<typeof SessionRoundsResult>;
