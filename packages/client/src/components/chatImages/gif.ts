/**
 * An animated GIF, decoded here so the chat can pause, seek and loop it (follow-up to #1377).
 *
 * # Why not `ImageDecoder`
 *
 * WebCodecs' `ImageDecoder` would do this in a few lines, but only in one of the three webviews the
 * app ships in: WebView2 has it, while WKWebView (macOS) and WebKitGTK (Linux) do not in any stable
 * release (WebKit has it behind Safari Technology Preview only). Built on it, the controls would
 * exist on Windows and silently not on a Mac. A GIF is a small, frozen format - a header, palettes,
 * LZW-packed indices and a disposal rule per frame - so decoding it here costs one file and behaves
 * the same everywhere, in plain-browser mode too, and in jsdom, where the tests can check it.
 *
 * # Memory stays bounded
 *
 * {@link parseGif} only **indexes** the file: one pass that records where each frame's data starts,
 * skipping the data itself. Nothing is decoded until it is drawn. {@link GifCompositor} then keeps a
 * single RGBA canvas-sized buffer and steps it forward a frame at a time, exactly as a browser does;
 * seeking backwards restarts from the nearest **checkpoint**, a full copy kept every N frames, with
 * N chosen so all the checkpoints together stay under a fixed budget. A 64 MiB GIF therefore costs
 * the bytes (which the image cache already holds), one frame buffer and at most the budget - never a
 * decoded copy of every frame.
 */

/** Thrown for bytes that are not a GIF this decoder can index. */
export class GifFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GifFormatError";
  }
}

export interface GifFrame {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** How long the frame stays up, in ms, after the clamp browsers apply (see {@link frameDelayMs}). */
  readonly delayMs: number;
  /** 0-1: leave it; 2: clear its rectangle; 3: put back what was under it. */
  readonly disposal: number;
  readonly transparentIndex: number | undefined;
  readonly interlaced: boolean;
  /** RGB triples: the frame's own table, else the file's global one. */
  readonly palette: Uint8Array | undefined;
  /** Offset of the LZW minimum-code-size byte that starts the frame's data. */
  readonly dataStart: number;
}

export interface GifIndex {
  readonly width: number;
  readonly height: number;
  readonly frames: readonly GifFrame[];
  /** The file asks to loop (a NETSCAPE2.0 / ANIMEXTS1.0 application extension). */
  readonly loops: boolean;
}

/** Whether these bytes start like a GIF, without indexing them. */
export function isGif(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  );
}

/**
 * A frame's delay as browsers show it. The field is in hundredths of a second, and 0 or 1 - "as
 * fast as you can" - is drawn at 100 ms by Chromium, WebKit and Firefox alike, because files that
 * say 0 were written for the 1990s' slow decoders. The `<img>` this replaces did the same.
 */
export function frameDelayMs(centiseconds: number): number {
  return centiseconds <= 1 ? 100 : centiseconds * 10;
}

/**
 * Index a GIF: its size, and each frame's place, timing and disposal - but no pixels.
 *
 * Tolerant the way browsers are: a file cut short keeps the frames before the cut (a truncated
 * last frame decodes as far as its data goes). Throws {@link GifFormatError} for anything that is
 * not a GIF or holds no frame at all.
 */
export function parseGif(bytes: Uint8Array): GifIndex {
  if (!isGif(bytes) || bytes.length < 13) throw new GifFormatError("not a GIF");
  let width = u16(bytes, 6);
  let height = u16(bytes, 8);
  const packed = bytes[10]!;
  let p = 13;
  let global: Uint8Array | undefined;
  if (packed & 0x80) {
    const size = 3 * (1 << ((packed & 7) + 1));
    global = bytes.subarray(p, Math.min(p + size, bytes.length));
    p += size;
  }
  const frames: GifFrame[] = [];
  let loops = false;
  let gce: { delayMs: number; disposal: number; transparentIndex: number | undefined } | undefined;

  while (p < bytes.length) {
    const block = bytes[p++]!;
    if (block === 0x3b) break; // trailer
    if (block === 0x21) {
      const label = bytes[p++];
      if (label === undefined) break;
      if (label === 0xf9 && bytes[p] === 4 && p + 4 < bytes.length) {
        const flags = bytes[p + 1]!;
        gce = {
          delayMs: frameDelayMs(u16(bytes, p + 2)),
          disposal: (flags >> 2) & 7,
          transparentIndex: flags & 1 ? bytes[p + 4]! : undefined,
        };
      } else if (label === 0xff && bytes[p] === 11 && p + 12 <= bytes.length) {
        const id = String.fromCharCode(...bytes.subarray(p + 1, p + 12));
        if (id === "NETSCAPE2.0" || id === "ANIMEXTS1.0") loops = true;
      }
      p = skipSubBlocks(bytes, p);
      continue;
    }
    if (block === 0x2c) {
      if (p + 9 > bytes.length) break;
      const left = u16(bytes, p);
      const top = u16(bytes, p + 2);
      const w = u16(bytes, p + 4);
      const h = u16(bytes, p + 6);
      const flags = bytes[p + 8]!;
      p += 9;
      let palette = global;
      if (flags & 0x80) {
        const size = 3 * (1 << ((flags & 7) + 1));
        palette = bytes.subarray(p, Math.min(p + size, bytes.length));
        p += size;
      }
      if (p >= bytes.length) break;
      frames.push({
        left,
        top,
        width: w,
        height: h,
        delayMs: gce?.delayMs ?? frameDelayMs(0),
        disposal: gce?.disposal ?? 0,
        transparentIndex: gce?.transparentIndex,
        interlaced: (flags & 0x40) !== 0,
        palette,
        dataStart: p,
      });
      gce = undefined;
      p = skipSubBlocks(bytes, p + 1);
      // Enough to know the player will not take it: indexing millions of tiny frames is the cost.
      if (frames.length > MAX_PLAYER_FRAMES) break;
      continue;
    }
    // Anything else is garbage after the last good block: stop where a browser would.
    break;
  }
  if (frames.length === 0) throw new GifFormatError("no frames");
  // A zero logical screen (seen in the wild) means "as big as the frames".
  if (width === 0 || height === 0) {
    for (const f of frames) {
      width = Math.max(width, f.left + f.width);
      height = Math.max(height, f.top + f.height);
    }
  }
  if (width === 0 || height === 0) throw new GifFormatError("empty canvas");
  return { width, height, frames, loops };
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

/** The offset after a run of data sub-blocks and its zero terminator (or the end of the bytes). */
function skipSubBlocks(bytes: Uint8Array, p: number): number {
  while (p < bytes.length) {
    const size = bytes[p]!;
    p += 1 + size;
    if (size === 0) break;
  }
  return Math.min(p, bytes.length);
}

/**
 * One frame's palette indices, in **decode order** (row by row, or in the four interlace passes).
 * `count` is how many were decoded: fewer than `width * height` for data cut short or corrupt.
 */
export function decodeFrameIndices(
  bytes: Uint8Array,
  frame: GifFrame,
): { indices: Uint8Array; count: number; corrupt: boolean } {
  const total = frame.width * frame.height;
  const indices = new Uint8Array(total);
  let p = frame.dataStart;
  const minCodeSize = bytes[p++] ?? 0;
  if (minCodeSize < 1 || minCodeSize > 11) return { indices, count: 0, corrupt: true };

  // A bit reader across the sub-blocks.
  let blockEnd = p;
  let bits = 0;
  let nbits = 0;
  let ended = false;
  const readByte = (): number => {
    if (p >= blockEnd) {
      const size = bytes[p];
      if (size === undefined || size === 0) {
        ended = true;
        return 0;
      }
      blockEnd = p + 1 + size;
      p += 1;
    }
    if (p >= bytes.length) {
      ended = true;
      return 0;
    }
    return bytes[p++]!;
  };

  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = eoi + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i += 1) suffix[i] = i;
  let prev = -1;
  let first = 0;
  let count = 0;
  let corrupt = false;

  while (count < total) {
    while (nbits < codeSize && !ended) {
      const byte = readByte();
      if (ended) break; // the data ran out: no bits were read, so none are added
      bits |= byte << nbits;
      nbits += 8;
    }
    if (nbits < codeSize) break;
    let code = bits & ((1 << codeSize) - 1);
    bits >>>= codeSize;
    nbits -= codeSize;

    if (code === clear) {
      codeSize = minCodeSize + 1;
      next = eoi + 1;
      prev = -1;
      continue;
    }
    if (code === eoi) break;
    if (prev === -1) {
      if (code >= clear) {
        corrupt = true; // a reference before anything was defined
        break;
      }
      indices[count++] = code;
      prev = code;
      first = code;
      continue;
    }
    const incoming = code;
    let sp = 0;
    if (code === next) {
      stack[sp++] = first;
      code = prev;
    } else if (code > next) {
      corrupt = true;
      break;
    }
    while (code >= clear) {
      stack[sp++] = suffix[code]!;
      code = prefix[code]!;
    }
    first = code;
    stack[sp++] = code;
    while (sp > 0 && count < total) indices[count++] = stack[--sp]!;
    if (next < 4096) {
      prefix[next] = prev;
      suffix[next] = first;
      next += 1;
      if (next === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    prev = incoming;
  }
  return { indices, count, corrupt };
}

/** The row each decoded row lands on: identity, or the four interlace passes (0, 4, 2, 1). */
function rowOrder(height: number, interlaced: boolean): Uint32Array {
  const rows = new Uint32Array(height);
  if (!interlaced) {
    for (let i = 0; i < height; i += 1) rows[i] = i;
    return rows;
  }
  let i = 0;
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]] as const) {
    for (let y = start; y < height; y += step) rows[i++] = y;
  }
  return rows;
}

/** What the checkpoints of one GIF may hold together, at most. */
export const CHECKPOINT_BUDGET_BYTES = 24 * 1024 * 1024;

/** And how many there may be, so a tiny canvas does not buy one per frame of a huge file. */
export const MAX_CHECKPOINTS = 256;

interface Checkpoint {
  readonly pixels: Uint8ClampedArray;
  /** For a frame whose disposal is 3, what lay under it before it was drawn. */
  readonly under: Uint8ClampedArray | undefined;
}

/**
 * The picture after any frame, built the way a browser builds it: each frame drawn over the last,
 * the previous one disposed of first.
 *
 * Holds one canvas-sized RGBA buffer, plus the checkpoints that make a backwards seek cost at most
 * `interval` frames of decoding rather than the whole file.
 */
export class GifCompositor {
  readonly width: number;
  readonly height: number;
  /** Frames between checkpoints: every frame when the budget allows, fewer when it does not. */
  readonly interval: number;
  private readonly pixels: Uint8ClampedArray;
  private under: Uint8ClampedArray | undefined;
  private current = -1;
  private readonly checkpoints = new Map<number, Checkpoint>();
  /** Frames decoded so far: for the tests, which pin how much a seek costs. */
  decoded = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly index: GifIndex,
    budget = CHECKPOINT_BUDGET_BYTES,
  ) {
    this.width = index.width;
    this.height = index.height;
    const frameBytes = index.width * index.height * 4;
    this.pixels = new Uint8ClampedArray(frameBytes);
    // A checkpoint on a disposal-3 frame also keeps what lay under it, up to another frame's worth.
    const perCheckpoint = index.frames.some((f) => f.disposal === 3) ? frameBytes * 2 : frameBytes;
    const affordable = Math.min(MAX_CHECKPOINTS, Math.floor(budget / perCheckpoint));
    this.interval = affordable < 1 ? Number.POSITIVE_INFINITY : Math.max(1, Math.ceil(index.frames.length / affordable));
  }

  /** How many checkpoints are held: bounded by the budget, never by the frame count. */
  get checkpointCount(): number {
    return this.checkpoints.size;
  }

  /**
   * Let go of every checkpoint: a player scrolled out of view keeps only its one frame buffer, so a
   * long chat full of GIFs holds the budget for the ones on screen, not for all of them.
   */
  trim(): void {
    this.checkpoints.clear();
  }

  /**
   * The canvas after frame `n` has been drawn. The returned buffer is the compositor's own and is
   * overwritten by the next call: copy it (or paint it) before asking for another frame.
   */
  frame(n: number): Uint8ClampedArray {
    this.seek(n);
    return this.pixels;
  }

  /** The canvas as it stands: the last frame reached, which mid-{@link seek} is not yet the target. */
  get picture(): Uint8ClampedArray {
    return this.pixels;
  }

  /**
   * Move toward frame `n`, stopping once `performance.now()` passes `deadline` - at least one frame
   * is always drawn, so repeated calls always arrive. True once the canvas shows frame `n`.
   *
   * This is what keeps a long first seek (to the end of a GIF nobody has played through yet, so
   * with no checkpoints to start from) from freezing the app: the player calls it in slices of a
   * few milliseconds and yields between them.
   */
  seek(n: number, deadline = Number.POSITIVE_INFINITY): boolean {
    const last = this.index.frames.length - 1;
    const target = Math.max(0, Math.min(last, Math.floor(n)));
    if (target === this.current) return true;
    // Forward from here when nothing closer is checkpointed; otherwise from the nearest checkpoint.
    const from = this.nearestCheckpoint(target);
    if (target < this.current || from > this.current) {
      if (from >= 0) this.restore(from);
      else this.reset();
    }
    while (this.current < target) {
      this.step();
      if (this.current < target && performance.now() > deadline) return false;
    }
    return true;
  }

  private nearestCheckpoint(target: number): number {
    if (!Number.isFinite(this.interval)) return -1;
    for (let k = target - (target % this.interval); k >= 0; k -= this.interval) {
      if (this.checkpoints.has(k)) return k;
    }
    return -1;
  }

  private reset(): void {
    this.pixels.fill(0);
    this.under = undefined;
    this.current = -1;
  }

  private restore(k: number): void {
    const checkpoint = this.checkpoints.get(k)!;
    this.pixels.set(checkpoint.pixels);
    this.under = checkpoint.under === undefined ? undefined : checkpoint.under.slice();
    this.current = k;
  }

  /** Dispose of the current frame, then draw the next one. */
  private step(): void {
    const frames = this.index.frames;
    if (this.current >= 0) this.dispose(frames[this.current]!);
    const n = this.current + 1;
    const frame = frames[n]!;
    this.under = frame.disposal === 3 ? this.copyRect(frame) : undefined;
    this.draw(frame);
    this.current = n;
    this.decoded += 1;
    if (Number.isFinite(this.interval) && n % this.interval === 0 && !this.checkpoints.has(n)) {
      this.checkpoints.set(n, { pixels: this.pixels.slice(), under: this.under?.slice() });
    }
  }

  private dispose(frame: GifFrame): void {
    if (frame.disposal === 2) this.fillRect(frame);
    else if (frame.disposal === 3 && this.under !== undefined) this.pasteRect(frame, this.under);
  }

  /** The frame's rectangle, clipped to the canvas. */
  private clip(frame: GifFrame): { x0: number; y0: number; x1: number; y1: number } {
    return {
      x0: Math.min(frame.left, this.width),
      y0: Math.min(frame.top, this.height),
      x1: Math.min(frame.left + frame.width, this.width),
      y1: Math.min(frame.top + frame.height, this.height),
    };
  }

  private fillRect(frame: GifFrame): void {
    const { x0, y0, x1, y1 } = this.clip(frame);
    for (let y = y0; y < y1; y += 1) this.pixels.fill(0, (y * this.width + x0) * 4, (y * this.width + x1) * 4);
  }

  private copyRect(frame: GifFrame): Uint8ClampedArray {
    const { x0, y0, x1, y1 } = this.clip(frame);
    const rowBytes = (x1 - x0) * 4;
    const out = new Uint8ClampedArray(Math.max(0, rowBytes * (y1 - y0)));
    for (let y = y0; y < y1; y += 1) {
      const at = (y * this.width + x0) * 4;
      out.set(this.pixels.subarray(at, at + rowBytes), (y - y0) * rowBytes);
    }
    return out;
  }

  private pasteRect(frame: GifFrame, from: Uint8ClampedArray): void {
    const { x0, y0, x1, y1 } = this.clip(frame);
    const rowBytes = (x1 - x0) * 4;
    for (let y = y0; y < y1; y += 1) {
      const at = (y - y0) * rowBytes;
      this.pixels.set(from.subarray(at, at + rowBytes), (y * this.width + x0) * 4);
    }
  }

  private draw(frame: GifFrame): void {
    const palette = frame.palette;
    if (palette === undefined || frame.width === 0 || frame.height === 0) return;
    const { indices, count, corrupt } = decodeFrameIndices(this.bytes, frame);
    // Data cut short draws what arrived, as a browser does; data that is wrong from its first code
    // is not an animation this player can show, and the caller falls back to the `<img>`.
    if (corrupt && count === 0) throw new GifFormatError("a frame's image data does not decode");
    const rows = rowOrder(frame.height, frame.interlaced);
    const transparent = frame.transparentIndex;
    for (let i = 0; i < count; i += 1) {
      const index = indices[i]!;
      if (index === transparent) continue;
      const x = frame.left + (i % frame.width);
      const y = frame.top + rows[Math.floor(i / frame.width)]!;
      if (x >= this.width || y >= this.height) continue;
      const c = index * 3;
      if (c + 2 >= palette.length) continue;
      const o = (y * this.width + x) * 4;
      this.pixels[o] = palette[c]!;
      this.pixels[o + 1] = palette[c + 1]!;
      this.pixels[o + 2] = palette[c + 2]!;
      this.pixels[o + 3] = 255;
    }
  }
}

/** When each frame starts, in ms from the first, and how long one pass takes. */
export function timeline(frames: readonly Pick<GifFrame, "delayMs">[]): { starts: number[]; duration: number } {
  const starts: number[] = [];
  let at = 0;
  for (const f of frames) {
    starts.push(at);
    at += f.delayMs;
  }
  return { starts, duration: at };
}

/**
 * The frame after `n` while playing: the next one, the first again when looping, or `undefined`
 * at the end of a pass that does not loop - where playback stops, on the last frame, like a video.
 */
export function nextFrame(n: number, count: number, loop: boolean): number | undefined {
  if (n + 1 < count) return n + 1;
  return loop ? 0 : undefined;
}

/**
 * The largest canvas, or single frame, the player will take; anything bigger stays a plain
 * `<img>`. 2560x1600 is 16 MiB per RGBA buffer, and the player holds two (the compositor's and the
 * canvas's ImageData) besides the canvas itself. A frame is checked too, since its indices are
 * decoded at its own size before they are clipped to the canvas.
 */
export const MAX_PLAYER_PIXELS = 2560 * 1600;

/** The most frames the player indexes. Past it, the file is the `<img>`'s. */
export const MAX_PLAYER_FRAMES = 20_000;

/**
 * The most pixels, summed over every frame, the player will decode for one pass. Decoding runs on
 * the UI thread, and the first seek to the end of a GIF decodes every frame before it, so this is
 * what bounds that pause (a few hundred milliseconds at worst). The reporter's 13.8 MB recording
 * sits well under it.
 */
export const MAX_PLAYER_WORK_PIXELS = 400_000_000;

/** Whether the player should take this GIF, or leave it to a plain `<img>`. */
export function playable(gif: GifIndex): boolean {
  if (gif.frames.length < 2 || gif.frames.length > MAX_PLAYER_FRAMES) return false;
  if (gif.width * gif.height > MAX_PLAYER_PIXELS) return false;
  let work = 0;
  for (const f of gif.frames) {
    const area = f.width * f.height;
    if (area > MAX_PLAYER_PIXELS) return false;
    work += area;
  }
  return work <= MAX_PLAYER_WORK_PIXELS;
}
