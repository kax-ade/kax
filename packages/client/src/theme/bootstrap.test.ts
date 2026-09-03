import { describe, it, expect, vi } from "vitest";
import { effectiveMode, startThemeBootstrap } from "./bootstrap.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { ZERO_THEME_PLUGIN, seedLocalMachine } from "./pluginThemes.fixture.js";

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
  it("falls back to the first built-in when the active plugin theme's plugin is disabled, and restores it when re-enabled", () => {
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    store.getState().setThemeId("zero-theme-zero");
    store.getState().setThemeMode("light");

    const stop = startThemeBootstrap(store, { mql, root });
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    expect(root.dataset.surface).toBe("pop");

    store.getState().clearMachinePlugins("m-1");
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    expect(root.dataset.surface).toBe("pop");

    store.getState().setMachinePlugins("m-1", [{ ...ZERO_THEME_PLUGIN, enabled: false }]);
    const fallback = BUILTIN_THEMES[0]!;
    expect(root.style.getPropertyValue("--background")).toBe(fallback.light.bg);
    expect(root.dataset.surface).toBe("flat");
    expect(root.style.getPropertyValue("--shadow-pop")).toBe("0 0 #0000");
    expect(store.getState().themeId).toBe("zero-theme-zero");

    store.getState().setMachinePlugins("m-1", [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    stop();
  });

  /**
   * A cold start with a plugin theme persisted: the roster that would prove the choice is not here
   * yet. "Hold the last paint" has nothing to hold, and a page with no theme applied is the raw
   * stylesheet in light mode -- so the first paint is the first built-in, in the person's mode, and
   * the plugin theme replaces it the moment the roster says it may.
   */
  it("paints the first built-in in the chosen mode on a cold start whose plugin theme is not yet resolvable", () => {
    const root = document.createElement("div");
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaQueryList;
    const store = createSessionStore();
    store.getState().setThemeId("zero-theme-zero");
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

    // The roster lands and says yes: the choice is painted, and `themeId` was never touched.
    seedLocalMachine(store, [{ ...ZERO_THEME_PLUGIN, enabled: true }]);
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    expect(store.getState().themeId).toBe("zero-theme-zero");

    // The connection goes and takes the roster with it: the plugin theme stays up, not the built-in.
    store.getState().clearMachinePlugins("m-1");
    expect(root.style.getPropertyValue("--background")).toBe("#f0eee9");
    stop();
  });
});
