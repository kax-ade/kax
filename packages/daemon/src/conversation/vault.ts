import { constants } from "node:fs";
import { appendFile, copyFile, mkdir, open, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Vendor } from "@cadre/protocol";

/**
 * What Claude Code assumes when `cleanupPeriodDays` is absent from settings.json. Used only to make
 * the warning honest about *why* it fired; the sweep is the vendor's, not ours.
 */
export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;

/** Per-read ceiling for a capture pass. A first capture of a real transcript is megabytes. */
const CAPTURE_CHUNK_BYTES = 1024 * 1024;
/** How much of the boundary is compared before appending, to detect a recreated transcript. */
const TAIL_CHECK_BYTES = 4096;

/** `cleanupPeriodDays` from a parsed settings.json, or undefined when it says nothing usable. */
export function readCleanupPeriodDays(settings: unknown): number | undefined {
  if (settings === null || typeof settings !== "object") return undefined;
  const raw = (settings as { cleanupPeriodDays?: unknown }).cleanupPeriodDays;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

export interface CleanupThreat {
  /** Days until the vendor's own sweep is entitled to delete this transcript. Never negative. */
  daysLeft: number;
  /** True when the sweep is close enough that a managed conversation should be defended. */
  threatened: boolean;
}

/**
 * Durability layer 1 — **prevent** (§2.2): read the vendor's retention setting and say when it
 * threatens a managed conversation.
 *
 * Cheapest of the three layers and the only one with zero duplication, but it is a knob the user can
 * revert, so it is never the only defence — layers 2 and 3 below exist because of that.
 */
export function cleanupThreat(p: {
  cleanupPeriodDays?: number;
  /** When the transcript was last written; the vendor sweeps on age since then. */
  modifiedAt: number;
  now: number;
  /** How near the sweep counts as threatened. */
  warnWithinDays?: number;
}): CleanupThreat {
  const period = p.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS;
  const ageDays = Math.max(0, (p.now - p.modifiedAt) / 86_400_000);
  const daysLeft = Math.max(0, period - ageDays);
  return { daysLeft, threatened: daysLeft <= (p.warnWithinDays ?? 7) };
}

export interface CaptureResult {
  /** Bytes appended to the local copy by this pass. */
  copied: number;
  /** Total size of the local copy afterwards — which is also the next pass's read offset. */
  size: number;
  /**
   * Set when the vendor transcript is *shorter* than the copy. The copy is never truncated to
   * match: it is the durable one, and a source that shrank was swept and recreated, not rewritten.
   */
  sourceShrank?: boolean;
}

export interface TranscriptVaultDeps {
  /** Injected so tests need no filesystem clock. */
  now?: () => number;
}

/**
 * Durability layers 2 and 3 (§2.2): a local mirror of *owned* vendor transcripts, and the ability to
 * put one back where the vendor keeps it.
 *
 * Layer 3 is the one worth noticing — it means plain `claude --resume` works on conversations older
 * than the vendor's own retention window, so durability is a capability rather than insurance, and
 * it strengthens the anti-lock-in property instead of compromising it.
 *
 * Two deliberate choices:
 *
 * - **Byte copy, not `sessionStore.append()`.** §2.2 suggests the SDK hook for `sdk` mode, but §1.2's
 *   portability rule says prefer the surface that ports, and §11 puts SDK-fed capture in P3 with the
 *   golden-file work. A byte copy of the vendor's own file is one writer for every mode — `sdk`,
 *   `pty` and `mirror` alike — which is what "exactly one writer per binding" is easiest to *prove*.
 * - **No offset state.** The copy's own size is the offset. There is nothing to persist, nothing to
 *   get out of sync with the file, and an interrupted pass resumes exactly where it stopped.
 */
export class TranscriptVault {
  private readonly now: () => number;

  constructor(
    private readonly root = join(homedir(), ".cadre", "transcripts"),
    deps: TranscriptVaultDeps = {},
  ) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** Where this vendor transcript is mirrored. Mirrors the vendors' own naming so it stays greppable. */
  copyPath(vendor: Vendor, nativeSessionId: string): string {
    return join(this.root, vendor, `${nativeSessionId}.jsonl`);
  }

  /**
   * Append everything the vendor has written since the last pass.
   *
   * Scope is `owned` artifacts only — a mirrored human-started session is not CADRE's to duplicate
   * until it has been taken over (§2.2/§3.3) — which the caller enforces by not calling this for one.
   */
  async capture(vendor: Vendor, nativeSessionId: string, sourcePath: string): Promise<CaptureResult> {
    const target = this.copyPath(vendor, nativeSessionId);
    let size = await sizeOf(target);
    const sourceSize = await sizeOf(sourcePath);
    if (sourceSize < size) return { copied: 0, size, sourceShrank: true };
    if (sourceSize === size) return { copied: 0, size };
    const handle = await open(sourcePath, "r");
    try {
      // A source that grew past the copy is not automatically a continuation of it: a swept and
      // recreated transcript reuses the name, and appending its tail would splice two unrelated
      // histories into one file. Verify the bytes just before the offset still match.
      if (size > 0 && !(await this.tailsMatch(handle, target, size))) {
        return { copied: 0, size, sourceShrank: true };
      }
      await mkdir(dirname(target), { recursive: true });
      let copied = 0;
      // Chunked rather than one allocation of the whole delta: a first capture of a real transcript
      // is megabytes, and `read` may legally return short. Looping to the end also means the final
      // pass at teardown does not leave a tail behind.
      while (size < sourceSize) {
        const length = Math.min(CAPTURE_CHUNK_BYTES, sourceSize - size);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, size);
        if (bytesRead === 0) break;
        await appendFile(target, buffer.subarray(0, bytesRead));
        size += bytesRead;
        copied += bytesRead;
      }
      return { copied, size };
    } finally {
      await handle.close();
    }
  }

  /** Do the last bytes before `offset` agree between the vendor file and the copy? */
  private async tailsMatch(source: FileHandle, target: string, offset: number): Promise<boolean> {
    const length = Math.min(TAIL_CHECK_BYTES, offset);
    const from = offset - length;
    const a = Buffer.allocUnsafe(length);
    const read = await source.read(a, 0, length, from);
    const b = Buffer.allocUnsafe(length);
    const copy = await open(target, "r");
    try {
      const readCopy = await copy.read(b, 0, length, from);
      if (read.bytesRead !== length || readCopy.bytesRead !== length) return false;
      return a.equals(b);
    } finally {
      await copy.close();
    }
  }

  /**
   * Durability layer 3 — **restore**: if the vendor transcript is gone, materialize it back from the
   * copy so native resume can proceed unchanged.
   *
   * Returns true only when it actually wrote. An existing vendor file is never overwritten: the
   * vendor directory stays authoritative (§2.2), and clobbering a live transcript with an older
   * mirror would destroy exactly the turns the copy has not caught up with yet.
   */
  async restore(vendor: Vendor, nativeSessionId: string, destPath: string): Promise<boolean> {
    const source = this.copyPath(vendor, nativeSessionId);
    if ((await sizeOf(source)) === 0) return false;
    await mkdir(dirname(destPath), { recursive: true });
    try {
      // COPYFILE_EXCL rather than a stat-then-copy: the vendor may create the file between the two,
      // and clobbering a live transcript with a copy that is behind it destroys exactly the turns
      // this mechanism exists to protect. The kernel decides, not a check that can go stale.
      await copyFile(source, destPath, constants.COPYFILE_EXCL);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }

  /** Last-modified time of the local copy, or 0 when there is none. */
  async copiedAt(vendor: Vendor, nativeSessionId: string): Promise<number> {
    try {
      return (await stat(this.copyPath(vendor, nativeSessionId))).mtimeMs;
    } catch {
      return 0;
    }
  }

  /** The vault's own clock, exposed so callers share one notion of "now" with it. */
  clock(): number {
    return this.now();
  }
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

/**
 * One capture pass on a timer — **exactly one per binding** (§2.2).
 *
 * The manager owns the instance and stops it before a rebind starts the next one, which is how "never
 * both paths at once" is enforced structurally rather than by convention.
 */
export class CaptureLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(
    private readonly pass: () => Promise<void>,
    private readonly intervalMs: number,
    private readonly schedule: (cb: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
  ) {}

  start(): void {
    if (this.stopped || this.running) return;
    this.running = true;
    this.tick();
  }

  private tick(): void {
    this.timer = this.schedule(() => {
      this.inFlight = this.pass()
        .catch(() => {
          // Durability must never take the live session down with it.
        })
        .then(() => {
          if (!this.stopped) this.tick();
        });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Stops the timer and runs one final pass, so the last turn is not lost to a race with teardown. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.inFlight;
    await this.pass().catch(() => {});
  }
}
