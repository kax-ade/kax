import { describe, it, expect } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import type { VcsProvider } from "../vcs/provider.js";
import { WorktreeWatcher } from "./worktree-watcher.js";

const project: ProjectInfo = {
  projectId: "prj-1",
  machineId: "m1",
  name: "repo",
  path: "/repo",
  vcs: {
    kind: "test",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: false, needsConnection: false },
    config: { token: "cfg" },
  },
  defaultRef: "main",
  health: "ok",
};

const worktree: WorktreeInfo = {
  worktreeId: "wt-1",
  projectId: "prj-1",
  ref: "feat/x",
  path: "/repo-wt",
  isPrimary: false,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "t",
};

function provider(fileStatus = true): VcsProvider {
  return {
    kind: "test",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus, stage: false, needsConnection: false },
    async detectRoot() { return null; },
    async defaultRef() { return "main"; },
    async health() { return "ok"; },
    async listWorktrees() { return []; },
    async addWorktree() { return { ref: "feat/x", path: "/repo-wt", isPrimary: false }; },
    async removeWorktree() {},
    async status(path, base, config) {
      expect(path).toBe("/repo-wt");
      expect(base).toBe("main");
      expect(config).toEqual({ token: "cfg" });
      return { state: "dirty", changedFiles: 1, ahead: 1, behind: 0 };
    },
    async fileStatuses(path, config) {
      expect(path).toBe("/repo-wt");
      expect(config).toEqual({ token: "cfg" });
      return [{ path: "a.ts", status: "modified" }];
    },
    async merge() { return { ok: true }; },
    async currentRef() { return "feat/x"; },
  };
}

describe("WorktreeWatcher", () => {
  it("refresh emits a worktree.status event with file statuses", async () => {
    const events: any[] = [];
    const watcher = new WorktreeWatcher({ provider: provider(), project, worktree, onStatus: (event) => events.push(event) });

    await watcher.refresh();

    expect(events).toEqual([
      {
        type: "worktree.status",
        worktreeId: "wt-1",
        status: { state: "dirty", changedFiles: 1, ahead: 1, behind: 0 },
        files: [{ path: "a.ts", status: "modified" }],
      },
    ]);
  });

  it("omits files when the provider does not support file status", async () => {
    const events: any[] = [];
    const watcher = new WorktreeWatcher({ provider: provider(false), project, worktree, onStatus: (event) => events.push(event) });

    await watcher.refresh();

    expect(events[0]).toEqual({
      type: "worktree.status",
      worktreeId: "wt-1",
      status: { state: "dirty", changedFiles: 1, ahead: 1, behind: 0 },
    });
  });
});
