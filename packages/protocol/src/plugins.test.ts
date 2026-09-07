import { describe, it, expect } from "vitest";
import {
  MachinePluginState,
  MachinePluginsAssetReadCmd,
  MachinePluginsReadCmd,
  MachinePluginsResult,
  MachinePluginsSetEnabledCmd,
  PLUGIN_ASSET_CHUNK,
  PluginCall,
  PluginContribution,
  PluginError,
  PluginManifest,
  PluginPermission,
  PluginResult,
  validatePluginManifest,
} from "./plugins.js";

const editorContribution = {
  kind: "editor",
  id: "asset-studio.editor",
  title: "Asset Studio",
  entry: "frame/asset-studio.editor.html",
};

const serviceContribution = {
  kind: "service",
  id: "asset-studio.service",
  name: "Asset Studio Service",
  runtime: "native",
};

const midnightPalette = {
  bg: "#090B10",
  surface: "#121722",
  fg: "#E8EDF7",
  muted: "#9AA3B8",
  border: "#2A3143",
  accent: "#8B9CFF",
  accentFg: "#090B10",
  ok: "#4FC07F",
  warn: "#E6B422",
  err: "#FF7B86",
};

const themeContribution = {
  kind: "theme",
  id: "midnight.dark",
  name: "Midnight",
  radius: "0.75rem",
  density: "comfortable",
  light: midnightPalette,
  dark: midnightPalette,
  fonts: { body: "Space Grotesk", mono: "Space Mono" },
  surface: { borderWidth: "2px", popShadow: "4px" },
};

const assetStudioManifest = {
  id: "asset-studio",
  name: "Asset Studio",
  version: "0.1.0",
  engines: { cadre: ">=0.2.0" },
  permissions: ["network", "storage"] satisfies PluginPermission[],
  contributions: [editorContribution, serviceContribution],
};

describe("PluginContribution", () => {
  it("parses each contribution kind", () => {
    expect(PluginContribution.parse(editorContribution)).toEqual(editorContribution);
    expect(PluginContribution.parse(serviceContribution)).toEqual(serviceContribution);
    expect(PluginContribution.parse(themeContribution)).toEqual(themeContribution);
  });

  it("rejects an unknown kind", () => {
    const r = PluginContribution.safeParse({ kind: "notarealkind", id: "x" });
    expect(r.success).toBe(false);
  });

  it("parses a theme that declares neither fonts nor a surface style", () => {
    const { fonts, surface, ...bare } = themeContribution;
    expect(PluginContribution.parse(bare)).toEqual(bare);
  });

  it("rejects CSS expressions in declarative theme colours", () => {
    const result = PluginContribution.safeParse({
      ...themeContribution,
      light: { ...midnightPalette, bg: "url(https://example.test/x)" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a colour that is not a hex literal", () => {
    for (const bg of ["rgb(0 0 0)", "black", "#fff", "#12345"]) {
      const result = PluginContribution.safeParse({ ...themeContribution, light: { ...midnightPalette, bg } });
      expect(result.success, bg).toBe(false);
    }
  });

  it("rejects a radius or surface length that is not a plain px/rem value", () => {
    for (const radius of ["12", "calc(1px + 2px)", "1em", "var(--radius)", "-4px"]) {
      expect(PluginContribution.safeParse({ ...themeContribution, radius }).success, radius).toBe(false);
    }
    const surface = { borderWidth: "2px", popShadow: "4px 4px 0 0 red" };
    expect(PluginContribution.safeParse({ ...themeContribution, surface }).success).toBe(false);
  });

  it("rejects an unknown density", () => {
    expect(PluginContribution.safeParse({ ...themeContribution, density: "huge" }).success).toBe(false);
  });

  it("rejects a font stack where a single family name is expected", () => {
    const fonts = { body: "Space Grotesk, serif" };
    expect(PluginContribution.safeParse({ ...themeContribution, fonts }).success).toBe(false);
  });
});

describe("PluginManifest", () => {
  it("parses a manifest with mixed contributions", () => {
    expect(PluginManifest.parse(assetStudioManifest)).toEqual(assetStudioManifest);
  });

  it("rejects an unknown permission", () => {
    const r = PluginManifest.safeParse({ ...assetStudioManifest, permissions: ["filesystem"] });
    expect(r.success).toBe(false);
  });

  it("rejects a plugin id over the bound", () => {
    const r = PluginManifest.safeParse({ ...assetStudioManifest, id: "x".repeat(129) });
    expect(r.success).toBe(false);
  });
});

describe("PluginManifest as a package manifest", () => {
  const base = {
    id: "asset-studio",
    name: "2D Asset Studio",
    version: "0.3.0",
    engines: { cadre: ">=0.2.0" },
    permissions: [],
    contributions: [{ kind: "editor", id: "asset-studio.editor", title: "2D", entry: "frame/asset-studio.editor.html" }],
  };

  it("accepts a flat id and a publisher.name id, and refuses anything else", () => {
    expect(PluginManifest.safeParse(base).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, id: "cadre.asset-studio" }).success).toBe(true);
    for (const id of ["Asset", "a b", "a..b", ".a", "a.", "a/b", "a.b.c", "-a"]) {
      expect(PluginManifest.safeParse({ ...base, id }).success, id).toBe(false);
    }
  });

  it("requires a semver version and an engines.cadre range", () => {
    expect(PluginManifest.safeParse({ ...base, version: "0.3" }).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, version: "1.0.0-beta.1" }).success).toBe(true);
    // The Rust `semver` crate the daemon compares with refuses a leading zero; so does this.
    expect(PluginManifest.safeParse({ ...base, version: "01.0.0" }).success).toBe(false);
    const { engines: _dropped, ...withoutEngines } = base;
    expect(PluginManifest.safeParse(withoutEngines).success).toBe(false);
    expect(PluginManifest.safeParse({ ...base, engines: { cadre: "" } }).success).toBe(false);
  });

  it("constrains entries to frame/ and service/ file names and the icon to the two root names", () => {
    const editor = (entry: string) => PluginManifest.safeParse({ ...base, contributions: [{ ...base.contributions[0], entry }] }).success;
    expect(editor("frame/x.html")).toBe(true);
    expect(editor("x.html")).toBe(false);
    expect(editor("frame/../x.html")).toBe(false);
    expect(editor("frame/a/b.html")).toBe(false);
    expect(editor("frame/x.js")).toBe(false);
    expect(PluginManifest.safeParse({ ...base, icon: "icon.svg" }).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, icon: "icon.png" }).success).toBe(true);
    expect(PluginManifest.safeParse({ ...base, icon: "frame/icon.png" }).success).toBe(false);
  });

  it("a node service names an entry and its methods; a native one may omit both", () => {
    // The shape is zod's; the cross-field rule is `validatePluginManifest`'s (see its comment for
    // why it is a function rather than a `.superRefine`). A manifest is good only when both agree.
    const service = (extra: object) => {
      const parsed = PluginManifest.safeParse({ ...base, contributions: [{ kind: "service", id: "x.service", name: "X", ...extra }] });
      return { success: parsed.success && validatePluginManifest(parsed.data).length === 0 };
    };
    expect(service({ runtime: "native" }).success).toBe(true);
    expect(service({ runtime: "native", entry: "service/service.mjs" }).success).toBe(true);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read" }] }).success).toBe(true);
    expect(service({ runtime: "node", methods: [{ name: "status", access: "read" }] }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs" }).success).toBe(false);
    expect(service({ runtime: "node", entry: "service/service.mjs", methods: [{ name: "status", access: "read", secrets: true }] }).success).toBe(true);
    expect(service({ runtime: "node", entry: "../service.mjs", methods: [] }).success).toBe(false);
    expect(service({}).success).toBe(false);
  });

  it("validatePluginManifest names the contribution that broke the node-service rule", () => {
    const manifest = PluginManifest.parse({
      ...base,
      contributions: [...base.contributions, { kind: "service", id: "x.service", name: "X", runtime: "node" }],
    });
    const problems = validatePluginManifest(manifest);
    expect(problems).toHaveLength(2);
    for (const problem of problems) expect(problem).toContain("contributions[1]");
    expect(problems.join("\n")).toMatch(/entry/);
    expect(problems.join("\n")).toMatch(/methods/);
  });
});

describe("the roster and the asset read", () => {
  it("MachinePluginState carries where a plugin came from and MachinePluginsResult lists broken directories", () => {
    const state = MachinePluginState.safeParse({
      manifest: { id: "a", name: "A", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [] },
      enabled: false,
      installed: { version: "1.0.0", source: "bundled", installedAt: "2026-09-08T00:00:00Z", platform: "win32-x64" },
      shadowed: { version: "0.9.0" },
    });
    expect(state.success).toBe(true);
    const result = MachinePluginsResult.safeParse({
      type: "machine.plugins.result",
      machineId: "m",
      plugins: [],
      broken: [{ directory: "C:/x/plugins/foo/1.0.0", reason: "manifest.json: missing field engines" }],
      installing: ["b"],
    });
    expect(result.success).toBe(true);
  });

  it("machine.plugins.asset.read names a machine, a plugin and a package-relative path", () => {
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "frame/a.editor.html", requestId: "r" }).success).toBe(true);
    expect(MachinePluginsAssetReadCmd.safeParse({ type: "machine.plugins.asset.read", machineId: "m", pluginId: "a", path: "../x", requestId: "r" }).success).toBe(false);
    expect(PLUGIN_ASSET_CHUNK).toBe("plugin.asset.chunk");
  });
});

describe("machine.plugins.read / setEnabled / result", () => {
  it("parses a read command", () => {
    const msg = { type: "machine.plugins.read", machineId: "m-1" };
    expect(MachinePluginsReadCmd.parse(msg)).toEqual(msg);
  });

  it("parses a setEnabled command", () => {
    const msg = {
      type: "machine.plugins.setEnabled",
      machineId: "m-1",
      pluginId: "asset-studio",
      enabled: true,
    };
    expect(MachinePluginsSetEnabledCmd.parse(msg)).toEqual(msg);
  });

  it("parses a result carrying disabled and enabled plugins", () => {
    const msg = {
      type: "machine.plugins.result",
      machineId: "m-1",
      revision: 3,
      plugins: [
        { manifest: assetStudioManifest, enabled: false },
        { manifest: assetStudioManifest, enabled: true },
      ],
    };
    expect(MachinePluginsResult.parse(msg)).toEqual(msg);
  });
});

describe("plugin.call / result / error", () => {
  it("parses a call scoped to a machine only", () => {
    const msg = {
      type: "plugin.call",
      context: { machineId: "m-1" },
      pluginId: "asset-studio",
      contributionId: "asset-studio.service",
      method: "generate",
      requestId: "r-1",
    };
    expect(PluginCall.parse(msg)).toEqual(msg);
  });

  it("parses a call scoped to a session", () => {
    const msg = {
      type: "plugin.call",
      context: { machineId: "m-1", sessionId: "s-1" },
      pluginId: "asset-studio",
      contributionId: "asset-studio.editor",
      method: "createAsset",
      params: { prompt: "a red sword" },
    };
    expect(PluginCall.parse(msg)).toEqual(msg);
  });

  it("parses a result, echoing the call's identity", () => {
    const msg = {
      type: "plugin.result",
      context: { machineId: "m-1" },
      pluginId: "asset-studio",
      contributionId: "asset-studio.editor",
      instanceId: "instance-1",
      requestId: "r-1",
      result: { url: "x" },
    };
    expect(PluginResult.parse(msg)).toEqual(msg);
  });

  it("parses an error, echoing the call's identity", () => {
    const msg = {
      type: "plugin.error",
      context: { machineId: "m-1" },
      pluginId: "asset-studio",
      contributionId: "asset-studio.editor",
      message: "unknown contribution",
    };
    expect(PluginError.parse(msg)).toEqual(msg);
  });
});
