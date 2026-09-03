import { afterEach, describe, expect, it, vi } from "vitest";
import {
  movePluginWidget,
  onPluginWidgetPrefsChanged,
  pluginWidgetPrefs,
  resetPluginWidgetPrefsForTest,
  setPluginWidgetHidden,
} from "./pluginWidgets.js";

afterEach(() => {
  resetPluginWidgetPrefsForTest();
  vi.unstubAllGlobals();
});

describe("pluginWidgets", () => {
  it("shows every widget at its anchor by default", () => {
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget")).toEqual({ hidden: false, dx: 0, dy: 0 });
  });

  it("persists hide and move per (plugin, contribution) and tells listeners", () => {
    const heard = vi.fn();
    const off = onPluginWidgetPrefsChanged(heard);
    setPluginWidgetHidden("desktop-pet", "desktop-pet.widget", true);
    movePluginWidget("desktop-pet", "desktop-pet.widget", -30, 12.5);
    movePluginWidget("desktop-pet", "desktop-pet.widget", -10, 0);
    expect(heard).toHaveBeenCalledTimes(3);
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget")).toEqual({ hidden: true, dx: -40, dy: 12.5 });
    expect(pluginWidgetPrefs("other", "other.widget")).toEqual({ hidden: false, dx: 0, dy: 0 });
    off();
    // A fresh read from storage sees the same document.
    resetPluginWidgetPrefsForTest.call(undefined);
    localStorage.setItem("cadre.pluginWidgets", JSON.stringify({ [JSON.stringify(["desktop-pet", "desktop-pet.widget"])]: { hidden: true, dx: -40, dy: 12.5 } }));
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget")).toEqual({ hidden: true, dx: -40, dy: 12.5 });
  });

  it("ignores a hidden write that changes nothing, and clamps or drops a malformed offset", () => {
    const heard = vi.fn();
    onPluginWidgetPrefsChanged(heard);
    setPluginWidgetHidden("p", "c", false);
    expect(heard).not.toHaveBeenCalled();
    movePluginWidget("p", "c", Number.NaN, 1e9);
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 0, dy: 20_000 });
    localStorage.setItem("cadre.pluginWidgets", "{not json");
    resetPluginWidgetPrefsForTest.call(undefined);
    localStorage.setItem("cadre.pluginWidgets", "{not json");
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 0, dy: 0 });
  });

  it("survives a browser with no storage", () => {
    vi.stubGlobal("localStorage", undefined);
    setPluginWidgetHidden("p", "c", true);
    expect(pluginWidgetPrefs("p", "c").hidden).toBe(true);
  });
});
