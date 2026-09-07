import { describe, it, expect } from "vitest";
import {
  MachinePluginsReadCmd,
  MachinePluginsResult,
  MachinePluginsSetEnabledCmd,
  PluginCall,
  PluginContribution,
  PluginContributionEditor,
  PluginContributionService,
  PluginContributionTheme,
  PluginError,
  PluginManifest,
  PluginPermission,
  PluginResult,
  PluginScope,
} from "./plugins.js";

const editorContribution = {
  kind: "editor",
  id: "asset-studio.editor",
  title: "Asset Studio",
  entry: "editor/index.js",
  scope: { min: "project", max: "session" },
};

const serviceContribution = {
  kind: "service",
  id: "asset-studio.service",
  name: "Asset Studio Service",
  scope: { min: "project", max: "session" },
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

describe("plugin scope", () => {
  it("requires scope on editor, widget and service contributions, and has none on a theme", () => {
    const { scope: _editorScope, ...editor } = editorContribution;
    expect(PluginContributionEditor.safeParse(editor).success).toBe(false);
    expect(PluginContributionEditor.safeParse(editorContribution).success).toBe(true);
    const { scope: _serviceScope, ...service } = serviceContribution;
    expect(PluginContributionService.safeParse(service).success).toBe(false);
    expect(PluginContribution.safeParse({ kind: "widget", id: "w", title: "W", entry: "w.html" }).success).toBe(false);
    expect(PluginContribution.safeParse({ kind: "widget", id: "w", title: "W", entry: "w.html", scope: { min: "app", max: "app" } }).success).toBe(true);
    expect("scope" in PluginContributionTheme.shape).toBe(false);
  });

  it("refuses min above max", () => {
    expect(PluginScope.safeParse({ min: "session", max: "project" }).success).toBe(false);
    expect(PluginScope.safeParse({ min: "machine", max: "app" }).success).toBe(false);
    expect(PluginScope.safeParse({ min: "app", max: "session" }).success).toBe(true);
    expect(PluginScope.safeParse({ min: "project", max: "project" }).success).toBe(true);
  });

  it("declares frame, runtime and the downloads permission", () => {
    expect(PluginContributionEditor.safeParse({ ...editorContribution, frame: "native" }).success).toBe(true);
    expect(PluginContributionEditor.safeParse({ ...editorContribution, frame: "popup" }).success).toBe(false);
    expect(PluginContributionService.safeParse({ ...serviceContribution, runtime: "daemon" }).success).toBe(true);
    expect(PluginContributionService.safeParse({ ...serviceContribution, runtime: "wasm" }).success).toBe(false);
    expect(PluginPermission.safeParse("downloads").success).toBe(true);
  });

  it("every bundled manifest parses", async () => {
    const fs = await import("node:fs/promises");
    for (const id of ["asset-studio", "desktop-pet", "zero-theme", "3d-previewer", "ui-studio", "godot-play"]) {
      const raw = JSON.parse(await fs.readFile(new URL(`../../../plugins/${id}/manifest.json`, import.meta.url), "utf8"));
      const parsed = PluginManifest.safeParse(raw);
      expect(parsed.success, `${id}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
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
