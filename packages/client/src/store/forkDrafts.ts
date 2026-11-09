import { z } from "../zod.js";
import { BranchPoint, BranchSeed, RewindRecovery, SessionEvent, SessionSummary, Vendor } from "@cadre/protocol";

/** Forks have their own keys, so they never replace a machine's ordinary new-chat draft. */
export const FORK_DRAFT_PREFIX = "fork:";
export const ForkDraft = z.object({
  contextId: z.string(),
  source: SessionSummary,
  vendor: Vendor,
  model: z.string().optional(),
  seed: BranchSeed.optional(),
  /** A provider-switch placeholder follows the source until its first send. */
  liveSource: z.boolean().optional(),
  rewind: z.object({ requestId: z.string(), at: BranchPoint, inputIndex: z.number().int().nonnegative(), version: z.string().optional(), applyPending: z.boolean().optional(), acceptedInput: z.boolean().optional(), fileSelection: z.array(z.string().min(1).max(512)).max(4096).optional(), recovery: RewindRecovery.optional() }).optional(),
  events: z.array(SessionEvent),
  text: z.string(),
  submittedText: z.string().optional(),
  requestId: z.string().optional(),
  sessionId: z.string().optional(),
  clientMsgId: z.string().optional(),
  error: z.string().optional(),
  uncertain: z.boolean().optional(),
}).refine((draft) => draft.liveSource === true || draft.seed !== undefined);
export type ForkDraft = z.infer<typeof ForkDraft>;
export type ForkDraftMap = Record<string, ForkDraft>;

export function loadForkDrafts(value: unknown): ForkDraftMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const drafts: ForkDraftMap = {};
  for (const [id, entry] of Object.entries(value)) {
    const parsed = ForkDraft.safeParse(entry);
    if (id.startsWith(FORK_DRAFT_PREFIX) && parsed.success) {
      drafts[id] = parsed.data.submittedText === undefined ? parsed.data
        : { ...parsed.data, submittedText: undefined, uncertain: true };
    }
  }
  return drafts;
}

/** Recovery bytes live durably at the daemon. Persist the operation reference and current edits
 * rather than duplicating base64 and replay history into the browser's settings quota. */
export function durableForkDrafts(drafts: ForkDraftMap): ForkDraftMap {
  return Object.fromEntries(Object.entries(drafts).map(([id, draft]) => [id, draft.rewind === undefined ? draft
    : { ...draft, events: [], seed: draft.seed === undefined ? undefined : { ...draft.seed, text: "" },
      rewind: { ...draft.rewind, recovery: undefined } }]));
}
