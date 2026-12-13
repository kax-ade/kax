// @vitest-environment node
/**
 * The macOS app icon (`src-tauri/icons/icon.icns`) must follow Apple's icon grid (#974): an
 * 824/1024 rounded body centred on a transparent margin, which is what every other app in the
 * Dock draws. A full-bleed icon, which is what `tauri icon` writes, sits visibly larger and
 * square-cornered beside them.
 *
 * Every platform should show the same split K as src-tauri/app-icon.svg (#1030).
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

const INK = [19, 29, 32];
const TEAL = [0, 141, 168];

/** Check the two inks and their antialiased edges on the white tile. */
function palette(image: Rgba, region: Region) {
  let [opaque, white, ink, teal, blend] = [0, 0, 0, 0, 0];
  const lo = Math.floor(region.from * image.width);
  const hi = Math.ceil(region.to * image.width);
  for (let y = lo; y < hi; y++) {
    for (let x = lo; x < hi; x++) {
      const i = (y * image.width + x) * 4;
      if (image.rgba[i + 3] < 250) continue;
      const [r, g, b] = [image.rgba[i], image.rgba[i + 1], image.rgba[i + 2]];
      opaque++;
      if (Math.min(r, g, b) >= 240) white++;
      if (Math.abs(r - INK[0]) + Math.abs(g - INK[1]) + Math.abs(b - INK[2]) <= 60) ink++;
      if (Math.abs(r - TEAL[0]) + Math.abs(g - TEAL[1]) + Math.abs(b - TEAL[2]) <= 60) teal++;
      const onEdge = (color: number[]) => {
        const t = (255 - r) / (255 - color[0]);
        return Math.abs(g - 255 + t * (255 - color[1])) <= 24 && Math.abs(b - 255 + t * (255 - color[2])) <= 24;
      };
      // At the crossing the two inks also blend directly into each other.
      const t = (g - INK[1]) / (TEAL[1] - INK[1]);
      if (onEdge(INK) || onEdge(TEAL) || (r < 40 && t >= 0 && t <= 1 && Math.abs(b - INK[2] - t * (TEAL[2] - INK[2])) <= 24)) blend++;
    }
  }
  return { white: white / opaque, ink: ink / opaque, teal: teal / opaque, blend: blend / opaque };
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
 * The average hash of the Kax split K master. A different master, however it got
 * there, changes it; if the artwork is being changed on purpose, update this with the new value
 * that the failing test prints.
 */
const APPROVED_MASTER_HASH = "000000003c3c3c783cf83df03be033c027e00fe01ff03ef83c7c383e00000000";

describe("native mobile app icons", () => {
  const client = join(TAURI, "..");
  const pairs = [
    ["ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png", "ios/AppIcon-512@2x.png"],
    ...["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"].flatMap((density) =>
      ["ic_launcher.png", "ic_launcher_round.png", "ic_launcher_foreground.png"].map((name) =>
        [`android/app/src/main/res/mipmap-${density}/${name}`, `android/mipmap-${density}/${name}`],
      ),
    ),
  ];
  it.each(pairs)("%s uses the current Kax icon", (native, generated) => {
    expect(readFileSync(join(client, native)).equals(readFileSync(join(TAURI, "icons", generated)))).toBe(true);
  });
});

describe("app icon artwork (#1030)", () => {
  const read = (...path: string[]) => pngRgba(readFileSync(join(TAURI, ...path)));

  // The master rasterised the way the scripts rasterise it, so the checks below compare what is
  // committed with what `pnpm icons` would write now.
  const work = mkdtempSync(join(tmpdir(), "kax-icon-test-"));
  let master: Rgba;
  try {
    tauriIcon(["--png", "256", "-o", work]);
    master = pngRgba(readFileSync(join(work, "256x256.png")));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const masterHash = averageHash(master, WHOLE);

  it("the master shows the split K with an unbroken rising teal stroke", () => {
    const at = (x: number, y: number) => {
      const i = (Math.floor(y * master.height) * master.width + Math.floor(x * master.width)) * 4;
      return [...master.rgba.slice(i, i + 3)];
    };
    expect(at(0.25, 0.3)).toEqual(INK);
    expect(at(0.25, 0.53)).toEqual([255, 255, 255]);
    expect(at(0.74, 0.8)).toEqual(INK);
    for (const x of [0.23, 0.5, 0.77]) expect(at(x, 1 - x)).toEqual(TEAL);
    expect(hashHex(averageHash(master, WHOLE, 16))).toBe(APPROVED_MASTER_HASH);
  });

  it("fills the icon canvas so the mark stays legible at taskbar size", () => {
    let left = master.width, top = master.height, right = 0, bottom = 0;
    for (let y = 0; y < master.height; y++) {
      for (let x = 0; x < master.width; x++) {
        const i = (y * master.width + x) * 4;
        if (master.rgba[i] < 128 && master.rgba[i + 3] > 250) {
          left = Math.min(left, x); top = Math.min(top, y);
          right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
        }
      }
    }
    expect((right - left) / master.width).toBeGreaterThan(0.78);
    expect((bottom - top) / master.height).toBeGreaterThan(0.75);
    // The stem carries more weight, so the mark sits slightly right of geometric center.
    expect(Math.abs(left - (master.width - right))).toBeLessThanOrEqual(22);
    expect(Math.abs(top - (master.height - bottom))).toBeLessThanOrEqual(2);
  });

  it("keeps maskable icon artwork inside the circular safe zone", () => {
    const manifest = JSON.parse(readFileSync(join(TAURI, "..", "public", "manifest.webmanifest"), "utf8")) as {
      icons: { src: string; purpose: string }[];
    };
    const icon = manifest.icons.find((entry) => entry.purpose === "maskable");
    expect(icon).toBeDefined();
    const image = read("..", "public", icon!.src);
    let ink = 0;
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const i = (y * image.width + x) * 4;
        if (image.rgba[i] < 128 && image.rgba[i + 3] > 250) {
          ink++;
          expect(Math.hypot(x + 0.5 - image.width / 2, y + 0.5 - image.height / 2)).toBeLessThan(image.width * 0.4);
        }
      }
    }
    expect(ink / (image.width * image.height)).toBeGreaterThan(0.05);
  });

  // The macOS body is 100..924 of 1024, with the master inset another 9% on each side.
  // Compare the artwork region to the master and keep palette samples clear of the shadow.
  const macBody: Region = { from: (100 + 824 * 0.09) / 1024, to: (924 - 824 * 0.09) / 1024 };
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
      return { name: `icon.ico ${image.width}px`, image, palette: { from: 40 / 1024, to: 984 / 1024 }, hash: { from: 68.32 / 1024, to: 955.68 / 1024 } };
    }),
    ...["32x32.png", "64x64.png", "128x128.png", "128x128@2x.png", "icon.png", "Square310x310Logo.png", "Square44x44Logo.png", "StoreLogo.png"].map(
      (name) => ({ name, image: read("icons", name), palette: WHOLE, hash: WHOLE }),
    ),
    ...["apple-touch-icon.png", "icon-192.png", "icon-512.png"].map(
      (name) => ({ name: `public/icons/${name}`, image: read("..", "public", "icons", name), palette: WHOLE, hash: WHOLE }),
    ),
    { name: "favicon.png", image: pngRgba(readFileSync(join(TAURI, "..", "public", "favicon.png"))), palette: WHOLE, hash: WHOLE },
  ];
  // The palette needs enough pixels to be a palette; below 32 px the ink is all edge.
  const paletteSized = assets.filter((a) => a.image.width >= 32);

  it("keeps a compact white Windows tile behind the light-theme logo with transparent margins", () => {
    for (const png of icoPngs(ico)) {
      const image = pngRgba(png);
      const at = (x: number, y: number) => (Math.floor(y * image.height) * image.width + Math.floor(x * image.width)) * 4;
      expect(image.rgba[at(0, 0) + 3], `corner at ${image.width}px`).toBe(0);
      // At 16px the subpixel margin picks up a faint antialiased tile edge.
      expect(image.rgba[at(0.5, 0) + 3], `top margin at ${image.width}px`).toBeLessThanOrEqual(image.width === 16 ? 20 : 0);
      expect(image.rgba[at(0.5, 0.07) + 3], `tile fills the taskbar slot at ${image.width}px`).toBe(255);
    }
  });

  it("covers every .icns PNG entry and every .ico frame", () => {
    expect(assets.filter((a) => a.name.startsWith("icon.icns")).length).toBe(10);
    expect(assets.filter((a) => a.name.startsWith("icon.ico")).length).toBeGreaterThanOrEqual(6);
  });

  it.each(paletteSized.map((a) => [a.name, a] as const))("%s is white and brand ink, nothing else", (_, asset) => {
    const shares = palette(asset.image, asset.palette);
    expect(shares.white).toBeGreaterThan(0.2);
    expect(shares.ink).toBeGreaterThan(0.05);
    expect(shares.teal).toBeGreaterThan(0.05);
    expect(shares.blend).toBeGreaterThan(0.98);
  });

  it.each(assets.map((a) => [a.name, a] as const))("%s shows the master's artwork", (_, asset) => {
    // Small Dock frames have only 10-43 artwork pixels; pin their raster silhouettes directly.
    if (asset.name.startsWith("icon.icns") && asset.image.width <= 64) {
      const approved: Record<number, string> = { 16: "aee0", 32: "8e60", 64: "0e62" };
      expect(hashHex(averageHash(asset.image, asset.hash, 4))).toBe(approved[asset.image.width]);
      return;
    }
    // Small Windows frames are sensitive to subpixel placement; pin the inspected silhouettes.
    if (asset.name.startsWith("icon.ico") && asset.image.width <= 64) {
      const approved: Record<number, string> = { 16: "ae60", 24: "0e60", 32: "8e62", 48: "0e62", 64: "0e62" };
      expect(hashHex(averageHash(asset.image, asset.hash, 4))).toBe(approved[asset.image.width]);
      return;
    }
    // Small Dock bodies have too few pixels for an 8x8 comparison; compare their broad silhouette.
    const cells = asset.image.width > 64 ? 8 : 4;
    const reference = cells === 8 ? masterHash : averageHash(master, WHOLE, cells);
    expect(differing(averageHash(asset.image, asset.hash, cells), reference)).toBeLessThanOrEqual(cells === 8 ? 6 : 3);
  });
});
