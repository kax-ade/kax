import { describe, it, expect } from "vitest";
import { DaemonEvent } from "./events.js";

const caps = { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false };
const project = { projectId: "prj-1", machineId: "m1", name: "api", path: "/p", vcs: { kind: "git", capabilities: caps, refKind: "branch" }, defaultRef: "main", health: "ok" };
const status = { state: "clean", changedFiles: 0 };
const worktree = { worktreeId: "wt-1", projectId: "prj-1", ref: "main", path: "/p", isPrimary: true, status, lastActivityAt: "2026-06-21T00:00:00.000Z" };

describe("vcs events", () => {
  it("parses project + worktree events via the DaemonEvent union", () => {
    expect(DaemonEvent.parse({ type: "project.list.result", projects: [project] }).type).toBe("project.list.result");
    expect(DaemonEvent.parse({ type: "project.lifecycle", change: "added", project }).type).toBe("project.lifecycle");
    expect(DaemonEvent.parse({ type: "worktree.list.result", projectId: "prj-1", worktrees: [worktree] }).type).toBe("worktree.list.result");
    expect(DaemonEvent.parse({ type: "worktree.lifecycle", change: "created", worktree }).type).toBe("worktree.lifecycle");
    expect(DaemonEvent.parse({ type: "worktree.status", worktreeId: "wt-1", status, files: [{ path: "a.ts", status: "modified" }] }).type).toBe("worktree.status");
  });
});
