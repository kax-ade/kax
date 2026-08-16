import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir, uptime as osUptime } from "node:os";
import { join } from "node:path";
import type { SessionOccupant, Vendor } from "@cadre/protocol";

/**
 * Is anything executing a conversation this daemon does not execute itself?
 *
 * This is the half of the liveness model (design §3) that the daemon cannot answer from its own
 * bookkeeping. `alive` it knows directly — a binding in `conversationOf`. `occupied` versus
 * `dead` is a question about *somebody else's* process, and the only witness is what the vendor
 * publishes about its own.
 *
 * **The governing rule is that absence of a live process is a default, not a conclusion.** Claude's
 * registry is complete only as far as anyone has measured; a process in another config root, another
 * user, WSL, a container, or a machine sharing the directory is invisible to it. So `dead` is never
 * a claim that nothing is running — it is "nothing can be seen running it", and it is safe only
 * because divergence detection is watching (§6).
 *
 * **A registry that cannot be read produces `null`, i.e. `dead`** — reversing the design's original
 * rule, which made no-signal read `occupied`. Being wrong toward `occupied` blocks a legitimate user
 * with no recourse; being wrong toward `dead` risks a second writer, which §6 already watches for
 * and which the user can cause anyway by opening a terminal. A permanent refusal is the worse
 * failure, and it was the *only* outcome for any vendor whose signal never resolves.
 */
export interface LivenessProbe {
  /**
   * What is executing this vendor conversation right now, or `null` for "nothing that I can see",
   * which the caller reads as `dead`.
   *
   * Synchronous and cached on purpose: state is stamped onto every summary the daemon emits, and
   * emitting is a synchronous path. {@link refresh} is what does the I/O.
   */
  occupantOf(vendor: Vendor, nativeId: string): SessionOccupant | null;
  /** Re-read the underlying registries. Returns true when the answer for anything changed. */
  refresh(): Promise<boolean>;
  /**
   * Stop the process named by a `process` occupant, the way design §5(b) requires: ask, **wait**
   * so a CLI mid-write finishes its line, then verify it is gone by `pid` *and* its start token.
   *
   * Resolves to `null` when it stopped, or to a refusal message when it did not. An unstoppable
   * process is a reason to stop rather than an obstacle to route around, so callers must refuse
   * rather than escalate.
   */
  stop(vendor: Vendor, occupant: SessionOccupant): Promise<string | null>;
}

/** One `~/.claude/sessions/<pid>.json` entry, reduced to the fields that answer liveness. */
export interface LiveSessionEntry {
  pid: number;
  /** The vendor-native session id — what a transcript's stem and a `--resume` argument name. */
  sessionId: string;
  cwd?: string;
  /** Wall-clock ms the vendor recorded for the process start. */
  startedAt?: number;
  /**
   * The vendor's own start-time token, when it publishes one. Opaque: its units are undocumented
   * and it drifts between CLI versions (measured: 8 of 23 entries carried it), so it is only ever
   * compared against *itself* across two reads of the registry, never interpreted.
   */
  procStart?: string;
}

/**
 * What one registry read established.
 *
 * `known: false` is not an error case to be logged and ignored — it is the answer that makes every
 * conversation it covers read `occupied`.
 */
export type RegistrySnapshot =
  | { known: false; reason: string }
  | { known: true; live: Map<string, LiveSessionEntry> };

export interface ProcessProbe {
  isAlive(pid: number): boolean;
  /** Wall-clock ms of this machine's last boot, for the pid-reuse bound. */
  bootedAtMs(): number;
  /** An OS-comparable start token for `pid`, or undefined when it cannot be read. */
  startTokenOf(pid: number): Promise<string | undefined>;
  /** Ask `pid` to exit. Returns false when the signal could not be delivered. */
  requestStop(pid: number): boolean;
}

export const defaultProcessProbe: ProcessProbe = {
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM means it exists and belongs to somebody else — which is still "alive".
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  bootedAtMs() {
    return Date.now() - osUptime() * 1000;
  },
  async startTokenOf(pid) {
    return await readStartToken(pid);
  },
  /**
   * **Refuses on Windows, deliberately.**
   *
   * Node has no graceful stop there: `process.kill(pid, "SIGTERM")` is emulated with
   * `TerminateProcess`, which ends the target immediately with no chance to flush. A CLI killed
   * mid-write leaves a truncated JSONL record — precisely the corruption this design exists to
   * avoid — so "stop it politely" is not something this platform can offer, and pretending
   * otherwise would do the damage while claiming to have asked.
   *
   * Refusing is the worse-feeling and better answer: take-over then reports that CADRE cannot stop
   * the process, and names it, so the user closes it themselves with more information than they
   * had. Same rule as an unstoppable process — an obstacle to stop at, not to route around.
   */
  requestStop(pid) {
    if (process.platform === "win32") return false;
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * The OS's own start-time for a pid, as a string to compare against a later read of the same thing.
 *
 * **Do not "fix" this by comparing it against the vendor's `procStart`.** That is the obvious next
 * change and it is wrong: `procStart`'s units are undocumented, and the measured value
 * `639218045301252010` is neither a FILETIME (which would date it to the year 3626) nor a unix epoch
 * in any unit — so any comparison against an OS-reported time would be guessing dressed as
 * verification, and would fail *closed* on every session, refusing take-overs that should succeed.
 * Only 8 of 23 entries on the machine measured carried the field at all.
 *
 * The verification that does work uses two independent values, neither of them interpreted:
 *
 * 1. the vendor's `procStart` compared against *itself* across two reads of the registry, which
 *    catches the entry being replaced by a different session on the same pid; and
 * 2. this token, read before and after the stop, which catches pid reuse by any process at all.
 */
async function readStartToken(pid: number): Promise<string | undefined> {
  const [cmd, args] = process.platform === "win32"
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.Ticks`]]
    : ["ps", ["-o", "lstart=", "-p", String(pid)]];
  return await new Promise((resolve) => {
    execFile(cmd as string, args as string[], { timeout: 5000 }, (err, stdout) => {
      if (err) { resolve(undefined); return; }
      const value = stdout.trim();
      resolve(value.length > 0 ? value : undefined);
    });
  });
}

export interface ClaudeLivenessOptions {
  /** Defaults to `~/.claude/sessions`. */
  dir?: string;
  processes?: ProcessProbe;
  /** How long a stop may take before it is refused. Default 5s. */
  stopTimeoutMs?: number;
  /** Poll interval while waiting for a stop. Default 100ms. */
  stopPollMs?: number;
}

/**
 * Liveness from Claude's `~/.claude/sessions/<pid>.json` registry.
 *
 * One file per running session: `sessionId` to join on, `pid` to test, `procStart` to defeat pid
 * reuse. Measured 2026-08-08: 21 entries, 21 of 21 pids alive — accurate, not stale residue.
 * Undocumented internals, so every failure degrades to `known: false`, which reports **no
 * occupants** and so reads `dead`.
 *
 * **Do not reach for file locks here — measured dead end.** Claude Code *appends and closes* its
 * transcripts: two live sessions whose files had been written less than a second earlier both
 * reported no holders under the Windows Restart Manager. `~/.claude/ide/<port>.lock` is an *editor*
 * registration (its `pid` is the IDE's), and `daemon.lock` is one global supervisor entry. The
 * per-pid session JSON is the only thing that answers this question.
 */
export class ClaudeLiveness implements LivenessProbe {
  private readonly dir: string;
  private readonly processes: ProcessProbe;
  private readonly stopTimeoutMs: number;
  private readonly stopPollMs: number;
  /**
   * Starts unknown, which now means everything reads `dead` until the first successful read.
   *
   * That is a real window and it is accepted rather than overlooked: `refresh()` is awaited during
   * discovery before any summary is emitted, and treating the pre-read state as `occupied` instead
   * would make every session un-awakenable whenever a refresh is merely slow.
   */
  private snapshot: RegistrySnapshot = { known: false, reason: "registry not read yet" };

  constructor(opts: ClaudeLivenessOptions = {}) {
    this.dir = opts.dir ?? join(homedir(), ".claude", "sessions");
    this.processes = opts.processes ?? defaultProcessProbe;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 5000;
    this.stopPollMs = opts.stopPollMs ?? 100;
  }

  occupantOf(vendor: Vendor, nativeId: string): SessionOccupant | null {
    // Not this probe's vendor, or a registry that would not read: no signal, therefore `dead`.
    // `null` here is "nothing seen", never "nothing running" — the difference is what §6 covers.
    if (vendor !== "claude" || !this.snapshot.known) return null;
    const entry = this.snapshot.live.get(nativeId);
    if (entry === undefined) return null;
    return {
      kind: "process",
      pid: entry.pid,
      ...(entry.procStart === undefined ? {} : { procStart: entry.procStart }),
      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
    };
  }

  async refresh(): Promise<boolean> {
    const next = await this.read();
    const changed = !sameSnapshot(this.snapshot, next);
    this.snapshot = next;
    return changed;
  }

  private async read(): Promise<RegistrySnapshot> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      return { known: false, reason: `cannot read ${this.dir}: ${(err as Error).message}` };
    }
    const live = new Map<string, LiveSessionEntry>();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let entry: LiveSessionEntry | undefined;
      try {
        entry = parseEntry(await readFile(join(this.dir, name), "utf8"));
      } catch {
        entry = undefined;
      }
      // **Skip the bad entry; keep the rest of the read.** Failing the whole registry here was the
      // cautious move under the original rule, where no-signal read `occupied`. Once no-signal
      // became `dead` (see the class doc) that same line inverted into the most permissive outcome
      // available: one corrupt file would report every live Claude session as `dead`, offering to
      // awaken conversations actively being written. The conversation this entry named still reads
      // `dead` — there is genuinely no signal for it — but nothing else loses the signal it has.
      if (entry === undefined) continue;
      if (!this.isEntryLive(entry)) continue;
      live.set(entry.sessionId, entry);
    }
    return { known: true, live };
  }

  /**
   * Is the process this entry describes still that process?
   *
   * The pid alone cannot say. `startedAt` before this machine last booted settles it outright:
   * whatever holds that pid now, it did not start before the kernel did. That bounds pid reuse to
   * one uptime rather than forever, which is the same tiered check `reconcileLiveSessions` already
   * makes about CADRE's own rows. Reading the OS's start token here instead would be correct and
   * unaffordable — this runs for every entry on every refresh.
   */
  private isEntryLive(entry: LiveSessionEntry): boolean {
    if (!this.processes.isAlive(entry.pid)) return false;
    if (entry.startedAt === undefined) return true;
    return entry.startedAt >= this.processes.bootedAtMs();
  }

  async stop(vendor: Vendor, occupant: SessionOccupant): Promise<string | null> {
    void vendor;
    const pid = occupant.pid;
    // `isProcessId` rather than `!== undefined`, and re-checked here rather than trusted from the
    // parse: this is the function that holds the signal, and its occupant comes from a caller. See
    // {@link isProcessId} for what a non-positive pid does on POSIX.
    if (occupant.kind !== "process" || !isProcessId(pid)) {
      return "nothing nameable is running this session, so there is nothing to stop";
    }
    // **Re-verified before anything is signalled**, not only afterwards. The occupant was captured
    // from a snapshot that may be seconds old; if that process exited and its pid was reused in the
    // interval, signalling it would end an unrelated program. Re-reading the registry answers it
    // with the vendor's own token, compared against itself — the one comparison that token supports.
    await this.refresh();
    const current = this.snapshot.known
      ? [...this.snapshot.live.values()].find((e) => e.pid === pid)
      : undefined;
    if (current === undefined) return null; // already gone; nothing to stop
    if (occupant.procStart !== undefined && current.procStart !== undefined && current.procStart !== occupant.procStart) {
      return `pid ${pid} is no longer the process CADRE saw; refusing to stop it`;
    }
    // Captured before the signal so the post-stop comparison has something to compare against.
    const before = await this.processes.startTokenOf(pid);
    if (!this.processes.isAlive(pid)) return null;
    if (!this.processes.requestStop(pid)) {
      return process.platform === "win32"
        ? `CADRE cannot ask pid ${pid} to stop gracefully on Windows — the only stop available there `
          + "kills it mid-write, which is how transcripts get truncated. Close that session yourself, "
          + "then try again"
        : `could not signal pid ${pid}; it may belong to another user`;
    }
    const deadline = Date.now() + this.stopTimeoutMs;
    // Waited for, not assumed: a CLI mid-write has to finish its line or the transcript is
    // truncated, which is the corruption this whole design exists to avoid.
    while (Date.now() < deadline) {
      await delay(this.stopPollMs);
      if (!this.processes.isAlive(pid)) return null;
      const now = await this.processes.startTokenOf(pid);
      // The pid is alive but is a *different* process: the original exited and the number was
      // reused. That counts as stopped, and without this check it would count as unstoppable.
      if (before !== undefined && now !== undefined && now !== before) return null;
    }
    return `pid ${pid} did not stop within ${this.stopTimeoutMs}ms; refusing to force-kill it`;
  }
}

/**
 * Is this a number that names one process?
 *
 * `~/.claude/sessions/` is a directory any program running as this user can write, and its contents
 * reach `process.kill` — so "it parsed as a number" is not a strong enough gate. On POSIX the
 * non-positive values are not merely useless, they are *broadcasts*: `kill(0, sig)` signals every
 * process in cadred's own process group, and `kill(-1, sig)` signals every process this user can
 * signal. `-n` signals process group `n`. A corrupt file publishing `pid: 0` would therefore turn
 * "stop this session" into "end this login", and nothing would log why.
 *
 * A pid is a positive integer, so anything else is dropped where the untrusted bytes are read.
 */
function isProcessId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseEntry(raw: string): LiveSessionEntry | undefined {
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as Record<string, unknown>;
  if (!isProcessId(row.pid) || typeof row.sessionId !== "string" || row.sessionId.length === 0) return undefined;
  return {
    pid: row.pid,
    sessionId: row.sessionId,
    ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
    ...(typeof row.startedAt === "number" ? { startedAt: row.startedAt } : {}),
    ...(typeof row.procStart === "string" ? { procStart: row.procStart } : {}),
  };
}

function sameSnapshot(a: RegistrySnapshot, b: RegistrySnapshot): boolean {
  if (a.known !== b.known) return false;
  if (!a.known || !b.known) return true; // both unknown: the reason is not a state change
  if (a.live.size !== b.live.size) return false;
  for (const [id, entry] of a.live) {
    const other = b.live.get(id);
    if (other === undefined || other.pid !== entry.pid || other.procStart !== entry.procStart) return false;
  }
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}
