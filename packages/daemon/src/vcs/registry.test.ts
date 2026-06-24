import { describe, it, expect } from "vitest";
import { VcsRegistry } from "./registry.js";
import { NoneProvider } from "./none-provider.js";

const fakeGit = {
  kind: "git", refKind: "branch",
  capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  async detectRoot(path: string) { return path.includes("repo") ? { root: "/repo", defaultRef: "main" } : null; },
  async defaultRef() { return "main"; }, async health() { return "ok" as const; },
  async listWorktrees() { return []; }, async addWorktree() { return { ref: "x", path: "/x", isPrimary: false }; },
  async removeWorktree() {}, async status() { return { state: "clean" as const, changedFiles: 0 }; },
  async fileStatuses() { return []; }, async merge() { return { ok: true }; }, async currentRef() { return "main"; },
};

describe("VcsRegistry", () => {
  it("resolves by kind", () => {
    const r = new VcsRegistry(); r.register(fakeGit as any); r.register(new NoneProvider());
    expect(r.resolve("git")?.kind).toBe("git");
    expect(r.resolve("none")?.kind).toBe("none");
  });
  it("detect() returns the first provider (excluding none) whose detectRoot matches, else none", async () => {
    const r = new VcsRegistry(); r.register(fakeGit as any); r.register(new NoneProvider());
    const hit = await r.detect("/some/repo/dir");
    expect(hit.provider.kind).toBe("git");
    expect(hit.detect.root).toBe("/repo");
    const miss = await r.detect("/plain/dir");
    expect(miss.provider.kind).toBe("none");
  });
});
