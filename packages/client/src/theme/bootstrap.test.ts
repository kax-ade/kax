import { describe, it, expect, vi } from "vitest";
import { effectiveMode, startThemeBootstrap } from "./bootstrap.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";


describe("effectiveMode", () => {
  it("resolves system to the OS preference", () => {
    expect(effectiveMode("system", true)).toBe("dark");
    expect(effectiveMode("system", false)).toBe("light");
    expect(effectiveMode("light", true)).toBe("light");
    expect(effectiveMode("dark", false)).toBe("dark");
  });
});

describe("startThemeBootstrap", () => {
  it("applies the selected theme and re-applies on change", () => {
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    store.getState().setThemeId("quiet-editorial");
    store.getState().setThemeMode("light");

    const stop = startThemeBootstrap(store, { mql, root });
    expect(root.dataset.mode).toBe("light");
    const before = root.style.getPropertyValue("--primary");

    store.getState().setThemeMode("dark");
    expect(root.dataset.mode).toBe("dark");
    expect(root.style.getPropertyValue("--primary")).not.toBe(before);

    const beforeFont = root.style.getPropertyValue("--font-body");
    store.getState().setFonts({ display: "Instrument Serif", body: "Figtree", mono: "JetBrains Mono" });
    expect(root.style.getPropertyValue("--font-body")).toBe("Figtree");
    expect(root.style.getPropertyValue("--font-body")).not.toBe(beforeFont);

    stop();
  });

  /**
   * The rule a plugin theme adds: its plugin can go away under it. Disabling the plugin has to
   * repaint the page in a theme that still exists, and it must **not** rewrite `themeId` -- the
   * choice is the person's, the plugin's absence is temporary, and turning it back on is expected
   * to restore what they picked without a second trip to Appearance.
   */
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("falls back to the first built-in when the active plugin theme's plugin is uninstalled, and restores it when reinstalled", () => {
    globalThis.localStorage?.clear();
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    store.getState().setThemeId("cadre-zero-theme-zero");
    store.getState().setThemeMode("light");

    const stop = startThemeBootstrap(store, { mql, root });
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    expect(root.dataset.surface).toBe("pop");

    store.getState().setPluginInstalled("cadre.zero-theme", false);
    const fallback = BUILTIN_THEMES[0]!;
    expect(root.style.getPropertyValue("--background")).toBe(fallback.light.bg);
    expect(root.dataset.surface).toBe("flat");
    expect(root.style.getPropertyValue("--shadow-pop")).toBe("0 0 #0000");
    expect(store.getState().themeId).toBe("cadre-zero-theme-zero");

    store.getState().setPluginInstalled("cadre.zero-theme", true);
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    stop();
  });

  /**
   * A cold start with a plugin theme persisted on an install that never recorded which plugins it
   * has: the answer that would prove the choice is not here yet. "Hold the last paint" has nothing to
   * hold, and a page with no theme applied is the raw stylesheet in light mode -- so the first paint
   * is the first built-in, in the person's mode, and the plugin theme replaces it the moment the
   * first roster seeds the installed set.
   */
  it.skipIf(!BUNDLED_PLUGINS_PRESENT)("paints the first built-in in the chosen mode on a cold start whose plugin theme is not yet resolvable", () => {
    globalThis.localStorage?.clear();
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    store.getState().setThemeId("cadre-zero-theme-zero");
    store.getState().setThemeMode("dark");

    const stop = startThemeBootstrap(store, { mql, root });
    const fallback = BUILTIN_THEMES[0]!;
    expect(root.dataset.mode).toBe("dark");
    expect(root.style.getPropertyValue("--background")).toBe(fallback.dark.bg);
    expect(root.style.getPropertyValue("--font-body")).not.toBe("");

    // Still unresolved, and the person flips the mode: the held theme follows it.
    store.getState().setThemeMode("light");
    expect(root.dataset.mode).toBe("light");
    expect(root.style.getPropertyValue("--background")).toBe(fallback.light.bg);

    // The first roster seeds the set and says yes: the choice is painted, and `themeId` was never touched.
    store.getState().seedInstalledPlugins(["cadre.zero-theme"]);
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    expect(store.getState().themeId).toBe("cadre-zero-theme-zero");

    // A connection going away changes nothing here: the theme is the app's, not a daemon's.
    store.getState().clearAllMachinePlugins();
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    stop();
  });
});
