/**
 * The plugin editor's serialized payload and its restoration rule.
 *
 * The rule this file is really about: restoration validates against the plugin roster, never a
 * filesystem probe. `deserializePluginEditor` has nothing else to check against -- a plugin
 * contribution is not a file -- so every "declined" case here that is not a shape failure is a case
 * where `crates/cadred/src/plugins.rs`'s own roster, mirrored into `pluginRegistry.ts`, says this
 * tab may not come back.
 *
 * The roster is tri-state, and only one of the three declines: a machine that has *not answered*
 * keeps its tab (pending), because a cold boot reads a persisted layout long before any
 * `machine.plugins.result` lands. Retention is not authority -- `pluginPane.test.ts` is where the
 * claim that a pending tab loads nothing is proved.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import {
  deserializePluginEditor,
  pluginContributionTitle,
  pluginEditorMatches,
  serializePluginEditor,
  type PluginEditorRef,
} from "./pluginEditorInput.js";
import { resetPluginRegistry, setMachinePlugins } from "./pluginRegistry.js";

afterEach(() => {
  resetPluginRegistry();
});

function assetStudio(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js" },
      ],
    },
    enabled,
  };
}

const REF: PluginEditorRef = {
  pluginId: "asset-studio",
  contributionId: "asset-studio.editor",
  sessionId: "s-1",
  machineId: "m-1",
  title: "Asset Studio",
};

describe("pluginEditorMatches", () => {
  it("is identity over (plugin, contribution, session), and nothing else", () => {
    const differentMachineAndTitle: PluginEditorRef = { ...REF, machineId: "m-2", title: "different" };
    expect(pluginEditorMatches(REF, differentMachineAndTitle)).toBe(true);
    expect(pluginEditorMatches(REF, { ...REF, sessionId: "s-2" })).toBe(false);
    expect(pluginEditorMatches(REF, { ...REF, contributionId: "asset-studio.other" })).toBe(false);
    expect(pluginEditorMatches(REF, { ...REF, pluginId: "other-plugin" })).toBe(false);
  });
});

describe("serialize / deserialize a plugin editor tab", () => {
  it("round-trips when the plugin is still enabled and still declares the contribution", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const raw = serializePluginEditor(REF);
    expect(deserializePluginEditor(raw)).toEqual(REF);
  });

  it("declines restoration when the plugin has been disabled since the tab was closed", () => {
    setMachinePlugins("m-1", [assetStudio(false)]);
    const raw = serializePluginEditor(REF);
    expect(deserializePluginEditor(raw)).toBeUndefined();
  });

  /**
   * The pending case, and the one this file's rule turns on: no `setMachinePlugins` call at all --
   * the state of a fresh boot, before any `machine.plugins.read` has landed. That is nearly always
   * when the editor part replays its persisted layout, so dropping the tab here would delete a
   * user's open plugin tabs on every cold start. Retention is *not* a grant: `pluginPane.ts`'s
   * `PluginFrameController` builds nothing for a tab in this state (see its own tests).
   */
  it("keeps a structurally valid tab whose machine has not answered yet", () => {
    const raw = serializePluginEditor(REF);
    expect(deserializePluginEditor(raw)).toEqual(REF);
    // Pending applies per machine, not globally: another machine's roster settles nothing here.
    setMachinePlugins("m-2", [assetStudio(false)]);
    expect(deserializePluginEditor(raw)).toEqual(REF);
  });

  it("still declines a malformed payload while the roster is pending", () => {
    // Retention is about *authority* being unsettled, never about shape. A payload this build
    // cannot read is refused with or without a roster.
    expect(deserializePluginEditor("{ not json")).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 999, ...REF }))).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ...REF, pluginId: "" }))).toBeUndefined();
  });

  it("drops a tab kept while pending as soon as the roster arrives saying no", () => {
    const raw = serializePluginEditor(REF);
    expect(deserializePluginEditor(raw)).toEqual(REF);
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(deserializePluginEditor(raw)).toBeUndefined();
  });

  it("declines restoration when the manifest no longer declares this contribution", () => {
    setMachinePlugins("m-1", [
      {
        manifest: { ...assetStudio(true).manifest, contributions: [] },
        enabled: true,
      },
    ]);
    const raw = serializePluginEditor(REF);
    expect(deserializePluginEditor(raw)).toBeUndefined();
  });

  it("does not restore on another machine's answer -- m-1 is still pending, and m-2's roster is not its own", () => {
    setMachinePlugins("m-2", [assetStudio(true)]);
    setMachinePlugins("m-1", [assetStudio(false)]);
    const raw = serializePluginEditor(REF); // still names m-1
    expect(deserializePluginEditor(raw)).toBeUndefined();
  });

  it("declines a payload from a version this build does not know", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(deserializePluginEditor(JSON.stringify({ v: 999, ...REF }))).toBeUndefined();
  });

  it("declines malformed JSON rather than throwing", () => {
    expect(deserializePluginEditor("{ not json")).toBeUndefined();
  });

  it("declines a payload missing a required field", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    for (const key of ["pluginId", "contributionId", "sessionId", "machineId", "title"] as const) {
      const payload: Record<string, unknown> = { v: 1, ...REF };
      delete payload[key];
      expect(deserializePluginEditor(JSON.stringify(payload)), key).toBeUndefined();
    }
  });

  it("declines a non-object payload", () => {
    for (const raw of ['"a string"', "42", "null", "[]"]) {
      expect(deserializePluginEditor(raw), raw).toBeUndefined();
    }
  });
});

describe("pluginContributionTitle", () => {
  it("reads the manifest's own contribution title when the plugin is enabled", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionTitle("m-1", "asset-studio", "asset-studio.editor")).toBe("Asset Studio");
  });

  it("is undefined when the plugin is disabled or the contribution is unknown", () => {
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(pluginContributionTitle("m-1", "asset-studio", "asset-studio.editor")).toBeUndefined();
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginContributionTitle("m-1", "asset-studio", "no-such-contribution")).toBeUndefined();
  });
});
