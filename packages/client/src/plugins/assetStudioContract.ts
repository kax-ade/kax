/**
 * The Asset Studio plugin's contract with this client — the part the daemon's router
 * (`crates/cadred/src/asset_studio/router.rs`) and the frame adapter
 * (`plugins/asset-studio/browser.tsx`) both agree on.
 *
 * Not in `@cadre/protocol` on purpose: `plugin.call`'s `params` and `result` are opaque there, and a
 * plugin's own vocabulary is the plugin's, not the wire's. What is pinned here is only what the
 * *host* has to check — the method allowlist and which verbs mutate, the download token a frame hands
 * back, the `{ ok, value } | { ok, error }` envelope every result rides in, and the byte ceilings.
 */

import { z } from "../zod.js";

export const ASSET_STUDIO_PLUGIN_ID = "cadre.asset-studio";
export const ASSET_STUDIO_EDITOR_CONTRIBUTION = "cadre.asset-studio.editor";
export const ASSET_STUDIO_SERVICE_CONTRIBUTION = "cadre.asset-studio.service";
/** `BinaryFrameHeader.type` of a download chunk. */
export const ASSET_STUDIO_DOWNLOAD_CHUNK = "plugin.asset-studio.download.chunk";
/** The largest single image the studio accepts. */
export const ASSET_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** The largest download a token may name: an export pack is many images. */
export const ASSET_MAX_DOWNLOAD_BYTES = ASSET_MAX_IMAGE_BYTES * 8;

/** The wire verbs the daemon routes, verbatim from `router.rs`'s `METHODS`. */
export const ASSET_STUDIO_METHODS = [
  "sprite.targets", "sprite.import",
  "nativeImages.readiness", "nativeImages.start", "nativeImages.list", "nativeImages.get", "nativeImages.cancel", "nativeImages.discard", "nativeImages.read", "nativeImages.place",
  "transfer.assemble", "resource.list", "resource.inspect", "resource.state", "resource.download", "resource.save", "document.history", "document.download", "document.save",
  "readiness", "providerModels", "estimate", "listProjects", "createProject", "getProject", "renameProject", "archiveProject",
  "saveCanvas", "importPath", "accept", "createAsset", "editAsset", "startOperation", "getOperation",
  "cancelOperation", "export", "exportPack", "downloadToken", "download",
] as const;
export type AssetStudioMethod = (typeof ASSET_STUDIO_METHODS)[number];

/** `router.rs`'s write arm, plus the client-only `upload` that stages onto `importPath`. */
export const WRITE_METHODS: ReadonlySet<AssetStudioMethod | "upload"> = new Set([
  "sprite.import",
  "nativeImages.readiness", "nativeImages.start", "nativeImages.cancel", "nativeImages.discard", "nativeImages.place",
  "transfer.assemble", "providerModels", "resource.save", "document.save",
  "createProject", "renameProject", "archiveProject", "saveCanvas", "upload", "importPath", "accept",
  "createAsset", "editAsset", "startOperation", "cancelOperation", "export", "exportPack",
]);

export const StudioError = z.object({
  code: z.string(),
  message: z.string(),
  recoverable: z.boolean(),
  denial: z.string().optional(),
});
export type StudioErrorMsg = z.infer<typeof StudioError>;

/** Every `plugin.result.result` the daemon sends for this plugin. */
export const StudioResult = z.union([
  z.object({ ok: z.literal(true), value: z.unknown().optional() }),
  z.object({ ok: z.literal(false), error: StudioError }),
]);
export type StudioResultMsg = z.infer<typeof StudioResult>;

/** What `downloadToken`/`export`/`exportPack` answer and `getProject.previews` carries per version. */
export const DownloadToken = z.object({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  filename: z.string().min(1),
  mime: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  expiresAt: z.string(),
});
export type DownloadTokenMsg = z.infer<typeof DownloadToken>;

/** The `value` of a `download` result, sent after the last chunk frame. */
export const DownloadSummary = z.object({
  filename: z.string(),
  mime: z.string(),
  byteLength: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
});
