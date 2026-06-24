import { describe, it, expect } from "vitest";
import { SessionSummary } from "./events.js";
import { ClientCommand } from "./commands.js";

describe("session naming", () => {
  it("SessionSummary carries optional name/projectId/worktreeId (additive)", () => {
    const base = { sessionId: "s1", machineId: "m1", vendor: "claude", cwd: "/p", status: "running", startedAt: "2026-06-21T00:00:00.000Z", lastSeq: -1 };
    // legacy summary (no new fields) still parses, name defaults
    const legacy = SessionSummary.parse(base);
    expect(legacy.name).toBe("");                 // default empty -> daemon fills it
    const full = SessionSummary.parse({ ...base, name: "feat/x", projectId: "prj-1", worktreeId: "wt-1" });
    expect(full.name).toBe("feat/x");
    expect(full.worktreeId).toBe("wt-1");
  });
  it("session.rename parses via the ClientCommand union", () => {
    expect(ClientCommand.parse({ type: "session.rename", sessionId: "s1", name: "My task" }).type).toBe("session.rename");
  });
  it("session.spawn accepts a worktree target and still accepts legacy cwd", () => {
    expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", cwd: "/p" }).type).toBe("session.spawn"); // legacy
    const t = ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "worktree.new", projectId: "prj-1", ref: "feat/x" } });
    expect((t as any).target.kind).toBe("worktree.new");
    expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "project", projectId: "prj-1" } }).type).toBe("session.spawn");
    expect(ClientCommand.parse({ type: "session.spawn", machineId: "m1", vendor: "claude", target: { kind: "worktree.existing", worktreeId: "wt-1" } }).type).toBe("session.spawn");
  });
});
