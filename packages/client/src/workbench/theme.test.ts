import { describe, expect, it } from "vitest";
import { buildThemeColors } from "./theme.js";

describe("buildThemeColors", () => {
  const read = (token: string) =>
    ({ "--background": "#101014", "--foreground": "#e8e8ea", "--muted-foreground": "#8a8a94",
       "--accent": "#2a2a35", "--primary": "#7aa2f7", "--popover": "#16161c",
       "--border": "#2a2a35" })[token] ?? "";

  it("maps CADRE tokens onto VS Code colour ids", () => {
    expect(buildThemeColors(read)).toMatchObject({
      "editor.background": "#101014",
      "editor.foreground": "#e8e8ea",
      "editorLineNumber.foreground": "#8a8a94",
      "editorCursor.foreground": "#7aa2f7",
    });
  });

  it("omits ids whose token resolves empty rather than emitting invalid colours", () => {
    expect(buildThemeColors(() => "")).toEqual({});
  });

  /**
   * The regression this guards is silent: `--accent` and `--card` are both
   * `p.surface`, so mapping the list ids to `--accent` painted a selected row in
   * the sidebar's own colour and the Explorer lost every trace of selection.
   */
  it("washes the list backgrounds so a selected row is not the sidebar colour", () => {
    const colors = buildThemeColors(read);
    expect(colors["list.hoverBackground"]).toBe("#e8e8ea14");
    expect(colors["list.inactiveSelectionBackground"]).toBe("#e8e8ea1f");
    expect(colors["list.activeSelectionBackground"]).toBe("#e8e8ea29");
    expect(colors["list.activeSelectionBackground"]).not.toBe(colors["sideBar.background"]);
  });

  /**
   * A translucent foreground has to come out fainter than an opaque one, not
   * equally strong: the alpha is the strength of a *wash*, so it multiplies.
   */
  it("multiplies an alpha the palette already carries instead of overwriting it", () => {
    const colors = buildThemeColors((token) => (token === "--foreground" ? "#e8e8ea80" : ""));
    expect(colors["list.hoverBackground"]).toBe("#e8e8ea0a");
  });

  /** A palette may legally be `oklch(...)`; an id is dropped rather than made up. */
  it("drops a list id whose token is not hex instead of emitting `#oklch(...)aa`", () => {
    const colors = buildThemeColors((token) =>
      token === "--foreground" ? "oklch(0.9 0.02 250)" : "",
    );
    expect(colors["list.hoverBackground"]).toBeUndefined();
  });
});
