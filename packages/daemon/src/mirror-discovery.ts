import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentAdapter, MirrorLocation } from "@cadre/adapter";
import type { Vendor } from "@cadre/protocol";
import type { SessionManager } from "./manager.js";

const DAY_MS = 1000 * 60 * 60 * 24;

/** A per-vendor scan target: which roots to walk, how to locate a transcript's
 * session metadata, and which tail adapter mirrors it. */
export interface MirrorSource {
  vendor: Vendor;
  roots: string[];
  locate: (path: string) => Promise<MirrorLocation | null>;
  adapter: AgentAdapter;
}

export interface MirrorDiscoveryOptions {
  manager: SessionManager;
  /** Per-vendor scan sources (Claude, Codex, etc.).
   * Source roots must be DISJOINT: tracked/claimedPaths are keyed by file path,
   * so a path must belong to exactly one source. Overlapping roots would let the
   * first matching source claim a path under the wrong locate/adapter. */
  sources: MirrorSource[];
  machineId: string;
  /** Binding that owns discovered human-started mirrors. Undefined keeps mirrors local-only. */
  bindingId?: string;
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

/** Discovers human-started transcripts under each vendor source's roots and
 * adopts each into the SessionManager as a read-only mirror. scanOnce() and
 * checkIdle() are deterministic and unit-tested directly; start()/stop() drive
 * them on a chokidar watcher + interval. See Phase 2 spec section 5. */
export class MirrorDiscovery {
  private readonly tracked = new Map<string, Tracked>(); // keyed by file path
  // Paths whose stem is claimed (app-managed or taken-over). Never evicted:
  // a transcript path is stable for a session's lifetime and takeover claims persist.
  private readonly claimedPaths = new Set<string>();
  private readonly freshnessMs: number;
  private readonly idleMs: number;
  private readonly pollMs: number;
  private readonly nowMs: () => number;
  private interval: ReturnType<typeof setInterval> | undefined;
  private watcher: { close(): Promise<void> } | undefined;
  private scanning = false;

  constructor(private readonly opts: MirrorDiscoveryOptions) {
    this.freshnessMs = opts.freshnessMs ?? DAY_MS;
    this.idleMs = opts.idleMs ?? 1000 * 60 * 5;
    this.pollMs = opts.pollMs ?? 250;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  /** One deterministic scan pass: adopt new fresh transcripts, refresh activity. */
  async scanOnce(): Promise<void> {
    // Reentrancy guard: scanOnce() is invoked un-awaited from start()'s interval
    // and chokidar handlers. Without this, two overlapping runs could both adopt
    // the same new file and orphan a duplicate FileTailer poll timer.
    if (this.scanning) return;
    this.scanning = true;
    try {
      const now = this.nowMs();
      for (const source of this.opts.sources) {
        for (const root of source.roots) {
          for (const path of await this.findJsonl(root)) {
            if (this.claimedPaths.has(path)) continue;
            const info = await safeStat(path);
            if (!info) continue;
            const existing = this.tracked.get(path);
            if (existing) {
              if (this.opts.manager.isClaimed(existing.sessionId)) {
                this.claimedPaths.add(path);
                continue;
              }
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
            await this.adopt(source, path, info.size, now);
          }
        }
      }
    } finally {
      this.scanning = false;
    }
  }

  /** Flip mirrors with no growth within idleMs to ended. */
  // Phase-2 tradeoff: flipping a mirror to ended deliberately does NOT stop its
  // FileTailer, so if the file grows again scanOnce() flips it back to running
  // seamlessly. Idle tailers keep polling until stop(), bounded by the freshness
  // window (only ~24h-fresh transcripts are adopted); accepted for Phase 2.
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
    const { watch } = await import("chokidar");
    this.interval = setInterval(() => {
      void this.scanOnce();
      this.checkIdle();
    }, this.pollMs);
    this.watcher = watch(this.opts.sources.flatMap((s) => s.roots), { ignoreInitial: true, depth: 4 })
      .on("add", () => void this.scanOnce())
      .on("change", () => void this.scanOnce());
    void this.scanOnce(); // initial discovery, non-blocking
  }

  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    await this.watcher?.close();
  }

  private async adopt(source: MirrorSource, path: string, size: number, now: number): Promise<void> {
    const loc = await source.locate(path);
    if (!loc) return;
    if (this.tracked.has(path)) return;
    if (this.opts.manager.isClaimed(loc.sessionId)) {
      this.claimedPaths.add(path);
      return;
    }
    this.tracked.set(path, { sessionId: loc.sessionId, path, lastSize: size, lastActivityMs: now, status: "running" });
    const agent = await source.adapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs } });
    this.opts.manager.adopt({
      sessionId: loc.sessionId,
      machineId: this.opts.machineId,
      vendor: loc.vendor,
      cwd: loc.cwd,
      agent,
      sessionClass: "human-started",
      resumeId: loc.resumeId,
      bindingId: this.opts.bindingId,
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
