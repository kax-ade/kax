import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { pluginHeaderActions, pluginWidgetActions } from "./pluginHeaderActions.js";

function plugin(enabled: boolean): MachinePluginStateMsg {
  return {
    manifest: {
      id: "asset-studio",
      name: "Asset Studio",
      version: "0.1.0",
      permissions: ["network", "storage"],
      contributions: [
        { kind: "editor", id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js" },
        { kind: "service", id: "asset-studio.service", name: "Asset Studio Service" },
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
      manifest: { ...plugin(true).manifest, contributions: [{ kind: "service", id: "x.service", name: "X" }] },
      enabled: true,
    };
    expect(pluginHeaderActions([onlyService])).toEqual([]);
  });

  /**
   * Test-only fixtures proving the boundary between contribution kinds, exactly the ones
   * `crates/cadred/src/plugins.rs`'s `pet_and_theme_fixture` and `packages/protocol/src/
   * plugins.test.ts` already exercise on the wire -- never added to a bundled manifest, and this
   * test is the reason: a `widget` or a `theme` contribution must not silently grow a session
   * header button the way an `editor` contribution does.
   */
  it("ignores a widget or a theme contribution, even from an otherwise-editor-bearing plugin", () => {
    const mixed: MachinePluginStateMsg = {
      manifest: {
        id: "test-pet",
        name: "Test Pet",
        version: "0.0.1",
        permissions: ["storage"],
        contributions: [
          { kind: "widget", id: "test-pet.widget", title: "Pet", entry: "widget/index.js" },
          {
            kind: "theme",
            id: "test-pet.theme",
            name: "Pet Theme",
            tokens: { background: "#111111", foreground: "#eeeeee", card: "#222222", primary: "#7777ff" },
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
        permissions: [],
        contributions: [{ kind: "widget", id: "desktop-pet.widget", title: "Desktop Pet", entry: "desktop-pet.html" }],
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
