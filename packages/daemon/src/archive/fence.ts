import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { WriterLease } from "@cadre/protocol";

/**
 * F1 — the daemon half of the cross-host writer lease (bundled-daemon design §15).
 *
 * A state dir restored onto a second host duplicates the machine keypair and `machineId`,
 * and nothing local can see across hosts: the state-dir lock is per-file and the port
 * mutex is per-host. The relay is the only arbiter, so each daemon start presents a
 * monotonically increasing token and the relay keeps the highest.
 *
 * `fenceEpoch` comes from a counter in the state dir bumped once per process start.
 * `writerId` is a fresh random per start, because two hosts copied the same counter file
 * and will therefore produce colliding epochs — the writer id is what lets the relay
 * tell "the holder reconnecting" from "a second host that happens to be at the same
 * number", and it is unguessable, so a superseded host cannot pose as the holder.
 */

const COUNTER_FILE = "fence.json";

/** The relay's `Machine.fenceEpoch` is an int4, and the protocol rejects anything above it. */
const MAX_FENCE_EPOCH = 2147483647;

/**
 * Serializes counter read-modify-writes in this process. Two forwarders (one per binding)
 * call `claimWriterLease` concurrently at startup, and an unserialized read-then-write hands
 * them the same epoch.
 */
let counterQueue: Promise<unknown> = Promise.resolve();

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const result = counterQueue.then(fn, fn);
  counterQueue = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * Write-then-rename with an fsync, so a crash mid-write cannot leave a truncated counter
 * that reads as 0 and lets the next start re-issue an epoch the relay has already seen.
 * The containing directory is not fsynced - Node cannot portably fsync a directory on
 * Windows - so a power cut can still lose the rename. That is survivable rather than
 * terminal: the next start presents an epoch the relay already holds, is fenced once, and
 * `recordObservedEpoch` puts the following start back ahead.
 */
async function writeEpoch(path: string, fenceEpoch: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(`${JSON.stringify({ fenceEpoch })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
}

/** Matches the CLI's state dir resolution (`CADRE_CONFIG_DIR` or `~/.cadre`). */
export function fenceCounterPath(): string {
  return join(process.env.CADRE_CONFIG_DIR ?? join(homedir(), ".cadre"), COUNTER_FILE);
}

async function readEpoch(path: string): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { fenceEpoch?: unknown };
    const epoch = parsed.fenceEpoch;
    // A missing, corrupt or negative counter reads as "never claimed" rather than
    // throwing: the bump below then hands out epoch 1, which is still ordered ahead of
    // the relay's 0 sentinel.
    return typeof epoch === "number" && Number.isInteger(epoch) && epoch > 0 ? epoch : 0;
  } catch {
    return 0;
  }
}

/**
 * Bump the persisted counter and mint this process's lease. Call once per daemon start,
 * before the uplink connects. Throws only when the counter cannot be persisted — a caller
 * that swallows that runs unfenced, which is the pre-F1 behaviour.
 */
export async function claimWriterLease(options: { path?: string; writerId?: string } = {}): Promise<WriterLease> {
  const path = options.path ?? fenceCounterPath();
  return await exclusive(async () => {
    const fenceEpoch = (await readEpoch(path)) + 1;
    // Refuse rather than mint an epoch the protocol would reject: an out-of-range field
    // would fail validation on the whole uplink.hello, taking the session registry with it.
    // The caller logs and runs unfenced, which is strictly better than no uplink.
    if (fenceEpoch > MAX_FENCE_EPOCH) {
      throw new Error(`fence counter at ${path} is exhausted (${fenceEpoch} > ${MAX_FENCE_EPOCH}); reset it to re-enable fencing`);
    }
    await writeEpoch(path, fenceEpoch);
    return { fenceEpoch, writerId: options.writerId ?? randomBytes(16).toString("base64url") };
  });
}

/**
 * Raise the persisted counter to at least `epoch`, so the *next* start is ordered ahead of
 * a writer the relay says holds the lease.
 *
 * This is what keeps a single honest host recoverable. Restore a backup whose counter has
 * rolled back (or lose an increment to a power cut) and the relay's mark is already higher:
 * without catching up, every restart would be fenced again and archiving would be down for
 * good on the only host that exists. With it, one restart takes the lease back.
 */
export async function recordObservedEpoch(epoch: number, options: { path?: string } = {}): Promise<void> {
  const path = options.path ?? fenceCounterPath();
  if (!Number.isInteger(epoch) || epoch <= 0 || epoch >= MAX_FENCE_EPOCH) return;
  await exclusive(async () => {
    if ((await readEpoch(path)) >= epoch) return; // monotonic: never roll the counter back
    await writeEpoch(path, epoch);
  });
}

/**
 * Process-wide registry of the lease each machine identity is writing under.
 *
 * Module state, deliberately: the archive HTTP client is built in the CLI composition
 * root and has no handle on the forwarder that claims the lease, and there is at most one
 * forwarder per `machineId` in a process (the state-dir lock admits one daemon, and
 * archiving is only wired up for a single binding).
 */
const leases = new Map<string, WriterLease>();

export function publishWriterLease(machineId: string, lease: WriterLease): void {
  leases.set(machineId, lease);
}

export function writerLeaseFor(machineId: string): WriterLease | undefined {
  return leases.get(machineId);
}

/** Called when the relay fences this uplink: stop presenting a lease we no longer hold. */
export function revokeWriterLease(machineId: string): void {
  leases.delete(machineId);
}
