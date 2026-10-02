// One build of the plugin packages at a time, across processes.
//
// # Why
//
// `build-plugin-packages.mjs` builds every package **in place**: it empties `plugins/<dir>/dist/`
// and then writes the frames into it, one `vite build` per frame, with `manifest.json` last. Each
// of those is a separate command that takes real time, so two invocations overlap easily -- two
// `pnpm tauri dev` starts, or a dev start beside a `tauri build` or the test suite's global setup,
// which is exactly the pair that happened. When they do, the second one's `rmSync(dist)` deletes
// the directory the first is still writing into, and the first dies on a file that was there a
// moment ago:
//
//   Error: ENOENT: no such file or directory, open '.../dist/frame/assets/<plugin>.editor-<hash>.js'
//
// or, one interleaving later, on the guarded sibling of that read: *"the build reported no error
// but wrote no `<frame>.html`"*. Neither build is wrong about its content; they simply cannot share
// one output directory. So they are **serialised** here rather than racing -- the second waits for
// the first instead of deleting its work.
//
// # What it is not
//
// A lock says nothing about whether the directory is *current*, and it is not a substitute for the
// build's own rule that a package is not a package until its `manifest.json` is written -- that is
// what a build that dies partway leaves behind, and it is checked separately. This only decides who
// may write at all.
//
// # The lock
//
// One file holds one JSON record: which pid, since when, on which machine, running what. Taking it
// is `open(path, "wx")`, which the kernel makes atomic -- a second `wx` fails with `EEXIST` while
// the file is there, so two processes cannot both win. A contender polls:
//
//   * no file            -> take it
//   * a record           -> wait, unless `process.kill(pid, 0)` says the holder is gone (`ESRCH`),
//                           in which case the record is stale and is removed so the lock can be
//                           retaken. A pid we may not signal (`EPERM`) counts as **alive**, so a
//                           live holder is never stolen; the failure mode of a reused pid is a
//                           wait that times out with a message, not a corrupted `dist`.
//   * an unparseable one -> a holder killed between `open` and `write`. Younger than
//                           `MALFORMED_GRACE_MS` it is treated as mid-write and waited for; older,
//                           it is stale.
//
// The wait is bounded: past `waitMs` the contender throws with the holder's record and the path, so
// the failure names the process that is blocking rather than looking like a hung build.
//
// Removal is guarded by the record's own bytes: a stale file is re-read and unlinked only if it
// still says what it said when it was judged dead.
//
// # What this lock does not cover, and why that is acceptable here
//
// It serialises **builds of this checkout against each other**, which is the failure that was seen
// and the common one (two `pnpm tauri dev`, or a dev start beside the test suite). It is a
// cooperative lock between processes running this same script, not a lock against arbitrary
// interlopers, and three residual windows come with that:
//
//   * **Reclaim is not atomic against a second reclaimer.** Two contenders can both judge the same
//     dead record stale; the re-read-and-compare stops either from unlinking a record that has
//     *changed*, but if both read the same stale bytes and the first unlinks and re-acquires before
//     the second's unlink, the second unlinks the fresh lock. Closing this needs an OS advisory
//     lock (`flock`/`LockFileEx`), which Node does not expose; `open(…, "wx")` plus the compare is
//     the portable approximation, and the window is a few instructions wide against a race that
//     currently lasts for the whole of a multi-second build.
//   * **A crashed launcher does not kill its child.** If this process is SIGKILLed while a
//     synchronous `vite`/`pnpm` child is running, the child may outlive it; a contender then sees a
//     dead pid and reclaims while the orphan still writes. Bounded by the child's own finish, and
//     not the reported failure: the report is a *completed* build losing to a concurrent `rmSync`.
//   * **A consumer can read while the next build writes.** The lock is held by `buildPluginPackages`
//     only; a `pack-sidecar.mjs` or a dev server that reads `dist/` afterwards is not a party to it,
//     so a third process starting a build just then can still wipe the output under it. Making
//     consumers hold the lock too is the honest fix and is not done here; it is called out in the PR
//     rather than silently assumed away.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

/** How long a contender waits between polls, and how long before it gives up. */
export const DEFAULT_POLL_MS = 100;
export const DEFAULT_WAIT_MS = 15 * 60 * 1000;
/**
 * How long an unparseable record is given before it is read as a holder that died mid-write.
 *
 * `open(…, "wx")` creates the file before `writeSync` fills it, so there is a window in which a
 * contender sees an empty lock. It is microseconds normally, but a process preempted between the two
 * calls leaves the empty file for as long as it is descheduled -- and if that is read as death, the
 * resumed holder and the reclaimer both build. This is a heuristic, not a proof: no age establishes
 * that a writer is dead, it just makes the misread need a pause longer than a minute, which is far
 * outside normal scheduling. The cost of the other direction is bounded and acceptable in a way a
 * corrupt build is not: a holder killed mid-write leaves an empty file, and the next build waits out
 * at most this long before reclaiming it. A *well-formed* record naming a dead pid needs no grace at
 * all -- that is the common crash, and it is reclaimed immediately.
 */
export const MALFORMED_GRACE_MS = 60_000;
/** How often a waiting contender says so. First line immediately, then this often. */
const REPORT_EVERY_MS = 5_000;

/** Thrown when the lock is held past `waitMs`, naming the holder so the wait is diagnosable. */
export class LockContentionError extends Error {
  constructor(lockPath, holder, waitMs) {
    const who = holder === undefined ? "another process" : `pid ${holder.pid} (since ${holder.startedAt}, ${holder.command ?? "unknown command"})`;
    super(
      `another plugin-package build has held the lock for over ${Math.round(waitMs / 1000)}s: ${who}.\n`
      + `  lock: ${lockPath}\n`
      + "  A build that died without releasing it is reclaimed automatically once its process is gone; "
      + "if that process is still alive, wait for it, or stop it and remove the lock.",
    );
    this.name = "LockContentionError";
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

/**
 * Where the lock for one checkout's plugin build lives: **inside the checkout**, beside `plugins/`.
 *
 * Not in the OS temp directory, which was the first version and is wrong for the one thing the path
 * has to be: *deterministic*. `os.tmpdir()` is per-process, so a build run with `TMPDIR` set (a
 * sandbox, a test harness, a second shell profile) would take a different lock from one without, and
 * the two would overlap -- the very race this file exists to stop. A path derived only from the
 * checkout is the same for every process that builds it.
 *
 * Not *inside* `plugins/` either: that is a git submodule, and a stray `dist`-sized file in its
 * working tree shows up as untracked content in every `git status` in this repository. Its parent
 * is this repository's own root, a plain directory no tool writes into, so a lockfile here is
 * invisible to git and to every glob (`packages/*`, `plugins/*`) in the workspace.
 *
 * One lock per checkout, deliberately: the output is per-checkout (each plugin's built `dist`), so
 * two builds of the *same* checkout must serialise, while two builds of *different* checkouts never
 * need to. `pluginsRoot` is the argument rather than a constant because this module is imported by
 * `build-plugin-packages.mjs`, which already owns `PLUGINS_ROOT`; re-deriving it here would be a
 * second definition to keep in step, and importing it back would be a cycle.
 */
export function pluginPackagesLockPath(pluginsRoot) {
  return join(dirname(resolve(pluginsRoot)), ".cadre-plugin-packages.lock");
}

/** The record this process would write: enough for a human to see who is blocking, and to check liveness. */
export function holderRecord(pid = process.pid, command = process.argv.slice(1).join(" ")) {
  return { pid, startedAt: new Date().toISOString(), host: hostname(), command };
}

/** `process.kill(pid, 0)`: true while the pid exists, and for a pid we may not signal. */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and is somebody else's; anything else (ESRCH) means it is gone.
    return error.code === "EPERM";
  }
}

/**
 * `{ kind, text, holder? }` for the lock file as it is right now. `text` is always the file's bytes
 * as read, **including for a well-formed holder**: the reclaimer below compares it to decide whether
 * the record it judged stale is still the one on disk, and a `kind: "holder"` return without the
 * text would compare `undefined` to `undefined` and wave through exactly the case that comparison
 * exists to refuse.
 *
 * Only `ENOENT` is read as "gone". Any other read error is thrown rather than swallowed: treating an
 * unreadable-but-present lock as absent would have the caller spin on `EEXIST` forever with no sleep
 * and no deadline check, which is a hang dressed up as contention.
 */
function readLock(lockPath) {
  let text;
  try {
    text = readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "gone" };
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && Number.isInteger(parsed.pid)) {
      return { kind: "holder", holder: parsed, text };
    }
  } catch {
    // Fall through: an empty or truncated file is a holder that died between open and write.
  }
  return { kind: "malformed", text };
}

/** A synchronous sleep: `Atomics.wait` on a throwaway buffer, which blocks the thread without a promise. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Take the lock, waiting for it if someone else holds it. Returns a `release()` that is safe to
 * call more than once.
 *
 * Synchronous throughout, and deliberately: the build it guards is a sequence of blocking child
 * processes, so there is no event loop to keep turning and nothing to gain from async here.
 *
 * The `sleep`/`now`/`holder` seams exist so the wait loop can be driven without real time or a
 * second process, and `beforeReclaim` so the reclaim's re-read can be tested against a record that
 * changes underneath it; the build uses the defaults.
 */
export function acquirePluginPackagesLock(lockPath, {
  holder = holderRecord(),
  waitMs = DEFAULT_WAIT_MS,
  pollMs = DEFAULT_POLL_MS,
  sleep = sleepSync,
  now = Date.now,
  onWait,
  beforeReclaim,
} = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const record = `${JSON.stringify(holder)}\n`;
  const deadline = now() + waitMs;
  let reported = undefined;
  /** The descriptor we hold once we win, kept open (and closed by `release`) for the life of the lock. */
  let held;

  for (;;) {
    // Atomic: `wx` fails with EEXIST while the path exists, so only one process ever wins this.
    let fd;
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      fd = undefined;
    }
    if (fd !== undefined) {
      writeSync(fd, record);
      held = fd;
      break;
    }

    const state = readLock(lockPath);
    if (state.kind === "gone") continue; // released between the failed open and the read: try again now
    const stale = state.kind === "malformed"
      ? mtimeMs(lockPath) < now() - MALFORMED_GRACE_MS
      : !isAlive(state.holder.pid);
    if (stale) {
      // Re-read and compare before removing: an `open(…, "wx")` cannot create over an existing
      // path, so a *live* record can only be here if the stale one is already gone -- which is
      // exactly the case this comparison detects and refuses to touch.
      beforeReclaim?.(state);
      const again = readLock(lockPath);
      if (again.kind !== "gone" && again.text === state.text) rmSync(lockPath, { force: true });
      continue;
    }

    if (now() >= deadline) throw new LockContentionError(lockPath, state.holder, waitMs);
    if (reported === undefined || now() - reported >= REPORT_EVERY_MS) {
      reported = now();
      onWait?.(state.holder, lockPath);
    }
    sleep(pollMs);
  }

  // Hold the descriptor until `release`. It is not what makes the lock exclusive -- the file's
  // *presence* at the path is, and no open descriptor stops a reclaimer from unlinking it (the header
  // says which reclaim race that leaves open). It is kept because closing it is how `release` is made
  // idempotent, and because it is the one handle this process holds on the file it took.
  return function release() {
    if (held === undefined) return;
    const fd = held;
    held = undefined;
    closeSync(fd);
    const state = readLock(lockPath);
    // Only ours: a reclaimer may have taken over after a false staleness read, and must not be
    // removed by the process it replaced.
    if (state.kind === "holder" && state.holder.pid === holder.pid && state.holder.startedAt === holder.startedAt) {
      rmSync(lockPath, { force: true });
    }
  };
}

/** `statSync` mtime in ms, or 0 for a file that went away between the read and the stat. */
function mtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
