import { open } from "node:fs/promises";
import { AsyncEventQueue } from "../internal/queue.js";

export interface FileTailerOptions {
  /** Interval for the background poll loop in start(). Default 250ms. */
  pollMs?: number;
}

/** Tails a growing newline-delimited file. poll() reads any bytes appended
 * since the last call and pushes each complete line; partial trailing text is
 * buffered until its newline arrives. start()/stop() drive poll() on a timer.
 * Uses native fs (no chokidar) because it watches one known file. */
export class FileTailer {
  readonly lines = new AsyncEventQueue<string>();
  private offset = 0;
  private partial = "";
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly path: string, private readonly opts: FileTailerOptions = {}) {}

  async poll(): Promise<void> {
    if (this.stopped) return;
    let handle;
    try {
      handle = await open(this.path, "r");
    } catch {
      return; // file may not exist yet; try again next poll
    }
    try {
      const { size } = await handle.stat();
      if (size < this.offset) { this.offset = 0; this.partial = ""; } // truncation / rotation
      if (size > this.offset) {
        const buf = Buffer.alloc(size - this.offset);
        await handle.read(buf, 0, buf.length, this.offset);
        this.offset = size;
        this.partial += buf.toString("utf8");
        const parts = this.partial.split("\n");
        this.partial = parts.pop() ?? "";
        for (const line of parts) {
          const trimmed = line.replace(/\r$/, "");
          if (trimmed.length > 0) this.lines.push(trimmed);
        }
      }
    } finally {
      await handle.close();
    }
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
