import { beforeEach, describe, expect, it } from "vitest";
import { createSessionStore, DEFAULT_INSTALLED_PLUGINS, settingsFromDocument } from "./store.js";

beforeEach(() => { globalThis.localStorage?.clear(); });

describe("installedPlugins", () => {
  it("is absent, not empty, when the stored document never recorded one", () => {
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).installedPlugins).toBeUndefined();
    expect(settingsFromDocument(undefined).installedPlugins).toBeUndefined();
  });

  it("reads only well-formed ids and keeps an explicit empty set", () => {
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: [] })).installedPlugins).toEqual([]);
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: ["asset-studio", 42, "", "desktop-pet"] })).installedPlugins).toEqual(["asset-studio", "desktop-pet"]);
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: "asset-studio" })).installedPlugins).toBeUndefined();
  });

  it("installs and uninstalls, persisting each write", () => {
    const store = createSessionStore();
    expect(store.getState().installedPlugins).toBeUndefined();
    store.getState().setPluginInstalled("asset-studio", true);
    expect(store.getState().installedPlugins).toEqual(["asset-studio"]);
    store.getState().setPluginInstalled("asset-studio", true);
    store.getState().setPluginInstalled("desktop-pet", true);
    store.getState().setPluginInstalled("asset-studio", false);
    expect(store.getState().installedPlugins).toEqual(["desktop-pet"]);
    expect(settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined).installedPlugins).toEqual(["desktop-pet"]);
  });

  it("seeds once from a roster, and never again", () => {
    const store = createSessionStore();
    store.getState().seedInstalledPlugins(["asset-studio"]);
    expect(store.getState().installedPlugins).toEqual(["zero-theme", "desktop-pet", "asset-studio"]);
    store.getState().seedInstalledPlugins(["ui-studio"]);
    expect(store.getState().installedPlugins).toEqual(["zero-theme", "desktop-pet", "asset-studio"]);
  });

  /**
   * #752: the public alpha starts with the theme and the pet, and every studio plugin off. That is
   * the *seed*, so it reaches a fresh install and nothing else.
   */
  it("gives a fresh install the theme and the pet, and no studio plugin", () => {
    globalThis.localStorage?.clear();
    const fresh = createSessionStore();
    expect(fresh.getState().installedPlugins).toBeUndefined();
    // A fresh machine's roster: every bundled plugin reported, none enabled.
    fresh.getState().seedInstalledPlugins([]);
    expect(fresh.getState().installedPlugins).toEqual(["zero-theme", "desktop-pet"]);
    expect(DEFAULT_INSTALLED_PLUGINS).toEqual(["zero-theme", "desktop-pet"]);
    for (const studio of ["gear-zero-sync", "gear-zero-assets", "gear-zero-help", "godot-play", "ui-studio", "asset-studio", "3d-previewer"]) {
      expect(fresh.getState().installedPlugins).not.toContain(studio);
    }
  });

  it("leaves an existing install exactly as it was: nothing it enabled is removed, nothing it removed comes back", () => {
    // The owner's team: studio plugins on, the pet uninstalled.
    const team = createSessionStore({ settings: settingsFromDocument(JSON.stringify({ installedPlugins: ["gear-zero-sync", "godot-play"], zeroPluginsSplitVersion: 1 })) });
    team.getState().seedInstalledPlugins(["gear-zero-sync", "godot-play", "ui-studio"]);
    expect(team.getState().installedPlugins).toEqual(["gear-zero-sync", "godot-play"]);
    // And an explicit empty set is a recorded answer too, so the defaults do not reach it either.
    const emptied = createSessionStore({ settings: settingsFromDocument(JSON.stringify({ installedPlugins: [] })) });
    emptied.getState().seedInstalledPlugins([]);
    expect(emptied.getState().installedPlugins).toEqual([]);
  });
});

describe("pluginWidgets", () => {
  it("round-trips per-widget position and visibility", () => {
    const store = createSessionStore();
    store.getState().setPluginWidgets({ '["desktop-pet","desktop-pet.widget"]': { hidden: true, dx: 10, dy: -5 } });
    expect(settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined).pluginWidgets).toEqual({ '["desktop-pet","desktop-pet.widget"]': { hidden: true, dx: 10, dy: -5 } });
  });

  it("drops entries that are not a preference", () => {
    expect(settingsFromDocument(JSON.stringify({ pluginWidgets: { a: { hidden: true, dx: 1, dy: 2 }, b: 3, c: { hidden: "yes", dx: "x", dy: null } } })).pluginWidgets)
      .toEqual({ a: { hidden: true, dx: 1, dy: 2 }, c: { hidden: false, dx: 0, dy: 0 } });
  });
});


it("persists app-level disable separately and clears it on uninstall", () => {
  const store = createSessionStore();
  store.getState().setPluginInstalled("desktop-pet", true);
  store.getState().setAppPluginEnabled("desktop-pet", false);
  const saved = settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined);
  expect(saved.installedPlugins).toEqual(["desktop-pet"]);
  expect(saved.disabledAppPlugins).toEqual(["desktop-pet"]);
  const reopened = createSessionStore({ settings: saved });
  expect(reopened.getState().disabledAppPlugins).toEqual(["desktop-pet"]);
  reopened.getState().setAppPluginEnabled("desktop-pet", true);
  expect(reopened.getState().disabledAppPlugins).toEqual([]);
  reopened.getState().setAppPluginEnabled("desktop-pet", false);
  reopened.getState().setPluginInstalled("desktop-pet", false);
  expect(reopened.getState().disabledAppPlugins).toEqual([]);
});

it("migrates the combined package once and respects subsequent independent choices", () => {
  const old = settingsFromDocument(JSON.stringify({ installedPlugins: ["gear-zero-sync"], disabledAppPlugins: ["gear-zero-sync"] }));
  expect(old.installedPlugins).toEqual(["gear-zero-sync", "gear-zero-help"]);
  expect(old.disabledAppPlugins).toEqual(["gear-zero-sync", "gear-zero-help"]);
  expect(old.zeroPluginsSplitVersion).toBe(1);
  const current = settingsFromDocument(JSON.stringify({ ...old, installedPlugins: ["gear-zero-sync"], disabledAppPlugins: [] }));
  expect(current.installedPlugins).toEqual(["gear-zero-sync"]);
  expect(current.disabledAppPlugins).toEqual([]);
  const store = createSessionStore();
  store.getState().setPluginInstalled("gear-zero-help", true);
  expect(store.getState().installedPlugins).toEqual(["gear-zero-help"]);
});
