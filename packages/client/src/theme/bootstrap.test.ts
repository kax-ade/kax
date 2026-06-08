import { describe, it, expect, vi } from "vitest";
import { effectiveMode, startThemeBootstrap } from "./bootstrap.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";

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
    store.getState().setAvailableThemes(BUILTIN_THEMES);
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
});
