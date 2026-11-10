import { z } from "../zod.js";

export const EVIDENCE_LIMITS = Object.freeze({
  sourceBytes: 16 * 1024 * 1024, sourceAxis: 8192, sourcePixels: 16_000_000,
  imageBytes: 4 * 1024 * 1024, imageAxis: 2048,
  thumbnailBytes: 512 * 1024, thumbnailAxis: 960,
  attachments: 4, attachmentBytes: 16 * 1024 * 1024,
  text: 8192, metadataBytes: 128 * 1024, quotedBytes: 16 * 1024,
  storageBytes: 64 * 1024 * 1024, historyBytes: 48 * 1024 * 1024,
  historyFrames: 150, historySurfaces: 32, historyPins: 128, sampleIntervalMs: 66,
  sampleIdleMs: 250, sampleFailedMs: 30_000, samplePictureMs: 100, sheetFrames: 8,
});

const identifier = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.number().finite().nonnegative();
export const EvidenceGameClockSchema = z.strictObject({
  source: z.literal("game-reported"), timeMs: time.max(Number.MAX_SAFE_INTEGER),
  tick: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  seed: z.number().int().min(0).max(0xffffffff), startId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).nullable(),
});
const relativePath = z.string().min(1).max(4096).refine(
  (path) => !path.startsWith("/") && !path.includes("\\") && !path.includes("\0")
    && !path.includes(":") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  "Expected an authorized workspace-relative path",
);

/** Shape validation is not authorization. Only the host may construct this stable identity scope. */
export const EvidenceScopeSchema = z.strictObject({
  viewerId: identifier, machineIdentity: identifier, workspace: z.string().min(1).max(4096),
});
export type EvidenceScope = z.infer<typeof EvidenceScopeSchema>;
export const evidenceScopeKey = (scope: EvidenceScope): string => {
  const checked = EvidenceScopeSchema.parse(scope);
  return JSON.stringify([checked.viewerId, checked.machineIdentity, checked.workspace]);
};

export const EvidenceSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("native-game"), runId: identifier, revision: identifier, entry: relativePath }),
  z.strictObject({ kind: z.literal("image"), path: relativePath, revision: identifier }),
  z.strictObject({
    kind: z.literal("model-view"), association: z.literal("viewer-supplied-unverified"),
    resources: z.array(z.strictObject({ path: relativePath, sha256: hash })).min(1).max(128),
    settings: z.string().max(16 * 1024),
  }),
]);

export const EvidenceImageSchema = z.strictObject({
  sha256: hash, byteLength: z.number().int().positive().max(EVIDENCE_LIMITS.sourceBytes),
  width: z.number().int().positive().max(EVIDENCE_LIMITS.sourceAxis),
  height: z.number().int().positive().max(EVIDENCE_LIMITS.sourceAxis),
  mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
}).refine((image) => image.width * image.height <= EVIDENCE_LIMITS.sourcePixels, "Image pixel limit exceeded");

export const EvidenceReceiptSchema = z.strictObject({
  version: z.literal(1), id: identifier, scope: EvidenceScopeSchema,
  pluginId: identifier, contributionId: identifier, frameGeneration: identifier,
  sessionId: identifier.optional(), capturedAt: time, elapsedMs: time,
  gameClock: EvidenceGameClockSchema.optional(),
  source: EvidenceSourceSchema, image: EvidenceImageSchema,
  representation: z.enum(["original", "history-thumbnail", "send-derivative", "film-sheet"]),
  originalSha256: hash.optional(),
  film: z.strictObject({
    basis: z.enum(["game-reported", "host-elapsed"]), pickedId: identifier,
    frames: z.array(z.strictObject({ id: identifier, sha256: hash, offsetMs: z.number().finite(), timeMs: time })).min(1).max(8),
  }).optional(),
}).superRefine((receipt, ctx) => {
  const thumbnail = receipt.representation === "history-thumbnail";
  const bounded = thumbnail || receipt.representation === "send-derivative" || receipt.source.kind !== "image";
  const axis = thumbnail ? EVIDENCE_LIMITS.thumbnailAxis : EVIDENCE_LIMITS.imageAxis;
  const bytes = thumbnail ? EVIDENCE_LIMITS.thumbnailBytes : EVIDENCE_LIMITS.imageBytes;
  if (bounded && (receipt.image.width > axis || receipt.image.height > axis || receipt.image.byteLength > bytes)) {
    ctx.addIssue({ code: "custom", message: "Evidence representation exceeds its image bounds" });
  }
  if ((receipt.representation !== "original") !== (receipt.originalSha256 !== undefined)) {
    ctx.addIssue({ code: "custom", message: "Only derivatives must identify their original hash" });
  }
  if (thumbnail && receipt.source.kind !== "native-game") {
    ctx.addIssue({ code: "custom", message: "History thumbnails require native-game provenance" });
  }
  if (receipt.gameClock && receipt.source.kind !== "native-game") ctx.addIssue({ code: "custom", message: "Game clocks require native provenance" });
  if (receipt.representation === "film-sheet" && !receipt.film || receipt.film && !["film-sheet", "send-derivative"].includes(receipt.representation)) ctx.addIssue({ code: "custom", message: "Film sheets require source frames" });
  if (receipt.film && (receipt.source.kind !== "native-game" || new Set(receipt.film.frames.map(frame => frame.id)).size !== receipt.film.frames.length
    || !receipt.film.frames.some(frame => frame.id === receipt.film!.pickedId && frame.offsetMs === 0)
    || receipt.film.frames.some((frame, index, frames) => index > 0 && frame.timeMs < frames[index - 1].timeMs))) ctx.addIssue({ code: "custom", message: "Invalid film provenance" });
  if (receipt.film) {
    const picked = receipt.film.frames.find(frame => frame.id === receipt.film!.pickedId);
    if (!picked || receipt.film.frames.some(frame => frame.offsetMs !== frame.timeMs - picked.timeMs)
      || picked.sha256 !== receipt.originalSha256 || picked.timeMs !== (receipt.gameClock?.timeMs ?? receipt.elapsedMs)
      || (receipt.film.basis === "game-reported") !== !!receipt.gameClock) ctx.addIssue({ code: "custom", message: "Film selected hash, clock basis or offsets differ" });
  }
});
export type EvidenceReceipt = z.infer<typeof EvidenceReceiptSchema>;

const coordinate = z.number().finite().min(0).max(1);
export const EvidenceMarkSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("point"), x: coordinate, y: coordinate }),
  z.strictObject({ kind: z.literal("rectangle"), x: coordinate, y: coordinate, width: coordinate, height: coordinate })
    .refine((mark) => mark.width > 0 && mark.height > 0 && mark.x + mark.width <= 1 && mark.y + mark.height <= 1,
      "Rectangle must fit inside the image"),
]);

/** Every attachment is unmarked evidence. Marked/send derivatives get their own receipts later. */
export const EvidenceDocumentSchema = z.strictObject({
  version: z.literal(1), id: identifier, scope: EvidenceScopeSchema,
  kind: z.enum(["frame", "comment", "comparison"]),
  text: z.string().max(EVIDENCE_LIMITS.text), quotedObservation: z.string().optional(),
  attachments: z.array(EvidenceReceiptSchema).min(1).max(EVIDENCE_LIMITS.attachments),
  mark: EvidenceMarkSchema.optional(), createdAt: time, updatedAt: time,
}).superRefine((document, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (document.kind === "frame" && (document.attachments.length !== 1 || document.mark !== undefined)) fail("A saved frame has one unmarked attachment");
  if (document.kind === "comparison" && (document.attachments.length !== 2 || document.mark !== undefined)) fail("A comparison has two separately labelled attachments");
  if (document.updatedAt < document.createdAt) fail("Updated time precedes creation");
  const scope = evidenceScopeKey(document.scope);
  if (document.attachments.some((receipt) => evidenceScopeKey(receipt.scope) !== scope)) fail("Evidence belongs to another scope");
  if (new Set(document.attachments.map((receipt) => receipt.id)).size !== document.attachments.length) fail("Duplicate evidence IDs");
  if (document.attachments.reduce((sum, receipt) => sum + receipt.image.byteLength, 0) > EVIDENCE_LIMITS.attachmentBytes) fail("Attachment byte limit exceeded");
  const sheets = document.attachments.filter(receipt => receipt.film);
  if (sheets.length) {
    const first = document.attachments[0], sheet = document.attachments[1];
    if (document.kind !== "comment" || document.attachments.length !== 2 || sheets.length !== 1 || !sheet?.film
      || first.id !== sheet.film.pickedId || first.image.sha256 !== sheet.originalSha256
      || first.elapsedMs !== sheet.elapsedMs || JSON.stringify(first.gameClock) !== JSON.stringify(sheet.gameClock)
      || JSON.stringify(first.source) !== JSON.stringify(sheet.source)) fail("A film sheet must accompany its selected comment frame");
  }
  if (new TextEncoder().encode(document.quotedObservation ?? "").length > EVIDENCE_LIMITS.quotedBytes) fail("Quoted observation limit exceeded");
  if (documentMetadataBytes(document) > EVIDENCE_LIMITS.metadataBytes) fail("Evidence metadata limit exceeded");
});
export type EvidenceDocument = z.infer<typeof EvidenceDocumentSchema>;
export interface SavedEvidenceDocument { document: EvidenceDocument; revision: number }
export const documentMetadataBytes = (document: unknown): number => new TextEncoder().encode(JSON.stringify(document)).length;

export class EvidenceError extends Error {
  constructor(public readonly code: "invalid" | "conflict" | "quota" | "unavailable" | "revoked" | "busy", message: string) {
    super(message); this.name = "EvidenceError";
  }
}
