import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runProviderConformance } from "./conformance.js";
import { GitProvider } from "./git-provider.js";
import type { VcsProvider } from "./provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }

/**
 * **`EBADF: bad file descriptor, close` (#35): not reproduced, and here is what it is not.**
 *
 * Seen once on 2026-08-13 and not since, so the search is recorded rather than repeated. 150 runs
 * on win32 / Node 26.2.0 / Vitest 1.6.1 produced no `EBADF`: 60 of this file alone, 40 of the whole
 * `cadred` suite, 30 of the whole suite under `--pool=threads`, 20 more under `threads` while eight
 * sentinel descriptors were held open in every process and thread and polled every 25 ms - none
 * ever went bad - and 960 concurrent replays of the fixture lifecycle below (mkdtemp, init, commit,
 * worktree add/remove, writeFile, rm) outside Vitest entirely.
 *
 * What that leaves, given the reported syscall was `close`:
 *
 * *The teardown is not a `close` call site.* Node's async `rm` is `readdir`/`unlink`/`rmdir` -
 * `internal/fs/rimraf` contains no `close` at all, read on 26.2.0 - so "the temp dir was torn down
 * under an open handle" does not name a path that exists here. The only `close` this file reaches
 * is the one `fs.promises.writeFile` performs on the handle it opened itself, and that handle
 * cannot double-close itself: `FileHandle.close` returns early once `kFd === -1` and de-duplicates
 * through `kClosePromise`. So the descriptor *number* has to be invalidated by something that is
 * not that handle - a raw `fs.close(fd)` on the same number, or native code. `packages/daemon/src`
 * has no `openSync`, `closeSync` or raw-fd use anywhere, which leaves native code.
 *
 * *There is less native code in reach than there was.* The observation predates `pool: "forks"` by
 * two hours (#35 filed 16:14Z, #26 merged 18:28Z), so at the time all 61 files of this package ran
 * as worker threads sharing **one** process - one descriptor table, with node-pty's addon and
 * `node:sqlite` in it. Under `forks` this file gets a process of its own whose only non-Vitest code
 * is itself and the two modules it imports, and there is no addon among those. That is a plausible
 * mechanism rather than a demonstrated one - the sentinel runs above were the attempt to
 * demonstrate it, and caught nothing.
 *
 * If it does recur: keep the whole stack, and note the pool - a `threads` run is a different
 * machine from a `forks` one.
 */
async function gitFixtureFactory(provider: VcsProvider) {
  const root = await mkdtemp(join(tmpdir(), "cadre-git-conf-"));
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "t@t.t");
  await git(root, "config", "user.name", "t");
  await writeFile(join(root, "a.txt"), "1\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "init");
  return {
    provider,
    projectPath: root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

runProviderConformance(() => new GitProvider(), gitFixtureFactory);
