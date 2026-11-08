import { z } from "./zod.js";
import { RequestId, SessionId, Timestamp, UserId } from "./primitives.js";

/** Provider measurements, separate from context occupancy and API cost estimates. */
export const ProviderQuotaWindow = z.object({
  id: z.string(),
  label: z.string().optional(),
  minutes: z.number().positive().optional(),
  usedPercent: z.number().min(0).max(100).optional(),
  resetsAt: Timestamp.optional(),
});
export type ProviderQuotaWindowMsg = z.infer<typeof ProviderQuotaWindow>;

export const ProviderQuota = z.object({
  measuredAt: Timestamp,
  available: z.boolean(),
  windows: z.array(ProviderQuotaWindow),
});
export type ProviderQuotaMsg = z.infer<typeof ProviderQuota>;

/** Operations on the running agent, never a synthetic prompt or a credential read. */
export const SessionContext = z.object({
  type: z.literal("session.context"),
  requestId: RequestId,
  sessionId: SessionId,
  userId: UserId,
  action: z.enum(["read", "compact", "quota"]),
});
export type SessionContextMsg = z.infer<typeof SessionContext>;

/** `ok` on compact acknowledges dispatch; only the vendor's stream establishes completion. */
export const SessionContextResult = z.object({
  type: z.literal("session.context.result"),
  requestId: RequestId,
  sessionId: SessionId,
  ok: z.boolean(),
  canCompact: z.boolean(),
  canReadQuota: z.boolean(),
  quota: ProviderQuota.optional(),
  error: z.string().optional(),
});
export type SessionContextResultMsg = z.infer<typeof SessionContextResult>;
