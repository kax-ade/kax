// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  /*
    Harbor's own validator, when one is installed: the only check that an ATIF consumer — not this
    repository's idea of one — accepts the bundle, image paths included. Point `CADRE_ATIF_VALIDATOR`
    at a Python that has `harbor` installed; without it this says so and checks nothing.
  */
  const python = process.env["CADRE_ATIF_VALIDATOR"];
  it.skipIf(python === undefined || !existsSync(python))("is a bundle Harbor's validator accepts, images and all", () => {
    const dir = mkdtempSync(join(tmpdir(), "atif-bundle-"));
    for (const entry of entries) {
      mkdirSync(dirname(join(dir, entry.path)), { recursive: true });
      writeFileSync(join(dir, entry.path), entry.bytes);
    }
    const out = execFileSync(python as string, ["-m", "harbor.utils.trajectory_validator", join(dir, "trajectory.json")], {
      encoding: "utf8",
    });
    expect(out).toContain("Trajectory is valid");
  });
});
