import { describe, it, expect, vi } from "vitest";
import { createDockController } from "./controller.js";
import type { DockHost, DockPanelRef } from "./host.js";

function fakeHost() {
  const panels = new Map<string, DockPanelRef & { params: Record<string, unknown>; title: string }>();
  const groupOf = new Map<string, string>();
  let groupSeq = 0;
  const calls: string[] = [];
  const host: DockHost = {
    addPanel: ({ id, params, title, position }) => {
      // Simplification: only referenceGroup reuses a group; referencePanel always mints a new one.
      const gid = position?.referenceGroup ?? `g${groupSeq++}`;
      groupOf.set(id, gid);
      const ref = {
        id, params: { ...params },
        title: title ?? "",
        setActive: vi.fn(() => calls.push(`active:${id}`)),
        update: (p: Record<string, unknown>) => { ref.params = { ...ref.params, ...p }; calls.push(`update:${id}`); },
        setTitle: (t: string) => { ref.title = t; },
      };
      panels.set(id, ref); calls.push(`add:${id}@${gid}`); return ref;
    },
    removePanel: (id) => { panels.delete(id); groupOf.delete(id); calls.push(`remove:${id}`); },
    getPanel: (id) => panels.get(id),
    panels: () => [...panels.values()],
    groupIdOf: (id) => groupOf.get(id),
    groupIds: () => [...new Set(groupOf.values())],
    toJSON: () => ({ panels: [...panels.keys()] }),
    fromJSON: vi.fn(),
  };
  return { host, panels, calls, groupOf };
}

describe("DockController", () => {
  it("opens a single session panel and reuses it (one session at a time)", () => {
    const { host, panels, calls } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    expect(panels.get("session")?.params.sessionId).toBe("s-1");
    c.openSession("s-2");
    expect([...panels.keys()].filter((k) => k === "session")).toHaveLength(1);
    expect(panels.get("session")?.params.sessionId).toBe("s-2");
    expect(calls).toContain("update:session");
  });

  it("opens one file panel per path and focuses existing on reopen", () => {
    const { host, panels, calls } = fakeHost();
    const c = createDockController(host);
    c.openFile("s-1", "/p/a.ts");
    c.openFile("s-1", "/p/a.ts");
    expect([...panels.keys()]).toEqual(["file:/p/a.ts"]);
    expect(calls.filter((x) => x.startsWith("add:file:/p/a.ts@"))).toHaveLength(1);
    c.closeTab("file:/p/a.ts");
    expect(panels.has("file:/p/a.ts")).toBe(false);
  });

  it("labels file tabs JetBrains-style and re-collapses on close", () => {
    const { host, panels } = fakeHost();
    const c = createDockController(host);
    c.openFile("s", "/proj/src/index.ts");
    expect(panels.get("file:/proj/src/index.ts")?.title).toBe("index.ts");
    c.openFile("s", "/proj/lib/index.ts");
    expect(panels.get("file:/proj/src/index.ts")?.title).toBe("src/index.ts");
    expect(panels.get("file:/proj/lib/index.ts")?.title).toBe("lib/index.ts");
    c.closeTab("file:/proj/lib/index.ts");
    expect(panels.get("file:/proj/src/index.ts")?.title).toBe("index.ts");
  });
});
