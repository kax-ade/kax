import { describe, expect, it } from "vitest";
import { buildThemeColors } from "./theme.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import { resolveTheme } from "../theme/resolve.js";
import { resolveAccent } from "../theme/contrast.js";

/** A reader over a palette, for `buildThemeColors`'s one argument. */
function reader(palette: Record<string, string>): (token: string) => string {
  return (token) => palette[token] ?? "";
}

describe("buildThemeColors", () => {
  const PALETTE = {
    "--background": "#101014", "--foreground": "#e8e8ea", "--muted-foreground": "#8a8a94",
    "--card": "#16161c", "--accent": "#2a2a35", "--primary": "#7aa2f7", "--primary-ink": "#4f7fe0", "--popover": "#16161c",
    "--border": "#2a2a35",
  };
  const read = reader(PALETTE);

  it("maps CADRE tokens onto VS Code colour ids", () => {
    expect(buildThemeColors(read)).toMatchObject({
      "editor.background": "#101014",
      "editor.foreground": "#e8e8ea",
      "editorLineNumber.foreground": "#8a8a94",
      "editorCursor.foreground": "#4f7fe0", // the ink: a pale fill accent would be lost as a caret
      "focusBorder": "#4f7fe0",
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

  /**
   * ## The editor's *unfocused* selection
   *
   * `editor.inactiveSelectionBackground` was unmapped, and unmapped normally means "VS Code's own
   * base value". Not for this id: its default is the `ColorFunction`
   * `transparent(editorSelectionBackground, 0.5)`, evaluated against whatever the theme says
   * `editor.selectionBackground` is - so it already tracked `--accent`, at **half** its alpha. Half
   * of an 8% wash is 4%, which measures 1.070-1.084 against the editor background across the six
   * built-in theme/mode pairs: below the 1.1 floor that `theme/contrast.ts` took from VS Code's own
   * `list.hoverBackground`, i.e. fainter than the faintest fill a mature editor draws. Clicking into
   * the Explorer lost sight of the selection.
   *
   * The floor here is the *ordering*, not a ratio: pushing the unfocused selection up until it
   * cleared a threshold could only take it past the focused one, and an unfocused editor shouting
   * louder than a focused one is a worse bug than a quiet one.
   */
  const ACTIVE_FLOOR = 1.1;

  it("draws the unfocused editor selection quieter than the focused one, but above the fill floor", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const colors = buildThemeColors(reader(resolveTheme(theme, mode)));
        const background = colors["editor.background"]!;
        const active = colors["editor.selectionBackground"]!;
        const inactive = colors["editor.inactiveSelectionBackground"];
        const where = `${theme.id}/${mode}`;
        expect(inactive, `${where}: no unfocused selection emitted`).toBeDefined();
        const activeContrast = contrastOverSurface(background, active);
        const inactiveContrast = contrastOverSurface(background, inactive!);
        // Quieter, so focus is what the louder fill *means*.
        expect(inactiveContrast, `${where}: ${inactive} vs ${active} on ${background}`).toBeLessThan(activeContrast);
        // ...and still a fill. This is the half VS Code's own default failed: 0.5 of the accent
        // lands at 1.07-1.08 here, and every one of these would read under the floor without the
        // derivation.
        expect(inactiveContrast, `${where}: ${inactive} on ${background}`).toBeGreaterThanOrEqual(ACTIVE_FLOOR);
      }
    }
  });

  /**
   * The ordering is a property of the derivation, not of the three shipped palettes.
   *
   * The invariant is **"quieter, or absent"** - never "quieter", because it cannot be promised for
   * every pair (see the counterexample below) and the honest answer where it cannot be established is
   * to emit nothing and leave VS Code's own default in place.
   *
   * Grey *and* chromatic, which is the half the first version of this got wrong: it swept grey
   * surfaces only, and grey is exactly the family where the naive monotonicity argument happens to
   * hold. A palette whose channels move in opposite directions is where it does not.
   */
  it("keeps the unfocused selection quieter than the focused one, or emits none, for any palette", () => {
    const grey = (value: number) => `#${value.toString(16).padStart(2, "0").repeat(3)}`;
    const byte = (value: number) => Math.min(Math.max(value, 0), 255).toString(16).padStart(2, "0");
    const rotate = (value: number, by: number) => `#${byte(value)}${byte(value + by)}${byte(value - by)}`;
    const pairs: Array<[string, string]> = [];
    for (let surface = 0; surface <= 255; surface += 15) {
      for (const delta of [0, 1, 2, 4, 8, 16, 40, 90, 200]) {
        for (const sign of [1, -1]) {
          const foreground = Math.min(Math.max(surface + sign * delta, 0), 255);
          pairs.push([grey(surface), grey(foreground)]);
          // The same sweep with the channels pulled apart, so red/green/blue disagree about which
          // direction the wash moves in.
          pairs.push([rotate(surface, 60), rotate(foreground, -60)]);
          pairs.push([rotate(surface, -90), rotate(foreground, 90)]);
        }
      }
    }
    // The pair a Codex review produced against the proof this replaces: contrast against the plum is
    // 1.0072 at alpha 0.06 and 1.0018 at 0.078, so a *fraction* of the accent out-contrasts the
    // accent. Whatever this palette gets, it must not be a louder unfocused selection.
    pairs.push(["#7f0b36", "#0afc04"]);

    for (const [surface, foreground] of pairs) {
      // `resolveAccent` is what the app feeds `--accent`, neutral rungs and all, so the probe goes
      // through it rather than inventing a wash the shipped path would never produce.
      const accent = resolveAccent({
        bg: surface, surface, fg: foreground, accent: foreground, muted: foreground,
      });
      const colors = buildThemeColors(reader({ "--background": surface, "--accent": accent }));
      const background = colors["editor.background"]!;
      const active = colors["editor.selectionBackground"]!;
      const inactive = colors["editor.inactiveSelectionBackground"];
      if (inactive === undefined) continue; // the ordering could not be established; nothing asserted
      expect(
        contrastOverSurface(background, inactive),
        `surface ${surface} fg ${foreground}: ${inactive} should be quieter than ${active}`,
      ).toBeLessThanOrEqual(contrastOverSurface(background, active));
    }
  });

  /**
   * The pathological pair on its own, so the *absence* is asserted rather than skipped.
   *
   * `--accent` is set **directly** here rather than through `resolveAccent`, and that is the finding
   * rather than a shortcut: fed this palette, `resolveAccent` escalates to `#0afc0438` (alpha 0.22)
   * because 0.078 does not clear its own 1.1 visibility floor - the dip *is* the region that floor
   * rejects. So the accent the app ships can never sit in it, and the empty return below is a
   * defensive branch rather than a live one. It is kept, and fenced here, because it is the only thing
   * standing between a future recalibration of that floor and a silently inverted selection.
   *
   * At 0.078 on this plum, every descending fraction is *louder* (the composite's luminance crosses
   * the surface's), so there is no quieter candidate and the honest output is none at all.
   */
  it("emits nothing rather than a louder unfocused selection when no fraction is quieter", () => {
    const surface = "#7f0b36";
    const active = "#0afc0414";
    const colors = buildThemeColors(reader({ "--background": surface, "--accent": active }));
    expect(colors["editor.selectionBackground"]).toBe(active);
    // Guard the premise: this only tests what it claims while the accent really does sit in the dip.
    const quieterExists = [0.75, 0.5, 0.35, 0.25].some((ratio) => {
      const byte = Math.round((0x14 / 255) * ratio * 255).toString(16).padStart(2, "0");
      return contrastOverSurface(surface, `${active.slice(0, 7)}${byte}`) <= contrastOverSurface(surface, active);
    });
    expect(quieterExists, `premise broken: some fraction of ${active} is quieter after all`).toBe(false);
    expect(colors["editor.inactiveSelectionBackground"]).toBeUndefined();
  });

  it("emits nothing when the editor background is a notation it cannot read", () => {
    // Nothing to measure against, and this function's only guarantee is a measurement.
    const colors = buildThemeColors(reader({ "--background": "rebeccapurple", "--accent": "#17171c14" }));
    expect(colors["editor.inactiveSelectionBackground"]).toBeUndefined();
  });

  /**
   * With `--accent` unreadable - the `color-mix()` form `resolveAccent` falls back to for a notation
   * this file cannot parse - `editor.selectionBackground` is unreadable to VS Code too, so both ids
   * have to fall back *together*. Emitting a derived unfocused selection next to a focused one VS
   * Code dropped would be the inversion, arrived at from the other side.
   */
  it("emits no unfocused selection when the focused one is a notation it cannot read", () => {
    const colors = buildThemeColors(
      reader({ "--background": "#101014", "--accent": "color-mix(in srgb, var(--foreground) 8%, transparent)" }),
    );
    expect(colors["editor.selectionBackground"]).toBe("color-mix(in srgb, var(--foreground) 8%, transparent)");
    expect(colors["editor.inactiveSelectionBackground"]).toBeUndefined();
  });
});
