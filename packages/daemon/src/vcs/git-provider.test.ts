import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GitProvider } from "./git-provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }

let repo: string; let root: string; const p = new GitProvider();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadre-git-"));
  repo = root;
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "t@t.t");
  await git(repo, "config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "1\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "init");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("GitProvider", () => {
  it("detects the repo root", async () => {
    const d = await p.detectRoot(repo);
    expect(d?.root).toBe(repo);
    expect(await p.detectRoot(tmpdir())).not.toBe(repo); // a non-repo path won't return this repo
  });

  it("lists the primary worktree, adds + removes a linked worktree", async () => {
    const before = await p.listWorktrees(repo);
    expect(before.length).toBe(1);
    expect(before[0].isPrimary).toBe(true);
    const dest = join(root, "..", `wt-${Date.now()}`);
    const wt = await p.addWorktree({ projectPath: repo, ref: "feat/x", base: "main", dest });
    expect(wt.ref).toContain("feat/x");
    expect((await p.listWorktrees(repo)).length).toBe(2);
    await p.removeWorktree({ projectPath: repo, worktreePath: dest, ref: "feat/x", deleteRef: true });
    expect((await p.listWorktrees(repo)).length).toBe(1);
  });

  it("reports clean then dirty status with a changed-file count", async () => {
    expect((await p.status(repo)).state).toBe("clean");
    await writeFile(join(repo, "a.txt"), "2\n");
    const s = await p.status(repo);
    expect(s.state).toBe("dirty");
    expect(s.changedFiles).toBe(1);
    const files = await p.fileStatuses(repo);
    expect(files.find((f) => f.path === "a.txt")?.status).toBe("modified");
  });

  it("merges a clean branch into main", async () => {
    const dest = join(root, "..", `wt-m-${Date.now()}`);
    await p.addWorktree({ projectPath: repo, ref: "feat/y", base: "main", dest });
    await writeFile(join(dest, "b.txt"), "x\n");
    await git(dest, "add", "."); await git(dest, "commit", "-m", "add b");
    const res = await p.merge({ projectPath: repo, worktreePath: dest, ref: "feat/y", into: "main" });
    expect(res.ok).toBe(true);
  });

  // Regression, issue #149 C13: `git status --porcelain=v1` without `-z` quotes any path git
  // considers unusual — a space is enough — and octal-escapes non-ASCII. Reading the path with
  // `line.slice(3)` then hands every consumer a name with the quotes still in it, and one that
  // does not exist on disk for anything outside ASCII.
  it("reports paths containing spaces and non-ASCII verbatim", async () => {
    await writeFile(join(repo, "d e.txt"), "x\n");
    await writeFile(join(repo, "naïve.txt"), "y\n");
    const files = await p.fileStatuses(repo);
    const paths = files.map((f) => f.path);
    expect(paths).toContain("d e.txt");
    expect(paths).toContain("naïve.txt");
    expect(paths.some((path) => path.startsWith("\""))).toBe(false);
  });

  // Regression, issue #149 C13: in a rename the destination is what a viewer needs, and the
  // quoted `a.txt -> "b c.txt"` form makes `split(" -> ")` a guess about a filename that may
  // itself contain ` -> `. The `-z` form carries the two paths as separate NUL-terminated
  // fields, so neither the count nor the destination is a parse of a human-readable line.
  it("reports the destination of a rename whose path contains a space", async () => {
    await git(repo, "mv", "a.txt", "b c.txt");
    const files = await p.fileStatuses(repo);
    expect(files).toEqual([{ path: "b c.txt", status: "renamed" }]);
    expect((await p.status(repo)).changedFiles).toBe(1);
  });

  // Regression, issue #149 C15: conflict detection matched the word `CONFLICT` in git's own
  // prose. `merge.verbosity=0` is an ordinary user setting that suppresses exactly that line
  // while still failing the merge, and a translated git never prints the English word at all.
  // Either way the branch is not taken, `git merge --abort` never runs, and the worktree is
  // left mid-merge with an unmerged index.
  it("detects a conflict, and aborts, when git does not print the word CONFLICT", async () => {
    await git(repo, "config", "merge.verbosity", "0");
    await git(repo, "checkout", "-q", "-b", "feat/c");
    await writeFile(join(repo, "c.txt"), "feat\n");
    await git(repo, "add", "."); await git(repo, "commit", "-m", "feat c");
    await git(repo, "checkout", "-q", "main");
    await writeFile(join(repo, "c.txt"), "main\n");
    await git(repo, "add", "."); await git(repo, "commit", "-m", "main c");

    const res = await p.merge({ projectPath: repo, worktreePath: repo, ref: "feat/c", into: "main" });
    expect(res.ok).toBe(false);
    expect(res.conflict).toBe(true);
    // Aborted: nothing is left half-merged for the next command to trip over.
    const { stdout } = await exec("git", ["ls-files", "-u"], { cwd: repo });
    expect(stdout.trim()).toBe("");
  });
});
