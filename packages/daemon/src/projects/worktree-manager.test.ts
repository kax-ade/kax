import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProjectInfo } from "@cadre/protocol";
import { WorktreeManager } from "./worktree-manager.js";
import { GitProvider } from "../vcs/git-provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }
const caps = { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } as const;

let repo: string; let root: string; let project: ProjectInfo; let n: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadre-wm-"));
  repo = root;
  n = 1;
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "t@t.t");
  await git(repo, "config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "1\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "init");
  project = {
    projectId: "prj-1", machineId: "m1", name: "repo", path: repo,
    vcs: { kind: "git", capabilities: caps, refKind: "branch" },
    defaultRef: "main", health: "ok",
  };
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("WorktreeManager", () => {
  it("creates a worktree under worktreeRoot and lists it with status", async () => {
    const wm = new WorktreeManager({ provider: new GitProvider(), worktreeRoot: join(root, "wts"), newId: () => `wt-${n++}`, now: () => "2026-06-21T00:00:00.000Z" });
    const wt = await wm.create(project, "feat/x", "main");
    expect(wt.path.startsWith(join(root, "wts"))).toBe(true);
    const all = await wm.list(project);
    expect(all.some((w) => w.ref.includes("feat/x"))).toBe(true);
    expect(all.find((w) => w.isPrimary)).toBeTruthy();
  });
  it("refuses to remove the primary worktree", async () => {
    const wm = new WorktreeManager({ provider: new GitProvider(), worktreeRoot: join(root, "wts"), newId: () => `wt-${n++}`, now: () => "2026-06-21T00:00:00.000Z" });
    const all = await wm.list(project); const primary = all.find((w) => w.isPrimary)!;
    await expect(wm.remove(project, primary.worktreeId)).rejects.toThrow();
  });
});
