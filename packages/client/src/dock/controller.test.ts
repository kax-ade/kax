import { describe, it, expect, vi } from "vitest";
import { createDockController } from "./controller.js";
import type { DockHost, DockPanelRef } from "./host.js";

function fakeHost() {
  const panels = new Map<string, DockPanelRef & { params: Record<string, unknown> }>();
  const calls: string[] = [];
  const host: DockHost = {
    addPanel: ({ id, params }) => {
      const ref = {
        id, params: { ...params },
        setActive: vi.fn(() => calls.push(`active:${id}`)),
        update: (p: Record<string, unknown>) => { ref.params = { ...ref.params, ...p }; calls.push(`update:${id}`); },
      };
      panels.set(id, ref); calls.push(`add:${id}`); return ref;
    },
    removePanel: (id) => { panels.delete(id); calls.push(`remove:${id}`); },
    getPanel: (id) => panels.get(id),
    toJSON: () => ({ panels: [...panels.keys()] }),
    fromJSON: vi.fn(),
  };
  return { host, panels, calls };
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
    expect(calls.filter((x) => x === "add:file:/p/a.ts")).toHaveLength(1);
    c.closeTab("file:/p/a.ts");
    expect(panels.has("file:/p/a.ts")).toBe(false);
  });
});
