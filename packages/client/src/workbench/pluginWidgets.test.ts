import { afterEach, describe, expect, it, vi } from "vitest";
import {
  movePluginWidget,
  onPluginWidgetPrefsChanged,
  pluginWidgetPrefs,
  resetPluginWidgetPrefsForTest,
  setPluginWidgetHidden,
  widgetFits,
  widgetPlacement,
} from "./pluginWidgets.js";

const VIEWPORT = { width: 1280, height: 800 };

afterEach(() => {
  resetPluginWidgetPrefsForTest();
  vi.unstubAllGlobals();
});

describe("pluginWidgets", () => {
  it("shows every widget at its anchor by default", () => {
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget")).toEqual({ hidden: false, dx: 0, dy: 0 });
    expect(widgetPlacement(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget"), VIEWPORT)).toEqual({ right: 24, bottom: 96 });
  });

  it("persists hide and move per (plugin, contribution) and tells listeners", () => {
    const heard = vi.fn();
    const off = onPluginWidgetPrefsChanged(heard);
    setPluginWidgetHidden("desktop-pet", "desktop-pet.widget", true);
    movePluginWidget("desktop-pet", "desktop-pet.widget", -30, 12.5, VIEWPORT);
    movePluginWidget("desktop-pet", "desktop-pet.widget", -10, 0, VIEWPORT);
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
    movePluginWidget("p", "c", Number.NaN, 1e9, VIEWPORT);
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 0, dy: 96 });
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

  it("normalises an old off-screen offset before applying the next drag", () => {
    localStorage.setItem("cadre.pluginWidgets", JSON.stringify({
      [JSON.stringify(["desktop-pet", "desktop-pet.widget"])]: { hidden: false, dx: 400, dy: 0 },
    }));
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget").dx).toBe(400);
    movePluginWidget("desktop-pet", "desktop-pet.widget", -150, 0, VIEWPORT);
    const moved = pluginWidgetPrefs("desktop-pet", "desktop-pet.widget");
    expect(moved.dx).toBe(-126);
    expect(widgetPlacement(moved, VIEWPORT).right).toBe(150);
  });

  it("leaves an untouched axis alone and hides where the widget cannot clear the composer", () => {
    movePluginWidget("desktop-pet", "desktop-pet.widget", 0, 10, { width: 100, height: 800 });
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget").dx).toBe(0);
    expect(widgetPlacement(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget"), VIEWPORT).right).toBe(24);
    expect(widgetFits({ width: 199, height: 800 })).toBe(false);
    expect(widgetFits({ width: 1280, height: 331 })).toBe(false);
    expect(widgetFits({ width: 200, height: 332 })).toBe(true);
  });
});
