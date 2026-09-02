import { describe, it, expect } from "vitest";
import {
  MachinePluginsReadCmd,
  MachinePluginsResult,
  MachinePluginsSetEnabledCmd,
  PluginCall,
  PluginContribution,
  PluginError,
  PluginManifest,
  PluginPermission,
  PluginResult,
} from "./plugins.js";

const editorContribution = {
  kind: "editor",
  id: "asset-studio.editor",
  title: "Asset Studio",
  entry: "editor/index.js",
};

const serviceContribution = {
  kind: "service",
  id: "asset-studio.service",
  name: "Asset Studio Service",
};

const themeContribution = {
  kind: "theme",
  id: "midnight.dark",
  name: "Midnight",
  tokens: { background: "#090B10", foreground: "#E8EDF7", card: "#121722", primary: "#8B9CFF" },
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

  it("rejects CSS expressions in declarative theme tokens", () => {
    const result = PluginContribution.safeParse({
      ...themeContribution,
      tokens: { ...themeContribution.tokens, background: "url(https://example.test/x)" },
    });
    expect(result.success).toBe(false);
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
