import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { AgentAdapter, MirrorLocation } from "./adapter/index.js";
import type { Vendor } from "@cadre/protocol";
import type { SessionManager } from "./manager.js";

const DAY_MS = 1000 * 60 * 60 * 24;
/** Full readdir+stat sweep interval. The watchers provide liveness; this is the safety
 * net, so it is slow on purpose: 1,245 files cost ~74ms, which at 250ms was ~30% of a core. */
const DEFAULT_RESCAN_MS = 15_000;
/** Used instead when a root's recursive watch is unavailable (see start()). */
const FALLBACK_RESCAN_MS = 2_000;
/** Debounce for watcher wakeups: an agent writing a transcript fires many events. */
const WATCH_DEBOUNCE_MS = 200;
/** Listed mirrors across all sources. Generous: 200 summaries are ~60KB, and the
 * busiest machine measured had 39. Bounds roster growth over long uptime. */
const DEFAULT_MAX_LISTED_MIRRORS = 200;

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
  /** Binding that owns discovered conversations. Undefined keeps them local-only. */
  bindingId?: string;
  /** Only adopt transcripts modified within this window. Default 24h. */
  freshnessMs?: number;
  /** Flip a mirror to ended after this much idle time. Default 5m. */
  idleMs?: number;
  /** Tail poll interval handed to the tail adapter. Default 250ms. */
  pollMs?: number;
  /** Full rescan sweep interval. Default 15s. */
  rescanMs?: number;
  /** How far back from EOF a materialised tailer backfills. Default is the tailer's. */
  backfillBytes?: number;
  /** Max mirrors listed at once, across all sources. Default 200. */
  maxListedMirrors?: number;
  /** Injectable clock (ms). Default Date.now. */
  nowMs?: () => number;
}

interface Tracked {
  sessionId: string;
  path: string;
  lastSize: number;
  lastActivityMs: number;
  /**
   * The transcript file's mtime as of the last stat. Distinct from `lastActivityMs`, which is this
   * daemon's clock at the moment it *noticed*: the file may have been written while the daemon was
   * down, and "when was this session last worked on" is a question only the file can answer.
   */
  modifiedMs: number;
  status: "running" | "ended";
  /** False once the summary was dropped to stay under maxListedMirrors. The entry
   * stays tracked so the next sweep does not re-adopt it and thrash the roster. */
  listed: boolean;
}

/** Discovers transcripts under each vendor source's roots and registers each into the
 * SessionManager. Whether one is readable-only is not decided here: it follows from the
 * session's derived state, which discovery neither knows nor asserts. Registration is
 * summary-only: the tail adapter is handed over as a factory the manager runs on
 * the first session.attach, so a machine with hundreds of fresh transcripts costs
 * a readdir + stat + 64KiB locate() read per candidate and nothing more.
 * scanOnce() and checkIdle() are deterministic and unit-tested directly;
 * start()/stop() drive them on native recursive watchers + an interval.
 * See Phase 2 spec section 5 and the mirror-indexing-footprint design. */
export class MirrorDiscovery {
  private readonly tracked = new Map<string, Tracked>(); // keyed by file path
  // Paths whose stem is claimed (CADRE spawned it, or it was awakened/taken over). Never evicted:
  // a transcript path is stable for a session's lifetime and takeover claims persist.
  private readonly claimedPaths = new Set<string>();
  // Paths locate() refused, keyed to the mtime *and size* it refused at. Re-checked whenever
  // either moves, and dropped by a full sweep once the path is gone or has aged out of the
  // freshness window. Without it every refused file is re-opened and re-parsed on each sweep --
  // and on a machine that uses subagents the refused files outnumber the adopted ones.
  //
  // Size is in the key because mtime alone is not enough to see a completing write: a transcript
  // whose first line is half-written parses to nothing, and if the rest of that line lands inside
  // the same millisecond the mtime does not move. Before the memo the next sweep retried and
  // adopted it; keyed on mtime alone it would stay invisible for as long as the file sat still.
  private readonly rejected = new Map<string, { mtimeMs: number; size: number }>();
  private readonly freshnessMs: number;
  private readonly idleMs: number;
  private readonly pollMs: number;
  private readonly rescanMs: number;
  private readonly maxListedMirrors: number;
  private readonly nowMs: () => number;
  private interval: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly watchers: FSWatcher[] = [];
  /** Paths reported changed since the last flush, and whether a watcher reported a
   * change it could not name (which needs a full sweep instead). */
  private readonly pending = new Set<string>();
  private pendingSweep = false;
  private scanning = false;

  constructor(private readonly opts: MirrorDiscoveryOptions) {
    this.freshnessMs = opts.freshnessMs ?? DAY_MS;
    this.idleMs = opts.idleMs ?? 1000 * 60 * 5;
    this.pollMs = opts.pollMs ?? 250;
    this.rescanMs = opts.rescanMs ?? DEFAULT_RESCAN_MS;
    this.maxListedMirrors = opts.maxListedMirrors ?? DEFAULT_MAX_LISTED_MIRRORS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  /** One deterministic scan pass over every root: adopt new fresh transcripts,
   * refresh activity. This is the safety net; watchers drive the common case. */
  async scanOnce(): Promise<void> {
    // Reentrancy guard: scanOnce() is invoked un-awaited from start()'s interval
    // and from the watcher flush. Without this, two overlapping runs could both adopt
    // the same new file and orphan a duplicate mirror registration.
    if (this.scanning) return;
    this.scanning = true;
    try {
      const now = this.nowMs();
      const seen = new Set<string>();
      for (const source of this.opts.sources) {
        for (const root of source.roots) {
          for (const path of await this.findJsonl(root)) {
            seen.add(path);
            await this.visit(source, path, now);
          }
        }
      }
      // A full sweep is authoritative about what exists, so it is the one place that can retire a
      // refusal. Two reasons to drop one: the path is gone, or it has aged past the freshness
      // window, where visit() returns before adopt() and so would never consult the memo again.
      // Dropping the stale ones is what actually bounds this map by the freshness window rather
      // than by every file the daemon has ever refused. scanPaths() must never prune - it visits
      // a subset by definition, and would forget every refusal outside the watcher's report.
      for (const [path, at] of this.rejected) {
        if (!seen.has(path) || now - at.mtimeMs > this.freshnessMs) this.rejected.delete(path);
      }
    } finally {
      this.scanning = false;
    }
  }

  /** Handle exactly the paths a watcher reported, with no readdir sweep. A full
   * sweep costs ~74ms over 1,245 files; a live agent writes its transcript
   * continuously, so sweeping per wakeup would burn several percent of a core. */
  async scanPaths(paths: Iterable<string>): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const now = this.nowMs();
      for (const path of paths) {
        const source = this.sourceFor(path);
        if (source) await this.visit(source, path, now);
      }
    } finally {
      this.scanning = false;
    }
  }

  private sourceFor(path: string): MirrorSource | undefined {
    // Source roots are disjoint (see MirrorDiscoveryOptions), so the first match owns it.
    for (const source of this.opts.sources) {
      for (const root of source.roots) if (isUnder(path, root)) return source;
    }
    return undefined;
  }

  private async visit(source: MirrorSource, path: string, now: number): Promise<void> {
    if (this.claimedPaths.has(path)) return;
    const info = await safeStat(path);
    if (!info) return;
    const existing = this.tracked.get(path);
    if (existing) {
      if (this.opts.manager.isClaimed(existing.sessionId)) {
        this.claimedPaths.add(path);
        return;
      }
      // Outside the growth branch below, and monotonic. Growth is what says a session is *live*
      // (and drives the idle flip), but "when was it last written" is a question the mtime answers
      // on its own - a rewrite that does not grow the file is still work. Kept on the entry as
      // well as on the summary because an unlisted mirror has no summary to hold it.
      if (info.mtimeMs > existing.modifiedMs) {
        existing.modifiedMs = info.mtimeMs;
        this.opts.manager.markModified(existing.sessionId, new Date(info.mtimeMs).toISOString());
      }
      if (info.size > existing.lastSize) {
        existing.lastSize = info.size;
        existing.lastActivityMs = now;
        if (!existing.listed) await this.relist(source, existing);
        else if (existing.status === "ended") {
          existing.status = "running";
          this.opts.manager.markStatus(existing.sessionId, "running");
        }
      }
      return;
    }
    // Refused before, and unchanged since: locate() would read the same bytes to the same answer.
    const refusedAt = this.rejected.get(path);
    if (refusedAt !== undefined) {
      if (refusedAt.mtimeMs === info.mtimeMs && refusedAt.size === info.size) return;
      this.rejected.delete(path);
    }
    if (now - info.mtimeMs > this.freshnessMs) return; // stale
    await this.adopt(source, path, info.size, info.mtimeMs, now);
  }

  /** Flip mirrors with no growth within idleMs to ended. */
  // Phase-2 tradeoff: flipping a mirror to ended deliberately does NOT stop its
  // tailer, so if the file grows again scanOnce() flips it back to running seamlessly.
  // A tailer only exists for a mirror someone attached to, and the manager evicts the
  // least-recently-attached one when maxLiveMirrors is reached, so idle polling is
  // bounded by that cap rather than by the freshness window.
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
    let rescanMs = this.rescanMs;
    for (const root of this.opts.sources.flatMap((s) => s.roots)) {
      try {
        // Native recursive watch instead of chokidar: chokidar tracks each path
        // individually (2,226 paths / +51MB on the machine measured) where this costs
        // ~0.1MB. chokidar stays a dependency for the worktree watcher.
        const watcher = watch(root, { recursive: true }, (_event, filename) => {
          const name = filename === null ? undefined : filename.toString();
          // No name to act on: fall back to a sweep rather than miss the change.
          if (name === undefined) { this.pendingSweep = true; this.scheduleFlush(); return; }
          if (!name.endsWith(".jsonl")) return;
          this.pending.add(join(root, name));
          this.scheduleFlush();
        });
        watcher.on("error", () => {}); // a root that disappears must not take the daemon down
        this.watchers.push(watcher);
      } catch {
        // Unsupported platform/filesystem, or the root does not exist yet: lean on the sweep.
        rescanMs = Math.min(rescanMs, FALLBACK_RESCAN_MS);
        console.warn(`[cadred] recursive watch unavailable for ${root}; falling back to a ${FALLBACK_RESCAN_MS}ms rescan`);
      }
    }
    this.interval = setInterval(() => {
      void this.scanOnce();
      void this.opts.manager.refreshLiveness();
      this.checkIdle();
    }, rescanMs);
    void this.scanOnce(); // initial discovery, non-blocking
    // **Before the first scan publishes anything.** A probe that has never been read reports no
    // occupants, and no occupants is `dead` — so without this every conversation discovered in the
    // first sweep would be published as awakenable while its process is running, which is exactly
    // the second-writer hazard the model is meant to make visible.
    void this.opts.manager.refreshLiveness();
  }

  async stop(): Promise<void> {
    if (this.interval) clearInterval(this.interval);
    if (this.debounce) clearTimeout(this.debounce);
    for (const watcher of this.watchers.splice(0)) watcher.close();
  }

  private scheduleFlush(): void {
    if (this.debounce) return;
    this.debounce = setTimeout(() => this.flushPending(), WATCH_DEBOUNCE_MS);
  }

  private flushPending(): void {
    this.debounce = undefined;
    // A sweep in flight covers these paths, but it may already have passed them:
    // keep them queued and retry once it finishes.
    if (this.scanning) { this.scheduleFlush(); return; }
    if (this.pendingSweep) {
      this.pendingSweep = false;
      this.pending.clear();
      void this.scanOnce();
      return;
    }
    const paths = [...this.pending];
    this.pending.clear();
    void this.scanPaths(paths);
  }

  private async adopt(source: MirrorSource, path: string, size: number, modifiedMs: number, now: number): Promise<void> {
    const loc = await source.locate(path);
    if (!loc) {
      this.rejected.set(path, { mtimeMs: modifiedMs, size });
      return;
    }
    if (this.tracked.has(path)) return;
    if (this.opts.manager.isClaimed(loc.sessionId)) {
      this.claimedPaths.add(path);
      return;
    }
    const entry: Tracked = { sessionId: loc.sessionId, path, lastSize: size, lastActivityMs: now, modifiedMs, status: "running", listed: false };
    this.tracked.set(path, entry);
    if (!(await this.makeRoom(now))) return; // every listed mirror is more recent than this one
    this.list(source, entry, loc);
  }

  /** Re-list a tracked mirror that had been dropped for the listed cap but is active again. */
  private async relist(source: MirrorSource, entry: Tracked): Promise<void> {
    const loc = await source.locate(entry.path);
    if (!loc) return;
    if (!(await this.makeRoom(entry.lastActivityMs))) return;
    entry.status = "running";
    this.list(source, entry, loc);
  }

  private list(source: MirrorSource, entry: Tracked, loc: MirrorLocation): void {
    entry.listed = true;
    this.opts.manager.registerDeferredMirror({
      sessionId: loc.sessionId,
      machineId: this.opts.machineId,
      vendor: loc.vendor,
      cwd: loc.cwd,
      // Deferred: the tailer is built on the first session.attach, never at discovery.
      factory: (startOffset) => source.adapter.start({
        cwd: loc.cwd,
        args: {
          transcriptPath: entry.path,
          pollMs: this.pollMs,
          ...(this.opts.backfillBytes !== undefined ? { backfillBytes: this.opts.backfillBytes } : {}),
          ...(startOffset !== undefined ? { startOffset } : {}),
        },
      }),
      resumeId: loc.resumeId,
      bindingId: this.opts.bindingId,
      modifiedAt: new Date(entry.modifiedMs).toISOString(),
    });
  }

  /** Drop the least-recently-active listed mirror if the cap is full. Returns false
   * when the incoming candidate is itself the least recently active, in which case it
   * stays tracked-but-unlisted rather than displacing something newer. */
  private async makeRoom(activityMs: number): Promise<boolean> {
    let listed = 0;
    let victim: Tracked | undefined;
    for (const entry of this.tracked.values()) {
      if (!entry.listed) continue;
      listed += 1;
      if (victim === undefined || entry.lastActivityMs < victim.lastActivityMs) victim = entry;
    }
    if (listed < this.maxListedMirrors) return true;
    if (victim === undefined || victim.lastActivityMs >= activityMs) return false;
    victim.listed = false;
    await this.opts.manager.dropMirror(victim.sessionId);
    return true;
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

/**
 * Is `path` inside `root` — as a **path**, not as a string.
 *
 * `path.startsWith(root)` is neither: `~/.claude/projects-old/x.jsonl` starts with
 * `~/.claude/projects`, so a sibling directory was claimed by the wrong source and its transcripts
 * were read with the wrong vendor's locator. Roots are documented as disjoint, and the check that
 * enforces that has to end at a separator. `relative` also normalises the two sides, so a root
 * spelled with a trailing separator or a different case of `..` cannot slip past.
 */
function isUnder(path: string, root: string): boolean {
  const rel = relative(root, path);
  if (rel === "") return true; // the root itself
  // `..` as a whole segment, not as a prefix: `..archive` is an ordinary directory name, and
  // reading it as an escape would close this false positive by opening a false negative — a real
  // subdirectory its own source silently stops discovering.
  return !/^\.\.([\\/]|$)/.test(rel) && !isAbsolute(rel);
}

async function safeStat(path: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const s = await stat(path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}
