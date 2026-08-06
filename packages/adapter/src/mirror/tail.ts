import { open } from "node:fs/promises";
import { AsyncEventQueue } from "../internal/queue.js";

export interface FileTailerOptions {
  /** Interval for the background poll loop in start(). Default 250ms. */
  pollMs?: number;
  /** Resume point in bytes (from a previous tailer's offset). Undefined derives
   * the start from backfillBytes on the first poll. */
  startOffset?: number;
  /** How far back from EOF the first poll starts when startOffset is absent.
   * Default 1MiB — roughly 200-1000 transcript lines of scrollback. */
  backfillBytes?: number;
  /** Ceiling on lines emitted from the backfill window; the most recent ones win.
   * A byte window alone gives unpredictable depth (lines reach 1.3MB). Default 500. */
  backfillLines?: number;
  /** Cap on any single read(), so a mirror that grew by hundreds of MB while
   * unwatched is still read incrementally. Default 1MiB. */
  maxChunkBytes?: number;
}

const DEFAULT_BACKFILL_BYTES = 1024 * 1024;
const DEFAULT_BACKFILL_LINES = 500;
const DEFAULT_MAX_CHUNK_BYTES = 1024 * 1024;
/** A single line this long is not a transcript record; drop it rather than let the
 * partial buffer grow (and be re-copied) without bound. Observed max line: 1.3MB. */
const MAX_PARTIAL_BYTES = 8 * 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;
const EMPTY = Buffer.alloc(0);

/** Tails a growing newline-delimited file. The first poll() starts backfillBytes
 * back from EOF (or at startOffset), not at byte 0; later polls read only what was
 * appended, in maxChunkBytes chunks. Splitting happens on the raw bytes and every
 * emitted line is decoded independently, so no line is a V8 sliced string pinning
 * the whole read window. Partial trailing bytes are buffered until their newline
 * arrives. start()/stop() drive poll() on a timer.
 * Uses native fs (no chokidar) because it watches one known file. */
export class FileTailer {
  readonly lines = new AsyncEventQueue<string>();
  private position: number;
  private primed: boolean;
  private partial: Buffer = EMPTY;
  /** Bytes before the first newline of the backfill window belong to a line whose
   * head we never saw; drop them rather than emit a truncated JSON fragment. */
  private dropFragment = false;
  /** Ring of the backfill window's lines while the first poll runs; the tail of a
   * window that exceeds backfillLines is what a reader wants, not its head. */
  private backfill: string[] | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private stopped = false;

  constructor(private readonly path: string, private readonly opts: FileTailerOptions = {}) {
    this.primed = opts.startOffset !== undefined;
    // Resuming: back up one byte and drop to the first newline, exactly as prime()
    // does. If startOffset is a line boundary only the preceding newline is dropped;
    // if it landed inside a line whose head the previous tailer discarded, the rest
    // of that line is discarded too instead of being emitted as a JSON fragment.
    this.position = Math.max(0, (opts.startOffset ?? 0) - 1);
    this.dropFragment = this.primed && this.position > 0;
  }

  /** Resumable byte position: consumed bytes only, so a tailer constructed with
   * this offset re-reads any buffered partial line rather than losing it. */
  get offset(): number {
    return this.position - this.partial.length;
  }

  async poll(): Promise<void> {
    // poll() is fired un-awaited from the interval, so a slow poll can overlap the
    // next tick. Position advances across awaits, so two runs would read the same
    // chunk twice and skip the one after it; skip instead and catch up next tick.
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      await this.readAppended();
    } finally {
      this.polling = false;
    }
    this.flushBackfill();
  }

  private async readAppended(): Promise<void> {
    let handle;
    try {
      handle = await open(this.path, "r");
    } catch {
      return; // file may not exist yet; try again next poll
    }
    try {
      const { size } = await handle.stat();
      if (!this.primed) this.prime(size);
      if (size < this.position) { this.position = 0; this.partial = EMPTY; this.dropFragment = false; } // truncation / rotation
      const chunkBytes = this.opts.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
      while (size > this.position) {
        const length = Math.min(size - this.position, chunkBytes);
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, this.position);
        if (bytesRead <= 0) break;
        this.position += bytesRead;
        this.consume(bytesRead === length ? buf : buf.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
  }

  /** Choose the first poll's starting byte. Backing up one extra byte lets the
   * dropFragment pass consume only the previous line's newline when the window
   * happens to open exactly on a line boundary. */
  private prime(size: number): void {
    this.primed = true;
    this.backfill = [];
    const from = Math.max(0, size - (this.opts.backfillBytes ?? DEFAULT_BACKFILL_BYTES));
    if (from > 0) {
      this.position = from - 1;
      this.dropFragment = true;
    }
  }

  private consume(chunk: Buffer): void {
    const buf = this.partial.length > 0 ? Buffer.concat([this.partial, chunk]) : chunk;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(LF, start);
      if (nl === -1) break;
      if (this.dropFragment) {
        this.dropFragment = false;
      } else {
        const end = nl > start && buf[nl - 1] === CR ? nl - 1 : nl;
        // toString(start, end) decodes into a fresh flat string: unlike split("\n")
        // on a whole-file string, an emitted line never references the read buffer.
        if (end > start) this.emit(buf.toString("utf8", start, end));
      }
      start = nl + 1;
    }
    if (this.dropFragment || start >= buf.length) { this.partial = EMPTY; return; }
    if (buf.length - start > MAX_PARTIAL_BYTES) {
      // Not a transcript record. Drop it (and the rest of its line) rather than
      // re-copy a growing buffer on every chunk.
      this.partial = EMPTY;
      this.dropFragment = true;
      return;
    }
    // Copy the tail so a retained partial does not pin the (up to maxChunkBytes) chunk.
    this.partial = Buffer.from(buf.subarray(start));
  }

  private emit(line: string): void {
    if (this.backfill === undefined) {
      this.lines.push(line);
      return;
    }
    this.backfill.push(line);
    if (this.backfill.length > (this.opts.backfillLines ?? DEFAULT_BACKFILL_LINES)) this.backfill.shift();
  }

  private flushBackfill(): void {
    const window = this.backfill;
    if (window === undefined) return;
    this.backfill = undefined;
    for (const line of window) this.lines.push(line);
  }

  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    const interval = this.opts.pollMs ?? 250;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), interval);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.lines.close();
  }
}

/** Build tailer options from an adapter's opts.args (the daemon hands mirror
 * tailers their poll interval, resume offset and backfill window this way). */
export function tailerOptionsFromArgs(args: Record<string, unknown> | undefined): FileTailerOptions {
  const options: FileTailerOptions = {};
  for (const key of ["pollMs", "startOffset", "backfillBytes", "backfillLines", "maxChunkBytes"] as const) {
    const value = args?.[key];
    if (typeof value === "number" && Number.isFinite(value)) options[key] = value;
  }
  return options;
}
