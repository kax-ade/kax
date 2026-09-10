import { beforeEach, describe, expect, it } from "vitest";
import { createSessionStore, settingsFromDocument } from "./store.js";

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
    expect(store.getState().installedPlugins).toEqual(["asset-studio"]);
    store.getState().seedInstalledPlugins(["ui-studio"]);
    expect(store.getState().installedPlugins).toEqual(["asset-studio"]);
    // An explicit empty set is a recorded answer too. (A new store reads the document the last one wrote.)
    globalThis.localStorage?.clear();
    const fresh = createSessionStore();
    fresh.getState().seedInstalledPlugins([]);
    fresh.getState().seedInstalledPlugins(["ui-studio"]);
    expect(fresh.getState().installedPlugins).toEqual([]);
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
