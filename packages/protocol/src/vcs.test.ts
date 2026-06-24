import { describe, it, expect } from "vitest";
import { VcsCapabilities, VcsDescriptor, WorktreeStatus, WorktreeInfo, ProjectInfo, FileEntryStatus } from "./vcs.js";

const caps = {
  isolation: "worktree", branches: true, aheadBehind: true,
  merge: true, fileStatus: true, stage: true, needsConnection: false,
};

describe("vcs entities", () => {
  it("validates VcsCapabilities", () => {
    expect(VcsCapabilities.parse(caps).isolation).toBe("worktree");
    expect(VcsCapabilities.safeParse({ ...caps, isolation: "bogus" }).success).toBe(false);
  });

  it("validates a git VcsDescriptor", () => {
    const d = VcsDescriptor.parse({ kind: "git", capabilities: caps, refKind: "branch" });
    expect(d.kind).toBe("git");
    expect(d.config).toBeUndefined();
  });

  it("validates WorktreeStatus with optional divergence", () => {
    expect(WorktreeStatus.parse({ state: "clean", changedFiles: 0 }).ahead).toBeUndefined();
    expect(WorktreeStatus.parse({ state: "dirty", changedFiles: 3, ahead: 2, behind: 0 }).ahead).toBe(2);
  });

  it("validates a WorktreeInfo and ProjectInfo", () => {
    const status = { state: "clean", changedFiles: 0 };
    const wt = WorktreeInfo.parse({
      worktreeId: "wt-1", projectId: "prj-1", ref: "main", path: "/p",
      isPrimary: true, status, lastActivityAt: "2026-06-21T00:00:00.000Z",
    });
    expect(wt.isPrimary).toBe(true);
    const prj = ProjectInfo.parse({
      projectId: "prj-1", machineId: "m1", name: "api", path: "/p",
      vcs: { kind: "git", capabilities: caps, refKind: "branch" },
      defaultRef: "main", health: "ok",
    });
    expect(prj.health).toBe("ok");
  });

  it("FileEntryStatus enum round-trips", () => {
    expect(FileEntryStatus.parse("modified")).toBe("modified");
    expect(FileEntryStatus.safeParse("nope").success).toBe(false);
  });
});
