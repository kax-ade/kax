// The plugin-package build lock's contract, without building anything.
//
// The lock exists because two concurrent `build-plugin-packages.mjs` runs wipe each other's
// `plugins/<dir>/dist/` (see `plugin-package-lock.mjs`). What is checked here is the lock itself:
// that a second holder waits rather than proceeds, that a dead holder is reclaimed, that a live one
// never is, and that a release removes only this process's own record.
//
// Where a *real* second process matters -- mutual exclusion is a claim about two processes, and an
// in-process test cannot make it -- a child is spawned. Everything else drives the wait loop through
// its `now`/`sleep`/`holder` seams so the tests stay sub-second.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join, resolve } from "node:path";
import {
  acquirePluginPackagesLock,
  holderRecord,
  pluginPackagesLockPath,
  LockContentionError,
  MALFORMED_GRACE_MS,
} from "./plugin-package-lock.mjs";

// A `file:` URL, not a native path: a Windows path (`C:\...`) interpolated into an ESM import
// specifier is not a URL and the child would fail to load the module rather than run the test.
const MODULE = new URL("./plugin-package-lock.mjs", import.meta.url).href;

function tempLock(name) {
  const dir = mkdtempSync(join(tmpdir(), `cadre-lock-${name}-`));
  return { dir, lock: join(dir, "x.lock") };
}

/** A pid that is not running: pid 0 is not a real process and never appears in `ps`. */
const DEAD_PID = 2 ** 30;

test("a lock file left by a dead pid is reclaimed, and a live one is not", () => {
  const { dir, lock } = tempLock("stale");
  try {
    writeFileSync(lock, `${JSON.stringify({ ...holderRecord(), pid: DEAD_PID })}\n`);
    const release = acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 111 }, waitMs: 50 });
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 111, "the stale record was replaced by ours");
    release();

    // A holder that is alive -- this very process -- is waited for, not stolen.
    writeFileSync(lock, `${JSON.stringify({ ...holderRecord(), pid: process.pid })}\n`);
    assert.throws(
      () => acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 222 }, waitMs: 0, sleep: () => {} }),
      LockContentionError,
      "a live holder must never be reclaimed",
    );
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid, "and its record is untouched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unparseable record is waited for while fresh and reclaimed once it is old", () => {
  const { dir, lock } = tempLock("malformed");
  try {
    // A holder killed between `open` and `write` leaves an empty file. Young -> treated as mid-write.
    writeFileSync(lock, "");
    assert.throws(
      () => acquirePluginPackagesLock(lock, { holder: holderRecord(), waitMs: 0, sleep: () => {} }),
      LockContentionError,
    );
    // Ten seconds old is **also** still protected, and this is the assertion that matters: the age a
    // preempted-but-alive writer could leave behind must not be reclaimed. Derived ages (the line
    // below) would follow the constant down, so they cannot catch a grace shortened to something a
    // real pause could exceed; this fixed value can.
    const tenSeconds = new Date(Date.now() - 10_000);
    utimesSync(lock, tenSeconds, tenSeconds);
    assert.throws(
      () => acquirePluginPackagesLock(lock, { holder: holderRecord(), waitMs: 0, sleep: () => {} }),
      LockContentionError,
      "a malformed record younger than the grace is never reclaimed",
    );
    // Older than the grace -> no process can plausibly still be writing it, so it is stale. Derived
    // from the constant so it stays just past the boundary if the constant moves.
    const old = new Date(Date.now() - MALFORMED_GRACE_MS - 10_000);
    utimesSync(lock, old, old);
    const release = acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 333 }, waitMs: 0, sleep: () => {} });
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 333);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock that cannot be read is an error, not a spin on EEXIST forever", () => {
  // `readLock` used to map *any* read failure to "gone", so an unreadable-but-present lock made the
  // loop `continue` past the deadline check on every turn -- an infinite spin with no sleep. Only
  // ENOENT means gone; anything else must surface. A directory at the lock path is the cheap way to
  // make it present and unreadable: `open(…, "wx")` fails EEXIST and `readFileSync` fails EISDIR.
  const { dir, lock } = tempLock("unreadable");
  try {
    mkdirSync(lock);
    assert.throws(() => acquirePluginPackagesLock(lock, { holder: holderRecord(), waitMs: 0, sleep: () => {} }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a release removes only this process's own record and is safe to call twice", () => {
  const { dir, lock } = tempLock("release");
  try {
    const release = acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 444 }, waitMs: 0 });
    assert.ok(existsSync(lock));
    // Another process's record standing in ours (a reclaim we lost) must survive our release.
    // Dead pid + zero wait, so the reclaim path cannot turn this into a wait.
    writeFileSync(lock, `${JSON.stringify({ ...holderRecord(), pid: DEAD_PID })}\n`);
    const standing = readFileSync(lock, "utf8");
    release();
    assert.equal(readFileSync(lock, "utf8"), standing, "a foreign record is not removed by our release");

    // Our own record, this time, and a second release is a no-op rather than an error.
    const second = acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 666 }, waitMs: 0 });
    assert.ok(existsSync(lock), "our record is what the lock now holds");
    second();
    second();
    assert.equal(existsSync(lock), false, "our own record is removed, and the second call does not throw");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reclaim does not remove a live holder that took the lock during the window", () => {
  // The reclaimer judges a record stale (dead pid), then re-reads before removing -- because between
  // the two reads the dead record can be gone and a *live* one in its place. The re-read must compare
  // the bytes it actually saw; a comparison against `undefined` (a `readLock` that returns no text for
  // a well-formed holder) removes the live holder, and the two builds it was holding then race.
  const { dir, lock } = tempLock("reclaim");
  try {
    const dead = `${JSON.stringify({ ...holderRecord(), pid: DEAD_PID, startedAt: "dead" })}\n`;
    writeFileSync(lock, dead);
    const live = `${JSON.stringify({ ...holderRecord(), pid: process.pid, startedAt: "live" })}\n`;
    // `beforeReclaim` runs after the staleness read and before the re-read: exactly the window in
    // which the dead record it judged can be gone and a live one in its place.
    const beforeReclaim = () => writeFileSync(lock, live);
    // Having (correctly) refused to remove the live record, the loop contends with it and times out.
    assert.throws(
      () => acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 888 }, waitMs: 0, beforeReclaim }),
      LockContentionError,
    );
    assert.equal(readFileSync(lock, "utf8"), live, "the live holder's record must survive the reclaim");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a contender waits for a real second process and proceeds once it exits", async () => {
  const { dir, lock } = tempLock("twoprocess");
  let child;
  try {
    // A child that takes the lock and holds it for 600ms, then releases and exits. The `exit`
    // listener is attached here, before anything can exit, so it cannot be missed.
    child = spawn(process.execPath, [
      "--input-type=module", "-e",
      `import { acquirePluginPackagesLock } from ${JSON.stringify(MODULE)};`
      + `const release = acquirePluginPackagesLock(${JSON.stringify(lock)});`
      + "setTimeout(() => { release(); process.exit(0); }, 600);",
    ], { stdio: "inherit" });
    const exited = new Promise((resolve) => child.on("exit", resolve));

    // Wait until the child actually holds it, so the parent contends rather than racing the spawn.
    const deadline = Date.now() + 5_000;
    while (!existsSync(lock) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.ok(existsSync(lock), "the child took the lock");

    // A short wait gives up, and says who held it.
    let contended;
    try {
      acquirePluginPackagesLock(lock, { holder: holderRecord(), waitMs: 100, pollMs: 20 });
    } catch (error) {
      contended = error;
    }
    assert.ok(contended instanceof LockContentionError, "a short wait gives up with LockContentionError");
    assert.match(contended.message, /plugin-package build/);

    // A patient wait succeeds once the child is done.
    const release = acquirePluginPackagesLock(lock, { holder: { ...holderRecord(), pid: 777 }, waitMs: 10_000, pollMs: 20 });
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 777);
    release();
    await exited;
  } finally {
    child?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the lock path is a function of the checkout alone, and lives outside plugins/", () => {
  // Deterministic, and independent of the process: the first version hashed the real path under
  // `os.tmpdir()`, which is per-process, so a build with `TMPDIR` set would take a *different* lock
  // from one without and the two would overlap -- the race the lock exists to stop.
  const pluginsRoot = join("some", "checkout", "plugins");
  assert.equal(pluginPackagesLockPath(pluginsRoot), pluginPackagesLockPath(pluginsRoot), "stable for one checkout");
  const lockPath = pluginPackagesLockPath(pluginsRoot);
  assert.equal(dirname(lockPath), dirname(resolve(pluginsRoot)), "beside plugins/, in the checkout");
  // Two checkouts must NOT share a lock: their `dist` trees are unrelated.
  assert.notEqual(lockPath, pluginPackagesLockPath(join("other", "checkout", "plugins")));
  // It is a plain sibling file, named so a reader can tell what it is, not a path *inside* the
  // submodule (which would be the checkout's own `plugins/` directory, whose contents git tracks).
  assert.equal(basename(lockPath), ".cadre-plugin-packages.lock");
});
