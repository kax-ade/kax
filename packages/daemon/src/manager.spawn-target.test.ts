import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}

describe("SessionManager spawn targets", () => {
  it("resolves target spawns, names legacy cwd spawns, and renames sessions", async () => {
    const fake = new FakeAdapter({ scripted: [] });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const out: DaemonEventMsg[] = [];
    const mgr = new SessionManager({
      registry,
      newId: seqIds(["s-1", "s-2"]),
      now: () => "T",
      resolveTarget: async () => ({ cwd: "/wt", projectId: "prj-1", worktreeId: "wt-1", ref: "feat/x" }),
    });
    mgr.onEvent((e) => out.push(e));

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", target: { kind: "worktree.existing", worktreeId: "wt-1" }, args: { adapterId: "fake" } });
    await flush();

    const targetCreated = out.find((e) => e.type === "session.lifecycle" && e.sessionId === "s-1" && e.change === "created");
    expect(targetCreated).toMatchObject({
      summary: { cwd: "/wt", projectId: "prj-1", worktreeId: "wt-1", name: "feat/x" },
    });

    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/p", args: { adapterId: "fake" } });
    await flush();

    const legacyCreated = out.find((e) => e.type === "session.lifecycle" && e.sessionId === "s-2" && e.change === "created");
    expect(legacyCreated).toMatchObject({ summary: { cwd: "/p", name: "p" } });

    mgr.handle({ type: "session.rename", sessionId: "s-2", name: "Renamed" });
    const renamed = out.filter((e) => e.type === "session.lifecycle" && e.sessionId === "s-2").at(-1);
    expect(renamed).toMatchObject({ change: "created", summary: { name: "Renamed" } });
  });
});
