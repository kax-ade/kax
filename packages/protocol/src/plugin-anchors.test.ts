import { describe, expect, it } from "vitest";
import { minPluginLevel, pluginLevelAtLeast, pluginLevelOf, samePluginAnchors, truncatePluginAnchors } from "./plugin-anchors.js";

describe("pluginLevelOf", () => {
  it("reads the deepest link present", () => {
    expect(pluginLevelOf({})).toBe("app");
    expect(pluginLevelOf({ machineId: "m" })).toBe("machine");
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p" })).toBe("project");
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p", sessionId: "s" })).toBe("session");
    // An older client's session call carries no directory; the session's own cwd is authoritative.
    expect(pluginLevelOf({ machineId: "m", sessionId: "s" })).toBe("session");
  });

  it("refuses a link without its machine, and empty links", () => {
    expect(pluginLevelOf({ workspacePath: "/p" })).toBeUndefined();
    expect(pluginLevelOf({ sessionId: "s" })).toBeUndefined();
    expect(pluginLevelOf({ machineId: " " })).toBeUndefined();
    expect(pluginLevelOf({ machineId: "m", workspacePath: "" })).toBeUndefined();
    expect(pluginLevelOf({ machineId: "m", workspacePath: "/p", sessionId: "" })).toBeUndefined();
  });

  it("ignores fields that are not links", () => {
    expect(pluginLevelOf({ machineId: "m", contextId: "local", pluginId: "x" } as never)).toBe("machine");
  });
});

describe("pluginLevelAtLeast and minPluginLevel", () => {
  it("orders app < machine < project < session", () => {
    expect(pluginLevelAtLeast("session", "project")).toBe(true);
    expect(pluginLevelAtLeast("project", "session")).toBe(false);
    expect(pluginLevelAtLeast("app", "app")).toBe(true);
    expect(minPluginLevel("session", "project")).toBe("project");
    expect(minPluginLevel("machine", "project")).toBe("machine");
  });
});

describe("truncatePluginAnchors", () => {
  const full = { machineId: "m", workspacePath: "/p", sessionId: "s" };

  it("drops the links below the level", () => {
    expect(truncatePluginAnchors(full, "session")).toEqual(full);
    expect(truncatePluginAnchors(full, "project")).toEqual({ machineId: "m", workspacePath: "/p" });
    expect(truncatePluginAnchors(full, "machine")).toEqual({ machineId: "m" });
    expect(truncatePluginAnchors(full, "app")).toEqual({});
  });

  it("never adds a link", () => {
    expect(truncatePluginAnchors({ machineId: "m" }, "session")).toEqual({ machineId: "m" });
  });

  it("returns only the three links, never a caller's other fields", () => {
    expect(truncatePluginAnchors({ ...full, contextId: "local" } as never, "session")).toEqual(full);
  });
});

describe("samePluginAnchors", () => {
  it("compares the three links and nothing else", () => {
    expect(samePluginAnchors({ machineId: "m", sessionId: "s" }, { machineId: "m", sessionId: "s", extra: 1 } as never)).toBe(true);
    expect(samePluginAnchors({ machineId: "m" }, { machineId: "n" })).toBe(false);
    expect(samePluginAnchors({ machineId: "m", workspacePath: "/p" }, { machineId: "m" })).toBe(false);
  });
});
