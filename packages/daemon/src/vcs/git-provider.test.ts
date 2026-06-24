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
});
