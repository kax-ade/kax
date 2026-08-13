import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { cadreConfigPath, createAdapterRegistry, createSessionHostHandle, claudeProjectsRoot, codexSessionsRoot, claudeProjectHashFor, readMirrorConfig } from "./host.js";

describe("createAdapterRegistry", () => {
  it("registers the three real adapters with correct ids and capabilities", () => {
    const registry = createAdapterRegistry();
    expect(registry.resolve("claude")?.id).toBe("claude");
    expect(registry.resolve("claude")?.capabilities.interactiveApprovals).toBe(true);
    // vendor default for codex is the app-server adapter
    expect(registry.resolve("codex")?.id).toBe("codex-app-server");
    expect(registry.resolve("codex")?.capabilities.interactiveApprovals).toBe(true);
    // explicit id selects the sdk adapter (no interactive approvals)
    expect(registry.resolve("codex", "codex-sdk")?.id).toBe("codex-sdk");
    expect(registry.resolve("codex", "codex-sdk")?.capabilities.interactiveApprovals).toBe(false);
    // *Supported*, deliberately: which vendors this build has adapters for is a property of the
    // build, and `availableVendors()` now answers the different question of what this machine can
    // launch — which depends on what is installed on whatever box the test runs on.
    expect(registry.supportedVendors()).toEqual(["claude", "codex"]);
  });

  it("advertises the (vendor, mode) pairs this build can execute, not just the vendors", () => {
    // What `capabilities: Vendor[]` cannot say: the real registry registers a `pty` adapter for
    // claude and none for codex, so a spawn surface can stop guessing which modes are offerable —
    // and on an install where `node-pty` failed to load, this list is how it finds out.
    const registry = createAdapterRegistry();
    expect(registry.supportedAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "claude", mode: "sdk" },
      { vendor: "codex", mode: "sdk" },
    ]);
  });

  it("exposes the same advertisement through the session host handle", async () => {
    const handle = createSessionHostHandle();
    try {
      expect(handle.advertisement()).toEqual(createAdapterRegistry().advertisement());
    } finally {
      await handle.manager.stopAll();
    }
  });

  /**
   * Whatever machine this runs on, the answer has to be *consistent* — every supported vendor is
   * either advertised as runnable or accounted for with a reason, and never both. The concrete
   * "vendor deliberately absent" cases are in `packages/daemon/src/registry.test.ts` and
   * `@cadre/adapter`'s `availability.test.ts`, where the machine is injected rather than inherited.
   */
  it("either advertises a vendor or explains it, for whatever is installed here", () => {
    const registry = createAdapterRegistry();
    const { capabilities, unavailable, adapters } = registry.advertisement();
    expect([...capabilities, ...unavailable.map((entry) => entry.vendor)].sort())
      .toEqual(registry.supportedVendors());
    for (const entry of unavailable) {
      expect(capabilities).not.toContain(entry.vendor);
      expect(entry.reason.length).toBeGreaterThan(0);
      // Nothing is offered in a mode whose vendor cannot run at all.
      expect(adapters.some((pair) => pair.vendor === entry.vendor)).toBe(false);
    }
  });
});

describe("readMirrorConfig", () => {
  const tmpConfigDir = () => mkdtempSync(join(tmpdir(), "cadre-config-"));

  it("returns all defaults when config.json is absent", () => {
    expect(readMirrorConfig(tmpConfigDir())).toEqual({});
  });

  it("reads the mirror section", () => {
    const dir = tmpConfigDir();
    writeFileSync(cadreConfigPath(dir), JSON.stringify({
      mirror: { enabled: false, freshnessHours: 48, maxLiveMirrors: 4, maxListedMirrors: 50, backfillBytes: 2048, rescanMs: 30000 },
    }));
    expect(readMirrorConfig(dir)).toEqual({
      enabled: false, freshnessHours: 48, maxLiveMirrors: 4, maxListedMirrors: 50, backfillBytes: 2048, rescanMs: 30000,
    });
  });

  it("falls back to defaults for an invalid config.json", () => {
    const dir = tmpConfigDir();
    writeFileSync(cadreConfigPath(dir), '{"mirror":{"maxLiveMirrors":"lots"}}');
    expect(readMirrorConfig(dir)).toEqual({});
  });
});

describe("createSessionHostHandle mirror opt-out", () => {
  it("skips discovery when config.json disables mirroring", async () => {
    const handle = createSessionHostHandle({ mirror: true, mirrorConfig: { enabled: false } });
    try {
      expect(handle.discovery).toBeUndefined();
    } finally {
      await handle.manager.stopAll();
    }
  });

  it("still builds discovery when config leaves mirroring enabled", async () => {
    const handle = createSessionHostHandle({ mirror: true, mirrorConfig: { maxListedMirrors: 5 } });
    try {
      expect(handle.discovery).toBeDefined();
    } finally {
      await handle.discovery?.stop();
      await handle.manager.stopAll();
    }
  });
});

describe("claudeProjectsRoot", () => {
  it("points at ~/.claude/projects under the home dir", () => {
    const root = claudeProjectsRoot();
    expect(root.startsWith(homedir())).toBe(true);
    expect(root.endsWith(join(".claude", "projects"))).toBe(true);
  });
});

describe("claudeProjectHashFor", () => {
  it("matches Claude project directory names for Windows paths", () => {
    expect(claudeProjectHashFor("C:\\Users\\ADMIN")).toBe("C--Users-ADMIN");
    expect(claudeProjectHashFor("C:\\foo.bar/baz")).toBe("C--foo-bar-baz");
  });
});

describe("codexSessionsRoot", () => {
  it("codexSessionsRoot points at ~/.codex/sessions", () => {
    expect(codexSessionsRoot()).toBe(join(homedir(), ".codex", "sessions"));
  });
});
