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
 * Regenerate everything with `node scripts/make-icons.mjs`.
 *
 * Tested from `src/` because the vitest include glob stops there. The `.icns` and PNG parsing is
 * done here with `node:zlib` alone so that the check needs no image dependency.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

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

/** The largest PNG frame of an `.ico`. */
function icoLargestPng(file: Buffer): Buffer {
  expect(file.readUInt16LE(2), "not an .ico").toBe(1);
  let best: { size: number; png: Buffer } | undefined;
  for (let i = 0; i < file.readUInt16LE(4); i++) {
    const entry = 6 + 16 * i;
    const size = file[entry] || 256;
    const png = file.subarray(file.readUInt32LE(entry + 12), file.readUInt32LE(entry + 12) + file.readUInt32LE(entry + 8));
    if (png.subarray(0, 8).equals(PNG_SIGNATURE) && (best === undefined || size > best.size)) best = { size, png };
  }
  if (best === undefined) throw new Error("no PNG frame in the .ico");
  return best.png;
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
 * A 16x16 average hash of `region`, composited on white: each cell is set when it is darker than
 * the mean. Two renders of the same artwork at any size agree on nearly every bit.
 */
function averageHash(image: Rgba, region: Region): boolean[] {
  const cells = 16;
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

describe("app icon artwork (#1030)", () => {
  const read = (...path: string[]) => pngRgba(readFileSync(join(TAURI, ...path)));
  // The macOS body: 100..924 of 1024. The palette is read a little inside it, clear of the
  // squircle's anti-aliased edge and the shadow; the hash covers the whole body, which is where
  // the full-bleed master was drawn.
  const macBody: Region = { from: 100 / 1024, to: 924 / 1024 };
  const macInner: Region = { from: 140 / 1024, to: 884 / 1024 };
  const assets: { name: string; image: Rgba; palette: Region; hash: Region }[] = [
    { name: "icon.icns (1024)", image: pngRgba(icnsPngs(readFileSync(ICNS)).get("ic10")!), palette: macInner, hash: macBody },
    { name: "icon.ico (largest)", image: pngRgba(icoLargestPng(readFileSync(join(TAURI, "icons", "icon.ico")))), palette: WHOLE, hash: WHOLE },
    { name: "icon.png", image: read("icons", "icon.png"), palette: WHOLE, hash: WHOLE },
    { name: "128x128@2x.png", image: read("icons", "128x128@2x.png"), palette: WHOLE, hash: WHOLE },
    { name: "Square310x310Logo.png", image: read("icons", "Square310x310Logo.png"), palette: WHOLE, hash: WHOLE },
    { name: "favicon.png", image: pngRgba(readFileSync(join(TAURI, "..", "public", "favicon.png"))), palette: WHOLE, hash: WHOLE },
  ];

  it("the master is the Gear mark in brand blue on white", () => {
    const svg = readFileSync(join(TAURI, "app-icon.svg"), "utf8");
    expect(svg).toMatch(/<rect width="1024" height="1024" fill="#FFFFFF"\/>/);
    expect(svg).toContain('fill="#0156F7" stroke="#0156F7"');
  });

  it.each(assets.map((a) => [a.name, a] as const))("%s is white and brand blue, nothing else", (_, asset) => {
    const shares = palette(asset.image, asset.palette);
    // Mostly white background, a real amount of blue, and no third colour: the deprecated tile
    // was near-black with green and grey, which fails all three.
    expect(shares.white).toBeGreaterThan(0.5);
    expect(shares.blue).toBeGreaterThan(0.03);
    expect(shares.blend).toBeGreaterThan(0.98);
  });

  it.each(assets.map((a) => [a.name, a] as const))("%s shows the same artwork as icon.png", (_, asset) => {
    const reference = averageHash(read("icons", "icon.png"), WHOLE);
    const hash = averageHash(asset.image, asset.hash);
    const differing = hash.filter((bit, i) => bit !== reference[i]).length;
    expect(differing).toBeLessThanOrEqual(20);
  });
});
