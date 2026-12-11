import { b64decode } from "@kax/crypto";
import { storeZip, type ZipEntry } from "../lib/zip.js";

/**
 * An archive's portable transcript, exported as the **ATIF bundle** a consumer outside KAX reads:
 * `trajectory.json` beside the `images/` its content parts name, with every other attached file
 * under `files/`.
 *
 * In the archive the bundle is one sealed document — the blobs ride in `extra.kax.assets` — so it
 * is end-to-end encrypted as one object and a revision is one upload. That form is KAX's; an ATIF
 * image part names a *path* (`images/<sha256>.png`), and Harbor's validator checks that the path
 * resolves. Exporting writes each blob to the path its parts already name, takes the blobs out of
 * the document, and records in `extra.kax.assetFiles` where each one went.
 */

/** Where an asset of this type goes, and its extension: the four ATIF image types under `images/`. */
function placeOf(mediaType: string): { dir: string; ext: string } {
  const images: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
  if (Object.hasOwn(images, mediaType)) return { dir: "images", ext: images[mediaType]! };
  const files: Record<string, string> = {
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/json": "json",
    "image/avif": "avif",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
  };
  return { dir: "files", ext: Object.hasOwn(files, mediaType) ? files[mediaType]! : "bin" };
}

/** The files of the bundle: `trajectory.json` first, then each blob. */
export function atifBundleEntries(document: string): ZipEntry[] {
  const doc = JSON.parse(document) as Record<string, unknown>;
  const entries: ZipEntry[] = [];
  const written = new Set<string>();
  // Every level: the root, and each embedded subagent, whose blobs are written to the same
  // `images/` their parts name — a path is relative to the bundle, not to the trajectory holding it.
  //
  // **Each trajectory chose its own paths.** The same bytes can be stored by two of them under two
  // media types — an image in one, `application/octet-stream` in another — and so under two paths,
  // so a file is written per distinct *path*, and each trajectory's `assetFiles` lists its own.
  for (const kax of eachKax(doc)) {
    const assets = kax["assets"];
    delete kax["assets"];
    if (typeof assets !== "object" || assets === null) continue;
    const assetFiles: Record<string, string> = {};
    for (const [sha256, asset] of Object.entries(assets as Record<string, unknown>)) {
      if (!/^[0-9a-f]{64}$/.test(sha256) || typeof asset !== "object" || asset === null) continue;
      const { mediaType, data } = asset as { mediaType?: unknown; data?: unknown };
      if (typeof mediaType !== "string" || typeof data !== "string") continue;
      const { dir, ext } = placeOf(mediaType);
      const path = `${dir}/${sha256}.${ext}`;
      if (!written.has(path)) {
        written.add(path);
        entries.push({ path, bytes: b64decode(data) });
      }
      assetFiles[sha256] = path;
    }
    if (Object.keys(assetFiles).length > 0) kax["assetFiles"] = assetFiles;
  }
  const trajectory = new TextEncoder().encode(`${JSON.stringify(doc, null, 2)}\n`);
  return [{ path: "trajectory.json", bytes: trajectory }, ...entries];
}

/** The `extra.kax` object of the trajectory and of every embedded subagent, whatever its shape. */
function eachKax(doc: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const visit = (trajectory: unknown) => {
    if (typeof trajectory !== "object" || trajectory === null) return;
    const record = trajectory as Record<string, unknown>;
    const kax = (record["extra"] as { kax?: unknown } | undefined)?.kax;
    if (typeof kax === "object" && kax !== null) out.push(kax as Record<string, unknown>);
    if (Array.isArray(record["subagent_trajectories"])) record["subagent_trajectories"].forEach(visit);
  };
  visit(doc);
  return out;
}

/** The bundle as one zip, for a download. */
export function atifBundleZip(document: string): Uint8Array {
  return storeZip(atifBundleEntries(document));
}
