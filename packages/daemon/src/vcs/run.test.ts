import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./run.js";

let empty: string;
let savedPath: string | undefined;

beforeEach(async () => {
  empty = await mkdtemp(join(tmpdir(), "cadre-nogit-"));
  savedPath = process.env.PATH;
});
afterEach(async () => {
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  await rm(empty, { recursive: true, force: true });
});

describe("runGit", () => {
  // Regression, issue #149 C14: a spawn that never happened was reported as exit code 0.
  // `execFile`'s error for a missing binary carries `code: "ENOENT"` — a *string* — and
  // `typeof error.code === "number" ? error.code : 0` turned that into success. Every
  // `assertGitOk` then passed, so `git status` on a machine with no git said the worktree was
  // clean and `git worktree list` said there were no worktrees.
  it("reports a failed spawn as a non-zero exit", async () => {
    process.env.PATH = empty;
    const result = await runGit(empty, ["status", "--porcelain=v1"]);
    expect(result.code).not.toBe(0);
    // And says why, so the caller's error names the cause rather than an empty message.
    expect(`${result.stderr}`).toMatch(/ENOENT|spawn/i);
  });

  // The other half of the same defect: any non-numeric failure must not read as success.
  it("reports a real git failure as a non-zero exit", async () => {
    const result = await runGit(empty, ["rev-parse", "--show-toplevel"]);
    expect(result.code).not.toBe(0);
  });
});
