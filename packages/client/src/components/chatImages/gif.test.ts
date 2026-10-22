/**
 * The GIF decoder behind the chat's GIF player: indexing, LZW, disposal, timing, and the memory
 * bound on seeking. The fixtures are built by a deliberately simple encoder
 * (`test-support/gifEncoder.ts`), plus the real `chat-media` GIF.
 */

import { describe, expect, it } from "vitest";

import { chatMediaFiles, CHAT_MEDIA_GIF_PATH } from "../../scenarios/chatMediaFixture.js";
import {
  GifCompositor,
  GifFormatError,
  decodeFrameIndices,
  frameDelayMs,
  MAX_PLAYER_FRAMES,
  isGif,
  nextFrame,
  parseGif,
  playable,
  timeline,
} from "./gif.js";
import { encodeGif, lzwCompress, type FrameSpec } from "../../test-support/gifEncoder.js";

/** The RGBA of one canvas pixel. */
function px(pixels: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const o = (y * width + x) * 4;
  return Array.from(pixels.subarray(o, o + 4));
}

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];

describe("parseGif", () => {
  it("indexes frames, delays, disposal and the loop flag without decoding pixels", () => {
    const bytes = encodeGif(2, 2, [
      { width: 2, height: 2, pixels: [1, 1, 1, 1], delayCs: 5, disposal: 2 },
      { width: 1, height: 1, left: 1, top: 1, pixels: [3], delayCs: 0, transparent: 0 },
    ]);
    const gif = parseGif(bytes);
    expect(gif.width).toBe(2);
    expect(gif.height).toBe(2);
    expect(gif.loops).toBe(true);
    expect(gif.frames.map((f) => [f.delayMs, f.disposal, f.transparentIndex, f.left, f.top])).toEqual([
      [50, 2, undefined, 0, 0],
      [100, 0, 0, 1, 1],
    ]);
  });

  it("says when a file does not ask to loop", () => {
    expect(parseGif(encodeGif(1, 1, [{ width: 1, height: 1, pixels: [1] }], { loop: false })).loops).toBe(false);
  });

  it("refuses what is not a GIF, and a GIF with no frame", () => {
    expect(() => parseGif(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]))).toThrow(GifFormatError);
    expect(isGif(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe(true);
    const header = encodeGif(1, 1, []);
    expect(() => parseGif(header)).toThrow(GifFormatError);
  });

  it("keeps the frames before a cut, as a browser does", () => {
    const whole = encodeGif(2, 1, [
      { width: 2, height: 1, pixels: [1, 1] },
      { width: 2, height: 1, pixels: [2, 2] },
    ]);
    const cut = whole.subarray(0, whole.length - 4);
    expect(parseGif(cut).frames).toHaveLength(2);
    // The second frame decodes only as far as its data goes, and nothing throws.
    const gif = parseGif(cut);
    expect(() => new GifCompositor(cut, gif).frame(1)).not.toThrow();
  });

  it("reads the real walk-cycle GIF from the chat-media scenario", () => {
    const bytes = chatMediaFiles()[CHAT_MEDIA_GIF_PATH]!;
    const gif = parseGif(bytes);
    expect([gif.width, gif.height, gif.frames.length, gif.loops]).toEqual([192, 108, 4, true]);
    expect(gif.frames.every((f) => f.delayMs === 250)).toBe(true);
    // Every frame decodes in full: the LZW path a real encoder takes, table growth and all.
    for (const frame of gif.frames) {
      expect(decodeFrameIndices(bytes, frame).count).toBe(frame.width * frame.height);
    }
  });
});

describe("decodeFrameIndices", () => {
  /** A deterministic pseudo-random stream of palette indices. */
  function noise(n: number, colours: number, seed = 7): number[] {
    let x = seed;
    return Array.from({ length: n }, () => {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      return (x >> 16) % colours;
    });
  }

  it("round-trips real LZW: table growth to 12 bits, a full-table clear, and the KwKwK case", () => {
    // 128x128 of 256-colour noise defines a new string almost every pixel, so the table reaches
    // 12-bit codes and fills (and is cleared) several times; a closing run of one colour makes the
    // encoder emit the code it is defining in the same step (code === next in the decoder).
    const pixels = [...noise(128 * 120, 256), ...Array(128 * 8).fill(2)];
    const palette = Array.from({ length: 256 }, (_, i) => [i, i, i]).flat();
    const stats = lzwCompress(pixels, 8);
    expect(stats.maxWidth).toBe(12);
    expect(stats.fullClears).toBeGreaterThanOrEqual(2);
    const bytes = encodeGif(128, 128, [{ width: 128, height: 128, pixels, palette, compress: true }]);
    const gif = parseGif(bytes);
    const { indices, count, corrupt } = decodeFrameIndices(bytes, gif.frames[0]!);
    expect([count, corrupt]).toEqual([128 * 128, false]);
    expect(Array.from(indices)).toEqual(pixels);
  });

  it("round-trips the KwKwK case on its own: one colour, run long", () => {
    const pixels = Array(500).fill(1);
    const bytes = encodeGif(25, 20, [{ width: 25, height: 20, pixels, compress: true }]);
    const gif = parseGif(bytes);
    expect(Array.from(decodeFrameIndices(bytes, gif.frames[0]!).indices)).toEqual(pixels);
  });

  it("round-trips a 256-colour frame with its own local palette", () => {
    const palette = Array.from({ length: 256 }, (_, i) => [i, 255 - i, (i * 7) & 0xff]).flat();
    const pixels = noise(40 * 30, 256, 3);
    const bytes = encodeGif(40, 30, [{ width: 40, height: 30, pixels, palette, compress: true }]);
    const gif = parseGif(bytes);
    expect(Array.from(decodeFrameIndices(bytes, gif.frames[0]!).indices)).toEqual(pixels);
    const out = new GifCompositor(bytes, gif).frame(0);
    const at = 5 * 40 + 9;
    const c = pixels[at]!;
    expect(px(out, 40, 9, 5)).toEqual([c, 255 - c, (c * 7) & 0xff, 255]);
  });

  it("invents no pixels when the data stops early", () => {
    const frame = { left: 0, top: 0, width: 2, height: 2, delayMs: 100, disposal: 0, transparentIndex: undefined, interlaced: false, palette: undefined, dataStart: 0 };
    // The minimum code size, then the terminator: nothing at all.
    expect(decodeFrameIndices(new Uint8Array([2, 0]), frame).count).toBe(0);
    // One byte holding a clear (4) and a literal 1 in 3-bit codes - and then the data ends.
    expect(decodeFrameIndices(new Uint8Array([2, 1, 0b00001100, 0]), frame).count).toBe(1);
  });

  it("calls data that is wrong from its first code corrupt, and the compositor refuses it", () => {
    const frame = { left: 0, top: 0, width: 2, height: 2, delayMs: 100, disposal: 0, transparentIndex: undefined, interlaced: false, palette: undefined, dataStart: 0 };
    expect(decodeFrameIndices(new Uint8Array([12, 1, 0, 0]), frame)).toMatchObject({ count: 0, corrupt: true });
    // A first code past the literals: 7 (3 bits) before anything was defined.
    expect(decodeFrameIndices(new Uint8Array([2, 1, 0b00000111, 0]), frame)).toMatchObject({ count: 0, corrupt: true });

    const good = encodeGif(2, 1, [
      { width: 2, height: 1, pixels: [1, 1] },
      { width: 2, height: 1, pixels: [2, 2] },
    ]);
    const gif = parseGif(good);
    const broken = good.slice();
    broken[gif.frames[1]!.dataStart] = 12; // an impossible minimum code size
    expect(() => new GifCompositor(broken, parseGif(broken)).frame(1)).toThrow(GifFormatError);
  });
});

describe("playable", () => {
  const two = (w: number, h: number) => [1, 2].map((c) => ({ width: w, height: h, pixels: Array(w * h).fill(c) }));

  it("takes an ordinary animation, and leaves a single frame to the <img>", () => {
    expect(playable(parseGif(encodeGif(4, 4, two(4, 4))))).toBe(true);
    expect(playable(parseGif(encodeGif(4, 4, two(4, 4).slice(0, 1))))).toBe(false);
  });

  it("refuses a frame far larger than its canvas, before a byte of it is decoded", () => {
    // 1x1 canvas, a 4000x4000 frame: the indices would be decoded at the frame's own size.
    const bytes = encodeGif(1, 1, [
      { width: 1, height: 1, pixels: [1] },
      { width: 4000, height: 4000, pixels: [1] },
    ]);
    expect(playable(parseGif(bytes))).toBe(false);
  });

  it("stops indexing past the frame cap, and leaves such a file to the <img>", () => {
    const frames = Array.from({ length: MAX_PLAYER_FRAMES + 5 }, () => ({ width: 1, height: 1, pixels: [1] }));
    const gif = parseGif(encodeGif(1, 1, frames));
    expect(gif.frames.length).toBe(MAX_PLAYER_FRAMES + 1);
    expect(playable(gif)).toBe(false);
  });
});

describe("GifCompositor", () => {
  const twoByTwo = () =>
    encodeGif(2, 2, [
      { width: 2, height: 2, pixels: [1, 1, 1, 1] },
      { width: 1, height: 1, left: 1, top: 1, pixels: [2] },
      { width: 1, height: 1, pixels: [3], disposal: 3 },
      { width: 1, height: 1, left: 1, pixels: [0] },
    ]);

  it("draws each frame over the last", () => {
    const bytes = twoByTwo();
    const c = new GifCompositor(bytes, parseGif(bytes));
    expect(px(c.frame(0), 2, 1, 1)).toEqual(RED);
    const after1 = c.frame(1);
    expect(px(after1, 2, 0, 0)).toEqual(RED);
    expect(px(after1, 2, 1, 1)).toEqual(GREEN);
  });

  it("puts back what a disposal-3 frame covered before drawing the next", () => {
    const bytes = twoByTwo();
    const c = new GifCompositor(bytes, parseGif(bytes));
    expect(px(c.frame(2), 2, 0, 0)).toEqual(BLUE);
    const after3 = c.frame(3);
    expect(px(after3, 2, 0, 0)).toEqual(RED);
    expect(px(after3, 2, 1, 0)).toEqual(BLACK);
  });

  it("clears a disposal-2 frame's rectangle to transparent", () => {
    const bytes = encodeGif(2, 1, [
      { width: 2, height: 1, pixels: [1, 1], disposal: 2 },
      { width: 1, height: 1, pixels: [2] },
    ]);
    const c = new GifCompositor(bytes, parseGif(bytes));
    const after1 = c.frame(1);
    expect(px(after1, 2, 0, 0)).toEqual(GREEN);
    expect(px(after1, 2, 1, 0)).toEqual(CLEAR);
  });

  it("leaves a transparent index showing what was under it", () => {
    const bytes = encodeGif(2, 1, [
      { width: 2, height: 1, pixels: [1, 1] },
      { width: 2, height: 1, pixels: [0, 3], transparent: 0 },
    ]);
    const c = new GifCompositor(bytes, parseGif(bytes));
    const after1 = c.frame(1);
    expect(px(after1, 2, 0, 0)).toEqual(RED);
    expect(px(after1, 2, 1, 0)).toEqual(BLUE);
  });

  it("places interlaced rows in pass order", () => {
    // Rows 0..4 coded in the order 0, 4, 2, 1, 3 - each row a different colour.
    const bytes = encodeGif(1, 5, [{ width: 1, height: 5, pixels: [1, 2, 3, 0, 1], interlaced: true }]);
    const c = new GifCompositor(bytes, parseGif(bytes));
    const out = c.frame(0);
    expect([0, 1, 2, 3, 4].map((y) => px(out, 1, 0, y))).toEqual([RED, BLACK, BLUE, RED, GREEN]);
  });

  it("seeks backwards to the same picture it drew going forwards", () => {
    const bytes = twoByTwo();
    const forward = new GifCompositor(bytes, parseGif(bytes));
    const want = [0, 1, 2, 3].map((n) => forward.frame(n).slice());
    const seeking = new GifCompositor(bytes, parseGif(bytes));
    for (const n of [3, 1, 2, 0, 3, 0]) expect(seeking.frame(n)).toEqual(want[n]);
  });

  it("keeps its checkpoints under the budget, however many frames there are", () => {
    const frames: FrameSpec[] = Array.from({ length: 100 }, (_, i) => ({ width: 4, height: 4, pixels: Array(16).fill(i % 4) }));
    const bytes = encodeGif(4, 4, frames);
    const frameBytes = 4 * 4 * 4;
    // Room for ten frames' copies: a checkpoint every ten frames, ten at most.
    const c = new GifCompositor(bytes, parseGif(bytes), frameBytes * 10);
    expect(c.interval).toBe(10);
    c.frame(99);
    expect(c.checkpointCount).toBe(10);
    // A seek back from the end decodes from the checkpoint at or before it, not from frame 0.
    const before = c.decoded;
    expect(px(c.frame(57), 4, 0, 0)).toEqual(px(new GifCompositor(bytes, parseGif(bytes)).frame(57), 4, 0, 0));
    expect(c.decoded - before).toBe(7);
  });

  it("counts a disposal-3 checkpoint's saved rectangle against the budget too", () => {
    const frames: FrameSpec[] = Array.from({ length: 20 }, (_, i) => ({ width: 4, height: 4, pixels: Array(16).fill(i % 4), disposal: 3 }));
    const bytes = encodeGif(4, 4, frames);
    const frameBytes = 4 * 4 * 4;
    const c = new GifCompositor(bytes, parseGif(bytes), frameBytes * 10);
    // Two buffers a checkpoint: five fit, so one every four frames.
    expect(c.interval).toBe(4);
    c.frame(19);
    expect(c.checkpointCount).toBe(5);
  });

  it("holds at most a fixed number of checkpoints, however small the canvas", () => {
    const frames: FrameSpec[] = Array.from({ length: 1000 }, (_, i) => ({ width: 1, height: 1, pixels: [i % 4] }));
    const bytes = encodeGif(1, 1, frames);
    const c = new GifCompositor(bytes, parseGif(bytes));
    c.frame(999);
    expect(c.checkpointCount).toBeLessThanOrEqual(256);
  });

  it("seeks in slices when given a deadline, arriving at the same picture", () => {
    const frames: FrameSpec[] = Array.from({ length: 12 }, (_, i) => ({ width: 2, height: 1, pixels: [i % 4, (i + 2) % 4] }));
    const bytes = encodeGif(2, 1, frames);
    const want = new GifCompositor(bytes, parseGif(bytes)).frame(11).slice();
    const c = new GifCompositor(bytes, parseGif(bytes));
    let calls = 0;
    // A deadline already past: one frame per call, never zero, so it always arrives.
    while (!c.seek(11, Number.NEGATIVE_INFINITY)) calls += 1;
    expect(calls).toBe(11);
    expect(c.picture).toEqual(want);
  });

  it("lets go of its checkpoints on trim, and still draws every frame right", () => {
    const frames: FrameSpec[] = Array.from({ length: 12 }, (_, i) => ({ width: 2, height: 1, pixels: [i % 4, (i + 1) % 4] }));
    const bytes = encodeGif(2, 1, frames);
    const c = new GifCompositor(bytes, parseGif(bytes));
    const want = frames.map((_, n) => c.frame(n).slice());
    expect(c.checkpointCount).toBeGreaterThan(0);
    c.trim();
    expect(c.checkpointCount).toBe(0);
    for (const n of [5, 0, 11, 3]) expect(c.frame(n)).toEqual(want[n]);
  });

  it("keeps no checkpoint at all when even one would bust the budget", () => {
    const bytes = encodeGif(2, 1, [
      { width: 2, height: 1, pixels: [1, 1] },
      { width: 2, height: 1, pixels: [2, 2] },
    ]);
    const c = new GifCompositor(bytes, parseGif(bytes), 1);
    c.frame(1);
    expect(c.checkpointCount).toBe(0);
    expect(px(c.frame(0), 2, 0, 0)).toEqual(RED);
  });
});

describe("frame timing", () => {
  it("draws a 0 or 1 hundredths delay at 100 ms, as browsers do", () => {
    expect([0, 1, 2, 10].map(frameDelayMs)).toEqual([100, 100, 20, 100]);
  });

  it("lays the frames out on a timeline", () => {
    expect(timeline([{ delayMs: 100 }, { delayMs: 50 }, { delayMs: 250 }])).toEqual({ starts: [0, 100, 150], duration: 400 });
  });

  it("steps to the next frame, wraps when looping, and stops at the end when not", () => {
    expect(nextFrame(0, 3, false)).toBe(1);
    expect(nextFrame(2, 3, true)).toBe(0);
    expect(nextFrame(2, 3, false)).toBeUndefined();
  });
});
