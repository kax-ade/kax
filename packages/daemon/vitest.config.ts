import { defineConfig } from "vitest/config";

/**
 * The VCS suites drive **real `git` subprocesses** against temporary repositories — init, commit,
 * worktree add, status — and on Windows each of those is tens of milliseconds of process creation.
 * `src/projects/worktree-manager.test.ts` and `src/vcs/git-provider.conformance.test.ts` each spend
 * ~6 s per file, which sits close enough to Vitest's 5 s per-test default that a loaded machine
 * pushes individual cases over it. They then fail as timeouts while passing in isolation, which
 * reads exactly like a real defect and costs time to dismiss.
 *
 * Raised rather than removed: a genuine hang still fails, just later. Keep it well below anything a
 * human would wait out, so a deadlock is still obvious.
 */
/**
 * **`forks`, because this package loads a native addon that cannot be unloaded safely.**
 *
 * `src/shell/*` drives node-pty, a Node-API addon that owns a pty, a libuv handle and a reader
 * thread. Under Vitest's default `threads` pool each test file runs in a worker *thread*, and when
 * that thread's Node-API environment is torn down while the addon still has a callback in flight,
 * the throw has nowhere to go: C++ turns it into `std::terminate`. The first CI run on ubuntu ended
 *
 *     ✓ src/shell/shell.live.test.ts  (3 tests) 234ms
 *     terminate called after throwing an instance of 'Napi::Error'
 *       what():
 *     Aborted (core dumped)                              # pnpm: Exit status 134
 *
 * — every one of the 716 tests green, and the process dead anyway. It never reproduced on Windows,
 * where the same addon takes a different path out.
 *
 * `forks` gives each file its own *process*, so the addon's teardown is an ordinary process exit and
 * a late throw can no longer abort a shared runtime. Nothing is skipped or retried to buy this: the
 * whole suite still runs, it just runs somewhere the addon can die safely. The cost is process
 * startup per file rather than thread startup.
 *
 * The VCS suites drive **real `git` subprocesses** against temporary repositories — init, commit,
 * worktree add, status — and on Windows each of those is tens of milliseconds of process creation.
 * `src/projects/worktree-manager.test.ts` and `src/vcs/git-provider.conformance.test.ts` each spend
 * ~6 s per file, which sits close enough to Vitest's 5 s per-test default that a loaded machine
 * pushes individual cases over it. They then fail as timeouts while passing in isolation, which
 * reads exactly like a real defect and costs time to dismiss.
 *
 * Raised rather than removed: a genuine hang still fails, just later. Keep it well below anything a
 * human would wait out, so a deadlock is still obvious.
 */
export default defineConfig({
  test: {
    pool: "forks",
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
