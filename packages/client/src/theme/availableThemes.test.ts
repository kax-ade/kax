import { beforeEach, describe, expect, it } from "vitest";
import type { JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { selectActiveTheme, selectAvailableThemes } from "./availableThemes.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { ZERO_THEME_PLUGIN } from "./pluginThemes.fixture.js";

const SERVER: JoinedServer = {
  serverId: "https://relay.example#u-1",
  relayUrl: "https://relay.example",
  userId: "u-1",
  publicKey: "public",
  secretKey: "secret",
  displayName: "Ada",
};

// A new store reads the document the last test's store wrote; every case starts unrecorded.
beforeEach(() => { globalThis.localStorage?.clear(); });

describe("selectAvailableThemes", () => {
  it("is the built-ins alone on a fresh store", () => {
    const store = createSessionStore();
    expect(selectAvailableThemes(store.getState())).toEqual(BUILTIN_THEMES);
  });

  it("adds the installed plugins' themes after the built-ins and the user's own, and drops them when the plugin is uninstalled", () => {
    const store = createSessionStore();
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    const user = { ...BUILTIN_THEMES[0]!, id: "my-theme", name: "Mine" };
    store.getState().setUserThemes([user]);

    expect(selectAvailableThemes(store.getState()).map((t) => t.id)).toEqual([
      ...BUILTIN_THEMES.map((t) => t.id),
      "my-theme",
      "cadre-zero-theme-zero",
    ]);

    store.getState().setPluginInstalled("cadre.zero-theme", false);
    expect(selectAvailableThemes(store.getState()).map((t) => t.id)).toEqual([...BUILTIN_THEMES.map((t) => t.id), "my-theme"]);
  });

  it("returns the same array across store updates that touch neither source", () => {
    const store = createSessionStore();
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    const before = selectAvailableThemes(store.getState());
    store.getState().setThemeMode("dark");
    store.getState().setLocale("zh-CN");
    expect(selectAvailableThemes(store.getState())).toBe(before);
    store.getState().setUserThemes([]);
    expect(selectAvailableThemes(store.getState())).not.toBe(before);
  });

  /**
   * The memo has to survive interleaving, not just repetition. A `useSessionState` selector that
   * returns a fresh array whenever another store asked in between is not merely slow: React's
   * `useSyncExternalStore` treats an unstable snapshot as a change and re-renders without end.
   */
  it("keeps each store's array stable even when another store asks in between", () => {
    const a = createSessionStore();
    const b = createSessionStore();
    a.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    // A recorded empty answer, not a seed: a fresh seed would install zero-theme by default (#752).
    b.setState({ installedPlugins: [] });

    const firstA = selectAvailableThemes(a.getState());
    const firstB = selectAvailableThemes(b.getState());
    expect(selectAvailableThemes(a.getState())).toBe(firstA);
    expect(selectAvailableThemes(b.getState())).toBe(firstB);
    expect(firstA).not.toBe(firstB);
    expect(firstA.map((t) => t.id)).toContain("cadre-zero-theme-zero");
    expect(firstB.map((t) => t.id)).not.toContain("cadre-zero-theme-zero");
  });

  it("needs no machine and no roster: a theme is the app's, not a daemon's", () => {
    const store = createSessionStore();
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setMachines([{
      machineId: "remote-1",
      name: "Remote",
      online: true,
      capabilities: [],
      lastSeenAt: "2026-09-03T00:00:00.000Z",
      plugins: [{ ...ZERO_THEME_PLUGIN, enabled: true }],
    }], SERVER.serverId);
    // Enabled on a machine somewhere is not installed here.
    expect(selectAvailableThemes(store.getState())).toEqual(BUILTIN_THEMES);
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    expect(selectAvailableThemes(store.getState()).map((t) => t.id)).toContain("cadre-zero-theme-zero");
  });
});

describe("selectActiveTheme", () => {
  it("names the chosen theme, keeps the last one while the set is unrecorded, and falls back once it is", () => {
    const store = createSessionStore();
    store.getState().setThemeId("cadre-zero-theme-zero");
    // Never recorded: not an answer, so nothing is repainted yet.
    expect(selectActiveTheme(store.getState())).toBeUndefined();
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    expect(selectActiveTheme(store.getState())?.id).toBe("cadre-zero-theme-zero");
    store.getState().setPluginInstalled("cadre.zero-theme", false);
    expect(selectActiveTheme(store.getState())?.id).toBe(BUILTIN_THEMES[0]!.id);
    expect(store.getState().themeId).toBe("cadre-zero-theme-zero");
  });
});

it("keeps local plugin themes available inside a shared workspace with a colliding remote id", () => {
  const store = createSessionStore();
  store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  store.getState().setMachines([{ machineId: "m-1", name: "Remote", online: true, capabilities: [], lastSeenAt: "2026-09-07T00:00:00Z", plugins: [] }]);
  expect(selectAvailableThemes(store.getState()).map((theme) => theme.id)).toContain("cadre-zero-theme-zero");
  expect(store.getState().active.contextId).toBe(SERVER.serverId);
});


it("disables and re-enables an installed app theme without a daemon", () => {
  const store = createSessionStore();
  store.getState().setPluginInstalled("cadre.zero-theme", true);
  store.getState().setAppPluginEnabled("cadre.zero-theme", false);
  expect(store.getState().installedPlugins).toContain("cadre.zero-theme");
  expect(selectAvailableThemes(store.getState()).map((theme) => theme.id)).not.toContain("cadre-zero-theme-zero");
  store.getState().setAppPluginEnabled("cadre.zero-theme", true);
  expect(selectAvailableThemes(store.getState()).map((theme) => theme.id)).toContain("cadre-zero-theme-zero");
});
