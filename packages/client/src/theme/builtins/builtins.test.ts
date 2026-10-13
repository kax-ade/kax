import { describe, it, expect } from "vitest";
import { BUILTIN_THEMES } from "./index.js";
import { ThemeSchema, type ThemePalette } from "../schema.js";
import { resolveTheme } from "../resolve.js";
import {
  BUTTON_HOVER_DARKEN,
  MIN_BODY_TEXT_CONTRAST,
  composite,
  contrastRatio,
  paletteContrastFailures,
  parseColor,
} from "../contrast.js";

const MODES = ["light", "dark"] as const;

describe("BUILTIN_THEMES", () => {
  it("contains the four directions with unique ids", () => {
    const ids = BUILTIN_THEMES.map((t) => t.id);
    expect(ids).toEqual(["alaya-lab", "quiet-editorial", "technical-precision", "warm-refined"]);
    expect(new Set(ids).size).toBe(4);
  });

  it("all validate against ThemeSchema", () => {
    for (const t of BUILTIN_THEMES) expect(ThemeSchema.safeParse(t).success).toBe(true);
  });

  it("all resolve in both modes without throwing", () => {
    for (const t of BUILTIN_THEMES) {
      expect(resolveTheme(t, "light")["--background"]).toBeTruthy();
      expect(resolveTheme(t, "dark")["--background"]).toBeTruthy();
    }
  });
});

/**
 * The calibration these palettes were tuned to, re-derived from the shipped JSON.
 *
 * Every failure this guards was measured **in the running app** first, by switching theme through
 * the Settings UI and reading composited `getComputedStyle` values: a 4.30 primary-button label in
 * Technical Precision (the same pair colours the user's own chat bubbles), a 3.51 one in Quiet
 * Editorial dark, a 3.93 in Warm Refined - and `--border` between 1.13 and 1.28, measured
 * then on a composer whose edge was the only thing marking where the field was. That edge is back --
 * `composer-chrome.ts` draws the card from `--border`, faded - so the pairing now buys both a
 * boundary and `ui/switch.tsx`'s unchecked track, and the floor and the numbers are unchanged. Note
 * what it still does not buy: the card fades the token, and a `color-mix` of a token this file
 * measures whole is not measured by anything. Those numbers came back
 * identical to the JSON, because every token here is opaque and painted straight onto an opaque
 * surface, which is what makes a file-level test a faithful guard rather than an approximation.
 *
 * Without it the calibration is six hand-picked hexes with no record of why they are those hexes,
 * and the next palette edit puts them back. `theme/contrast.ts` states the floors and the pairing
 * list - including the pairings deliberately left out of it; this holds the built-ins to them.
 *
 * One constraint the floors do not express, so that an editor knows it is a choice and not a
 * derivation: the light `ok`, `warn` and `err` are the **same three colours in all three themes**,
 * as they were before this calibration, so they are tuned against the darkest light surface any
 * theme has (Warm Refined's `#f3efe8`) rather than per palette. That leaves the two cool themes at
 * 4.86 where 4.5 would have done. Semantic colours reading identically across themes is worth more
 * than the two shades of green it costs.
 */
describe("built-in palette contrast", () => {
  for (const theme of BUILTIN_THEMES) {
    for (const mode of MODES) {
      it(`${theme.id} ${mode} clears every floor`, () => {
        // The whole failure list, not the first one: a bare `toHaveLength(0)` on a regression prints
        // "expected 3 to be 0", which says nothing about which pairing broke or how far.
        const failures = paletteContrastFailures(theme[mode]).map(
          (f) => `${f.source} on ${f.behind} (${f.why}): ${f.ratio?.toFixed(2) ?? "unmeasurable"} < ${f.floor}`,
        );
        expect(failures).toEqual([]);
      });
    }
  }

  /**
   * The two ways a built-in could clear the floors above without being measured at all.
   *
   * `paletteContrastFailures` reports a pairing it cannot parse rather than guessing, so an
   * unreadable notation shows up as a failure - but it *composites over an opaque background*, and a
   * translucent `bg` or `surface` would be measured on its own channels while the screen showed
   * whatever sits beneath it. That one is silent, because the arithmetic still produces a number.
   * Every colour here is opaque hex today; this is what keeps the guard total rather than
   * accidentally true.
   */
  it("is measurable end to end - every built-in colour parses, and its surfaces are opaque", () => {
    const problems: string[] = [];
    for (const theme of BUILTIN_THEMES) {
      for (const mode of MODES) {
        for (const [key, value] of Object.entries(theme[mode]) as [keyof ThemePalette, string][]) {
          const parsed = parseColor(value);
          if (parsed === undefined) problems.push(`${theme.id} ${mode} ${key}=${value} is unreadable`);
          else if ((key === "bg" || key === "surface") && parsed.a < 1) {
            problems.push(`${theme.id} ${mode} ${key}=${value} is translucent, so nothing painted on it is measurable`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

/**
 * The hovered primary button, which the at-rest pairing in `PALETTE_PAIRS` does not cover.
 *
 * `hover:bg-primary/90` was an *alpha fade*, so it composited the fill towards the page: on a light
 * background hovering lightened the button and the white label measured 3.84, under the body-text
 * floor, in the one state where the reader is certainly looking at it. `ui/button.tsx` now mixes
 * towards black instead, and this holds every shipped palette to the floor at that mix - the number
 * has to live in two places because Tailwind needs a static class string, so this is what catches
 * them drifting apart.
 */
describe("the hovered primary button", () => {
  for (const theme of BUILTIN_THEMES) {
    for (const mode of MODES) {
      it(`keeps its label above the body-text floor in ${theme.id} ${mode}`, () => {
        const palette = theme[mode] as ThemePalette;
        const accent = parseColor(palette.accent);
        const label = parseColor(palette.accentFg);
        if (!accent || !label) throw new Error(`${theme.id} ${mode}: accent or accentFg is unreadable`);
        // `composite(black, 1 - keep, accent)` is exactly what `color-mix(accent X%, #000)` paints.
        const hovered = composite({ r: 0, g: 0, b: 0 }, 1 - BUTTON_HOVER_DARKEN, accent);
        const ratio = contrastRatio(label, hovered);
        expect(
          ratio,
          `${theme.id} ${mode}: hovered primary label is ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(MIN_BODY_TEXT_CONTRAST);
      });
    }
  }
});
