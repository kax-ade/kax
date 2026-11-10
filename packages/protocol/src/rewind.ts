import { z } from "./zod.js";
import { BranchPoint, BranchSeed } from "./branch.js";
import { MachineId, RequestId, SessionId } from "./primitives.js";

/** Recovered bytes are bounded separately from a prompt's already-staged file references. */
export const REWIND_RECOVERY_MAX_CHARS = 2 * 1024 * 1024;
export const RewindAttachment = z.object({
  mediaType: z.string().min(1).max(200),
  name: z.string().max(200).optional(),
  /** Missing media refuses the whole operation; no text-only recovery is returned. */
  base64: z.string().max(REWIND_RECOVERY_MAX_CHARS),
});
export const RewindInput = z.object({
  text: z.string().max(200000),
  attachments: z.array(RewindAttachment).max(32),
  /** Attribution of a queued follow-up, retained when it becomes an editable recovery. */
  name: z.string().max(200).optional(),
  userId: z.string().optional(),
  queuedId: z.string().optional(),
  /** Original normalized attribution/injection metadata. Never substitute fullText for text. */
  metadata: z.record(z.string(), z.unknown()).optional(),
  effort: z.string().max(32).optional(),
  replyLanguage: z.string().max(80).optional(),
});
export const RewindFilePreview = z.object({
  state: z.enum(["available", "unavailable"]),
  reason: z.string().max(1000).optional(),
  checkpoint: z.string().max(200).optional(),
  files: z.array(z.object({
    path: z.string().min(1).max(512),
    change: z.enum(["restore", "remove"]),
    bytes: z.number().int().nonnegative(),
    conflict: z.string().max(1000).optional(),
  })).max(4096),
  omitted: z.number().int().nonnegative(),
});
export const RewindRecovery = z.object({
  /** Canonical transcript location, resolved by the source; never a client-guessed byte offset. */
  at: BranchPoint,
  seed: BranchSeed,
  prompt: RewindInput,
  followUps: z.array(RewindInput).max(100),
  /** Older peers lack filePreview and always leave project files unchanged. */
  files: z.literal("unavailable"),
  filePreview: RewindFilePreview.optional(),
  restoredFiles: z.array(z.string().min(1).max(512)).max(4096).optional(),
  /** Reserved for durable shared-queue custody; current daemons refuse such queued inputs. */
  retainedQueueCount: z.number().int().nonnegative(),
});
export const SessionRewind = z.object({
  type: z.literal("session.rewind"),
  machineId: MachineId,
  sessionId: SessionId,
  /** Reuse this ID after a lost apply reply: recovery is durable and never applied twice. */
  requestId: RequestId,
  action: z.enum(["preview", "apply", "discard"]),
  at: BranchPoint,
  /** The preview's token. Required by the daemon on apply; stale tokens change nothing. */
  expectedVersion: z.string().max(200).optional(),
  /** Explicit selected preview paths. Absent/empty leaves all project files unchanged. */
  fileSelection: z.array(z.string().min(1).max(512)).max(4096).optional(),
});
export type SessionRewindMsg = z.infer<typeof SessionRewind>;
export const SessionRewindResult = z.object({
  action: z.enum(["preview", "apply", "discard"]),
  type: z.literal("session.rewind.result"),
  machineId: MachineId,
  sessionId: SessionId,
  requestId: RequestId,
  outcome: z.enum(["preview", "applied", "discarded", "error"]),
  version: z.string().optional(),
  recovery: RewindRecovery.optional(),
  /** A failure after suspension must say so, so the original can be resumed explicitly. */
  sourceSuspended: z.boolean().optional(),
  error: z.string().optional(),
});
export type SessionRewindResultMsg = z.infer<typeof SessionRewindResult>;
export type RewindRecoveryMsg = z.infer<typeof RewindRecovery>;
export type RewindInputMsg = z.infer<typeof RewindInput>;
