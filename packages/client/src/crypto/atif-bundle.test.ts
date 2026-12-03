// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { atifBundleEntries, atifBundleZip } from "./atif-bundle.js";
import { crc32, storeZip } from "../lib/zip.js";

/**
 * The ATIF export, over the Rust builder's own media golden: every image an ATIF part names is a
 * file in the bundle at that path, the blobs leave the document, and the zip is one an unzip reads.
 */

const FIXTURE = new URL("../../../../crates/cadre-adapter/tests/fixtures/atif/", import.meta.url);
const golden = readFileSync(new URL("media-trajectory.json", FIXTURE), "utf8");

/** Every `source.path` an image part names, anywhere in the document. */
function imagePaths(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => imagePaths(v, out));
  else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const source = record["source"] as { path?: unknown } | undefined;
    if (record["type"] === "image" && typeof source?.path === "string") out.push(source.path);
    Object.values(record).forEach((v) => imagePaths(v, out));
  }
  return out;
}

describe("the ATIF bundle export", () => {
  const entries = atifBundleEntries(golden);
  const files = new Map(entries.map((entry) => [entry.path, entry.bytes]));
  const trajectory = JSON.parse(new TextDecoder().decode(files.get("trajectory.json")));

  it("writes every image a part names to the path it names", () => {
    const paths = imagePaths(trajectory.steps);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(files.has(path), path).toBe(true);
  });

  it("takes the blobs out of the document and says where each went", () => {
    expect(trajectory.extra.cadre.assets).toBeUndefined();
    const assetFiles = trajectory.extra.cadre.assetFiles as Record<string, string>;
    for (const [sha, path] of Object.entries(assetFiles)) {
      expect(path).toMatch(new RegExp(`^images/${sha}\\.png$`));
      expect(files.has(path)).toBe(true);
    }
  });

  it("stores an unrecognized media type as an opaque file", () => {
    const sha = "b".repeat(64);
    const doc = { extra: { cadre: { assets: { [sha]: { mediaType: "toString", data: "AA==" } } } } };
    expect(atifBundleEntries(JSON.stringify(doc)).map(({ path }) => path))
      .toEqual(["trajectory.json", `files/${sha}.bin`]);
  });

  it("writes one file per path when a subagent stores the same bytes under another type", () => {
    // The same bytes, an opaque file in the parent and a PNG in its subagent: two paths, both
    // written, and each trajectory's `assetFiles` naming its own.
    const sha = "a".repeat(64);
    const asset = (mediaType: string) => ({ [sha]: { mediaType, data: "iVBORw0KGgo=", size: 8 } });
    const doc = {
      extra: { cadre: { assets: asset("application/octet-stream") } },
      subagent_trajectories: [{ extra: { cadre: { assets: asset("image/png") } } }],
    };
    const out = atifBundleEntries(JSON.stringify(doc));
    const paths = out.map((entry) => entry.path).sort();
    expect(paths).toEqual([`files/${sha}.bin`, `images/${sha}.png`, "trajectory.json"]);
    const written = JSON.parse(new TextDecoder().decode(out[0]!.bytes));
    expect(written.extra.cadre.assetFiles).toEqual({ [sha]: `files/${sha}.bin` });
    expect(written.subagent_trajectories[0].extra.cadre.assetFiles).toEqual({ [sha]: `images/${sha}.png` });
  });

  it("is a zip whose stored entries carry the right checksums", () => {
    const zip = atifBundleZip(golden);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // End of central directory: the last 22 bytes, and it counts every file.
    expect(view.getUint32(zip.byteLength - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(zip.byteLength - 22 + 10, true)).toBe(entries.length);
    // The first local header: the trajectory, stored, with its CRC.
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(14, true)).toBe(crc32(files.get("trajectory.json") as Uint8Array));
  });

  it("refuses more files than a zip without zip64 can count, rather than wrapping the count", () => {
    const many = Array.from({ length: 65_536 }, (_, i) => ({ path: `f/${i}`, bytes: new Uint8Array(0) }));
    expect(() => storeZip(many)).toThrow(RangeError);
  });
});

/*
  Harbor's own validator is the only check that an ATIF consumer — not this repository's idea of
  one — accepts the bundle. It is a **manual** step, not a test: no workflow installs Harbor, and a
  test gated on a variable nothing sets is the silent skip `scripts/check-test-env-gates.mjs`
  exists to refuse. After a change to the mapping or the export, unzip an export of
  `media-trajectory.json` and run `python -m harbor.utils.trajectory_validator trajectory.json`
  from the unzipped directory (`pip install harbor`; measured working under Python 3.12 with
  harbor 0.24.0). The image paths are checked unless
  `--no-validate-images` is passed. What CI does check, above, is the property that validator
  checks for images: every path a part names is a file in the bundle.
*/
