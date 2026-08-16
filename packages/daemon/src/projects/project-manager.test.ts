import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ProjectManager } from "./project-manager.js";
import { VcsRegistry } from "../vcs/registry.js";
import { GitProvider } from "../vcs/git-provider.js";
import { NoneProvider } from "../vcs/none-provider.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) { await exec("git", args, { cwd }); }
const memStore = () => { let s: any[] = []; return { async load() { return s; }, async save(p: any[]) { s = p; } }; };
const counter = () => { let n = 1; return () => `id-${n++}`; };

let repo: string; let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadre-pm-"));
  repo = root;
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "t@t.t");
  await git(repo, "config", "user.name", "t");
  await writeFile(join(repo, "a.txt"), "1\n");
  await git(repo, "add", "."); await git(repo, "commit", "-m", "init");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("ProjectManager", () => {
  it("add project -> list -> create worktree -> list worktrees -> merge", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const replies: any[] = []; const ctx = { connectionId: "c1", reply: (e: any) => replies.push(e) };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo }, ctx);
    expect(events.some(e => e.type === "project.lifecycle" && e.change === "added")).toBe(true);
    const projectId = events.find(e => e.type === "project.lifecycle").project.projectId;
    await pm.handle({ type: "project.list" }, ctx);
    expect(replies.find(r => r.type === "project.list.result").projects.length).toBe(1);
    await pm.handle({ type: "worktree.create", projectId, ref: "feat/x", base: "main" }, ctx);
    expect(events.some(e => e.type === "worktree.lifecycle" && e.change === "created")).toBe(true);
    await pm.handle({ type: "worktree.list", projectId }, ctx);
    const worktrees = replies.find(r => r.type === "worktree.list.result").worktrees;
    expect(worktrees.length).toBe(2);
    const created = worktrees.find((w: any) => !w.isPrimary);
    await pm.handle({ type: "worktree.merge", worktreeId: created.worktreeId }, ctx);
    expect(events.some(e => e.type === "worktree.lifecycle" && e.change === "merged")).toBe(true);
  });

  it("resolves spawn targets through projects and worktrees", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const ctx = { connectionId: "c1", reply: (_e: any) => {} };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo }, ctx);
    const project = events.find(e => e.type === "project.lifecycle" && e.change === "added").project;

    const created = await pm.resolveSpawnTarget({ kind: "worktree.new", projectId: project.projectId, ref: "feat/x", base: "main" });
    expect(created.projectId).toBe(project.projectId);
    expect(created.ref).toBe("feat/x");
    expect(created.worktreeId).toBeTruthy();
    expect(created.cwd).toContain(join(root, "wts"));
    await expect(stat(created.cwd)).resolves.toBeTruthy();
    expect(events.some(e => e.type === "worktree.lifecycle" && e.change === "created" && e.worktree.worktreeId === created.worktreeId)).toBe(true);

    const primary = await pm.resolveSpawnTarget({ kind: "project", projectId: project.projectId });
    expect(primary.cwd).toBe(project.path);
    expect(primary.projectId).toBe(project.projectId);
  });

  it("starts and stops worktree watchers for worktree lifecycle", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const starts: string[] = [];
    const stops: string[] = [];
    const pm = new ProjectManager({
      vcs,
      store: memStore(),
      worktreeRoot: join(root, "wts"),
      newId: counter(),
      now: () => "t",
      createWatcher: ({ worktree }) => ({
        start: () => { starts.push(worktree.worktreeId); },
        stop: () => { stops.push(worktree.worktreeId); },
      }),
    });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const ctx = { connectionId: "c1", reply: (_e: any) => {} };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo }, ctx);
    const projectId = events.find(e => e.type === "project.lifecycle" && e.change === "added").project.projectId;

    await pm.handle({ type: "worktree.create", projectId, ref: "feat/watch", base: "main" }, ctx);
    const created = events.find(e => e.type === "worktree.lifecycle" && e.change === "created").worktree;
    expect(starts).toEqual([created.worktreeId]);

    await pm.handle({ type: "worktree.remove", worktreeId: created.worktreeId }, ctx);
    expect(stops).toEqual([created.worktreeId]);
  });

  /**
   * `knownWorktrees` is the daemon's filesystem grant list for worktrees (see `cli/src/host.ts`),
   * so what it holds is what a caller may read. A worktree that is gone must stop being one.
   */
  it("knows the worktrees it has seen, and forgets one that disappeared outside CADRE", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const ctx = { connectionId: "c1", reply: (_e: any) => {} };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo }, ctx);
    const projectId = events.find(e => e.type === "project.lifecycle" && e.change === "added").project.projectId;
    expect(pm.knownWorktrees()).toEqual([]); // nothing asked yet, so nothing granted

    await pm.handle({ type: "worktree.create", projectId, ref: "feat/x", base: "main" }, ctx);
    const created = events.find(e => e.type === "worktree.lifecycle" && e.change === "created").worktree;
    expect(pm.knownWorktrees().map((w) => w.worktreeId)).toContain(created.worktreeId);

    // Removed by git itself, with nothing routed through the manager.
    await git(repo, "worktree", "remove", "--force", created.path);
    await pm.handle({ type: "worktree.list", projectId }, ctx);
    expect(pm.knownWorktrees().map((w) => w.worktreeId)).not.toContain(created.worktreeId);
  }, 60_000);

  /**
   * Regression, issue #149 C9: `hydratePromise ??= this.registry.hydrate()` caches the *promise*,
   * so a rejected one is cached too. One transient `EACCES` on `~/.cadre/state.json` — a backup
   * tool holding the file, a laptop resuming before the disk is ready — and every project command
   * for the rest of the daemon's life failed with that same stale error, with a working file on
   * disk and a restart the only cure.
   *
   * A failure is not memoised: the next command tries again.
   */
  it("retries hydration after a failed load instead of caching the failure", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    let fail = true;
    const store = {
      async load() {
        if (fail) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return [];
      },
      async save() {},
    };
    const pm = new ProjectManager({ vcs, store, worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const replies: any[] = []; const ctx = { connectionId: "c1", reply: (e: any) => replies.push(e) };

    await pm.handle({ type: "project.list" }, ctx);
    expect(replies.some((r) => r.type === "project.list.result")).toBe(false);

    // The condition clears; the very next command must see it.
    fail = false;
    await pm.handle({ type: "project.list" }, ctx);
    expect(replies.find((r) => r.type === "project.list.result")?.projects).toEqual([]);
  });

  it("threads project.add requestId into project.lifecycle (added)", async () => {
    const vcs = new VcsRegistry(); vcs.register(new GitProvider()); vcs.register(new NoneProvider());
    const pm = new ProjectManager({ vcs, store: memStore(), worktreeRoot: join(root, "wts"), newId: counter(), now: () => "t", createWatcher: inertWatcher });
    const events: any[] = []; pm.onEvent((e) => events.push(e));
    const ctx = { connectionId: "c1", reply: (_e: any) => {} };
    await pm.handle({ type: "project.add", machineId: "m1", path: repo, requestId: "req-42" }, ctx);
    const added = events.find((e) => e.type === "project.lifecycle" && e.change === "added");
    expect(added.requestId).toBe("req-42");
  });
});

const inertWatcher = () => ({ start() {}, stop() {} });
