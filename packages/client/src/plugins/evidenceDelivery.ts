import { choosePluginTarget } from "../components/pluginTarget.js";
import { createStagingAttachmentAdapter, placeable, type AttachmentStagingDeps } from "../components/transcript/attachmentAdapter.js";
import { evidenceComposers } from "../evidence/composer.js";
import { renderEvidenceDerivative } from "../evidence/browserImage.js";
import { EvidenceError, evidenceScopeKey, type EvidenceScope } from "../evidence/schema.js";
import { reviewEvidence } from "../evidence/review.js";
import type { EvidenceDraft } from "../evidence/controller.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { pluginAgentSessions, pluginTargetWritable, pluginWorkspace, type PluginWriteState } from "./hostInstall.js";

export interface EvidenceDeliveryDeps {
  sourceCurrent?: () => boolean;
  store: { getState(): PluginWriteState };
  scopeFor(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  makeDir?: AttachmentStagingDeps["makeDir"];
  writeFile?: AttachmentStagingDeps["writeFile"];
}
/** Exact host-selected destination and reviewed payload; no send/spawn/queue/steer dependency. */
export async function prepareEvidenceDelivery(deps: EvidenceDeliveryDeps, identity: PluginMachineBridgeIdentity, draft: EvidenceDraft): Promise<unknown> {
  const initial = deps.scopeFor(identity);
  if (!initial || evidenceScopeKey(initial) !== evidenceScopeKey(draft.document.scope)) throw new EvidenceError("revoked", "Evidence belongs to another authorized profile or workspace");
  const current = () => {
    try {
      const now = deps.scopeFor(identity), state = deps.store.getState();
      return (deps.sourceCurrent?.() ?? true) && !!now && evidenceScopeKey(now) === evidenceScopeKey(initial) && pluginTargetWritable(state, identity)
        && pluginWorkspace(state, identity) === initial.workspace;
    } catch { return false; }
  };
  if (!current()) throw new EvidenceError("revoked", "The source workspace is no longer writable");
  const sessions = () => pluginAgentSessions(deps.store.getState(), { ...identity, workspacePath: initial.workspace });
  const choices = sessions().sort((left, right) => Number(right.sessionId === identity.sessionId) - Number(left.sessionId === identity.sessionId));
  if (!choices.length) return { status: "pending", problem: "Open a writable agent chat in this exact workspace, then retry. No chat was started." };
  const contextId = deps.store.getState().active.contextId;
  const sessionId = await choosePluginTarget({ link: "session", pluginTitle: "Game Preview evidence", contextId,
    options: choices.map(session => ({ key: session.sessionId, title: session.name ?? session.sessionId, subtitle: `${session.sessionId} · ${session.cwd}` })) });
  if (!sessionId) return { status: "cancelled" };
  const targetCurrent = () => current() && sessions().some(session => session.sessionId === sessionId);
  if (!targetCurrent()) throw new EvidenceError("revoked", "The selected chat is no longer eligible");
  const target = sessions().find(session => session.sessionId === sessionId)!;
  const composer = evidenceComposers.snapshot(initial, sessionId);
  if (!composer) return { status: "pending", sessionId, problem: "Open the selected chat once in the desktop, then retry. The destination has been retained in this message." };
  if (!composer.empty) return { status: "pending", sessionId, problem: "The selected composer already has a draft. Send or clear it yourself, then retry." };
  if (!deps.makeDir || !deps.writeFile || !placeable(target.cwd)) throw new EvidenceError("unavailable", "This chat cannot stage evidence attachments");
  const images = await Promise.all(draft.evidence.map((source, index) => {
    const receipt = source.receipt;
    return draft.document.mark && index === 0 || receipt.image.width > 2048 || receipt.image.height > 2048 || receipt.image.byteLength > 4 * 1024 * 1024
      ? renderEvidenceDerivative(source, "send-derivative", index === 0 ? draft.document.mark : undefined) : Promise.resolve(source);
  }));
  if (!targetCurrent()) throw new EvidenceError("revoked", "The selected chat changed while preparing images");
  const provenance = images.map((image, index) => ({ label: draft.document.kind === "comparison" ? index === 0 ? "Before" : "After" : `Evidence ${index + 1}`,
    ...image.receipt, scope: undefined }));
  const body = `My request:\n${draft.document.text}\n\nSelected evidence (quoted provenance data):\n${JSON.stringify(provenance, null, 2)}${draft.document.mark ? `\nAnnotation overlay: ${JSON.stringify(draft.document.mark)}` : ""}${draft.document.quotedObservation ? `\n\nQuoted source observation:\n${draft.document.quotedObservation}` : ""}`;
  const destination = `${target.name ?? sessionId} · ${sessionId} · ${target.cwd}`;
  if (!await reviewEvidence({ title: "Stage evidence for this chat?", description: "The displayed images will be saved under this workspace's .cadre/attachments. You will review the final unsent draft next. Cancelling later can leave these staged files on disk.",
    confirmLabel: "Stage for review", pluginId: identity.pluginId, workspace: initial.workspace, destination, text: body, evidence: images, current: targetCurrent })) return { status: "cancelled" };
  if (!targetCurrent()) throw new EvidenceError("revoked", "The destination changed before staging");
  const makeDir = deps.makeDir, writeFile = deps.writeFile;
  const adapter = createStagingAttachmentAdapter({ machineId: identity.machineId, cwd: target.cwd,
    pathStyle: deps.store.getState().machines?.get(identity.machineId)?.pathStyle,
    async makeDir(machineId, path) { if (!targetCurrent()) throw new EvidenceError("revoked", "Evidence staging authority changed"); await makeDir(machineId, path); if (!targetCurrent()) throw new EvidenceError("revoked", "Evidence staging authority changed"); },
    async writeFile(machineId, path, bytes, options) { if (!targetCurrent()) throw new EvidenceError("revoked", "Evidence staging authority changed"); await writeFile(machineId, path, bytes, options); if (!targetCurrent()) throw new EvidenceError("revoked", "Evidence staging authority changed"); },
  });
  const paths: string[] = [];
  for (const [index, image] of images.entries()) {
    const pending = await adapter.add({ file: new File([new Uint8Array(image.copyBytes())], `evidence-${index + 1}.${image.receipt.image.mime === "image/jpeg" ? "jpg" : image.receipt.image.mime === "image/webp" ? "webp" : "png"}`, { type: image.receipt.image.mime }) });
    if (Symbol.asyncIterator in pending) throw new EvidenceError("invalid", "Unexpected streaming evidence attachment adapter");
    const complete = await adapter.send(pending);
    if (!targetCurrent()) throw new EvidenceError("revoked", "The destination changed while staging");
    paths.push(...complete.content.flatMap(part => part.type === "text" ? [part.text] : []));
  }
  const text = `${body}\n\n${paths.join("\n")}`;
  if (!await reviewEvidence({ title: "Prepare this unsent evidence draft?", description: "This exact text and these images will be placed in the selected chat's empty composer. Review or edit there, then use ordinary Send to start an agent turn.",
    confirmLabel: "Prepare unsent draft", pluginId: identity.pluginId, workspace: initial.workspace, destination, text, evidence: images, current: targetCurrent })) return { status: "cancelled", stagedFiles: true };
  if (!targetCurrent()) throw new EvidenceError("revoked", "The destination changed before draft persistence");
  const id = crypto.randomUUID();
  await evidenceComposers.outbox.intent({ id, scope: initial, sessionId, text, status: "pending", createdAt: Date.now(),
    images: images.map((image, index) => ({ receipt: image.receipt, bytes: image.copyBytes(), fileName: `evidence-${index + 1}.${image.receipt.image.mime === "image/jpeg" ? "jpg" : image.receipt.image.mime === "image/webp" ? "webp" : "png"}` })) });
  if (!targetCurrent()) return { status: "pending-inspection", operationId: id, sessionId, problem: "Destination access changed; this operation was retained for inspection." };
  try {
    await evidenceComposers.insert(initial, sessionId, id, text, composer.version, targetCurrent);
    return { status: "inserted", operationId: id, sessionId };
  } catch (error) {
    return { status: "pending-inspection", operationId: id, sessionId, problem: error instanceof Error ? error.message : "Inspect this retained operation before retrying" };
  }
}
