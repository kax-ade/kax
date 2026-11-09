import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { pluginHeaderActions, pluginWidgetActions } from "./pluginHeaderActions.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";

const PET_PALETTE = {
  bg: "#111111", surface: "#222222", fg: "#eeeeee", muted: "#aaaaaa", border: "#eeeeee",
  accent: "#7777ff", accentFg: "#111111", ok: "#4fc07f", warn: "#e6b422", err: "#ff7b86",
};

function plugin(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "cadre.asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      engines: { cadre: "*" },
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "cadre.asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
        { kind: "service", id: "cadre.asset-studio.service", name: "Asset Studio Service", scope: { min: "project", max: "session" } },
      ],
    },
    enabled,
  };
}

describe("pluginHeaderActions", () => {
  it("is empty before any roster has been read", () => {
    expect(pluginHeaderActions(undefined, "session", ["cadre.asset-studio"])).toEqual([]);
  });

  it("offers one action per editor contribution of an enabled plugin", () => {
    expect(pluginHeaderActions([plugin(true)], "session", ["cadre.asset-studio"])).toEqual([
      { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", title: "Asset Studio" },
    ]);
  });

  /** The app-wide layer: enabled on the machine is not enough when the app has not installed it. */
  it("offers nothing for a plugin the app has not installed, or before the set was ever recorded", () => {
    expect(pluginHeaderActions([plugin(true)], "session", [])).toEqual([]);
    expect(pluginHeaderActions([plugin(true)], "session", undefined)).toEqual([]);
  });

  /** The rule the whole module exists to enforce: visible in settings, unavailable elsewhere. */
  it("offers nothing for a disabled plugin", () => {
    expect(pluginHeaderActions([plugin(false)], "session", ["cadre.asset-studio"])).toEqual([]);
  });

  it("ignores a non-editor contribution", () => {
    const onlyService: MachinePluginStateMsg = {
      manifest: { ...plugin(true).manifest, contributions: [{ kind: "service", id: "x.service", name: "X", scope: { min: "project", max: "session" } }] },
      enabled: true,
    };
    expect(pluginHeaderActions([onlyService], "session", ["cadre.asset-studio"])).toEqual([]);
  });

  /**
   * A test-only fixture proving the boundary between contribution kinds, the same shapes
   * `packages/protocol/src/plugins.test.ts` exercises on the wire. Both kinds ship in real bundled
   * manifests now (the Desktop Pet's widget, the Zero theme), and this test is the reason neither
   * grew a button: a `widget` or a `theme` contribution must not silently appear in the session
   * header the way an `editor` contribution does.
   */
  it("ignores a widget or a theme contribution, even from an otherwise-editor-bearing plugin", () => {
    const mixed: MachinePluginStateMsg = {
      manifest: {
        id: "test-pet",
        name: "Test Pet",
        version: "0.0.1",
        engines: { cadre: "*" },
        permissions: ["storage"],
        contributions: [
          { kind: "widget", id: "test-pet.widget", title: "Pet", entry: "widget/index.js", scope: { min: "app", max: "app" } },
          {
            kind: "theme",
            id: "test-pet.theme",
            name: "Pet Theme",
            radius: "8px",
            density: "compact",
            light: PET_PALETTE,
            dark: PET_PALETTE,
          },
        ],
      },
      enabled: true,
    };
    expect(pluginHeaderActions([mixed], "session", ["test-pet"])).toEqual([]);
  });

  /**
   * The counterpart rule for widgets: `app`-level, so the bundled manifests and the installed set
   * alone decide -- no roster, no machine, feeding the header's checkboxes and the widget layer.
   */
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("offers a widget action per widget contribution of an installed bundled plugin, and none for editors or uninstalled plugins", () => {
    expect(pluginWidgetActions(["cadre.asset-studio", "cadre.desktop-pet"])).toEqual([
      { pluginId: "cadre.desktop-pet", contributionId: "cadre.desktop-pet.widget", title: "Desktop Pet" },
    ]);
    expect(pluginWidgetActions(["cadre.asset-studio"])).toEqual([]);
    expect(pluginWidgetActions(undefined)).toEqual([]);
  });
});
