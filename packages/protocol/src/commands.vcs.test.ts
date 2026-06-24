import { describe, it, expect } from "vitest";
import { ClientCommand } from "./commands.js";

describe("vcs commands", () => {
  it("parses project + worktree commands via the ClientCommand union", () => {
    const samples = [
      { type: "project.list" },
      { type: "project.add", machineId: "m1", path: "/repo" },
      { type: "project.remove", projectId: "prj-1" },
      { type: "project.reconnect", projectId: "prj-1" },
      { type: "worktree.list", projectId: "prj-1" },
      { type: "worktree.create", projectId: "prj-1", ref: "feat/x" },
      { type: "worktree.remove", worktreeId: "wt-1" },
      { type: "worktree.merge", worktreeId: "wt-1" },
      { type: "worktree.openReview", worktreeId: "wt-1" },
    ];
    for (const s of samples) expect(ClientCommand.parse(s).type).toBe(s.type);
  });
});
