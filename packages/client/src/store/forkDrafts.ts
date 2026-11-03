import { z } from "../zod.js";
import { BranchSeed, SessionEvent, SessionSummary, Vendor } from "@cadre/protocol";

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
