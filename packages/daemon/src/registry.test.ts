import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import type { AdapterAvailability, AgentAdapter } from "./adapter/index.js";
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
    expect(registry.supportedVendors()).toEqual(["claude", "codex"]);
  });

  it("reports no available vendors for an empty registry", () => {
    expect(new AdapterRegistry().availableVendors()).toEqual([]);
    expect(new AdapterRegistry().supportedVendors()).toEqual([]);
  });

  it("deduplicates adapters with the same vendor", () => {
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("codex-app-server", "codex"));
    registry.register(stubAdapter("codex-sdk", "codex"));
    expect(registry.availableVendors()).toEqual(["codex"]);
  });
});

/**
 * *Supported* is not *available*, and reporting the first as the second is what `cadre daemon status`
 * did: `vendors claude, codex` on a machine with neither CLI installed — read by someone working out
 * why their spawn failed, and sending them to look somewhere else.
 */
describe("what this machine can actually run", () => {
  /** An adapter whose program is missing, with the resolver's own sentence as the reason. */
  function absent(id: string, vendor: Vendor, reason: string, mode?: SessionMode): AgentAdapter {
    return { ...stubAdapter(id, vendor, mode), probe: () => ({ available: false, reason }) };
  }

  function present(id: string, vendor: Vendor, mode?: SessionMode): AgentAdapter {
    return { ...stubAdapter(id, vendor, mode), probe: () => ({ available: true }) };
  }

  it("drops a vendor whose CLI is missing, and says why", () => {
    const registry = new AdapterRegistry();
    registry.register(present("claude", "claude"));
    registry.register(absent("codex-app-server", "codex", "Codex CLI was not found on PATH (looked for codex)."));

    expect(registry.supportedVendors()).toEqual(["claude", "codex"]);
    expect(registry.availableVendors()).toEqual(["claude"]);
    expect(registry.unavailableVendors()).toEqual([
      { vendor: "codex", reason: "Codex CLI was not found on PATH (looked for codex)." },
    ]);
  });

  it("advertises nothing on a machine with neither CLI, instead of both", () => {
    const registry = new AdapterRegistry();
    registry.register(absent("claude", "claude", "no claude here"));
    registry.register(absent("claude-pty", "claude", "no claude here", "pty"));
    registry.register(absent("codex-app-server", "codex", "no codex here"));

    const advertisement = registry.advertisement();
    expect(advertisement.capabilities).toEqual([]);
    expect(advertisement.adapters).toEqual([]);
    expect(advertisement.unavailable).toEqual([
      // Deduplicated: both Claude adapters resolve the same executable and fail for the same reason,
      // which read as two problems.
      { vendor: "claude", reason: "no claude here" },
      { vendor: "codex", reason: "no codex here" },
    ]);
    // Supported is unchanged — the build still has the adapters, which is a different fact.
    expect(registry.supportedVendors()).toEqual(["claude", "codex"]);
    expect(registry.supportedAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "claude", mode: "sdk" },
      { vendor: "codex", mode: "sdk" },
    ]);
  });

  it("keeps a vendor whose other adapter can run it", () => {
    // Two adapters, one executable each: a vendor is unrunnable only when *every* adapter says so.
    const registry = new AdapterRegistry();
    registry.register(absent("codex-app-server", "codex", "no codex on PATH"));
    registry.register(present("codex-sdk", "codex"));
    expect(registry.availableVendors()).toEqual(["codex"]);
    expect(registry.unavailableVendors()).toEqual([]);
  });

  it("filters the (vendor, mode) advertisement by the same probes", () => {
    // Or the mode picker offers a terminal on a machine with no `claude` to run in it, and the
    // refusal arrives after the choice instead of before it.
    const registry = new AdapterRegistry();
    registry.register(present("claude", "claude"));
    registry.register(absent("claude-pty", "claude", "node-pty loaded, claude did not", "pty"));
    expect(registry.availableAdapters()).toEqual([{ vendor: "claude", mode: "sdk" }]);
    expect(registry.supportedAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "claude", mode: "sdk" },
    ]);
    // The vendor still runs — one of its adapters can.
    expect(registry.availableVendors()).toEqual(["claude"]);
  });

  it("treats an adapter that cannot be probed as unknown, never as unavailable", () => {
    // A fake or a transcript tailer spawns no vendor program. Silence must not become a refusal to
    // advertise, or every test double would take its vendor off the air.
    const registry = new AdapterRegistry();
    registry.register(stubAdapter("claude"));
    expect(registry.availableVendors()).toEqual(["claude"]);
    expect(registry.unavailableVendors()).toEqual([]);
  });

  it("states each vendor exactly once, either way", () => {
    const registry = new AdapterRegistry();
    registry.register(absent("claude", "claude", "reason A"));
    registry.register(absent("claude-pty", "claude", "reason B", "pty"));
    const { capabilities, unavailable } = registry.advertisement();
    // Different reasons are both kept — dropping one would hide half of what is wrong.
    expect(unavailable).toEqual([{ vendor: "claude", reason: "reason A reason B" }]);
    expect(capabilities).toEqual([]);
  });

  it("probes each adapter once per advertisement, however many fields are read from it", () => {
    // The probe is a PATH walk. Three questions asked separately would walk it three times per
    // `daemon.info` — and could, in principle, answer them inconsistently.
    let probes = 0;
    const counting: AgentAdapter = {
      ...stubAdapter("claude"),
      probe: () => { probes += 1; return { available: true }; },
    };
    const registry = new AdapterRegistry();
    registry.register(counting);
    registry.advertisement();
    expect(probes).toBe(1);
  });

  it("asks a shared probe once, however many adapters drive the same program", () => {
    // Both Claude adapters resolve the same `claude`, and a *miss* is deliberately never memoized
    // inside the probe — so without deduplication a machine with no Claude Code would walk `PATH`
    // twice for one advertisement, and four times with Codex missing too.
    let probes = 0;
    const shared = (): AdapterAvailability => { probes += 1; return { available: false, reason: "no claude" }; };
    const registry = new AdapterRegistry();
    registry.register({ ...stubAdapter("claude"), probe: shared });
    registry.register({ ...stubAdapter("claude-pty", "claude", "pty"), probe: shared });
    expect(registry.advertisement().unavailable).toEqual([{ vendor: "claude", reason: "no claude" }]);
    expect(probes).toBe(1);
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
