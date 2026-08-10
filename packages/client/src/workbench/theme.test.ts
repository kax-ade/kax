import { describe, expect, it } from "vitest";
import { buildThemeColors } from "./theme.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import { resolveTheme } from "../theme/resolve.js";

/** A reader over a palette, for `buildThemeColors`'s one argument. */
function reader(palette: Record<string, string>): (token: string) => string {
  return (token) => palette[token] ?? "";
}

describe("buildThemeColors", () => {
  const PALETTE = {
    "--background": "#101014", "--foreground": "#e8e8ea", "--muted-foreground": "#8a8a94",
    "--card": "#16161c", "--accent": "#2a2a35", "--primary": "#7aa2f7", "--popover": "#16161c",
    "--border": "#2a2a35",
  };
  const read = reader(PALETTE);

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
    const wash = (foreground: string) =>
      buildThemeColors(reader({ "--foreground": foreground, "--card": "#16161c" }))["list.hoverBackground"]!;
    const translucent = parseInt(wash("#e8e8ea80").slice(7, 9), 16);
    expect(translucent).toBeLessThan(parseInt(wash("#e8e8ea").slice(7, 9), 16));
    // Still the same colour: a half-transparent foreground is washed harder to
    // clear the contrast floor, not swapped for something else.
    expect(wash("#e8e8ea80").slice(0, 7)).toBe("#e8e8ea");
  });

  it("emits the base wash unchecked when the sidebar colour is unreadable", () => {
    // Nothing to measure against, so the pre-existing behaviour rather than a guess.
    const colors = buildThemeColors(reader({ "--foreground": "#e8e8ea" }));
    expect(colors["list.hoverBackground"]).toBe("#e8e8ea14");
  });

  /**
   * **One hover colour in the window, not two.**
   *
   * The Explorer's hovered row and a hovered ghost button sit inches apart in the same shell, and
   * they are drawn by two independent derivations: `list.hoverBackground` here, `--accent` in
   * `theme/contrast.ts`. Both wash `--foreground` at the same 0.08 the trees were calibrated to, so
   * for any palette whose foreground is usable the two values are **byte-identical** - and the day
   * one of the two ladders is recalibrated on its own, this says so.
   *
   * It is also the end of the defect from the other direction: `--accent` was `p.surface`, which is
   * why these list ids had to stop using it in the first place.
   */
  it("paints an Explorer row the same colour the app paints a hovered control", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const tokens = resolveTheme(theme, mode);
        const colors = buildThemeColors(reader(tokens));
        expect(colors["list.hoverBackground"], `${theme.id} ${mode}`).toBe(tokens["--accent"]);
      }
    }
  });
});

/**
 * A palette may legally be any CSS colour string (`theme/schema.ts` keeps `Color`
 * permissive and documents "hex or oklch(...)"), and VS Code's theme reader parses
 * hex and nothing else - so a non-hex palette used to lose every id it touched and
 * fall back to base `vs`/`vs-dark` colours unrelated to the user's own.
 */
describe("buildThemeColors colour notations", () => {
  it("composites an oklch palette instead of dropping it", () => {
    const colors = buildThemeColors(
      reader({ "--foreground": "oklch(0.95 0.01 250)", "--card": "oklch(0.2 0.01 250)" }),
    );
    expect(colors["sideBar.background"]).toMatch(/^#[0-9a-f]{6}$/);
    expect(colors["list.hoverBackground"]).toMatch(/^#[0-9a-f]{8}$/);
    // Near-white over near-black: the wash has to be the light one.
    expect(parseInt(colors["list.hoverBackground"]!.slice(1, 3), 16)).toBeGreaterThan(0xd0);
  });

  /**
   * The matrices, against a value with a known answer: `oklch(0.6280 0.2577 29.23)`
   * is CSS Color 4's own worked example for `#ff0000`. A transposed row or a
   * missing cube would still produce plausible-looking colours, so this is the
   * one assertion that can tell.
   */
  it("converts oklch through the right matrices", () => {
    expect(buildThemeColors(reader({ "--foreground": "oklch(0.6280 0.2577 29.23)" }))["foreground"]).toBe("#ff0000");
    expect(buildThemeColors(reader({ "--foreground": "oklch(1 0 0)" }))["foreground"]).toBe("#ffffff");
    expect(buildThemeColors(reader({ "--foreground": "oklch(0 0 0)" }))["foreground"]).toBe("#000000");
    expect(buildThemeColors(reader({ "--foreground": "oklch(0.5 0.1 250deg)" }))["foreground"]).toMatch(
      /^#[0-9a-f]{6}$/,
    );
    // CSS clamps a negative chroma to zero rather than reading it as the opposite
    // hue, so this is a neutral grey and must not come out saturated.
    const neutral = buildThemeColors(reader({ "--foreground": "oklch(0.5 -0.1 0)" }))["foreground"]!;
    expect(neutral.slice(1, 3)).toBe(neutral.slice(3, 5));
    expect(neutral.slice(3, 5)).toBe(neutral.slice(5, 7));
  });

  it("reads rgb(), hsl() and the CSS Color 4 slash-alpha form", () => {
    expect(buildThemeColors(reader({ "--foreground": "rgb(232, 232, 234)" }))["foreground"]).toBe("#e8e8ea");
    expect(buildThemeColors(reader({ "--foreground": "rgba(232, 232, 234, 0.5)" }))["foreground"]).toBe("#e8e8ea80");
    expect(buildThemeColors(reader({ "--foreground": "hsl(0 0% 100%)" }))["foreground"]).toBe("#ffffff");
    expect(buildThemeColors(reader({ "--foreground": "rgb(0 0 0 / 50%)" }))["foreground"]).toBe("#00000080");
  });

  it("passes a notation it cannot read through rather than dropping the id", () => {
    // VS Code may understand a form this function does not; silently losing the
    // sidebar colour is worse than handing it over untouched.
    expect(buildThemeColors(reader({ "--card": "rebeccapurple" }))["sideBar.background"]).toBe("rebeccapurple");
  });
});

/**
 * The floor, which is the half "a wash of the foreground is correct by
 * construction" got wrong: a wash is only as visible as the gap between the two
 * colours, so a palette whose foreground has collapsed onto its sidebar surface
 * reproduces the invisible-selection bug through configuration alone.
 */
describe("buildThemeColors selection contrast", () => {
  /** WCAG contrast between two `#rrggbb(aa)` values, the second painted over the first. */
  function contrastOverSurface(surface: string, wash: string): number {
    const channels = (hex: string) =>
      [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
    const alpha = wash.length === 9 ? parseInt(wash.slice(7, 9), 16) / 255 : 1;
    const base = channels(surface);
    const front = channels(wash);
    const mixed = base.map((value, index) => front[index]! * alpha + value * (1 - alpha));
    const relative = (rgb: number[]) =>
      0.2126 * linear(rgb[0]!) + 0.7152 * linear(rgb[1]!) + 0.0722 * linear(rgb[2]!);
    const [high, low] = [relative(mixed), relative(base)].sort((a, b) => b - a) as [number, number];
    return (high + 0.05) / (low + 0.05);
  }
  const linear = (value: number) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };

  const FLOOR = 1.2;

  it("leaves a normal palette exactly as it was", () => {
    const colors = buildThemeColors(reader({ "--foreground": "#ededf3", "--card": "#16161c" }));
    expect(colors["list.hoverBackground"]).toBe("#ededf314");
    expect(contrastOverSurface("#16161c", colors["list.inactiveSelectionBackground"]!)).toBeGreaterThan(FLOOR);
  });

  it("finds another palette colour when the foreground has collapsed onto the sidebar", () => {
    const colors = buildThemeColors(
      reader({ "--foreground": "#f7f7f9", "--card": "#f7f7f8", "--primary": "#5b5bd6" }),
    );
    for (const id of ["list.hoverBackground", "list.inactiveSelectionBackground", "list.activeSelectionBackground"]) {
      expect(colors[id], id).not.toMatch(/^#f7f7f9/);
    }
    expect(contrastOverSurface("#f7f7f8", colors["list.inactiveSelectionBackground"]!)).toBeGreaterThanOrEqual(FLOOR);
  });

  it("falls back to a neutral wash when the whole palette has collapsed", () => {
    // Every source within a hair of the surface: nothing in the palette can carry
    // a wash, so the only remaining honest answer is black or white.
    const colors = buildThemeColors(
      reader({ "--foreground": "#f7f7f9", "--card": "#f7f7f8", "--primary": "#f6f6f7", "--muted-foreground": "#f8f8f9" }),
    );
    expect(colors["list.activeSelectionBackground"]).toMatch(/^#000000/);
    expect(contrastOverSurface("#f7f7f8", colors["list.inactiveSelectionBackground"]!)).toBeGreaterThanOrEqual(FLOOR);
  });

  /**
   * The floor has to hold for the value that *ships*, not for the unrounded one it
   * was chosen from: `#RRGGBBAA` is bytes, and a pair that clears 1.2 by a hair
   * before rounding can fall under it after. A grid rather than one example,
   * because the cases where this bites are exactly the ones nobody thinks to write
   * down - a foreground a shade away from its surface, at every lightness.
   */
  it("holds the floor after the wash has been rounded to bytes", () => {
    const hex = (value: number) => `#${value.toString(16).padStart(2, "0").repeat(3)}`;
    for (let surface = 0; surface <= 255; surface += 15) {
      for (const delta of [0, 1, 2, 4, 8, 16, 40, 90]) {
        for (const sign of [1, -1]) {
          const foreground = Math.min(Math.max(surface + sign * delta, 0), 255);
          const colors = buildThemeColors(reader({ "--card": hex(surface), "--foreground": hex(foreground) }));
          const wash = colors["list.inactiveSelectionBackground"]!;
          expect(
            contrastOverSurface(hex(surface), wash),
            `surface ${hex(surface)} foreground ${hex(foreground)} -> ${wash}`,
          ).toBeGreaterThanOrEqual(FLOOR);
        }
      }
    }
  });

  it("keeps hover fainter than inactive selection, and that fainter than active", () => {
    const alpha = (value: string) => parseInt(value.slice(7, 9), 16);
    const colors = buildThemeColors(reader({ "--foreground": "#f7f7f9", "--card": "#f7f7f8" }));
    expect(alpha(colors["list.hoverBackground"]!)).toBeLessThan(alpha(colors["list.inactiveSelectionBackground"]!));
    expect(alpha(colors["list.inactiveSelectionBackground"]!)).toBeLessThan(
      alpha(colors["list.activeSelectionBackground"]!),
    );
  });
});
