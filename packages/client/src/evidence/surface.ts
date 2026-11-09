import { EvidenceController, type EvidenceAccess } from "./controller.js";
import type { SealedEvidence } from "./image.js";
import { EvidenceError, evidenceScopeKey, EVIDENCE_LIMITS, type EvidenceDocument, type EvidenceReceipt } from "./schema.js";
import type { EvidenceRepository, LoadedEvidence } from "./storage.js";
export interface EvidenceSurfaceDeps {
  access(): EvidenceAccess | undefined;
  reviewRecovery(loaded: LoadedEvidence): Promise<boolean>;
  repository: Pick<EvidenceRepository, "save" | "load" | "delete" | "list">;
  now?: () => number;
}
/** Shared sealed selections and saved shelf for native, file-image and model-view evidence. */
export abstract class EvidenceSurface {
  readonly controller: EvidenceController;
  protected selected = new Map<string, { evidence: SealedEvidence; release?: () => void }>();
  #scope?: string;
  #generation?: string;
  constructor(protected readonly deps: EvidenceSurfaceDeps) { this.controller = new EvidenceController(deps.repository, deps.access); }
  protected lease(): EvidenceAccess {
    const access = this.deps.access(), scope = access && evidenceScopeKey(access.scope);
    if (!access || scope !== this.#scope || access.generation !== this.#generation) {
      this.clear(); this.#scope = scope; this.#generation = access?.generation;
    }
    if (!access) throw new EvidenceError("revoked", "Evidence access is unavailable");
    return structuredClone(access);
  }
  protected check(lease: EvidenceAccess): void {
    const current = this.lease();
    if (current.generation !== lease.generation || evidenceScopeKey(current.scope) !== evidenceScopeKey(lease.scope)) throw new EvidenceError("revoked", "Evidence context changed");
  }
  protected remember(evidence: SealedEvidence, release?: () => void): void {
    if (this.selected.has(evidence.receipt.id)) { release?.(); return; }
    if (this.selected.size >= EVIDENCE_LIMITS.attachments) { release?.(); throw new EvidenceError("quota", "Release or save selected evidence before capturing more"); }
    this.selected.set(evidence.receipt.id, { evidence, ...(release ? { release } : {}) });
  }
  protected historical(id: string): { evidence: SealedEvidence; release(): void } { throw new EvidenceError("invalid", `Selected evidence ${id} is unavailable`); }
  select(id: string): SealedEvidence {
    this.lease();
    const retained = this.controller.draft?.evidence.find(e => e.receipt.id === id);
    if (retained) return retained;
    const selected = this.selected.get(id);
    if (selected) return selected.evidence;
    const pin = this.historical(id);
    this.remember(pin.evidence, pin.release); return pin.evidence;
  }
  release(id: string): void {
    this.lease();
    if (this.controller.draft?.saved === false && this.controller.draft.evidence.some(e => e.receipt.id === id)) throw new EvidenceError("conflict", "The current draft retains this evidence");
    this.selected.get(id)?.release?.(); this.selected.delete(id);
  }
  async begin(kind: EvidenceDocument["kind"], ids: string[], text: string, mark?: EvidenceDocument["mark"]): Promise<boolean> {
    const lease = this.lease();
    const evidence = ids.map(id => this.select(id)), now = (this.deps.now ?? Date.now)();
    return this.controller.beginReviewed({ version: 1, id: crypto.randomUUID(), scope: lease.scope, kind, text,
      attachments: evidence.map(e => e.receipt), ...(mark ? { mark } : {}), createdAt: now, updatedAt: now }, evidence, this.deps.reviewRecovery);
  }
  async retainSaved(id: string): Promise<EvidenceReceipt[]> {
    const lease = this.lease();
    const loaded = await this.deps.repository.load(lease.scope, id);
    this.check(lease);
    if (!loaded || evidenceScopeKey(loaded.document.scope) !== evidenceScopeKey(lease.scope)) throw new EvidenceError("invalid", "Saved evidence is unavailable");
    if (!await this.deps.reviewRecovery(loaded)) return [];
    this.check(lease);
    if (loaded.evidence.filter(e => !this.selected.has(e.receipt.id)).length + this.selected.size > EVIDENCE_LIMITS.attachments) throw new EvidenceError("quota", "Release selected evidence before choosing another saved record");
    for (const evidence of loaded.evidence) this.remember(evidence);
    return loaded.evidence.map(evidence => evidence.receipt);
  }
  async reopen(id: string): Promise<boolean> { this.lease(); return this.controller.reopen(id, this.deps.reviewRecovery); }
  clear(): void {
    this.controller.clear();
    for (const selected of this.selected.values()) selected.release?.();
    this.selected.clear();
  }
}
