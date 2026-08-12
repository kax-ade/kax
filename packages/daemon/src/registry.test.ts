import { describe, it, expect } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import type { AgentAdapter } from "@cadre/adapter";
import type { SessionMode, Vendor } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";

// Minimal adapter with a chosen id, for testing resolution without a real vendor.
function stubAdapter(
  id: string,
  vendor: Vendor = id.startsWith("codex") ? "codex" : "claude",
  mode?: SessionMode,
): AgentAdapter {
  return {
    id,
    vendor,
    capabilities: { interactiveApprovals: true, ...(mode === undefined ? {} : { mode }) },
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

  it("reports sorted distinct available vendors", () => {
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("claude"));
    registry.register(stubAdapter("codex-app-server"));
    expect(registry.availableVendors()).toEqual(["claude", "codex"]);
  });

  it("reports no available vendors for an empty registry", () => {
    expect(new AdapterRegistry().availableVendors()).toEqual([]);
  });

  it("deduplicates adapters with the same vendor", () => {
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("codex-app-server", "codex"));
    registry.register(stubAdapter("codex-sdk", "codex"));
    expect(registry.availableVendors()).toEqual(["codex"]);
  });
});

describe("resolving by mode (design §4.1 T1)", () => {
  function twoModes(): { registry: AdapterRegistry; sdk: AgentAdapter; pty: AgentAdapter } {
    const registry = new AdapterRegistry();
    const sdk = stubAdapter("claude");
    const pty = stubAdapter("claude-pty", "claude", "pty");
    registry.register(sdk);
    registry.register(pty);
    return { registry, sdk, pty };
  }

  it("finds the adapter that can execute a mode without being told its id", () => {
    // The whole point: a conversation bound in `sdk` mode carries no `adapterId`, so a rebind to
    // `pty` has nothing to pin. Resolving by vendor alone would hand back the sdk adapter.
    const { registry, sdk, pty } = twoModes();
    expect(registry.resolveForMode("claude", "pty")).toBe(pty);
    expect(registry.resolveForMode("claude", "sdk")).toBe(sdk);
  });

  it("treats an adapter with no declared mode as sdk", () => {
    const registry = new AdapterRegistry();
    const legacy = stubAdapter("claude");
    registry.register(legacy);
    expect(registry.resolveForMode("claude", "sdk")).toBe(legacy);
    expect(registry.modesFor("claude")).toEqual(["sdk"]);
  });

  it("honours a pinned id that can do the job", () => {
    const registry = new AdapterRegistry();
    const first = stubAdapter("pty-a", "claude", "pty");
    const second = stubAdapter("pty-b", "claude", "pty");
    registry.register(first);
    registry.register(second);
    expect(registry.resolveForMode("claude", "pty", "pty-b")).toBe(second);
    // With nothing pinned, registration order decides.
    expect(registry.resolveForMode("claude", "pty")).toBe(first);
  });

  it("ignores a pinned id that cannot, rather than refusing a mode the daemon has", () => {
    // The pin names the conversation's default adapter, not the mode this rebind is asking for.
    const { registry, pty } = twoModes();
    expect(registry.resolveForMode("claude", "pty", "claude")).toBe(pty);
  });

  it("never crosses vendors", () => {
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("claude-pty", "claude", "pty"));
    expect(registry.resolveForMode("codex", "pty")).toBeUndefined();
  });

  it("reports the modes a vendor can be run in, so a refusal can name them", () => {
    const { registry } = twoModes();
    expect(registry.modesFor("claude")).toEqual(["pty", "sdk"]);
    expect(registry.modesFor("codex")).toEqual([]);
  });

  it("advertises every (vendor, mode) it can execute, which a Vendor[] cannot express", () => {
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("claude-pty", "claude", "pty"));
    registry.register(stubAdapter("claude", "claude"));
    registry.register(stubAdapter("codex-app-server", "codex"));
    expect(registry.availableAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "claude", mode: "sdk" },
      { vendor: "codex", mode: "sdk" },
    ]);
    // The per-machine fact no client-side constant can know: this daemon's node-pty failed to load,
    // so there is no PTY adapter and `capabilities: ["claude"]` would look identical to the healthy
    // one above.
    const degraded = new AdapterRegistry();
    degraded.register(stubAdapter("claude", "claude"));
    expect(degraded.availableVendors()).toEqual(registry.availableVendors().filter((v) => v === "claude"));
    expect(degraded.availableAdapters()).toEqual([{ vendor: "claude", mode: "sdk" }]);
  });

  it("deduplicates and sorts, so the advertisement does not change with registration order", () => {
    // A client diffing machine records must not see a change because a map iterated differently.
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("codex-app-server", "codex"));
    registry.register(stubAdapter("claude-pty-b", "claude", "pty"));
    registry.register(stubAdapter("claude-pty-a", "claude", "pty"));
    expect(registry.availableAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "codex", mode: "sdk" },
    ]);
    expect(new AdapterRegistry().availableAdapters()).toEqual([]);
  });
});
