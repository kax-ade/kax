import { SealedEvidence } from "./image.js";
import { EvidenceDocumentSchema, EvidenceError, evidenceScopeKey, type EvidenceDocument, type EvidenceScope } from "./schema.js";
import type { EvidenceRepository, LoadedEvidence } from "./storage.js";

export interface EvidenceAccess { scope: EvidenceScope; generation: string }
export interface EvidenceDraft { document: EvidenceDocument; evidence: SealedEvidence[]; revision: number; saved: boolean }
type Repository = Pick<EvidenceRepository, "save" | "load" | "delete" | "list">;

/** Host lifecycle only: no transport, send, spawn, plugin authority or composer mutation API. */
export class EvidenceController {
  #draft: EvidenceDraft | undefined;
  #scope: string | undefined;
  #generation: string | undefined;
  #edit = 0;
  #draftSession = 0;
  #saving = false;
  #deleting = new Set<string>();
  constructor(private readonly repository: Repository, private readonly access: () => EvidenceAccess | undefined) {}

  private lease(): EvidenceAccess {
    const current = this.access();
    const scope = current ? evidenceScopeKey(current.scope) : undefined;
    if (!current || scope !== this.#scope || current.generation !== this.#generation) {
      this.#draft = undefined; this.#edit++;
      this.#draftSession++;
      this.#scope = scope; this.#generation = current?.generation;
    }
    if (!current) throw new EvidenceError("revoked", "Evidence access is unavailable");
    return structuredClone(current);
  }

  private assertLease(lease: EvidenceAccess): void {
    const current = this.lease();
    if (current.generation !== lease.generation || evidenceScopeKey(current.scope) !== evidenceScopeKey(lease.scope)) {
      throw new EvidenceError("revoked", "Evidence context changed");
    }
  }

  get draft(): EvidenceDraft | undefined {
    this.lease();
    return this.#draft ? { ...this.#draft, document: structuredClone(this.#draft.document), evidence: [...this.#draft.evidence] } : undefined;
  }

  begin(input: unknown, evidence: readonly SealedEvidence[]): void {
    const lease = this.lease();
    if (this.#draft && !this.#draft.saved) throw new EvidenceError("conflict", "Save or discard the current evidence draft first");
    const document = EvidenceDocumentSchema.parse(input);
    if (evidenceScopeKey(document.scope) !== evidenceScopeKey(lease.scope)) throw new EvidenceError("revoked", "Evidence belongs to another scope");
    if (document.attachments.some((receipt) => receipt.frameGeneration !== lease.generation)) throw new EvidenceError("revoked", "Historical evidence requires recovery review");
    if (evidence.length !== document.attachments.length || document.attachments.some((receipt, index) => JSON.stringify(receipt) !== JSON.stringify(evidence[index]?.receipt))) {
      throw new EvidenceError("invalid", "Draft attachments differ from sealed evidence");
    }
    this.#draft = { document, evidence: [...evidence], revision: 0, saved: false }; this.#edit++; this.#draftSession++;
  }

  /** Historical receipts can seed a new comparison only after explicit host review. */
  async beginReviewed(input: unknown, evidence: readonly SealedEvidence[], review: (evidence: LoadedEvidence) => Promise<boolean>): Promise<boolean> {
    const lease = this.lease(), edit = this.#edit;
    const document = EvidenceDocumentSchema.parse(input);
    if (evidenceScopeKey(document.scope) !== evidenceScopeKey(lease.scope)
      || evidence.length !== document.attachments.length || document.attachments.some((receipt, index) => JSON.stringify(receipt) !== JSON.stringify(evidence[index]?.receipt))) throw new EvidenceError("revoked", "Evidence does not match this authorized scope");
    if (this.#draft && !this.#draft.saved) throw new EvidenceError("conflict", "Save or discard the current evidence draft first");
    if (document.attachments.some(receipt => receipt.frameGeneration !== lease.generation)) {
      if (!await review({ document: structuredClone(document), evidence: [...evidence], revision: 0 })) return false;
      this.assertLease(lease);
      if (this.#edit !== edit) throw new EvidenceError("conflict", "Evidence draft changed during historical review");
    }
    this.#draft = { document, evidence: [...evidence], revision: 0, saved: false }; this.#edit++; this.#draftSession++;
    return true;
  }

  edit(text: string, mark: EvidenceDocument["mark"], updatedAt: number): void {
    this.lease();
    if (!this.#draft) throw new EvidenceError("invalid", "There is no evidence draft");
    if (this.#deleting.has(this.#draft.document.id)) throw new EvidenceError("busy", "This evidence draft is being deleted");
    const document = EvidenceDocumentSchema.parse({ ...this.#draft.document, text, mark, updatedAt });
    this.#draft = { ...this.#draft, document, saved: false }; this.#edit++;
  }

  clear(): void { this.#draft = undefined; this.#edit++; this.#draftSession++; }

  discard(): void { this.lease(); this.#draft = undefined; this.#edit++; this.#draftSession++; }

  async save(): Promise<"saved" | "edited"> {
    const lease = this.lease();
    if (this.#saving) throw new EvidenceError("busy", "An evidence save is already in progress");
    const draft = this.#draft;
    if (!draft) throw new EvidenceError("invalid", "There is no evidence draft");
    if (this.#deleting.has(draft.document.id)) throw new EvidenceError("busy", "This evidence draft is being deleted");
    const edit = this.#edit;
    const session = this.#draftSession;
    this.#saving = true;
    try {
      const saved = await this.repository.save(draft.document, draft.evidence, draft.revision);
      this.assertLease(lease);
      if (!this.#draft || this.#draftSession !== session) return "edited";
      // A committed old version advances CAS even when typing continued during that save.
      this.#draft = { ...this.#draft, revision: saved.revision, saved: this.#edit === edit };
      return this.#draft.saved ? "saved" : "edited";
    } finally { this.#saving = false; }
  }

  async reopen(id: string, review: (evidence: LoadedEvidence) => Promise<boolean>): Promise<boolean> {
    const lease = this.lease();
    const checkDeletion = () => { if (this.#deleting.has(id)) throw new EvidenceError("busy", "This evidence document is being deleted"); };
    checkDeletion();
    if (this.#draft && !this.#draft.saved) throw new EvidenceError("conflict", "Save or discard the current evidence draft first");
    const edit = this.#edit;
    const loaded = await this.repository.load(lease.scope, id);
    this.assertLease(lease);
    checkDeletion();
    if (this.#edit !== edit) throw new EvidenceError("conflict", "Evidence draft changed while opening");
    if (!loaded) return false;
    this.assertLoaded(loaded, lease.scope);
    const accepted = await review({ ...loaded, document: structuredClone(loaded.document), evidence: [...loaded.evidence] });
    this.assertLease(lease);
    checkDeletion();
    if (this.#edit !== edit) throw new EvidenceError("conflict", "Evidence draft changed during recovery review");
    if (!accepted) return false;
    this.#draft = { ...loaded, saved: true }; this.#edit++; this.#draftSession++;
    return true;
  }

  private assertLoaded(loaded: LoadedEvidence, scope: EvidenceScope): void {
    if (evidenceScopeKey(loaded.document.scope) !== evidenceScopeKey(scope)) throw new EvidenceError("revoked", "Saved evidence belongs to another scope");
  }

  async list(): Promise<Awaited<ReturnType<Repository["list"]>>> {
    const lease = this.lease();
    const found = await this.repository.list(lease.scope);
    this.assertLease(lease);
    if (found.some((saved) => evidenceScopeKey(saved.document.scope) !== evidenceScopeKey(lease.scope))) throw new EvidenceError("revoked", "Saved evidence belongs to another scope");
    return found;
  }

  async delete(id: string, expectedRevision: number): Promise<void> {
    const lease = this.lease();
    if (this.#saving || this.#deleting.has(id)) throw new EvidenceError("busy", "An evidence mutation is already in progress");
    if (this.#draft?.document.id === id && !this.#draft.saved) throw new EvidenceError("conflict", "Discard unsaved changes before deleting");
    const session = this.#draftSession;
    this.#deleting.add(id);
    try {
      await this.repository.delete(lease.scope, id, expectedRevision);
      this.assertLease(lease);
      if (this.#draft?.document.id === id && this.#draftSession === session) { this.#draft = undefined; this.#draftSession++; }
      // Invalidate recovery snapshots even when the deleted record was not open here.
      this.#edit++;
    } finally { this.#deleting.delete(id); }
  }
}
