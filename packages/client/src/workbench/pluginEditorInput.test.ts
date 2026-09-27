/**
 * The plugin editor's identity helpers. There is no serialized payload to test: plugin tabs are
 * deliberately not persisted (see `registerPluginEditor` in `pluginPane.ts`).
 */

import { afterEach, describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { pluginContributionTitle, pluginEditorMatches, type PluginEditorRef } from "./pluginEditorInput.js";
import { resetPluginRegistry, setMachinePlugins } from "./pluginRegistry.js";

afterEach(() => {
  resetPluginRegistry();
});

function assetStudio(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "cadre.asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      engines: { cadre: "*" },
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
      ],
    },
    enabled,
  };
}

const REF: PluginEditorRef = {
  pluginId: "cadre.asset-studio",
  contributionId: "cadre.asset-studio.editor",
  sessionId: "s-1",
  machineId: "m-1",
  title: "Asset Studio",
};

describe("pluginEditorMatches", () => {
  it("includes machine and scope but ignores the display title", () => {
    const differentMachineAndTitle: PluginEditorRef = { ...REF, machineId: "m-2", title: "different" };
    expect(pluginEditorMatches(REF, differentMachineAndTitle)).toBe(false);
    expect(pluginEditorMatches(REF, { ...REF, title: "renamed" } as PluginEditorRef)).toBe(true);
    expect(pluginEditorMatches(REF, { ...REF, sessionId: "s-2" })).toBe(false);
    expect(pluginEditorMatches(REF, { ...REF, contributionId: "cadre.asset-studio.other" })).toBe(false);
    expect(pluginEditorMatches(REF, { ...REF, pluginId: "other-plugin" })).toBe(false);
  });
});

describe("pluginContributionTitle", () => {
  it("reads the manifest's own contribution title when the plugin is enabled", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionTitle("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBe("Asset Studio");
  });

  it("is undefined when the plugin is disabled or the contribution is unknown", () => {
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(pluginContributionTitle("m-1", "cadre.asset-studio", "cadre.asset-studio.editor")).toBeUndefined();
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionTitle("m-1", "cadre.asset-studio", "no-such-contribution")).toBeUndefined();
  });
});

it("keeps two projects and two connections separate", () => {
  const ref = { ...REF, sessionId: undefined, workspacePath: "/a", contextId: "relay-a" };
  expect(pluginEditorMatches(ref, { ...ref })).toBe(true);
  expect(pluginEditorMatches(ref, { ...ref, workspacePath: "/b" })).toBe(false);
  expect(pluginEditorMatches(ref, { ...ref, contextId: "relay-b" })).toBe(false);
});
