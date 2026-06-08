import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeTailAdapter, locateClaude } from "@cadre/adapter";
import type { SessionManager } from "./manager.js";

const DAY_MS = 1000 * 60 * 60 * 24;

export interface MirrorDiscoveryOptions {
  manager: SessionManager;
  /** Directories to scan recursively for *.jsonl transcripts. */
  roots: string[];
  machineId: string;
  /** Only adopt transcripts modified within this window. Default 24h. */
  freshnessMs?: number;
  /** Flip a mirror to ended after this much idle time. Default 5m. */
  idleMs?: number;
  /** Tail poll interval handed to the tail adapter. Default 250ms. */
  pollMs?: number;
  /** Injectable clock (ms). Default Date.now. */
  nowMs?: () => number;
}

interface Tracked {
  sessionId: string;
  path: string;
  lastSize: number;
  lastActivityMs: number;
  status: "running" | "ended";
}

/** Discovers human-started Claude transcripts under the configured roots and
 * adopts each into the SessionManager as a read-only mirror. scanOnce() and
 * checkIdle() are deterministic and unit-tested directly; start()/stop() drive
 * them on a chokidar watcher + interval. See Phase 2 spec §5. */
export class MirrorDiscovery {
  private readonly tracked = new Map<string, Tracked>(); // keyed by file path
  private readonly tailAdapter = new ClaudeTailAdapter();
  private readonly freshnessMs: number;
  private readonly idleMs: number;
  private readonly pollMs: number;
  private readonly nowMs: () => number;
  private interval: ReturnType<typeof setInterval> | undefined;
  private watcher: { close(): Promise<void> } | undefined;

  constructor(private readonly opts: MirrorDiscoveryOptions) {
    this.freshnessMs = opts.freshnessMs ?? DAY_MS;
    this.idleMs = opts.idleMs ?? 1000 * 60 * 5;
    this.pollMs = opts.pollMs ?? 250;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  /** One deterministic scan pass: adopt new fresh transcripts, refresh activity. */
  async scanOnce(): Promise<void> {
    const now = this.nowMs();
    for (const root of this.opts.roots) {
      for (const path of await this.findJsonl(root)) {
        const info = await safeStat(path);
        if (!info) continue;
        const existing = this.tracked.get(path);
        if (existing) {
          if (info.size > existing.lastSize) {
            existing.lastSize = info.size;
            existing.lastActivityMs = now;
            if (existing.status === "ended") {
              existing.status = "running";
              this.opts.manager.markStatus(existing.sessionId, "running");
            }
          }
          continue;
        }
        if (now - info.mtimeMs > this.freshnessMs) continue; // stale
        await this.adopt(path, info.size, now);
      }
    }
  }

  /** Flip mirrors with no growth within idleMs to ended. */
  checkIdle(): void {
    const now = this.nowMs();
    for (const t of this.tracked.values()) {
      if (t.status === "running" && now - t.lastActivityMs > this.idleMs) {
        t.status = "ended";
        this.opts.manager.markStatus(t.sessionId, "ended");
      }
    }
  }

  async start(): Promise<void> {
    await this.scanOnce();
    this.interval = setInterval(() => {
      void this.scanOnce();
      this.checkIdle();
    }, this.pollMs);
    const { watch } = await import("chokidar");
    this.watcher = watch(this.opts.roots, { ignoreInitial: true, depth: 4 })
      .on("add", () => void this.scanOnce())
      .on("change", () => void this.scanOnce());
  }

  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    await this.watcher?.close();
  }

  private async adopt(path: string, size: number, now: number): Promise<void> {
    const loc = await locateClaude(path);
    if (!loc) return;
    if (this.tracked.has(path)) return;
    this.tracked.set(path, { sessionId: loc.sessionId, path, lastSize: size, lastActivityMs: now, status: "running" });
    const agent = await this.tailAdapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs } });
    this.opts.manager.adopt({
      sessionId: loc.sessionId,
      machineId: this.opts.machineId,
      vendor: loc.vendor,
      cwd: loc.cwd,
      agent,
      sessionClass: "human-started",
    });
  }

  private async findJsonl(dir: string): Promise<string[]> {
    const out: string[] = [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await this.findJsonl(full)));
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
    return out;
  }
}

async function safeStat(path: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const s = await stat(path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}
