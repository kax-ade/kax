/**
 * A deliberately simple GIF encoder for tests: it never lets the LZW table grow, so every code is a
 * literal, which keeps it short enough to trust. Four colours: 0 black, 1 red, 2 green, 3 blue.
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
}

const PALETTE = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];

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
  const out: number[] = [];
  let acc = 0;
  let n = 0;
  for (const code of codes) {
    acc |= code << n;
    n += width;
    while (n >= 8) {
      out.push(acc & 0xff);
      acc >>= 8;
      n -= 8;
    }
  }
  if (n > 0) out.push(acc & 0xff);
  return out;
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
    b.push(f.interlaced ? 0x40 : 0);
    const minCodeSize = 2;
    b.push(minCodeSize);
    const data = lzwLiterals(f.pixels, minCodeSize);
    for (let i = 0; i < data.length; i += 255) {
      const chunk = data.slice(i, i + 255);
      b.push(chunk.length, ...chunk);
    }
    b.push(0);
  }
  b.push(0x3b);
  return new Uint8Array(b);
}
