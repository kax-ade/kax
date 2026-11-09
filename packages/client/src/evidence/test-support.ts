import { SealedEvidence, inspectEvidenceImage } from "./image.js";
import type { EvidenceDocument, EvidenceReceipt, EvidenceScope } from "./schema.js";

export const scope: EvidenceScope = { viewerId: "viewer-a", machineIdentity: "pin-a", workspace: "/work/game" };
export const png = (): Uint8Array => Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCWQAAAAASUVORK5CYII=", "base64"));
export function metadata(patch: Partial<Omit<EvidenceReceipt, "image">> = {}): Omit<EvidenceReceipt, "image"> {
  return {
    version: 1, id: "capture-a", scope, pluginId: "game-preview", contributionId: "player", frameGeneration: "frame-a",
    capturedAt: 100, elapsedMs: 1, source: { kind: "native-game", runId: "run-a", revision: "revision-a", entry: "index.html" }, representation: "original", ...patch,
  };
}
/** The unit decoder checks the async binding contract; real codec/native verification is separate. */
export const decoder = async (bytes: Uint8Array) => inspectEvidenceImage(bytes);
export const seal = (patch: Partial<Omit<EvidenceReceipt, "image">> = {}, bytes = png()) => SealedEvidence.seal(metadata(patch), bytes, decoder);
export function document(evidence: SealedEvidence, patch: Partial<EvidenceDocument> = {}): EvidenceDocument {
  return { version: 1, id: "document-a", scope: evidence.receipt.scope, kind: "comment", text: "Please fix this spot", attachments: [evidence.receipt], mark: { kind: "point", x: 0.5, y: 0.5 }, createdAt: 100, updatedAt: 100, ...patch };
}
export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
