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
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
