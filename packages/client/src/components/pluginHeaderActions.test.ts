import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { pluginHeaderActions, pluginWidgetActions } from "./pluginHeaderActions.js";

const PET_PALETTE = {
  bg: "#111111", surface: "#222222", fg: "#eeeeee", muted: "#aaaaaa", border: "#eeeeee",
  accent: "#7777ff", accentFg: "#111111", ok: "#4fc07f", warn: "#e6b422", err: "#ff7b86",
};

function plugin(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      engines: { cadre: "*" },
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } },
        { kind: "service", id: "asset-studio.service", name: "Asset Studio Service", scope: { min: "project", max: "session" } },
      ],
    },
    enabled,
  };
}

describe("pluginHeaderActions", () => {
  it("is empty before any roster has been read", () => {
    expect(pluginHeaderActions(undefined)).toEqual([]);
  });

  it("offers one action per editor contribution of an enabled plugin", () => {
    expect(pluginHeaderActions([plugin(true)])).toEqual([
      { pluginId: "asset-studio", contributionId: "asset-studio.editor", title: "Asset Studio" },
    ]);
  });

  /** The rule the whole module exists to enforce: visible in settings, unavailable elsewhere. */
  it("offers nothing for a disabled plugin", () => {
    expect(pluginHeaderActions([plugin(false)])).toEqual([]);
  });

  it("ignores a non-editor contribution", () => {
    const onlyService: MachinePluginStateMsg = {
      manifest: { ...plugin(true).manifest, contributions: [{ kind: "service", id: "x.service", name: "X", scope: { min: "project", max: "session" } }] },
      enabled: true,
    };
    expect(pluginHeaderActions([onlyService])).toEqual([]);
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
    expect(pluginHeaderActions([mixed])).toEqual([]);
  });

  /** The counterpart rule for widgets: the same enabled gate, feeding the header's checkboxes. */
  it("offers a widget action per widget contribution of an enabled plugin, and none for editors or disabled plugins", () => {
    const pet: MachinePluginStateMsg = {
      manifest: {
        id: "desktop-pet",
        name: "Desktop Pet",
        version: "0.1.0",
        engines: { cadre: "*" },
        permissions: [],
        contributions: [{ kind: "widget", id: "desktop-pet.widget", title: "Desktop Pet", entry: "desktop-pet.html", scope: { min: "app", max: "app" } }],
      },
      enabled: true,
    };
    expect(pluginWidgetActions([plugin(true), pet])).toEqual([
      { pluginId: "desktop-pet", contributionId: "desktop-pet.widget", title: "Desktop Pet" },
    ]);
    expect(pluginWidgetActions([{ ...pet, enabled: false }])).toEqual([]);
    expect(pluginWidgetActions(undefined)).toEqual([]);
  });
});
