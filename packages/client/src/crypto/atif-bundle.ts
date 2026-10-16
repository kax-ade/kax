import { b64decode } from "@cadre/crypto";
import { storeZip, type ZipEntry } from "../lib/zip.js";

/**
 * An archive's portable transcript, exported as the **ATIF bundle** a consumer outside CADRE reads:
 * `trajectory.json` beside the `images/` its content parts name, with every other attached file
 * under `files/`.
 *
 * In the archive the bundle is one sealed document — the blobs ride in `extra.cadre.assets` — so it
 * is end-to-end encrypted as one object and a revision is one upload. That form is CADRE's; an ATIF
 * image part names a *path* (`images/<sha256>.png`), and Harbor's validator checks that the path
 * resolves. Exporting writes each blob to the path its parts already name, takes the blobs out of
 * the document, and records in `extra.cadre.assetFiles` where each one went.
 */

/** Where an asset of this type goes, and its extension: the four ATIF image types under `images/`. */
function placeOf(mediaType: string): { dir: string; ext: string } {
  const images: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
  const image = images[mediaType];
  if (image !== undefined) return { dir: "images", ext: image };
  const files: Record<string, string> = {
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/json": "json",
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
  };
  return { dir: "files", ext: files[mediaType] ?? "bin" };
}

/** The files of the bundle: `trajectory.json` first, then each blob. */
export function atifBundleEntries(document: string): ZipEntry[] {
  const doc = JSON.parse(document) as { extra?: { cadre?: { assets?: unknown; assetFiles?: unknown } } };
  const cadre = doc.extra?.cadre;
  const assets = cadre?.assets;
  const entries: ZipEntry[] = [];
  const assetFiles: Record<string, string> = {};
  if (typeof assets === "object" && assets !== null) {
    for (const [sha256, asset] of Object.entries(assets as Record<string, unknown>)) {
      if (!/^[0-9a-f]{64}$/.test(sha256) || typeof asset !== "object" || asset === null) continue;
      const { mediaType, data } = asset as { mediaType?: unknown; data?: unknown };
      if (typeof mediaType !== "string" || typeof data !== "string") continue;
      const { dir, ext } = placeOf(mediaType);
      const path = `${dir}/${sha256}.${ext}`;
      entries.push({ path, bytes: b64decode(data) });
      assetFiles[sha256] = path;
    }
  }
  if (cadre !== undefined) {
    delete cadre.assets;
    if (Object.keys(assetFiles).length > 0) cadre.assetFiles = assetFiles;
  }
  const trajectory = new TextEncoder().encode(`${JSON.stringify(doc, null, 2)}\n`);
  return [{ path: "trajectory.json", bytes: trajectory }, ...entries];
}

/** The bundle as one zip, for a download. */
export function atifBundleZip(document: string): Uint8Array {
  return storeZip(atifBundleEntries(document));
}
