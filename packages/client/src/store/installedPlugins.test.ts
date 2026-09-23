import { beforeEach, describe, expect, it } from "vitest";
import { selectAvailableThemes } from "../theme/availableThemes.js";
import { isPluginInstalled } from "../workbench/pluginScope.js";
import { createSessionStore, settingsFromDocument } from "./store.js";

beforeEach(() => { globalThis.localStorage?.clear(); });

describe("installedPlugins", () => {
  it("is absent, not empty, when the stored document never recorded one", () => {
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).installedPlugins).toBeUndefined();
    expect(settingsFromDocument(undefined).installedPlugins).toBeUndefined();
  });

  it("reads only well-formed ids and keeps an explicit empty set", () => {
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: [] })).installedPlugins).toEqual([]);
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: ["cadre.asset-studio", 42, "", "cadre.desktop-pet"] })).installedPlugins).toEqual(["cadre.asset-studio", "cadre.desktop-pet"]);
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: "cadre.asset-studio" })).installedPlugins).toBeUndefined();
  });

  /*
    The daemon's own migration (`crate::paths::migrate_plugin_ids`) cannot reach this set: it is the
    *app-wide* installed record and lives in the client's own config document. Without the rename
    here, upgrading turns every built-in a person had installed into an id nothing on the roster
    answers to, and the Store offers none of them.
  */
  it("reads a flat built-in id as the namespaced one it was renamed to", () => {
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: ["asset-studio", "gear-zero-sync", "someone-else.thing"] })).installedPlugins)
      .toEqual(["cadre.asset-studio", "cadre.gear-zero-sync", "someone-else.thing"]);
    // A document written after the rename is unchanged, and one holding both forms of the same
    // plugin -- a downgrade and re-upgrade -- keeps one entry rather than offering it twice.
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: ["cadre.ui-studio", "ui-studio"] })).installedPlugins)
      .toEqual(["cadre.ui-studio"]);
  });

  /*
    The migration matters because of what reads the set, so this drives the predicate every offer
    path goes through -- the Store's rows, the plugins menu, `openPlugin`, the theme list -- rather
    than only the loader that produced it.
  */
  it("leaves a plugin installed app-wide across the rename, so it is still offered", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ installedPlugins: ["asset-studio", "zero-theme"] }));
    const installed = createSessionStore().getState().installedPlugins;
    expect(isPluginInstalled(installed, "cadre.asset-studio")).toBe(true);
    expect(isPluginInstalled(installed, "cadre.zero-theme")).toBe(true);
    expect(isPluginInstalled(installed, "cadre.desktop-pet")).toBe(false);
    // And the theme that plugin contributes is on offer, which is the app layer's other consumer.
    expect(selectAvailableThemes({ installedPlugins: installed, userThemes: [] }).map((theme) => theme.id))
      .toContain("cadre-zero-theme-zero");
  });

  it("rewrites the namespaced id, so the flat one is read exactly once", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ installedPlugins: ["asset-studio"] }));
    const store = createSessionStore();
    expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]);
    store.getState().setPluginInstalled("cadre.desktop-pet", true);
    expect(JSON.parse(globalThis.localStorage?.getItem("cadre.settings") ?? "{}").installedPlugins)
      .toEqual(["cadre.asset-studio", "cadre.desktop-pet"]);
    // And uninstalling it stays uninstalled: the flat id is no longer in the document to come back.
    store.getState().setPluginInstalled("cadre.asset-studio", false);
    expect(settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined).installedPlugins)
      .toEqual(["cadre.desktop-pet"]);
  });

  it("installs and uninstalls, persisting each write", () => {
    const store = createSessionStore();
    expect(store.getState().installedPlugins).toBeUndefined();
    store.getState().setPluginInstalled("cadre.asset-studio", true);
    expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]);
    store.getState().setPluginInstalled("cadre.asset-studio", true);
    store.getState().setPluginInstalled("cadre.desktop-pet", true);
    store.getState().setPluginInstalled("cadre.asset-studio", false);
    expect(store.getState().installedPlugins).toEqual(["cadre.desktop-pet"]);
    expect(settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined).installedPlugins).toEqual(["cadre.desktop-pet"]);
  });

  it("seeds once from a roster, and never again", () => {
    const store = createSessionStore();
    store.getState().seedInstalledPlugins(["cadre.asset-studio"]);
    expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]);
    store.getState().seedInstalledPlugins(["cadre.ui-studio"]);
    expect(store.getState().installedPlugins).toEqual(["cadre.asset-studio"]);
    // An explicit empty set is a recorded answer too. (A new store reads the document the last one wrote.)
    globalThis.localStorage?.clear();
    const fresh = createSessionStore();
    fresh.getState().seedInstalledPlugins([]);
    fresh.getState().seedInstalledPlugins(["cadre.ui-studio"]);
    expect(fresh.getState().installedPlugins).toEqual([]);
  });
});

describe("themeId", () => {
  it("reads the Zero theme's stored id under the one the rename gave it", () => {
    expect(settingsFromDocument(JSON.stringify({ themeId: "zero-theme-zero" })).themeId).toBe("cadre-zero-theme-zero");
    // Every other stored id -- a built-in theme, a user's own file -- is left exactly as it came.
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).themeId).toBe("quiet-editorial");
    expect(settingsFromDocument(JSON.stringify({ themeId: "zero-theme-mine" })).themeId).toBe("zero-theme-mine");
  });
});

describe("pluginWidgets", () => {
  it("round-trips per-widget position and visibility", () => {
    const store = createSessionStore();
    store.getState().setPluginWidgets({ '["cadre.desktop-pet","cadre.desktop-pet.widget"]': { hidden: true, dx: 10, dy: -5 } });
    expect(settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined).pluginWidgets).toEqual({ '["cadre.desktop-pet","cadre.desktop-pet.widget"]': { hidden: true, dx: 10, dy: -5 } });
  });

  it("drops entries that are not a preference", () => {
    expect(settingsFromDocument(JSON.stringify({ pluginWidgets: { a: { hidden: true, dx: 1, dy: 2 }, b: 3, c: { hidden: "yes", dx: "x", dy: null } } })).pluginWidgets)
      .toEqual({ a: { hidden: true, dx: 1, dy: 2 }, c: { hidden: false, dx: 0, dy: 0 } });
  });
});
