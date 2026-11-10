import { z } from "../zod.js";
import { EvidenceError, EvidenceMarkSchema, type EvidenceScope } from "../evidence/schema.js";
import { SealedEvidence } from "../evidence/image.js";
import { evidenceComposers } from "../evidence/composer.js";
import type { EvidenceSurface } from "../evidence/surface.js";
import type { EvidenceRepository } from "../evidence/storage.js";
import type { EvidenceDraft } from "../evidence/controller.js";
import { reviewEvidence } from "../evidence/review.js";
import { pluginBridgeBinaryResult, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { LOCAL_CUSTODY_LABEL } from "../evidence/localCustody.js";
const identifier = z.string().min(1).max(256);
const mark = EvidenceMarkSchema.optional();
export const evidenceSchemas = {
  "evidence.capture": z.strictObject({}), "evidence.comment": z.strictObject({}), "evidence.retryStop": z.strictObject({}),
  "evidence.history": z.strictObject({ enabled: z.boolean().optional() }),
  "evidence.film": z.strictObject({ id: identifier }),
  "evidence.retainSaved": z.strictObject({ id: identifier }),
  "evidence.select": z.strictObject({ id: identifier }), "evidence.release": z.strictObject({ id: identifier }),
  "evidence.begin": z.strictObject({ kind: z.enum(["frame", "comment", "comparison"]), ids: z.array(identifier).min(1).max(4), text: z.string().max(8192), mark }),
  "evidence.edit": z.strictObject({ text: z.string().max(8192), mark }),
  "evidence.save": z.strictObject({}), "evidence.state": z.strictObject({}), "evidence.discard": z.strictObject({}),
  "evidence.list": z.strictObject({}), "evidence.reopen": z.strictObject({ id: identifier }),
  "evidence.delete": z.strictObject({ id: identifier, revision: z.number().int().positive() }),
  "evidence.prepare": z.strictObject({}),
  "evidence.outbox": z.strictObject({}),
  "evidence.inspectOperation": z.strictObject({ id: identifier }),
  "evidence.discardOperation": z.strictObject({ id: identifier }),
};
const publicDraft = (draft: EvidenceDraft | undefined) => draft && { document: draft.document, revision: draft.revision, saved: draft.saved };
const idOf = (value: unknown) => (value as { id: string }).id;

export const commonEvidenceMethods = Object.keys(evidenceSchemas).filter(method => !["evidence.capture", "evidence.comment", "evidence.retryStop", "evidence.history", "evidence.film"].includes(method)) as (keyof typeof evidenceSchemas)[];
export async function handleEvidenceMethod(method: keyof typeof evidenceSchemas, payload: unknown, identity: PluginMachineBridgeIdentity,
  deps: { surface: EvidenceSurface; current(): boolean; scope: EvidenceScope; repository: EvidenceRepository;
    prepare?: (identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean) => Promise<unknown> }): Promise<unknown> {
  const { surface, current, scope, repository, prepare } = deps;
  const binary = (evidence: SealedEvidence) => pluginBridgeBinaryResult(evidence.copyBytes(), { receipt: evidence.receipt, custody: LOCAL_CUSTODY_LABEL });
  if (method === "evidence.retainSaved") return { ok: true, value: await surface.retainSaved(idOf(payload)) };
  if (method === "evidence.select") return binary(surface.select(idOf(payload)));
  if (method === "evidence.release") surface.release(idOf(payload));
  if (method === "evidence.begin") {
    const value = payload as z.infer<typeof evidenceSchemas["evidence.begin"]>;
    if (!await surface.begin(value.kind, value.ids, value.text, value.mark)) return { ok: true, value: { cancelled: true } };
  }
  if (method === "evidence.edit") {
    const value = payload as z.infer<typeof evidenceSchemas["evidence.edit"]>;
    surface.controller.edit(value.text, value.mark, Date.now());
  }
  if (method === "evidence.save") return { ok: true, value: { status: await surface.controller.save(), draft: publicDraft(surface.controller.draft) } };
  if (method === "evidence.discard") surface.controller.discard();
  if (method === "evidence.list") return { ok: true, value: await surface.controller.list() };
  if (method === "evidence.reopen") return { ok: true, value: { opened: await surface.reopen(idOf(payload)), draft: publicDraft(surface.controller.draft) } };
  if (method === "evidence.delete") {
    const value = payload as z.infer<typeof evidenceSchemas["evidence.delete"]>;
    const loaded = await repository.load(scope, value.id);
    if (!current()) throw new EvidenceError("revoked", "Evidence access changed");
    if (!loaded || loaded.revision !== value.revision) throw new EvidenceError("conflict", "Saved evidence changed");
    if (!await reviewEvidence({ title: "Delete saved evidence?", description: "This removes this saved record. Pixels retained by another saved record remain available there.", confirmLabel: "Delete evidence",
      pluginId: identity.pluginId, workspace: scope.workspace, text: loaded.document.text, evidence: loaded.evidence, current })) return { ok: true, value: { deleted: false } };
    if (!current()) throw new EvidenceError("revoked", "Evidence access changed");
    await surface.controller.delete(value.id, value.revision); return { ok: true, value: { deleted: true } };
  }
  if (["evidence.outbox", "evidence.inspectOperation", "evidence.discardOperation"].includes(method)) {
    const rows = await evidenceComposers.outbox.list(scope);
    if (!current()) throw new EvidenceError("revoked", "Evidence authorization changed");
    if (method === "evidence.outbox") return { ok: true, value: rows.map(row => ({ id: row.id, status: row.status, sessionId: row.sessionId, text: row.composer?.text ?? row.text, attachments: row.composer?.attachments.map(a => ({ id: a.id, name: a.name })) })) };
    const row = rows.find(row => row.id === idOf(payload));
    if (!row) throw new EvidenceError("invalid", "This retained operation is unavailable");
    const evidence = await Promise.all(row.images.map(image => SealedEvidence.restore(image.receipt, image.bytes)));
    if (!current()) throw new EvidenceError("revoked", "Evidence authorization changed");
    const empty = () => evidenceComposers.cleared(scope, row.sessionId);
    if (method === "evidence.discardOperation" && !empty()) throw new EvidenceError("conflict", "Clear the destination composer yourself before discarding its retained operation");
    const accepted = await reviewEvidence({ title: method === "evidence.discardOperation" ? "Discard retained draft operation?" : "Inspect retained draft operation",
      description: method === "evidence.discardOperation" ? "This removes the retained local operation. It does not remove staged files or retract a message you sent." : "This is retained historical text and evidence. Inspection never sends or reinserts it. Staged paths may have changed since preparation; inspect their current contents before manually sending copied text.",
      confirmLabel: method === "evidence.discardOperation" ? "Discard operation" : "Keep retained", pluginId: identity.pluginId, workspace: scope.workspace, destination: row.sessionId,
      text: row.composer?.text ?? row.text, evidence, current,
      retainedAttachments: row.composer?.attachments.map(attachment => ({ name: String(attachment.name ?? attachment.id),
        ...(attachment.file ? { file: attachment.file } : {}), description: JSON.stringify(attachment.content ?? [], null, 2) })) });
    if (method === "evidence.discardOperation" && accepted) {
      if (!current() || !empty()) throw new EvidenceError("conflict", "The destination composer changed; its operation was preserved");
      await evidenceComposers.outbox.discard(scope, row.id);
      evidenceComposers.discarded(scope, row.sessionId, row.id);
      if (!current()) throw new EvidenceError("revoked", "Evidence authorization changed");
    }
    return { ok: true, value: { accepted } };
  }
  if (method === "evidence.prepare") {
    const draft = surface.controller.draft;
    if (!draft || !prepare) throw new EvidenceError("unavailable", "Evidence draft delivery is unavailable");
    return { ok: true, value: await prepare(identity, draft, current) };
  }
  const draft = surface.controller.draft;
  return { ok: true, value: { draft: publicDraft(draft) } };
}
