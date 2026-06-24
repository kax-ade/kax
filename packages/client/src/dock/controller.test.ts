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
  it("opens one session panel per sessionId and reuses on reopen", () => {
    const { host, panels, calls } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.openSession("s-2");
    c.openSession("s-1");
    expect([...panels.keys()].sort()).toEqual(["session:s-1", "session:s-2"]);
    expect(calls.filter((x) => x.startsWith("add:session:s-1"))).toHaveLength(1);
    expect(calls.filter((x) => x.startsWith("add:session:s-2"))).toHaveLength(1);
  });

  it("closeSession removes the matching session tab only", () => {
    const { host, panels } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.openSession("s-2");
    c.closeSession("s-1");
    expect(panels.has("session:s-1")).toBe(false);
    expect(panels.has("session:s-2")).toBe(true);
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

describe("DockController file placement", () => {
  it("splits a new files dock for the first file, never reusing the session group", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.recordActivation("session:s-1");
    c.openFile("s-1", "/p/a.ts");
    expect(groupOf.get("file:/p/a.ts")).not.toBe(groupOf.get("session:s-1"));
  });

  it("reuses the MRU non-session dock for later files", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.recordActivation("session:s-1");
    c.openFile("s-1", "/p/a.ts");
    c.recordActivation("file:/p/a.ts");
    c.openFile("s-1", "/p/b.ts");
    expect(groupOf.get("file:/p/b.ts")).toBe(groupOf.get("file:/p/a.ts"));
  });

  it("skips the session group even when it is most-recently-used", () => {
    const { host, groupOf } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1");
    c.openFile("s-1", "/p/a.ts");
    c.recordActivation("file:/p/a.ts");
    c.recordActivation("session:s-1"); // session is now MRU
    c.openFile("s-1", "/p/c.ts");
    expect(groupOf.get("file:/p/c.ts")).toBe(groupOf.get("file:/p/a.ts"));
  });
});

describe("DockController navigation history", () => {
  function setup() {
    const { host, calls } = fakeHost();
    const c = createDockController(host);
    c.openSession("s-1"); c.recordActivation("session:s-1");
    c.openFile("s-1", "/a"); c.recordActivation("file:/a");
    c.openFile("s-1", "/b"); c.recordActivation("file:/b");
    return { c, calls };
  }

  it("steps back and forward through activated tabs", () => {
    const { c, calls } = setup();
    expect(c.canGoBack()).toBe(true);
    expect(c.canGoForward()).toBe(false);
    c.back();
    expect(calls).toContain("active:file:/a");
    c.back();
    expect(calls).toContain("active:session:s-1");
    expect(c.canGoBack()).toBe(false);
    c.forward();
    expect(calls.at(-1)).toBe("active:file:/a"); // forward re-activated /a, not a no-op
    expect(c.canGoForward()).toBe(true);
  });

  it("does not record activations triggered by back/forward", () => {
    const { c } = setup();
    c.back(); // -> /a
    c.recordActivation("file:/a"); // dockview echo of the programmatic activation
    expect(c.canGoForward()).toBe(true); // still pointing mid-history, /b not truncated
  });

  it("truncates forward history when a new tab is opened after going back", () => {
    const { c } = setup();
    c.back(); // -> /a, /b is now ahead
    c.openFile("s-1", "/d"); c.recordActivation("file:/d");
    expect(c.canGoForward()).toBe(false); // /b was truncated
    c.back();
    c.back();
    expect(c.canGoBack()).toBe(false); // session, /a, /d only
  });

  it("prunes a closed tab from history and clamps the cursor", () => {
    const { c } = setup();
    c.closeTab("file:/b");
    expect(c.canGoForward()).toBe(false);
    c.back();
    expect(c.canGoBack()).toBe(false); // history is now [session, /a], cursor at /a -> back to session
  });
});
