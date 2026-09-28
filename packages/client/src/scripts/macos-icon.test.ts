// @vitest-environment node
/**
 * The macOS app icon (`src-tauri/icons/icon.icns`) must follow Apple's icon grid (#974): an
 * 824/1024 rounded body centred on a transparent margin, which is what every other app in the
 * Dock draws. A full-bleed icon, which is what `tauri icon` writes, sits visibly larger and
 * square-cornered beside them.
 *
 * And every platform's icon must be the Gear mark, brand blue on white, drawn from
 * `src-tauri/app-icon.svg` (#1030). A deprecated dark, AI-generated tile shipped on macOS because
 * the old raster master was never replaced when the other platforms moved to the Gear mark; the
 * palette and hash checks below fail on it.
 *
 * Regenerate everything with `pnpm icons` (from packages/client).
 *
 * Tested from `src/` because the vitest include glob stops there. The `.icns` and PNG parsing is
 * done here with `node:zlib` alone so that the check needs no image dependency.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM build helper, without a declaration file (as pnpm-command.test.ts).
import { tauriIcon as untypedTauriIcon } from "../../scripts/make-icons.mjs";

/** `tauri icon app-icon.svg ...args`, as `scripts/make-icons.mjs` runs it. */
const tauriIcon = untypedTauriIcon as (args: string[]) => void;

const TAURI = join(__dirname, "..", "..", "src-tauri");
const ICNS = join(TAURI, "icons", "icon.icns");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Every PNG-encoded entry of an `.icns`, by its four-character type. */
function icnsPngs(file: Buffer): Map<string, Buffer> {
  expect(file.toString("latin1", 0, 4)).toBe("icns");
  const out = new Map<string, Buffer>();
  for (let at = 8; at + 8 <= file.length; ) {
    const type = file.toString("latin1", at, at + 4);
    const length = file.readUInt32BE(at + 4);
    if (length < 8) throw new Error(`icns entry ${type} has length ${length}`);
    const data = file.subarray(at + 8, at + length);
    if (data.subarray(0, 8).equals(PNG_SIGNATURE)) out.set(type, data);
    at += length;
  }
  return out;
}

interface Rgba {
  width: number;
  height: number;
  /** Row-major, four bytes per pixel, not premultiplied. */
  rgba: Uint8Array;
  alpha: Uint8Array;
}

/**
 * Decode an 8-bit RGBA, non-interlaced PNG — all that iconutil and `tauri icon` write, and the
 * form every PNG frame of the `.ico` takes.
 */
function pngRgba(png: Buffer): Rgba {
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, colorType, , , interlace] = data.subarray(8, 13);
      if (depth !== 8 || colorType !== 6 || interlace !== 0) {
        throw new Error(`unsupported PNG: depth ${depth}, colour type ${colorType}, interlace ${interlace}`);
      }
    } else if (type === "IDAT") {
      idat.push(data);
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[(y - 1) * stride + x - bpp] : 0;
      let predictor: number;
      switch (filter) {
        case 0: predictor = 0; break;
        case 1: predictor = a; break;
        case 2: predictor = b; break;
        case 3: predictor = (a + b) >> 1; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default: throw new Error(`bad PNG filter ${filter}`);
      }
      pixels[y * stride + x] = (line[x] + predictor) & 0xff;
    }
  }
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3];
  return { width, height, rgba: pixels, alpha };
}

/** Bounding box `[left, top, right, bottom)` of pixels whose alpha exceeds `threshold`. */
function bbox({ width, height, alpha }: Rgba, threshold: number) {
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x] > threshold) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
      }
    }
  }
  return { left, top, right, bottom };
}

describe("macOS app icon", () => {
  const pngs = icnsPngs(readFileSync(ICNS));
  // Every PNG entry, retina duplicates (ic11, ic13, ic14) included: iconutil stores those
  // separately, and any one of them left full-bleed is the bug again at that size. The 16/32 px
  // non-retina entries (ic04, ic05) are ARGB rather than PNG and are not decoded here.
  const sized = [...pngs].map(([type, png]) => ({ type, image: pngRgba(png) }));

  it("carries the 1024 px artwork and the retina sizes", () => {
    expect(pngs.has("ic10")).toBe(true);
    expect(sized.map((e) => e.image.width).sort((a, b) => a - b)).toEqual(expect.arrayContaining([32, 64, 128, 256, 512, 1024]));
  });

  it.each(["ic10", "ic14", "ic09", "ic13", "ic08", "ic07", "ic12", "ic11"])("%s draws an ~824/1024 body inside a transparent margin", (type) => {
    const entry = sized.find((e) => e.type === type);
    expect(entry, `${type} missing from icon.icns`).toBeDefined();
    const image = entry!.image;
    const scale = image.width / 1024;

    // The opaque body: Apple's grid puts it at 100..924 of 1024. Allow a little either way so a
    // regeneration with a slightly different shadow or resampler still passes, but a full-bleed
    // (0..1024) or a shrunken icon does not. One pixel of slack on top, since one pixel is 32/1024
    // at 32 px.
    const pixel = 1 / scale;
    const body = bbox(image, 200);
    for (const inset of [body.left, body.top, image.width - body.right, image.height - body.bottom]) {
      expect(inset / scale).toBeGreaterThanOrEqual(90 - pixel);
      expect(inset / scale).toBeLessThanOrEqual(110 + pixel);
    }

    // Everything visible, shadow included, stays off the outer 48/1024: the margin is transparent
    // rather than painted, which is what keeps the icon the same size as its Dock neighbours.
    const visible = bbox(image, 0);
    for (const inset of [visible.left, visible.top, image.width - visible.right, image.height - visible.bottom]) {
      expect(inset / scale).toBeGreaterThanOrEqual(48);
    }

    // Rounded, not square: each corner of the body's own bounding box falls outside the curve.
    // (The shadow's alpha there is 0 at every size from 32 px up; a square body would be 255.)
    const at = (x: number, y: number) => image.alpha[y * image.width + x];
    for (const corner of [
      at(body.left, body.top),
      at(body.right - 1, body.top),
      at(body.left, body.bottom - 1),
      at(body.right - 1, body.bottom - 1),
    ]) {
      expect(corner).toBeLessThan(50);
    }
  });
});

/** Every frame of an `.ico`; `tauri icon` writes each one as a PNG, and anything else fails. */
function icoPngs(file: Buffer): Buffer[] {
  expect(file.readUInt16LE(2), "not an .ico").toBe(1);
  const frames: Buffer[] = [];
  for (let i = 0; i < file.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const offset = file.readUInt32LE(entry + 12);
    const png = file.subarray(offset, offset + file.readUInt32LE(entry + 8));
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE), `.ico frame ${i} is not a PNG`).toBe(true);
    frames.push(png);
  }
  return frames;
}

/**
 * Decode an `.icns` `ARGB` entry (ic04, 16 px; ic05, 32 px): the magic, then the A, R, G and B
 * planes one after another, run-length packed as a whole. A control byte below 0x80 copies the
 * next `n + 1` bytes; any other repeats the next byte `n - 0x80 + 3` times.
 */
function icnsArgb(data: Buffer, width: number): Rgba {
  expect(data.toString("latin1", 0, 4)).toBe("ARGB");
  const planes = new Uint8Array(width * width * 4);
  let out = 0;
  for (let at = 4; at < data.length && out < planes.length; ) {
    const control = data[at++];
    if (control < 0x80) {
      planes.set(data.subarray(at, at + control + 1), out);
      out += control + 1;
      at += control + 1;
    } else {
      planes.fill(data[at++], out, out + control - 0x80 + 3);
      out += control - 0x80 + 3;
    }
  }
  expect(out, "ARGB entry is truncated").toBe(planes.length);
  const n = width * width;
  const rgba = new Uint8Array(n * 4);
  const alpha = planes.slice(0, n);
  for (let i = 0; i < n; i++) {
    rgba.set([planes[n + i], planes[2 * n + i], planes[3 * n + i], planes[i]], i * 4);
  }
  return { width, height: width, rgba, alpha };
}

/** Every entry of an `.icns`, raw, by its four-character type. */
function icnsEntries(file: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (let at = 8; at + 8 <= file.length; at += file.readUInt32BE(at + 4)) {
    out.set(file.toString("latin1", at, at + 4), file.subarray(at + 8, at + file.readUInt32BE(at + 4)));
  }
  return out;
}

/** A square region `[from, to)` on each axis, as a fraction of the image's side. */
type Region = { from: number; to: number };
const WHOLE: Region = { from: 0, to: 1 };

/** Brand blue, `#0156F7`, from the Gear design handoff. */
const BLUE = [0x01, 0x56, 0xf7] as const;

/**
 * Shares of the opaque pixels in `region` that are white, that are brand blue, and that lie on
 * the white-to-blue blend at all (anti-aliased edges and resampling produce only such blends).
 */
function palette(image: Rgba, region: Region) {
  let [opaque, white, blue, blend] = [0, 0, 0, 0];
  const lo = Math.floor(region.from * image.width);
  const hi = Math.ceil(region.to * image.width);
  for (let y = lo; y < hi; y++) {
    for (let x = lo; x < hi; x++) {
      const i = (y * image.width + x) * 4;
      if (image.rgba[i + 3] < 250) continue;
      const [r, g, b] = [image.rgba[i], image.rgba[i + 1], image.rgba[i + 2]];
      opaque++;
      if (Math.min(r, g, b) >= 240) white++;
      if (Math.abs(r - BLUE[0]) + Math.abs(g - BLUE[1]) + Math.abs(b - BLUE[2]) <= 60) blue++;
      // The blend at fraction t of blue: each channel moves linearly from 255 towards BLUE.
      const t = (255 - r) / (255 - BLUE[0]);
      const expect = (c: number) => 255 - t * (255 - c);
      if (Math.abs(g - expect(BLUE[1])) <= 24 && Math.abs(b - expect(BLUE[2])) <= 24) blend++;
    }
  }
  return { white: white / opaque, blue: blue / opaque, blend: blend / opaque };
}

/**
 * A `cells` x `cells` average hash of `region`, composited on white: each cell is set when it is
 * darker than the mean. At 8x8, two renders of the same artwork agree on nearly every bit down to
 * 32 px, and unrelated artwork (the deprecated tile) disagrees on about half of them.
 */
function averageHash(image: Rgba, region: Region, cells = 8): boolean[] {
  const sums = new Float64Array(cells * cells);
  const counts = new Float64Array(cells * cells);
  const lo = region.from * image.width;
  const span = (region.to - region.from) * image.width;
  for (let y = Math.floor(lo); y < Math.ceil(lo + span); y++) {
    for (let x = Math.floor(lo); x < Math.ceil(lo + span); x++) {
      const cx = Math.min(cells - 1, Math.floor(((x - lo) / span) * cells));
      const cy = Math.min(cells - 1, Math.floor(((y - lo) / span) * cells));
      const i = (y * image.width + x) * 4;
      const a = image.rgba[i + 3] / 255;
      const luma = 0.299 * image.rgba[i] + 0.587 * image.rgba[i + 1] + 0.114 * image.rgba[i + 2];
      sums[cy * cells + cx] += a * luma + (1 - a) * 255;
      counts[cy * cells + cx]++;
    }
  }
  const means = [...sums].map((sum, i) => sum / counts[i]);
  const mean = means.reduce((a, b) => a + b, 0) / means.length;
  return means.map((m) => m < mean);
}

const hashHex = (hash: boolean[]) =>
  hash.map((bit) => (bit ? "1" : "0")).join("").replace(/.{4}/g, (nibble) => parseInt(nibble, 2).toString(16));
const differing = (a: boolean[], b: boolean[]) => a.filter((bit, i) => bit !== b[i]).length;

/**
 * The average hash of `app-icon.svg` as approved in #1030. A different master, however it got
 * there, changes it; if the artwork is being changed on purpose, update this with the new value
 * that the failing test prints.
 */
const APPROVED_MASTER_HASH = "00000000018001800180118033c03fec067c066c07e01fc01800180000000000";

describe("app icon artwork (#1030)", () => {
  const read = (...path: string[]) => pngRgba(readFileSync(join(TAURI, ...path)));

  // The master rasterised the way the scripts rasterise it, so the checks below compare what is
  // committed with what `pnpm icons` would write now.
  const work = mkdtempSync(join(tmpdir(), "cadre-icon-test-"));
  let master: Rgba;
  try {
    tauriIcon(["--png", "256", "-o", work]);
    master = pngRgba(readFileSync(join(work, "256x256.png")));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const masterHash = averageHash(master, WHOLE);

  it("the master is the approved Gear mark, brand blue on white", () => {
    // 16x16 here: the finer hash is what pins this one master, where 8x8 compares sizes.
    const svg = readFileSync(join(TAURI, "app-icon.svg"), "utf8");
    expect(svg).toMatch(/<rect width="1024" height="1024" fill="#FFFFFF"\/>/);
    expect(svg).toContain('fill="#0156F7" stroke="#0156F7"');
    const shares = palette(master, WHOLE);
    expect(shares.white).toBeGreaterThan(0.5);
    expect(shares.blue).toBeGreaterThan(0.05);
    expect(shares.blend).toBeGreaterThan(0.98);
    expect(hashHex(averageHash(master, WHOLE, 16)), "app-icon.svg is not the artwork approved in #1030").toBe(APPROVED_MASTER_HASH);
  });

  // The macOS body is 100..924 of 1024. The palette is read a little inside it, clear of the
  // squircle's anti-aliased edge and the shadow; the hash covers the whole body, which is where
  // the full-bleed master was drawn.
  const macBody: Region = { from: 100 / 1024, to: 924 / 1024 };
  const macInner: Region = { from: 140 / 1024, to: 884 / 1024 };
  const ico = readFileSync(join(TAURI, "icons", "icon.ico"));
  // Every frame of every icon that ships: the `.icns` PNG entries and its two packed-ARGB ones.
  const icns = readFileSync(ICNS);
  const argb = icnsEntries(icns);
  const assets: { name: string; image: Rgba; palette: Region; hash: Region }[] = [
    ...[...icnsPngs(icns)].map(([type, png]) => ({
      name: `icon.icns ${type}`,
      image: pngRgba(png),
      palette: macInner,
      hash: macBody,
    })),
    ...([["ic04", 16], ["ic05", 32]] as const).map(([type, width]) => {
      const data = argb.get(type);
      if (data === undefined) throw new Error(`${type} missing from icon.icns`);
      return { name: `icon.icns ${type}`, image: icnsArgb(data, width), palette: macInner, hash: macBody };
    }),
    ...icoPngs(ico).map((png) => {
      const image = pngRgba(png);
      return { name: `icon.ico ${image.width}px`, image, palette: WHOLE, hash: WHOLE };
    }),
    ...["32x32.png", "64x64.png", "128x128.png", "128x128@2x.png", "icon.png", "Square310x310Logo.png", "Square44x44Logo.png", "StoreLogo.png"].map(
      (name) => ({ name, image: read("icons", name), palette: WHOLE, hash: WHOLE }),
    ),
    { name: "favicon.png", image: pngRgba(readFileSync(join(TAURI, "..", "public", "favicon.png"))), palette: WHOLE, hash: WHOLE },
  ];
  // The palette needs enough pixels to be a palette; below 32 px the blue is all edge.
  const paletteSized = assets.filter((a) => a.image.width >= 32);

  it("covers every .icns PNG entry and every .ico frame", () => {
    expect(assets.filter((a) => a.name.startsWith("icon.icns")).length).toBe(10);
    expect(assets.filter((a) => a.name.startsWith("icon.ico")).length).toBeGreaterThanOrEqual(6);
  });

  it.each(paletteSized.map((a) => [a.name, a] as const))("%s is white and brand blue, nothing else", (_, asset) => {
    const shares = palette(asset.image, asset.palette);
    // Mostly white background, a real amount of blue, and no third colour: the deprecated tile
    // was near-black with green and grey, which fails all three.
    expect(shares.white).toBeGreaterThan(0.5);
    expect(shares.blue).toBeGreaterThan(0.03);
    expect(shares.blend).toBeGreaterThan(0.98);
  });

  it.each(assets.map((a) => [a.name, a] as const))("%s shows the master's artwork", (_, asset) => {
    expect(differing(averageHash(asset.image, asset.hash), masterHash)).toBeLessThanOrEqual(asset.image.width >= 32 ? 6 : 12);
  });
});
