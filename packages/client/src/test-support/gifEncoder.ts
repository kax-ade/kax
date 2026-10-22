/**
 * A small GIF encoder for tests. By default it never lets the LZW table grow, so every code is a
 * literal, which keeps it short enough to trust; `compress: true` runs a real LZW encoder instead -
 * dictionary growth, code widths up to 12 bits, a clear when the table is full - so a decoder is
 * checked on the paths a real file takes. Four colours by default: 0 black, 1 red, 2 green, 3 blue.
 */

export interface FrameSpec {
  left?: number;
  top?: number;
  width: number;
  height: number;
  /** Palette indices, row by row. */
  pixels: number[];
  delayCs?: number;
  disposal?: number;
  transparent?: number;
  interlaced?: boolean;
  /** A local colour table: RGB triples, a power of two of them (2..256). */
  palette?: number[];
  /** Use real LZW compression rather than literals. */
  compress?: boolean;
}

const PALETTE = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];

/** Codes of varying width, packed least-significant bit first. */
function pack(codes: [code: number, width: number][]): number[] {
  const out: number[] = [];
  let acc = 0;
  let n = 0;
  for (const [code, width] of codes) {
    acc |= code << n;
    n += width;
    while (n >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      n -= 8;
    }
  }
  if (n > 0) out.push(acc & 0xff);
  return out;
}

/** Textbook GIF LZW: the table grows, widths step up to 12 bits, and a full table is cleared. */
export function lzwCompress(
  pixels: number[],
  minCodeSize: number,
): { data: number[]; maxWidth: number; fullClears: number } {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let size = minCodeSize + 1;
  let next = eoi + 1;
  let dict = new Map<number, number>();
  const codes: [number, number][] = [[clear, size]];
  let maxWidth = size;
  let fullClears = 0;
  let prefix = pixels[0]!;
  for (let i = 1; i < pixels.length; i += 1) {
    const k = pixels[i]!;
    const key = prefix * 256 + k;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    codes.push([prefix, size]);
    maxWidth = Math.max(maxWidth, size);
    if (next === 4096) {
      codes.push([clear, size]);
      fullClears += 1;
      dict = new Map();
      size = minCodeSize + 1;
      next = eoi + 1;
    } else {
      dict.set(key, next);
      if (next === 1 << size && size < 12) size += 1;
      next += 1;
    }
    prefix = k;
  }
  codes.push([prefix, size]);
  codes.push([eoi, size]);
  return { data: pack(codes), maxWidth, fullClears };
}

function lzwLiterals(pixels: number[], minCodeSize: number): number[] {
  const clear = 1 << minCodeSize;
  const width = minCodeSize + 1;
  const codes: number[] = [];
  // A clear before the table would grow past `width` bits keeps every code a literal.
  const run = clear - 2;
  for (let i = 0; i < pixels.length; i += 1) {
    if (i % run === 0) codes.push(clear);
    codes.push(pixels[i]!);
  }
  codes.push(clear + 1);
  return pack(codes.map((code): [number, number] => [code, width]));
}

export function encodeGif(width: number, height: number, frames: FrameSpec[], { loop = true } = {}): Uint8Array {
  const b: number[] = [];
  const u16 = (v: number) => b.push(v & 0xff, v >> 8);
  b.push(..."GIF89a".split("").map((c) => c.charCodeAt(0)));
  u16(width);
  u16(height);
  b.push(0x80 | 0x01, 0, 0); // global table of 4 entries
  b.push(...PALETTE);
  if (loop) b.push(0x21, 0xff, 11, ..."NETSCAPE2.0".split("").map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0);
  for (const f of frames) {
    const flags = ((f.disposal ?? 0) << 2) | (f.transparent === undefined ? 0 : 1);
    b.push(0x21, 0xf9, 4, flags);
    u16(f.delayCs ?? 10);
    b.push(f.transparent ?? 0, 0);
    b.push(0x2c);
    u16(f.left ?? 0);
    u16(f.top ?? 0);
    u16(f.width);
    u16(f.height);
    const local = f.palette;
    const localBits = local === undefined ? 0 : Math.log2(local.length / 3);
    b.push((f.interlaced ? 0x40 : 0) | (local === undefined ? 0 : 0x80 | (localBits - 1)));
    if (local !== undefined) b.push(...local);
    const minCodeSize = Math.max(2, localBits);
    b.push(minCodeSize);
    const data = f.compress ? lzwCompress(f.pixels, minCodeSize).data : lzwLiterals(f.pixels, minCodeSize);
    for (let i = 0; i < data.length; i += 255) {
      const chunk = data.slice(i, i + 255);
      b.push(chunk.length, ...chunk);
    }
    b.push(0);
  }
  b.push(0x3b);
  return new Uint8Array(b);
}
