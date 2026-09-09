import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installPluginWidgetStorage,
  movePluginWidget,
  onPluginWidgetPrefsChanged,
  pluginWidgetPrefs,
  readPluginWidgetPrefs,
  resetPluginWidgetPrefsForTest,
  setPluginWidgetHidden,
  widgetFits,
  widgetPlacement,
  type PluginWidgetPrefs,
} from "./pluginWidgets.js";

const VIEWPORT = { width: 1280, height: 800 };

/** A storage seam over one variable, standing in for `Settings.pluginWidgets`. */
function memoryStorage(initial: unknown = undefined) {
  let held: unknown = initial;
  return { read: () => held, write: (next: Record<string, PluginWidgetPrefs>) => { held = next; }, get held() { return held; } };
}

afterEach(() => {
  resetPluginWidgetPrefsForTest();
  vi.unstubAllGlobals();
});

describe("pluginWidgets", () => {
  it("shows every widget at its anchor by default", () => {
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget")).toEqual({ hidden: false, dx: 0, dy: 0 });
    expect(widgetPlacement(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget"), VIEWPORT)).toEqual({ right: 24, bottom: 96 });
  });

  it("persists hide and move per (plugin, contribution) and tells listeners", () => {
    const heard = vi.fn();
    const off = onPluginWidgetPrefsChanged(heard);
    setPluginWidgetHidden("cadre.desktop-pet", "cadre.desktop-pet.widget", true);
    movePluginWidget("cadre.desktop-pet", "cadre.desktop-pet.widget", -30, 12.5, VIEWPORT);
    movePluginWidget("cadre.desktop-pet", "cadre.desktop-pet.widget", -10, 0, VIEWPORT);
    expect(heard).toHaveBeenCalledTimes(3);
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget")).toEqual({ hidden: true, dx: -40, dy: 12.5 });
    expect(pluginWidgetPrefs("other", "other.widget")).toEqual({ hidden: false, dx: 0, dy: 0 });
    off();
  });

  it("writes through the installed storage and reads a fresh page's preferences back from it", () => {
    const storage = memoryStorage();
    installPluginWidgetStorage(storage);
    setPluginWidgetHidden("cadre.desktop-pet", "cadre.desktop-pet.widget", true);
    movePluginWidget("cadre.desktop-pet", "cadre.desktop-pet.widget", -40, 12.5, VIEWPORT);
    expect(storage.held).toEqual({ [JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]: { hidden: true, dx: -40, dy: 12.5 } });
    // A fresh page installs the same storage and sees the same document.
    resetPluginWidgetPrefsForTest();
    installPluginWidgetStorage(memoryStorage(storage.held));
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget")).toEqual({ hidden: true, dx: -40, dy: 12.5 });
  });

  it("installing the storage replaces what the page held and tells listeners", () => {
    setPluginWidgetHidden("p", "c", true);
    const heard = vi.fn();
    onPluginWidgetPrefsChanged(heard);
    installPluginWidgetStorage(memoryStorage({ [JSON.stringify(["p", "c"])]: { hidden: false, dx: 5, dy: 0 } }));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 5, dy: 0 });
  });

  it("ignores a hidden write that changes nothing, and clamps or drops a malformed offset", () => {
    const heard = vi.fn();
    onPluginWidgetPrefsChanged(heard);
    setPluginWidgetHidden("p", "c", false);
    expect(heard).not.toHaveBeenCalled();
    movePluginWidget("p", "c", Number.NaN, 1e9, VIEWPORT);
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 0, dy: 96 });
    // A document that is not a preference map, or whose entries are not preferences.
    expect(readPluginWidgetPrefs("{not json")).toEqual({});
    expect(readPluginWidgetPrefs({ a: { hidden: "yes", dx: "x", dy: null }, b: 3 })).toEqual({ a: { hidden: false, dx: 0, dy: 0 } });
    resetPluginWidgetPrefsForTest();
    installPluginWidgetStorage({ read: () => { throw new Error("unreadable"); }, write: () => { throw new Error("full"); } });
    expect(pluginWidgetPrefs("p", "c")).toEqual({ hidden: false, dx: 0, dy: 0 });
    setPluginWidgetHidden("p", "c", true);
    expect(pluginWidgetPrefs("p", "c").hidden).toBe(true);
  });

  it("reads a preference stored under a built-in's flat id under its namespaced one", () => {
    // Both halves of the key move together: only the publisher prefix was added, so the
    // contribution keeps its local suffix (spec 2026-09-08 §1.3).
    expect(readPluginWidgetPrefs({ [JSON.stringify(["desktop-pet", "desktop-pet.widget"])]: { hidden: true, dx: 3, dy: 4 } }))
      .toEqual({ [JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]: { hidden: true, dx: 3, dy: 4 } });
    installPluginWidgetStorage(memoryStorage({ [JSON.stringify(["desktop-pet", "desktop-pet.widget"])]: { hidden: true, dx: 0, dy: 0 } }));
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget").hidden).toBe(true);
    // A key this build did not write is left exactly as it came rather than guessed at.
    expect(readPluginWidgetPrefs({ "not a tuple": { hidden: true, dx: 0, dy: 0 } }))
      .toEqual({ "not a tuple": { hidden: true, dx: 0, dy: 0 } });
  });

  /*
    A downgrade and back leaves both spellings of one widget in the document. They collapse onto the
    same key, so one of them is discarded -- and *which* must be the rule the daemon's own migration
    follows (the new name wins), not whichever the object happened to list second.
  */
  it("lets the namespaced key win over the flat one, whichever order the document lists them in", () => {
    const flat = JSON.stringify(["desktop-pet", "desktop-pet.widget"]);
    const namespaced = JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"]);
    const newer = { hidden: false, dx: 7, dy: 8 };
    const older = { hidden: true, dx: 1, dy: 2 };
    expect(readPluginWidgetPrefs({ [flat]: older, [namespaced]: newer })).toEqual({ [namespaced]: newer });
    expect(readPluginWidgetPrefs({ [namespaced]: newer, [flat]: older })).toEqual({ [namespaced]: newer });
  });

  it("keeps preferences for the page when no storage is installed", () => {
    setPluginWidgetHidden("p", "c", true);
    expect(pluginWidgetPrefs("p", "c").hidden).toBe(true);
  });

  it("normalises an old off-screen offset before applying the next drag", () => {
    installPluginWidgetStorage(memoryStorage({
      [JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]: { hidden: false, dx: 400, dy: 0 },
    }));
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget").dx).toBe(400);
    movePluginWidget("cadre.desktop-pet", "cadre.desktop-pet.widget", -150, 0, VIEWPORT);
    const moved = pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget");
    expect(moved.dx).toBe(-126);
    expect(widgetPlacement(moved, VIEWPORT).right).toBe(150);
  });

  it("leaves an untouched axis alone and hides where the widget cannot clear the composer", () => {
    movePluginWidget("cadre.desktop-pet", "cadre.desktop-pet.widget", 0, 10, { width: 100, height: 800 });
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget").dx).toBe(0);
    expect(widgetPlacement(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget"), VIEWPORT).right).toBe(24);
    expect(widgetFits({ width: 199, height: 800 })).toBe(false);
    expect(widgetFits({ width: 1280, height: 331 })).toBe(false);
    expect(widgetFits({ width: 200, height: 332 })).toBe(true);
  });
});
