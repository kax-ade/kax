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
    expect(registry.availableVendors()).toEqual(["claude", "codex"]);
  });

  it("exposes available vendors through the session host handle", async () => {
    const handle = createSessionHostHandle();
    try {
      expect(handle.availableVendors()).toEqual(["claude", "codex"]);
    } finally {
      await handle.manager.stopAll();
    }
  });

  it("advertises the (vendor, mode) pairs this build can execute, not just the vendors", () => {
    // What `capabilities: Vendor[]` cannot say: the real registry registers a `pty` adapter for
    // claude and none for codex, so a spawn surface can stop guessing which modes are offerable —
    // and on an install where `node-pty` failed to load, this list is how it finds out.
    const registry = createAdapterRegistry();
    expect(registry.availableAdapters()).toEqual([
      { vendor: "claude", mode: "pty" },
      { vendor: "claude", mode: "sdk" },
      { vendor: "codex", mode: "sdk" },
    ]);
  });

  it("exposes the same advertisement through the session host handle", async () => {
    const handle = createSessionHostHandle();
    try {
      expect(handle.availableAdapters()).toEqual(createAdapterRegistry().availableAdapters());
    } finally {
      await handle.manager.stopAll();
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
