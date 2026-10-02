// The regression test for the concurrent-build race.
//
// Two `packages/client/scripts/build-plugin-packages.mjs` runs at once used to delete each other's
// work: each `buildPackage` empties `plugins/<dir>/dist/` and writes the frames back in over several
// `vite build` child processes, so the second one's `rmSync(dist)` pulled the directory out from
// under the first. The first then died on a file that had been there a moment before --
//
//   Error: ENOENT: no such file or directory, open '.../dist/frame/assets/<plugin>.editor-<hash>.js'
//
// -- and, on the machine this was found on, left a dev client that would not start. `buildPluginPackages`
// now holds `plugin-package-lock.mjs` for the whole build, so the second waits instead of racing.
//
// This is the whole contract, end to end, with two real processes: **both succeed**, and the packages
// they leave behind are complete. Falsified by removing the lock from `buildPluginPackages`: the two
// builds then race and one exits non-zero, which is what this asserts against.
//
// The build is expensive (two full builds of every package) and needs the `plugins/` submodule and
// the workspace installed, so it skips -- with a reason, not silently -- where the tree is not built.
// It runs where the packages are built, which is CI's node job after `pnpm test`'s global setup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGINS_ROOT, pluginPackageReuseProblems } from "./build-plugin-packages.mjs";
import { pluginPackagesLockPath } from "./plugin-package-lock.mjs";

const CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_SCRIPT = resolve(CLIENT_DIR, "scripts", "build-plugin-packages.mjs");

/**
 * Run `build-plugin-packages.mjs` to completion; resolves with its exit code and captured output.
 *
 * Both pipes are drained (`stdout` too, not just `stderr`): the build prints a line per package and
 * per `pnpm install`, and a `spawn` pipe nobody reads fills at 64 KiB and blocks the writer -- which
 * here would be the child *while it holds the lock*. The bound is the same reasoning: a build that
 * hangs must fail the test, not wait forever while holding the lock against the other one.
 */
function build(timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolveExit) => {
    const child = spawn(process.execPath, [BUILD_SCRIPT], { cwd: CLIENT_DIR });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit({ code: -1, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolveExit({ code: -1, stdout, stderr: String(error) }); });
    child.on("exit", (code) => { clearTimeout(timer); resolveExit({ code, stdout, stderr }); });
  });
}

test("two concurrent plugin-package builds both succeed and leave complete packages", async (t) => {
  // An unbuilt or half-built tree is exactly what `pluginPackageReuseProblems` reports, so it is also
  // the right precondition to check before running the build twice for real.
  const notReady = pluginPackageReuseProblems();
  if (notReady.length > 0) {
    t.skip(`plugin packages are not built here (${notReady[0]}); run \`node ${BUILD_SCRIPT}\` first`);
    return;
  }

  // The launch is **coordinated**, not simultaneous: the first build is started and waited for until
  // it holds the lock, and only then is the second started. Two builds merely launched together can
  // miss each other (the schedule that avoids the destructive interleaving is the one that lets an
  // *unlocked* pair both succeed), so a bare "both exited 0" would pass with the lock removed. What
  // makes this a regression test is the assertion below that the second actually *waited*.
  let firstSettled = false;
  const first = build().then((result) => { firstSettled = true; return result; });
  const lockPath = pluginPackagesLockPath(PLUGINS_ROOT);
  const lockDeadline = Date.now() + 60_000;
  // Bounded, and short-circuited by the first build exiting: with no lock to take, this must report
  // "it never took the lock" promptly rather than sitting out the whole deadline.
  while (!existsSync(lockPath) && !firstSettled && Date.now() < lockDeadline) await new Promise((r) => setTimeout(r, 20));
  const firstResult = firstSettled ? await first : undefined;
  assert.ok(
    existsSync(lockPath),
    `the first build never took the lock at ${lockPath}`
    + (firstResult === undefined ? "" : `; it exited ${firstResult.code}:\n${firstResult.stderr}`),
  );
  const second = build();

  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.code, 0, `the first concurrent build failed:\n${a.stderr}`);
  assert.equal(b.code, 0, `the second concurrent build failed:\n${b.stderr}`);

  // This is the line the lock prints on contention, and the whole point: at least one build found the
  // other already holding it and waited rather than proceeding. Remove the lock and neither prints
  // it, however the schedules fall -- which is what makes this fail before the fix.
  const waited = /another plugin-package build holds the lock/.test(`${a.stdout}${b.stdout}`);
  assert.ok(waited, `neither build waited for the lock; the two ran concurrently:\n${a.stdout}\n---\n${b.stdout}`);

  // Both exited 0, and together they left a whole tree: every package is a manifest plus the frames
  // that manifest names. Either build alone would show that; two at once is what used to break it.
  assert.deepEqual(pluginPackageReuseProblems(), [], "the concurrent builds left a complete package tree");
});
