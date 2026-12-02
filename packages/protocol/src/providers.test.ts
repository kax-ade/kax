import { describe, expect, it } from "vitest";
import {
  ACP_VENDORS,
  MachineProvider,
  TERMINAL_CAPABLE_VENDORS,
  endpointEnv,
  modeRefusal,
  permissionModeSupported,
  vendorCanRequeryMcp,
  vendorCanRunMode,
  vendorCanSetModel,
} from "./binding.js";
import {
  PROVIDERS,
  PROVIDER_IDS,
  ProviderDescriptor,
  providerCan,
  providerDescriptor,
  providerLabel,
  providerModes,
} from "./providers.js";
import { Vendor } from "./primitives.js";

describe("the built-in provider table", () => {
  it("has one descriptor per legacy vendor, keyed by its own id", () => {
    expect([...PROVIDER_IDS].sort()).toEqual([...Vendor.options].sort());
    for (const id of PROVIDER_IDS) {
      expect(PROVIDERS[id].providerId).toBe(id);
      // Every built-in is a valid wire descriptor, so a daemon can advertise it verbatim.
      expect(ProviderDescriptor.parse(PROVIDERS[id])).toEqual(PROVIDERS[id]);
    }
  });

  it("keeps the labels every surface showed before the table existed", () => {
    expect(PROVIDER_IDS.map((id) => PROVIDERS[id].label)).toEqual(["Claude", "Codex", "Antigravity"]);
    // A refusal names the program to install, which for Antigravity is the CLI.
    expect(PROVIDER_IDS.map((id) => PROVIDERS[id].productName)).toEqual(["Claude", "Codex", "Antigravity CLI"]);
  });

  it("puts Claude's sdk, pty and mirror drivers under one provider", () => {
    expect(PROVIDERS.claude.drivers.map((driver) => driver.id)).toEqual(["claude", "claude-pty", "claude-tail"]);
    // D9: the pty driver exists and is gated, so it contributes no runnable mode.
    expect(providerModes("claude")).toEqual(["sdk"]);
    expect(providerModes("codex")).toEqual(["sdk"]);
    expect(providerModes("gemini")).toEqual(["acp"]);
  });

  it("answers an unknown provider with nothing rather than a guess", () => {
    expect(providerDescriptor(undefined)).toBeUndefined();
    expect(providerDescriptor("acme.agent")).toBeUndefined();
    // Not fooled by the object prototype.
    expect(providerDescriptor("toString")).toBeUndefined();
    expect(providerLabel("acme.agent")).toBeUndefined();
    expect(providerCan("acme.agent", "branching")).toBe(false);
    expect(providerCan(undefined, "branching")).toBe(false);
  });
});

/**
 * The `binding.ts` exports are now thin wrappers over the table. Each assertion is the value the
 * hand-written table it replaced held, so a descriptor edit that changes gating shows up here.
 */
describe("binding.ts reads the descriptors", () => {
  it("keeps every per-vendor answer it gave before", () => {
    expect(PROVIDER_IDS.map((v) => vendorCanSetModel(v))).toEqual([true, false, false]);
    expect(PROVIDER_IDS.map((v) => vendorCanRequeryMcp(v))).toEqual([false, true, false]);
    expect(PROVIDER_IDS.map((v) => permissionModeSupported(v, "plan"))).toEqual([true, false, false]);
    expect(PROVIDER_IDS.map((v) => vendorCanRunMode(v, "sdk"))).toEqual([true, true, false]);
    expect(TERMINAL_CAPABLE_VENDORS).toEqual([]);
    expect(ACP_VENDORS).toEqual(["gemini"]);
    expect(endpointEnv("claude", "u")).toEqual({ ANTHROPIC_BASE_URL: "u" });
    expect(endpointEnv("codex", "u")).toEqual({ OPENAI_BASE_URL: "u" });
    expect(endpointEnv("gemini", "u")).toEqual({ GOOGLE_GEMINI_BASE_URL: "u" });
    expect(modeRefusal("gemini", "sdk", ["acp"]).message).toContain("Antigravity CLI");
  });
});

describe("MachineProvider.descriptor", () => {
  const row = { vendor: "claude", mode: "cli", profiles: [] };

  it("is optional: a daemon that predates it still parses, and absence stays absence", () => {
    expect(MachineProvider.parse(row).descriptor).toBeUndefined();
  });

  it("carries a daemon's descriptor through", () => {
    expect(MachineProvider.parse({ ...row, descriptor: PROVIDERS.claude }).descriptor).toEqual(PROVIDERS.claude);
  });

  it("tolerates a richer descriptor from a newer daemon without costing the row", () => {
    const parsed = MachineProvider.parse({
      ...row,
      descriptor: {
        providerId: "acme.agent",
        label: "Acme",
        productName: "Acme Agent",
        drivers: [{ id: "acme-worker", kind: "worker", mode: "rpc", enabled: true }],
        capabilities: { branching: true, teleport: true },
        icon: { light: "icon.svg" },
      },
    });
    expect(parsed.descriptor?.drivers[0]?.kind).toBe("worker");
    expect(parsed.descriptor?.capabilities).toEqual({ branching: true });
    expect(parsed.descriptor).not.toHaveProperty("icon");
  });
});
