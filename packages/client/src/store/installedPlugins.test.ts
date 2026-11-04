import { beforeEach, describe, expect, it } from "vitest";
import { selectAvailableThemes } from "../theme/availableThemes.js";
import { isPluginInstalled } from "../workbench/pluginScope.js";
import { createSessionStore, DEFAULT_INSTALLED_PLUGINS, settingsFromDocument } from "./store.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";
import { CORE_PLUGIN_IDS } from "../plugins/corePlugins.js";

beforeEach(() => { globalThis.localStorage?.clear(); });

describe("installedPlugins", () => {
  it("is absent, not empty, when the stored document never recorded one", () => {
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).installedPlugins).toBeUndefined();
    expect(settingsFromDocument(undefined).installedPlugins).toBeUndefined();
  });

  it("reads only well-formed ids and keeps an explicit empty set", () => {
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: [], gitPanelDefaultVersion: 1 })).installedPlugins).toEqual([]);
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["cadre.asset-studio", 42, "", "cadre.desktop-pet"], gitPanelDefaultVersion: 1 })).installedPlugins).toEqual(["cadre.asset-studio", "cadre.desktop-pet"]);
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: "cadre.asset-studio" })).installedPlugins).toBeUndefined();
  });

  /*
    The daemon's own migration (`crate::paths::migrate_plugin_ids`) cannot reach this set: it is the
    *app-wide* installed record and lives in the client's own config document. Without the rename
    here, upgrading turns every built-in a person had installed into an id nothing on the roster
    answers to, and the Store offers none of them.
  */
  it("reads a flat built-in id as the namespaced one it was renamed to", () => {
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["asset-studio", "gear-zero-sync", "someone-else.thing"], zeroPluginsSplitVersion: 1, gitPanelDefaultVersion: 1 })).installedPlugins)
      .toEqual(["cadre.asset-studio", "cadre.gear-zero-sync", "someone-else.thing"]);
    // A document written after the rename is unchanged, and one holding both forms of the same
    // plugin -- a downgrade and re-upgrade -- keeps one entry rather than offering it twice.
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["cadre.ui-studio", "ui-studio"], gitPanelDefaultVersion: 1 })).installedPlugins)
      .toEqual(["cadre.ui-studio"]);
  });

  /*
    The migration matters because of what reads the set, so this drives the predicate every offer
    path goes through -- the Store's rows, the plugins menu, `openPlugin`, the theme list -- rather
    than only the loader that produced it.
  */
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("leaves a plugin installed app-wide across the rename, so it is still offered", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["asset-studio", "zero-theme"] }));
    const installed = createSessionStore().getState().installedPlugins;
    expect(isPluginInstalled(installed, "cadre.asset-studio")).toBe(true);
    expect(isPluginInstalled(installed, "cadre.zero-theme")).toBe(true);
    expect(isPluginInstalled(installed, "cadre.desktop-pet")).toBe(false);
    // And the theme that plugin contributes is on offer, which is the app layer's other consumer.
    expect(selectAvailableThemes({ installedPlugins: installed, userThemes: [] }).map((theme) => theme.id))
      .toContain("cadre-zero-theme-zero");
  });

  it("rewrites the namespaced id, so the flat one is read exactly once", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["asset-studio"], gitPanelDefaultVersion: 1 }));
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
    expect(store.getState().installedPlugins).toEqual([...DEFAULT_INSTALLED_PLUGINS, "cadre.asset-studio"]);
    store.getState().seedInstalledPlugins(["cadre.ui-studio"]);
    expect(store.getState().installedPlugins).toEqual([...DEFAULT_INSTALLED_PLUGINS, "cadre.asset-studio"]);
  });

  /**
   * #752: the public alpha starts with the theme and the pet, and every studio plugin off. That is
   * the *seed*, so it reaches a fresh install and nothing else.
   */
  it("gives a fresh install the theme, pet and full core set, and no studio plugin", () => {
    globalThis.localStorage?.clear();
    const fresh = createSessionStore();
    expect(fresh.getState().installedPlugins).toBeUndefined();
    // A fresh machine's roster: every bundled plugin reported, none enabled.
    fresh.getState().seedInstalledPlugins([]);
    // Git is the Summary card's only git section since the built-in went (#1226, #1157).
    expect(fresh.getState().installedPlugins).toEqual([
      "cadre.zero-theme", "cadre.desktop-pet", "cadre.git-panel", "cadre.core", "cadre.github",
      "cadre.claude", "cadre.codex", "cadre.gemini",
    ]);
    expect(DEFAULT_INSTALLED_PLUGINS).toEqual(fresh.getState().installedPlugins);
    for (const studio of ["cadre.gear-zero-sync", "cadre.gear-zero-assets", "cadre.gear-zero-help", "cadre.godot-play", "cadre.ui-studio", "cadre.asset-studio", "cadre.3d-previewer"]) {
      expect(fresh.getState().installedPlugins).not.toContain(studio);
    }
  });

  it("leaves an existing install exactly as it was: nothing it enabled is removed, nothing it removed comes back", () => {
    // The owner's team: studio plugins on, the pet uninstalled.
    const team = createSessionStore({ settings: settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["gear-zero-sync", "godot-play"], zeroPluginsSplitVersion: 1, gitPanelDefaultVersion: 1 })) });
    team.getState().seedInstalledPlugins(["cadre.gear-zero-sync", "cadre.godot-play", "cadre.ui-studio"]);
    expect(team.getState().installedPlugins).toEqual(["cadre.gear-zero-sync", "cadre.godot-play"]);
    // And an explicit empty set is a recorded answer too, so the defaults do not reach it either.
    const emptied = createSessionStore({ settings: settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: [], gitPanelDefaultVersion: 1 })) });
    emptied.getState().seedInstalledPlugins([]);
    expect(emptied.getState().installedPlugins).toEqual([]);
  });
});

/*
  #1157: the Summary card's git section is the Git plugin's alone since #1226 removed the built-in
  copy, so an install seeded before Git joined the defaults would show no git at all. The loader adds
  it once; the stamp it writes back is what makes a later uninstall hold.
*/
describe("the Git plugin, added once to an existing install", () => {
  it("adds Git to a set recorded before it was a default, and only once", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["cadre.desktop-pet"], zeroPluginsSplitVersion: 1 }));
    const store = createSessionStore();
    expect(store.getState().installedPlugins).toEqual(["cadre.desktop-pet", "cadre.git-panel"]);
    store.getState().setPluginInstalled("cadre.git-panel", false);
    const saved = JSON.parse(globalThis.localStorage?.getItem("cadre.settings") ?? "{}");
    expect(saved.gitPanelDefaultVersion).toBe(1);
    expect(createSessionStore().getState().installedPlugins).toEqual(["cadre.desktop-pet"]);
  });

  it("leaves a fresh install's absent set absent, for the seed to fill", () => {
    expect(settingsFromDocument(JSON.stringify({ themeId: "quiet-editorial" })).installedPlugins).toBeUndefined();
  });

  it("does not add Git twice to a set that already has it", () => {
    expect(settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["cadre.git-panel", "cadre.zero-theme"] })).installedPlugins)
      .toEqual(["cadre.git-panel", "cadre.zero-theme"]);
  });
});

describe("Core defaults", () => {
  it("upgrades a recorded installed set with every core plugin, including providers", () => {
    const old = settingsFromDocument(JSON.stringify({
      installedPlugins: ["cadre.asset-studio", "cadre.git-panel", "cadre.core", "cadre.claude"],
      gitPanelDefaultVersion: 1,
      corePluginDefaultVersion: 1,
    }));
    expect(old.installedPlugins).toEqual([
      "cadre.asset-studio", "cadre.git-panel", "cadre.core", "cadre.claude",
      "cadre.github", "cadre.codex", "cadre.gemini",
    ]);
    expect(old.corePluginDefaultVersion).toBe(2);
  });

  it("adds Core once on upgrade and preserves a later disable across reloads", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ installedPlugins: [], gitPanelDefaultVersion: 1 }));
    const store = createSessionStore();
    expect(store.getState().installedPlugins).toEqual(CORE_PLUGIN_IDS);
    store.getState().setAppPluginEnabled("cadre.core", false);
    const reopened = createSessionStore();
    expect(reopened.getState().installedPlugins).toEqual(CORE_PLUGIN_IDS);
    expect(reopened.getState().disabledAppPlugins).toContain("cadre.core");
    expect(JSON.parse(globalThis.localStorage?.getItem("cadre.settings") ?? "{}").corePluginDefaultVersion).toBe(2);
    reopened.getState().setPluginInstalled("cadre.core", false);
    expect(createSessionStore().getState().installedPlugins).toEqual(CORE_PLUGIN_IDS.filter((id) => id !== "cadre.core"));
  });

  it("retains existing app disables and does not duplicate Core on upgrade", () => {
    const migrated = settingsFromDocument(JSON.stringify({ installedPlugins: ["cadre.core"], disabledAppPlugins: ["cadre.core"], gitPanelDefaultVersion: 1 }));
    expect(migrated.installedPlugins).toEqual(["cadre.core", ...CORE_PLUGIN_IDS.filter((id) => id !== "cadre.core")]);
    expect(migrated.disabledAppPlugins).toEqual(["cadre.core"]);
    expect(settingsFromDocument(JSON.stringify({ installedPlugins: [], disabledAppPlugins: ["cadre.core"], gitPanelDefaultVersion: 1 })).disabledAppPlugins).toEqual(["cadre.core"]);
  });

  it("records a provider disable without removing its installation or adding it again later", () => {
    globalThis.localStorage?.setItem("cadre.settings", JSON.stringify({ installedPlugins: ["cadre.core"], corePluginDefaultVersion: 1, gitPanelDefaultVersion: 1 }));
    const store = createSessionStore();
    store.getState().setAppPluginEnabled("cadre.codex", false);
    const reopened = createSessionStore();
    expect(reopened.getState().installedPlugins).toContain("cadre.codex");
    expect(reopened.getState().disabledAppPlugins).toContain("cadre.codex");
    reopened.getState().setPluginInstalled("cadre.codex", false);
    expect(createSessionStore().getState().installedPlugins).not.toContain("cadre.codex");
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


it("persists app-level disable separately and clears it on uninstall", () => {
  const store = createSessionStore();
  store.getState().setPluginInstalled("cadre.desktop-pet", true);
  store.getState().setAppPluginEnabled("cadre.desktop-pet", false);
  const saved = settingsFromDocument(globalThis.localStorage?.getItem("cadre.settings") ?? undefined);
  expect(saved.installedPlugins).toEqual(["cadre.desktop-pet"]);
  expect(saved.disabledAppPlugins).toEqual(["cadre.desktop-pet"]);
  const reopened = createSessionStore({ settings: saved });
  expect(reopened.getState().disabledAppPlugins).toEqual(["cadre.desktop-pet"]);
  reopened.getState().setAppPluginEnabled("cadre.desktop-pet", true);
  expect(reopened.getState().disabledAppPlugins).toEqual([]);
  reopened.getState().setAppPluginEnabled("cadre.desktop-pet", false);
  reopened.getState().setPluginInstalled("cadre.desktop-pet", false);
  expect(reopened.getState().disabledAppPlugins).toEqual([]);
});

it("migrates the combined package once and respects subsequent independent choices", () => {
  const old = settingsFromDocument(JSON.stringify({ corePluginDefaultVersion: 2, installedPlugins: ["gear-zero-sync"], disabledAppPlugins: ["gear-zero-sync"], gitPanelDefaultVersion: 1 }));
  expect(old.installedPlugins).toEqual(["cadre.gear-zero-sync", "cadre.gear-zero-help"]);
  expect(old.disabledAppPlugins).toEqual(["cadre.gear-zero-sync", "cadre.gear-zero-help"]);
  expect(old.zeroPluginsSplitVersion).toBe(1);
  const current = settingsFromDocument(JSON.stringify({ ...old, installedPlugins: ["cadre.gear-zero-sync"], disabledAppPlugins: [] }));
  expect(current.installedPlugins).toEqual(["cadre.gear-zero-sync"]);
  expect(current.disabledAppPlugins).toEqual([]);
  const store = createSessionStore();
  store.getState().setPluginInstalled("cadre.gear-zero-help", true);
  expect(store.getState().installedPlugins).toEqual(["cadre.gear-zero-help"]);
});
