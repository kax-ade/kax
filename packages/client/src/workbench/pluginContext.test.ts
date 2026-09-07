import { describe, expect, it } from "vitest";
import { pluginScopeKey, samePluginScope, validPluginScope } from "./pluginContext.js";

describe("validPluginScope", () => {
  it("accepts every level of the chain", () => {
    expect(validPluginScope({})).toBe(true);
    expect(validPluginScope({ machineId: "m" })).toBe(true);
    expect(validPluginScope({ machineId: "m", workspacePath: "/p", contextId: "local" })).toBe(true);
    expect(validPluginScope({ machineId: "m", sessionId: "s" })).toBe(true);
    // A session instance carries its directory too -- no longer "exactly one of".
    expect(validPluginScope({ machineId: "m", workspacePath: "/p", sessionId: "s" })).toBe(true);
  });

  it("refuses a broken chain and an empty connection", () => {
    expect(validPluginScope({ sessionId: "s" })).toBe(false);
    expect(validPluginScope({ workspacePath: "/p" })).toBe(false);
    expect(validPluginScope({ machineId: "m", contextId: " " })).toBe(false);
  });
});

describe("pluginScopeKey", () => {
  it("keeps the layout earlier builds stored Asset Studio documents under", () => {
    // These two literals are what `studioWorkspaceBridge.ts` wrote to IndexedDB before scope
    // levels existed. Changing them orphans every saved draft.
    expect(pluginScopeKey({ machineId: "m", sessionId: "s" })).toBe(JSON.stringify(["", "m", "session", "s"]));
    expect(pluginScopeKey({ contextId: "local", machineId: "m", workspacePath: "/p" })).toBe(JSON.stringify(["local", "m", "project", "/p"]));
  });

  it("keys a session instance by its session even when it carries its directory", () => {
    expect(pluginScopeKey({ machineId: "m", workspacePath: "/p", sessionId: "s" })).toBe(pluginScopeKey({ machineId: "m", sessionId: "s" }));
  });

  it("distinguishes the two new levels", () => {
    expect(pluginScopeKey({ machineId: "m" })).toBe(JSON.stringify(["", "m", "machine", ""]));
    expect(pluginScopeKey({})).toBe(JSON.stringify(["", "", "app", ""]));
  });
});

describe("samePluginScope", () => {
  it("compares the anchors and the connection", () => {
    expect(samePluginScope({ machineId: "m", sessionId: "s", contextId: "local" }, { machineId: "m", sessionId: "s", contextId: "local" })).toBe(true);
    expect(samePluginScope({ machineId: "m", sessionId: "s" }, { machineId: "m", sessionId: "s", contextId: "local" })).toBe(false);
    expect(samePluginScope({ machineId: "m", sessionId: "s" }, { machineId: "n", sessionId: "s" })).toBe(false);
  });
});
