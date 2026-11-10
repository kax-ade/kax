import type { SealedEvidence } from "./image.js";

export interface EvidenceReviewRequest {
  title: string; description: string; confirmLabel: string;
  pluginId: string; workspace: string; destination?: string; text?: string;
  evidence: readonly SealedEvidence[];
  retainedAttachments?: readonly { name: string; file?: File; description?: string }[];
  current(): boolean;
  finish(accepted: boolean): void;
}
let pending: EvidenceReviewRequest | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
export const evidenceReviewPending = () => pending;
export const onEvidenceReview = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Every use needs an explicit host gesture. There are no standing grants or send API calls. */
export function reviewEvidence(input: Omit<EvidenceReviewRequest, "finish">): Promise<boolean> {
  if (pending || !input.current()) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (accepted: boolean) => {
      if (pending !== request) return;
      const answer = accepted && input.current();
      clearTimeout(timeout); clearInterval(validity);
      pending = undefined; emit(); resolve(answer);
    };
    const request: EvidenceReviewRequest = { ...input, evidence: [...input.evidence], finish };
    const timeout = setTimeout(() => finish(false), 120_000);
    const validity = setInterval(() => { if (!input.current()) finish(false); }, 250);
    pending = request; emit();
  });
}
