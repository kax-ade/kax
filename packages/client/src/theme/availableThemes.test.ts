import { describe, expect, it } from "vitest";
import type { JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { localPluginRoster, selectActiveTheme, selectAvailableThemes } from "./availableThemes.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { ZERO_THEME_PLUGIN, seedLocalMachine } from "./pluginThemes.fixture.js";

const SERVER: JoinedServer = {
  serverId: "https://relay.example#u-1",
  relayUrl: "https://relay.example",
  userId: "u-1",
  publicKey: "public",
  secretKey: "secret",
  displayName: "Ada",
};

describe("selectAvailableThemes", () => {
  it("is the built-ins alone on a fresh store", () => {
    const store = createSessionStore();
    expect(selectAvailableThemes(store.getState())).toEqual(BUILTIN_THEMES);
  });

  it("adds the local machine's enabled plugin themes after the built-ins and the user's own, and drops them when the plugin is disabled", () => {
    const store = createSessionStore();
    seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    const user = { ...BUILTIN_THEMES[0]!, id: "my-theme", name: "Mine" };
    store.getState().setUserThemes([user]);

    expect(selectAvailableThemes(store.getState()).map((t) => t.id)).toEqual([
      ...BUILTIN_THEMES.map((t) => t.id),
      "my-theme",
      "zero-theme-zero",
    ]);

    store.getState().setMachinePlugins("m-1", [{ ...ZERO_THEME_PLUGIN, enabled: false }]);
    expect(selectAvailableThemes(store.getState()).map((t) => t.id)).toEqual([...BUILTIN_THEMES.map((t) => t.id), "my-theme"]);
  });

  it("returns the same array across store updates that touch neither source", () => {
    const store = createSessionStore();
    seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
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
    seedLocalMachine(a, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    seedLocalMachine(b, [{ ...ZERO_THEME_PLUGIN, enabled: false }]);

    const firstA = selectAvailableThemes(a.getState());
    const firstB = selectAvailableThemes(b.getState());
    expect(selectAvailableThemes(a.getState())).toBe(firstA);
    expect(selectAvailableThemes(b.getState())).toBe(firstB);
    expect(firstA).not.toBe(firstB);
    expect(firstA.map((t) => t.id)).toContain("zero-theme-zero");
    expect(firstB.map((t) => t.id)).not.toContain("zero-theme-zero");
  });

  it("ignores a relay context's machines: only the local machine can theme this window", () => {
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
    expect(localPluginRoster(store.getState())).toBeUndefined();
    expect(selectAvailableThemes(store.getState())).toEqual(BUILTIN_THEMES);
  });
});

describe("selectActiveTheme", () => {
  it("names the chosen theme, and the first built-in when the choice is not available", () => {
    const store = createSessionStore();
    seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    store.getState().setThemeId("zero-theme-zero");
    expect(selectActiveTheme(store.getState())?.id).toBe("zero-theme-zero");
    store.getState().clearMachinePlugins("m-1");
    expect(selectActiveTheme(store.getState())).toBeUndefined();
    store.getState().setMachinePlugins("m-1", [{ ...ZERO_THEME_PLUGIN, enabled: false }]);
    expect(selectActiveTheme(store.getState())?.id).toBe(BUILTIN_THEMES[0]!.id);
    expect(store.getState().themeId).toBe("zero-theme-zero");
  });
});

it("keeps local plugin themes available inside a shared workspace with a colliding remote id", () => {
  const store = createSessionStore();
  seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  store.getState().setMachines([{ machineId: "m-1", name: "Remote", online: true, capabilities: [], lastSeenAt: "2026-09-07T00:00:00Z", plugins: [] }]);
  expect(selectAvailableThemes(store.getState()).map((theme) => theme.id)).toContain("zero-theme-zero");
  expect(store.getState().active.contextId).toBe(SERVER.serverId);
});
