import { execFile } from "node:child_process";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function runGit(cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      // A spawn that never happened has no stderr of its own, so the reason is taken from the
      // error. Without this an absent `git` produces an empty message and `assertGitOk` throws
      // `git status failed:` with nothing after the colon.
      const detail = error && stderr.trim() === "" ? error.message : stderr;
      resolve({ stdout, stderr: detail, code: exitCode(error) });
    });
  });
}

/**
 * The exit status of a run, where "did not run" counts as failure.
 *
 * `execFile`'s error carries `code` as a **string** when the spawn itself failed — `ENOENT` on a
 * machine with no `git`, `EACCES` on one where it is not executable — and carries none at all when
 * the child was killed by a signal. Reading `typeof code === "number" ? code : 0` mapped both of
 * those onto *success*, so every `assertGitOk` passed and a machine without git reported clean
 * worktrees and empty worktree lists instead of an error naming the missing binary.
 *
 * 1 for anything that is not a numeric exit status, which is what `p4-run.ts` has always done; the
 * two runners disagreeing on this was half the defect.
 */
function exitCode(error: (Error & { code?: string | number | null }) | null): number {
  if (!error) return 0;
  return typeof error.code === "number" && error.code !== 0 ? error.code : 1;
}
