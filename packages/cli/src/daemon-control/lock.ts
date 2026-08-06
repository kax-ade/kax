import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { z } from "zod";
import { hintFor, type DaemonErrorKind } from "./errors.js";
import { ensureStateDir, lockPath } from "./paths.js";
import { requestDaemonInfo } from "./probe.js";

/**
 * `<stateDir>/daemon.lock` — one daemon per state directory (bundled-daemon design §7.6, D8).
 *
 * This is a data-integrity guard, not hygiene: two daemons on one state dir enrol as the same relay
 * `machineId`, which splits the session registry, flaps presence, and contends over archive key
 * epochs.
 *
 * Node has no `flock`, and `open(path, "wx")` is an atomic exclusive *create* rather than an OS
 * lock, so a crashed daemon leaves the file behind. The staleness rule is therefore explicit:
 * a holder counts as live only if its pid is alive **and** it answers `daemon.info` on its recorded
 * port with the nonce recorded in the lock. The nonce is what makes that sound — a process that
 * merely inherited a recycled pid cannot produce it. A pid that is alive but silent is treated as
 * live for {@link STALE_GRACE_MS} after `startedAt`, which is the window in which a daemon has the
 * lock but has not yet bound its port.
 *
 * Residual hole, named so no future code path trusts a pid on its own (§16 risk 3): a recycled pid
 * *plus* another CADRE daemon answering on that exact port with that exact nonce.
 */
export const LOCK_SCHEMA = 1;

/** How long a lock holder that is alive but not yet answering is presumed to be starting up. */
export const STALE_GRACE_MS = 10_000;

export const LockRecordSchema = z.object({
  schema: z.literal(LOCK_SCHEMA),
  pid: z.number().int().positive(),
  /** `0` until the server binds; {@link DaemonLock.setPort} rewrites it with the bound port. */
  port: z.number().int().nonnegative(),
  nonce: z.string().min(1),
  startedAt: z.string().min(1),
  startedBy: z.enum(["app", "cli", "foreground", "login"]),
  token: z.string().min(1),
});
export type LockRecord = z.infer<typeof LockRecordSchema>;

export type HolderState = "live" | "stale";

export interface AcquireLockOptions {
  stateDir: string;
  /** The configured port; `0` when the OS picks one. */
  port: number;
  nonce: string;
  token: string;
  startedAt: string;
  startedBy: LockRecord["startedBy"];
  pid?: number;
  /** Test seam: decide whether a recorded holder is live. Defaults to the real handshake. */
  classifyHolder?: (record: LockRecord) => Promise<HolderState>;
  /** Test seam: fires after a stale lock is reaped, before the single retry. */
  onStaleReaped?: () => void | Promise<void>;
}

export class DaemonLockHeldError extends Error {
  readonly kind: DaemonErrorKind = "state-dir-locked";
  readonly hint = hintFor("state-dir-locked");

  constructor(readonly stateDir: string, readonly holder: LockRecord | null) {
    super(
      holder === null
        ? `another cadre daemon holds the lock on ${stateDir}`
        : `a cadre daemon is already running (pid ${holder.pid}, port ${holder.port}) and holds the lock on ${stateDir}`,
    );
    this.name = "DaemonLockHeldError";
  }
}

export interface DaemonLock {
  readonly path: string;
  /** The live record, kept in sync with the file. */
  readonly record: LockRecord;
  /** Publish the actually bound port once `server.start()` has resolved (§7.4). */
  setPort(port: number): void;
  /** Idempotent, synchronous, and safe to call from a `process.on("exit")` handler. */
  release(): void;
}

export function readLockRecord(stateDir: string): LockRecord | null {
  let raw: string;
  try {
    raw = readFileSync(lockPath(stateDir), "utf8");
  } catch {
    return null;
  }
  try {
    return LockRecordSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Write the record with no exclusion check. `acquireDaemonLock` is the safe path; this exists for
 *  the port rewrite and for tests that need to plant a holder. */
export function writeLockRecord(stateDir: string, record: LockRecord): void {
  ensureStateDir(stateDir);
  writeFileSync(lockPath(stateDir), serialize(record), { mode: 0o600 });
}

function serialize(record: LockRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user, which still counts as alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The §7.6 staleness rule. `live` means "refuse to start"; `stale` means "reap the lock".
 */
export async function classifyLockHolder(
  record: LockRecord,
  options: { now?: number; probe?: typeof requestDaemonInfo } = {},
): Promise<HolderState> {
  if (!pidAlive(record.pid)) return "stale";
  const probe = options.probe ?? requestDaemonInfo;
  if (record.port > 0) {
    const info = await probe(`ws://127.0.0.1:${record.port}`, { token: record.token });
    if (info !== null && info.nonce === record.nonce) return "live";
  }
  // Alive but not answering as itself: either a daemon that holds the lock and has not bound yet,
  // or an unrelated process that inherited the pid. Only age can tell them apart.
  const age = (options.now ?? Date.now()) - Date.parse(record.startedAt);
  if (!Number.isFinite(age)) return "live";
  return age > STALE_GRACE_MS ? "stale" : "live";
}

function tryCreate(path: string, record: LockRecord): number | null {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
  const payload = Buffer.from(serialize(record), "utf8");
  writeSync(fd, payload, 0, payload.length, 0);
  fsyncSync(fd);
  return fd;
}

export async function acquireDaemonLock(options: AcquireLockOptions): Promise<DaemonLock> {
  ensureStateDir(options.stateDir);
  const path = lockPath(options.stateDir);
  const record: LockRecord = {
    schema: LOCK_SCHEMA,
    pid: options.pid ?? process.pid,
    port: options.port,
    nonce: options.nonce,
    startedAt: options.startedAt,
    startedBy: options.startedBy,
    token: options.token,
  };

  const first = tryCreate(path, record);
  if (first !== null) return hold(options.stateDir, path, first, record);

  const holder = readLockRecord(options.stateDir);
  const classify = options.classifyHolder ?? ((candidate: LockRecord) => classifyLockHolder(candidate));
  // An unparseable lock cannot identify a holder, so it cannot be honoured; it is reaped.
  const state = holder === null ? "stale" : await classify(holder);
  if (state === "live") throw new DaemonLockHeldError(options.stateDir, holder);

  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await options.onStaleReaped?.();

  // Exactly one retry: a second EEXIST means a concurrent starter won the reaped slot, and looping
  // would turn a race into a spin.
  const second = tryCreate(path, record);
  if (second === null) throw new DaemonLockHeldError(options.stateDir, readLockRecord(options.stateDir));
  return hold(options.stateDir, path, second, record);
}

function hold(stateDir: string, path: string, fd: number, initial: LockRecord): DaemonLock {
  let record = initial;
  let released = false;

  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    try {
      closeSync(fd);
    } catch {
      // Already closed; the unlink below is what matters.
    }
    // Only remove the file if it is still ours: after a reap-and-replace our nonce is gone, and
    // deleting the successor's lock would leave the state dir unprotected.
    const current = readLockRecord(stateDir);
    if (current !== null && current.nonce !== record.nonce) return;
    try {
      unlinkSync(path);
    } catch {
      // Someone else already reaped it.
    }
  };

  // Synchronous, so it still runs when the process exits without unwinding (§7.5).
  process.on("exit", release);

  return {
    path,
    get record() {
      return record;
    },
    setPort(port: number) {
      record = { ...record, port };
      const payload = Buffer.from(serialize(record), "utf8");
      ftruncateSync(fd, 0);
      writeSync(fd, payload, 0, payload.length, 0);
      fsyncSync(fd);
    },
    release,
  };
}
