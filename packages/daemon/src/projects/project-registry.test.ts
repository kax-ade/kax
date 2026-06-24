import { describe, it, expect } from "vitest";
import { ProjectRegistry } from "./project-registry.js";
import { VcsRegistry } from "../vcs/registry.js";
import { NoneProvider } from "../vcs/none-provider.js";

const fakeGit = {
  kind: "git", refKind: "branch",
  capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  async detectRoot(path: string) { return path.includes("repo") ? { root: "/repo", defaultRef: "main" } : null; },
  async defaultRef() { return "main"; }, async health() { return "ok" as const; },
  async listWorktrees() { return []; }, async addWorktree() { return { ref: "x", path: "/x", isPrimary: false }; },
  async removeWorktree() {}, async status() { return { state: "clean" as const, changedFiles: 0 }; },
  async fileStatuses() { return []; }, async merge() { return { ok: true }; }, async currentRef() { return "main"; },
} as any;
const memStore = () => { let s: any[] = []; return { async load() { return s; }, async save(p: any[]) { s = p; } }; };

describe("ProjectRegistry", () => {
  it("adds a git project (detected), persists, lists, removes", async () => {
    const vcs = new VcsRegistry(); vcs.register(fakeGit); vcs.register(new NoneProvider());
    const store = memStore();
    const reg = new ProjectRegistry({ vcs, store, newId: () => "prj-1", now: () => "2026-06-21T00:00:00.000Z" });
    await reg.hydrate();
    const prj = await reg.add("m1", "/home/repo");
    expect(prj.vcs.kind).toBe("git");
    expect(reg.list().map((p) => p.projectId)).toEqual(["prj-1"]);
    expect((await store.load()).length).toBe(1); // persisted
    await reg.remove("prj-1");
    expect(reg.list()).toEqual([]);
  });
  it("adds a plain dir as the none provider", async () => {
    const vcs = new VcsRegistry(); vcs.register(fakeGit); vcs.register(new NoneProvider());
    const reg = new ProjectRegistry({ vcs, store: memStore(), newId: () => "prj-2", now: () => "t" });
    await reg.hydrate();
    const prj = await reg.add("m1", "/plain/dir");
    expect(prj.vcs.kind).toBe("none");
    expect(prj.vcs.capabilities.branches).toBe(false);
  });
});
