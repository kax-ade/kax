import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { AgentAdapter } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";

// Minimal adapter with a chosen id, for testing resolution without a real vendor.
function stubAdapter(id: string): AgentAdapter {
  return {
    id,
    vendor: id.startsWith("codex") ? "codex" : "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      throw new Error("not used in registry tests");
    },
  };
}

describe("AdapterRegistry", () => {
  it("resolves a registered adapter by explicit id", () => {
    const fake = new FakeAdapter({ scripted: [] }); // id "fake", vendor "claude"
    const registry = new AdapterRegistry();
    registry.register(fake);
    expect(registry.resolve("claude", "fake")).toBe(fake);
  });

  it("falls back to the per-vendor default id", () => {
    const registry = new AdapterRegistry();
    const claude = stubAdapter("claude");
    const codexAppServer = stubAdapter("codex-app-server");
    registry.register(claude);
    registry.register(codexAppServer);
    expect(registry.resolve("claude")).toBe(claude);
    expect(registry.resolve("codex")).toBe(codexAppServer);
  });

  it("returns undefined when nothing resolves", () => {
    const registry = new AdapterRegistry();
    expect(registry.resolve("codex")).toBeUndefined();
    expect(registry.resolve("claude", "nope")).toBeUndefined();
  });
});
