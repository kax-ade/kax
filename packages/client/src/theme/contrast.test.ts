import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES } from "./builtins/index.js";
import {
  ACCENT_ALPHA,
  MIN_ACCENT_CONTRAST,
  MIN_ACCENT_FG_CONTRAST,
  MIN_BODY_TEXT_CONTRAST,
  MIN_RAISED_SURFACE_CONTRAST,
  MIN_RING_CONTRAST,
  MIN_UI_COMPONENT_CONTRAST,
  composite,
  contrastRatio,
  paletteContrastFailures,
  parseColor,
  parseRgb,
  quantize,
  resolveAccent,
  resolveFocusRing,
  resolveRaisedSurface,
  toHex,
  type AuditPalette,
} from "./contrast.js";

/** The measurement the app makes, re-made here against the value that is actually emitted. */
function ringContrast(ring: string, surface: string): number {
  const a = parseRgb(ring);
  const b = parseRgb(surface);
  if (!a || !b) throw new Error(`unmeasurable pair ${ring} / ${surface}`);
  return contrastRatio(a, b);
}

/**
 * A wash painted on a surface, as the browser would composite it - which is the only form in which a
 * translucent fill can be measured at all. Asserting on the *token* would certify nothing: `#17171c14`
 * and `#f7f7f8` are obviously different strings while being, on that surface, a 1.17 separation or a
 * 1.00 one depending entirely on what the wash is made of.
 */
function washOn(wash: string, surface: string): { separation: number; legibility: (fg: string) => number } {
  const top = quantize(parseColor(wash));
  const bottom = quantize(parseColor(surface));
  if (!top || !bottom) throw new Error(`unmeasurable pair ${wash} / ${surface}`);
  const blended = composite(top, top.a, bottom);
  return {
    separation: contrastRatio(blended, bottom),
    legibility: (fg: string) => {
      const text = quantize(parseColor(fg));
      if (!text) throw new Error(`unmeasurable foreground ${fg}`);
      return contrastRatio(text, blended);
    },
  };
}

describe("parseRgb", () => {
  it("reads the hex and rgb() forms a palette uses", () => {
    expect(parseRgb("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseRgb("#0e0e12")).toEqual({ r: 14, g: 14, b: 18 });
    expect(parseRgb("rgb(1, 2, 3)")).toEqual({ r: 1, g: 2, b: 3 });
    expect(parseRgb("rgb(0 128 255 / 1)")).toEqual({ r: 0, g: 128, b: 255 });
  });

  it("accepts every spelling of a fully opaque colour", () => {
    // Rejecting these as unreadable would drop a perfectly measurable colour to the UA ring.
    expect(parseRgb("rgba(119,119,119,1.0)")).toEqual({ r: 119, g: 119, b: 119 });
    expect(parseRgb("rgb(119 119 119 / 100.0%)")).toEqual({ r: 119, g: 119, b: 119 });
    expect(parseRgb("rgba(119, 119, 119, +1)")).toEqual({ r: 119, g: 119, b: 119 });
  });

  it("refuses malformed CSS it could otherwise average into a colour", () => {
    // These used to parse as black, and `resolveFocusRing` emitted the original string - so
    // `outline: 2px solid rgb(0,,0,,0)` was invalid *as a whole* and the element got no outline.
    expect(parseRgb("rgb(0,,0,,0)")).toBeUndefined();
    expect(parseRgb("rgb(0/0/0)")).toBeUndefined();
    expect(parseRgb("rgb(1 2)")).toBeUndefined();
    expect(parseRgb("rgb(1 2 3 4 5)")).toBeUndefined();
  });

  it("refuses what it cannot measure rather than guessing", () => {
    // Translucency: what it composites to depends on the control underneath, which is unknowable
    // here. A notation this does not implement is likewise not approximated.
    expect(parseRgb("#00000080")).toBeUndefined();
    expect(parseRgb("rgba(0,0,0,0.5)")).toBeUndefined();
    expect(parseRgb("oklch(0.7 0.1 250)")).toBeUndefined();
    expect(parseRgb("rebeccapurple")).toBeUndefined();
    expect(parseRgb("color-mix(in srgb, red, blue)")).toBeUndefined();
  });
});

/**
 * The wide parser, which the workbench uses. It moved here from `workbench/theme.ts` when the two
 * copies of this file's maths were merged (task #79); these assertions are what stop the merge from
 * quietly costing the workbench the notations it needs.
 */
describe("parseColor", () => {
  it("reads the notations a hand-written palette uses, keeping alpha", () => {
    expect(parseColor("#0e0e12")).toEqual({ r: 14, g: 14, b: 18, a: 1 });
    expect(parseColor("#00000080")).toEqual({ r: 0, g: 0, b: 0, a: 128 / 255 });
    expect(parseColor("rgba(0, 0, 0, 0.5)")).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor("hsl(0 100% 50%)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    // Checked against the CSS Color 4 conversion computed independently, not against this code.
    expect(toHex(parseColor("oklch(0.7 0.1 250)")!)).toBe("#6da3da");
  });

  it("still refuses a notation it does not implement", () => {
    // Dropping a colour here falls the workbench back to unrelated `vs`/`vs-dark` greys, so the
    // caller passes an unreadable value through untouched. Guessing would be worse than either.
    expect(parseColor("rebeccapurple")).toBeUndefined();
    expect(parseColor("color-mix(in srgb, red, blue)")).toBeUndefined();
    expect(parseColor("lab(50% 40 59)")).toBeUndefined();
  });

  /**
   * **The two parsers are not the same function with a filter, and must not become one.**
   *
   * They are different answers to "I cannot read this". `parseRgb` refusing a colour costs the app
   * nothing - the browser draws its own focus ring, which is *correct*. `parseColor` refusing one
   * costs the workbench its selection highlight. So the strict one may reject what the wide one
   * accepts, and expressing one in terms of the other would hand one caller the other's answer.
   */
  it("differs from parseRgb exactly where it is meant to", () => {
    for (const value of ["#00000080", "rgba(0,0,0,0.5)", "oklch(0.7 0.1 250)", "hsl(0 100% 50%)", "rgb(0,,0,,0)"]) {
      expect(parseRgb(value), `parseRgb should refuse ${value}`).toBeUndefined();
    }
    for (const value of ["#00000080", "rgba(0,0,0,0.5)", "oklch(0.7 0.1 250)", "hsl(0 100% 50%)"]) {
      expect(parseColor(value), `parseColor should read ${value}`).toBeDefined();
    }
  });
});

describe("toHex", () => {
  it("omits the alpha byte for an opaque colour and writes it for a translucent one", () => {
    // Both callers emit hex: VS Code's reader is `Color.fromHex`, and an `outline` shorthand with an
    // invalid colour is invalid as a whole. The `a`-less form is what `resolveFocusRing` emits.
    expect(toHex({ r: 255, g: 255, b: 255 })).toBe("#ffffff");
    expect(toHex({ r: 255, g: 255, b: 255, a: 1 })).toBe("#ffffff");
    expect(toHex({ r: 23, g: 23, b: 28, a: 0.12 })).toBe("#17171c1f");
    // Channels are clamped and rounded, not wrapped: an out-of-gamut oklch conversion lands here.
    expect(toHex({ r: -5, g: 300, b: 127.5 })).toBe("#00ff80");
  });
});

describe("composite and quantize", () => {
  it("paints a source over a surface at an effective coverage", () => {
    expect(composite({ r: 0, g: 0, b: 0 }, 0.5, { r: 255, g: 255, b: 255 })).toEqual({ r: 127.5, g: 127.5, b: 127.5 });
    // Coverage is clamped, so a caller's arithmetic overshoot cannot invert the mix.
    expect(composite({ r: 10, g: 20, b: 30 }, 2, { r: 0, g: 0, b: 0 })).toEqual({ r: 10, g: 20, b: 30 });
  });

  it("rounds to the channels a colour will be emitted with, keeping alpha untouched", () => {
    // The measurement has to be made on the value that ships: `toHex` rounds channels to bytes, and
    // a pair that clears a floor before rounding can fall under it after. Alpha is rounded by the
    // caller instead, because it is derived there.
    expect(quantize({ r: 1.4, g: 2.5, b: 3.6, a: 0.123 })).toEqual({ r: 1, g: 3, b: 4, a: 0.123 });
    expect(quantize(undefined)).toBeUndefined();
  });
});

describe("contrastRatio", () => {
  it("agrees with the WCAG reference values", () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 5);
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    // #767676 on white is the canonical 4.5:1 boundary colour.
    expect(contrastRatio({ r: 0x76, g: 0x76, b: 0x76 }, { r: 255, g: 255, b: 255 })).toBeGreaterThanOrEqual(4.5);
  });
});

describe("resolveFocusRing", () => {
  it("keeps the accent for every built-in theme, in both modes - or the ink a light-fill accent names", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const ring = resolveFocusRing(palette);
        // Alaya Lab light's accent is a pale cyan fill (1.68 on its page), so the ring is its ink.
        const expected = theme.id === "alaya-lab" && mode === "light" ? palette.accentInk : palette.accent;
        expect(ring, `${theme.id} ${mode}`).toEqual({ color: expected, style: "solid" });
        // Not merely "it chose the accent": the accent is measurably visible on both surfaces.
        expect(ringContrast(ring.color, palette.bg), `${theme.id} ${mode} bg`).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
        expect(ringContrast(ring.color, palette.surface), `${theme.id} ${mode} surface`).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
      }
    }
  });

  it("takes a named ink ahead of the foreground when the accent is too pale for the page", () => {
    const palette = { bg: "#f5f9fa", surface: "#ffffff", fg: "#2b3134", accent: "#4fd8f5" };
    expect(resolveFocusRing({ ...palette, accentInk: "#1a7690" })).toEqual({ color: "#1a7690", style: "solid" });
    expect(resolveFocusRing(palette)).toEqual({ color: "#2b3134", style: "solid" });
  });

  it("abandons an accent that has collapsed onto the background", () => {
    // The hostile palette: the accent is one step off the background, so a ring drawn in it is
    // invisible - the app-wide loss of focus indication this exists to prevent.
    const palette = { bg: "#101014", surface: "#121216", fg: "#f2f2f7", accent: "#111115" };
    expect(ringContrast(palette.accent, palette.bg)).toBeLessThan(MIN_RING_CONTRAST);

    const ring = resolveFocusRing(palette);
    expect(ring.style).toBe("solid");
    expect(ring.color).not.toBe(palette.accent);
    expect(ringContrast(ring.color, palette.bg)).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
    expect(ringContrast(ring.color, palette.surface)).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
  });

  it("falls past the foreground to an extreme when both palette colours fail", () => {
    // A mid-grey palette: bg, surface, fg and accent all within a few percent of each other.
    const palette = { bg: "#808080", surface: "#7d7d7d", fg: "#8a8a8a", accent: "#858585" };
    const ring = resolveFocusRing(palette);
    expect(ring).toEqual({ color: "#000000", style: "solid" });
    expect(ringContrast(ring.color, palette.bg)).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
  });

  it("refuses to certify a ring against only the surface it could read", () => {
    /**
     * The dangerous middle case: a palette mixing notations. Measuring against the readable surface
     * alone certified black as visible - against a background it is invisible on.
     */
    const palette = { bg: "oklch(0 0 0)", surface: "#ffffff", fg: "#000000", accent: "#000000" };
    expect(resolveFocusRing(palette)).toEqual({ color: palette.accent, style: "auto" });
  });

  it("emits the colour it measured, in a notation CSS cannot reject", () => {
    // Not the author's string: a value that parses here but is invalid in CSS would invalidate the
    // whole `outline` shorthand and leave no indicator at all.
    const ring = resolveFocusRing({ bg: "#000", surface: "#111", fg: "#fff", accent: "rgb(255 255 255 / 1)" });
    expect(ring).toEqual({ color: "#ffffff", style: "solid" });
  });

  it("hands the ring to the user agent when the palette cannot be measured", () => {
    const palette = { bg: "oklch(0.15 0.02 260)", surface: "oklch(0.2 0.02 260)", fg: "oklch(0.95 0 0)", accent: "oklch(0.7 0.2 260)" };
    expect(resolveFocusRing(palette)).toEqual({ color: palette.accent, style: "auto" });
  });

  it("hands the ring to the user agent when no single colour can clear both surfaces", () => {
    // A black window background with mid-grey cards. Nothing works: black is invisible on the
    // background, white only reaches 2.85:1 on the cards, and there is no colour between them that
    // clears 3:1 both ways. Two colours are needed, which is exactly what the browser's own
    // two-tone ring draws.
    const palette = { bg: "#000000", surface: "#999999", fg: "#f0f0f0", accent: "#0a0a0a" };
    expect(ringContrast("#ffffff", palette.surface)).toBeLessThan(MIN_RING_CONTRAST);
    expect(ringContrast("#000000", palette.bg)).toBeLessThan(MIN_RING_CONTRAST);

    expect(resolveFocusRing(palette)).toEqual({ color: palette.accent, style: "auto" });
  });
});

describe("resolveAccent", () => {
  /**
   * The defect, stated as a measurement.
   *
   * `--accent` was `p.surface`, the value `--card` and `--popover` also get, so every
   * `hover:bg-accent` in the app painted the card colour onto the card. This is the assertion that
   * fails the moment that comes back, on the surfaces the fill is actually drawn on: `--card` and
   * `--popover` (both `p.surface`) and `--background` (`p.bg`).
   */
  it("separates from every surface it is painted on, for every built-in theme and mode", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const accent = resolveAccent(palette);
        for (const [name, surface] of [["card/popover", palette.surface], ["background", palette.bg]] as const) {
          const { separation, legibility } = washOn(accent, surface);
          expect(separation, `${theme.id} ${mode} on ${name}`).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
          // `--accent-foreground` is `p.fg`; it has to stay readable on whatever the fill became.
          expect(legibility(palette.fg), `${theme.id} ${mode} label on ${name}`).toBeGreaterThanOrEqual(
            MIN_ACCENT_FG_CONTRAST,
          );
        }
      }
    }
  });

  /**
   * The floor is a floor, not the look: every built-in stops on the *first* rung, which is the alpha
   * `workbench/theme.ts` calibrated for `list.hoverBackground`. That is what makes a hovered ghost
   * button and a hovered Explorer row the same colour instead of two unrelated greys, and it is why
   * this change cannot alter a built-in theme beyond making the invisible states visible.
   */
  it("is the base foreground wash for a palette whose foreground is usable", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        // Without `wash`, as `theme/resolve.ts` calls it for `--accent`: the wash tints list rows only.
        const palette = { ...theme[mode], wash: undefined };
        const expected = toHex({ ...parseColor(palette.fg)!, a: Math.round(ACCENT_ALPHA * 255) / 255 });
        expect(resolveAccent(palette), `${theme.id} ${mode}`).toBe(expected);
      }
    }
  });

  it("tints with a palette's own wash ahead of its foreground, escalating it until it shows", () => {
    const palette = { bg: "#f5f9fa", surface: "#ffffff", fg: "#2b3134", accent: "#4fd8f5", muted: "#646b6e", wash: "#27a6c0" };
    // 8% of that cyan is under the 1.1 floor on white; the ladder's next rung, 12%, clears it -
    // which is also the design system's own selected-row tint.
    expect(resolveAccent(palette)).toBe("#27a6c01f");
    // A wash that cannot be seen at any strength yields to the foreground rather than winning.
    expect(resolveAccent({ ...palette, wash: "#ffffff" })).toBe(resolveAccent({ ...palette, wash: undefined }));
  });

  it("stays subtler than a selection, which is the ranking VS Code's own trees use", () => {
    // 1.2 is `workbench/theme.ts`'s `MIN_SELECTION_CONTRAST`. A hover held to the selection floor
    // would be as loud as a selected row - and would contradict the trees in the same window.
    expect(MIN_ACCENT_CONTRAST).toBeLessThan(1.2);
    // And it is a fill, not text: 4.5:1 against the card would be a slab of colour.
    expect(MIN_ACCENT_CONTRAST).toBeLessThan(MIN_ACCENT_FG_CONTRAST);
  });

  it("escalates when a foreground wash at the base alpha would be invisible", () => {
    // `fg` one step off `surface`: a *configuration*, not a corruption, and the base wash of it is
    // nothing at all - the same class of palette `resolveFocusRing` has to survive.
    const palette = { bg: "#101014", surface: "#15151a", fg: "#17171c", accent: "#4f6bff", muted: "#8a8a97" };
    const base = toHex({ ...parseColor(palette.fg)!, a: Math.round(ACCENT_ALPHA * 255) / 255 });
    expect(washOn(base, palette.surface).separation).toBeLessThan(MIN_ACCENT_CONTRAST);

    const accent = resolveAccent(palette);
    expect(accent).not.toBe(base);
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(washOn(accent, palette.bg).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    // The palette's *own* accent, at a stronger alpha - a user's stated colour tinting their hover,
    // rather than a neutral grey, whenever it can do the job.
    expect(accent.startsWith("#4f6bff")).toBe(true);
  });

  /**
   * The accent is painted on the popover too - dropdown and select rows are `hover:bg-accent` inside
   * a `bg-popover` panel - and `resolveRaisedSurface` derives a value `resolveAccent` never measured
   * against. So the guarantee has to be checked on the *derived* surface rather than assumed to
   * carry over from `p.surface`; if it ever stops holding, the accent needs the popover in its own
   * surface list, and this is the test that says so.
   */
  it("also separates from the derived popover it is painted inside", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const { separation } = washOn(resolveAccent(palette), resolveRaisedSurface(palette));
        expect(separation, `${theme.id} ${mode} on popover`).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
      }
    }
  });

  it("refuses to certify a wash against only the surface it could read", () => {
    /**
     * The dangerous middle case, and the same answer `resolveFocusRing` gives it: a partially
     * readable palette is an unreadable palette. Measuring against the surface it *can* read would
     * certify a wash that is invisible on the other one.
     *
     * The fallback is not the old `p.surface`, which is the invisible value this whole change exists
     * to remove - it is the same wash expressed as `color-mix()`, so the engine mixes what this
     * parser cannot read. Every notation CSS grows keeps its hover states.
     */
    const palette = { bg: "lab(50 20 -30)", surface: "#f7f7f8", fg: "#17171c", accent: "#4f6bff", muted: "#70707c" };
    const accent = resolveAccent(palette);
    expect(accent).not.toBe(palette.surface);
    expect(accent).toBe("color-mix(in srgb, var(--foreground) 8%, transparent)");
  });

  it("prefers a fill the palette's own foreground stays legible on", () => {
    /**
     * A mid-grey palette with a white foreground: `#767676` is the canonical 4.5:1 boundary, so the
     * label is legible on the surface and it is the *fill* that can take it away. A white wash is
     * visible at the base alpha (1.16) and drops the label to 3.9:1 - under AA. The same alpha of
     * black is equally visible and *improves* the label to 5.2:1.
     *
     * So the ladder's preference order is not the only input: legibility of the text on top can move
     * the choice to a later source. Visible-only would take the first line here.
     */
    const palette = { bg: "#767676", surface: "#767676", fg: "#ffffff", accent: "#ffffff", muted: "#f0f0f0" };
    const white = toHex({ r: 255, g: 255, b: 255, a: Math.round(ACCENT_ALPHA * 255) / 255 });
    expect(washOn(white, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(washOn(white, palette.surface).legibility(palette.fg)).toBeLessThan(MIN_ACCENT_FG_CONTRAST);

    const accent = resolveAccent(palette);
    expect(accent).toBe("#00000014");
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(washOn(accent, palette.surface).legibility(palette.fg)).toBeGreaterThanOrEqual(MIN_ACCENT_FG_CONTRAST);
  });

  it("keeps a visible fill even when no candidate keeps the label legible", () => {
    /**
     * Legibility is a **preference, not a veto**, and this is the case that says why. Every colour of
     * this palette sits within a few percent of every other, so the label is illegible on the bare
     * surface already (2.4:1) and no wash can rescue it - a wash of at most 22% cannot move a surface
     * far enough. Vetoing on legibility here would throw away the working hover as well, leaving the
     * app with an invisible fill *and* unreadable text.
     */
    const palette = { bg: "#808080", surface: "#7d7d7d", fg: "#a8a8a8", accent: "#858585", muted: "#828282" };
    expect(washOn("#00000014", palette.surface).legibility(palette.fg)).toBeLessThan(MIN_ACCENT_FG_CONTRAST);

    const accent = resolveAccent(palette);
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(washOn(accent, palette.bg).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });

  it("multiplies a translucent source's own alpha rather than overwriting it", () => {
    // A wash *of* a colour that is already a wash has to end up fainter, not as strong: `0.08` is a
    // strength, and `rgba(23,23,28,0.5)` at that strength is 4% of the ink, not 8%.
    const palette = { bg: "#ffffff", surface: "#f7f7f8", fg: "rgba(23,23,28,0.5)", accent: "#4f6bff", muted: "#70707c" };
    const accent = resolveAccent(palette);
    const opaque = resolveAccent({ ...palette, fg: "#17171c" });
    // The same ink either way - the source is not swapped for something else, it is thinned.
    expect(accent.slice(0, 7)).toBe("#17171c");
    expect(opaque).toBe(toHex({ r: 0x17, g: 0x17, b: 0x1c, a: Math.round(ACCENT_ALPHA * 255) / 255 }));
    /**
     * Compared against the *opaque* wash of the same colour, not against `ACCENT_ALPHA`. Comparing
     * against the constant is the vacuous version of this assertion and it was written that way
     * first: the emitted alpha is byte-quantized, so 20/255 = 0.0784 is already "less than 0.08" and
     * the test passed with the multiplication deleted.
     */
    expect(parseColor(accent)!.a).toBeLessThan(parseColor(opaque)!.a);
    // Still measured, and still over the floor - it escalated a rung to pay for the translucency
    // rather than just coming out fainter.
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });

  it("finds a mid-tone when the two surfaces sit at opposite ends of the range", () => {
    /**
     * A black window with white cards, and not one mid-tone anywhere in the palette. Every extreme
     * collapses *by construction*: a black wash is invisible on a black background, a white one is
     * invisible on white cards. The ladder used to end on the extreme and return `#00000038`, which
     * measures **1.000** on the background - the exact defect this whole change removes, reintroduced
     * at the bottom of the ladder where nobody would look for it.
     */
    const palette = { bg: "#000000", surface: "#ffffff", fg: "#000000", accent: "#ffffff", muted: "#000000" };
    for (const extreme of ["#00000038", "#ffffff38"]) {
      const collapsed = extreme.startsWith("#000") ? palette.bg : palette.surface;
      expect(washOn(extreme, collapsed).separation).toBeLessThan(MIN_ACCENT_CONTRAST);
    }

    const accent = resolveAccent(palette);
    expect(washOn(accent, palette.bg).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });

  it("measures the label as painted, not as written, when the foreground is translucent", () => {
    /**
     * Two palettes differing **only** in the foreground's alpha. With an opaque white label the black
     * wash keeps it at 5.2:1 and wins the legibility preference; at 50% alpha the same wash paints the
     * label at 2.6:1 and nothing on this palette is legible, so the preference must find nothing
     * rather than being handed a result it measured with the wrong ink.
     *
     * Measuring `fg`'s opaque channels overstates by a factor of two here, and `p.fg` is emitted
     * verbatim as `--accent-foreground` - so the optimistic reading is a claim about a colour that is
     * never painted.
     */
    const base = { bg: "#767676", surface: "#767676", accent: "#ffffff", muted: "#f0f0f0" };
    expect(resolveAccent({ ...base, fg: "#ffffff" })).toBe("#00000014");

    const faint = resolveAccent({ ...base, fg: "rgba(255,255,255,0.5)" });
    expect(faint).not.toBe("#00000014");
    // Still a visible fill: the label being unrescuable is not a reason to give up on the hover.
    expect(washOn(faint, base.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });

  it("reads the notations a hand-written palette actually uses", () => {
    // `oklch()` is documented in `theme/schema.ts` as a supported spelling. Dropping it here would
    // mean an oklch palette silently keeps the invisible hover this replaces.
    const palette = {
      bg: "oklch(0.15 0.02 260)", surface: "oklch(0.2 0.02 260)", fg: "oklch(0.95 0 0)",
      accent: "oklch(0.7 0.2 260)", muted: "oklch(0.6 0.02 260)",
    };
    const accent = resolveAccent(palette);
    expect(accent).toMatch(/^#[0-9a-f]{8}$/);
    expect(washOn(accent, palette.surface).separation).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
  });
});

/** An opaque fill measured against what it is opened over. No compositing - that is the point of it. */
function fillOn(fill: string, behind: string): number {
  const top = quantize(parseColor(fill));
  const bottom = quantize(parseColor(behind));
  if (!top || !bottom) throw new Error(`unmeasurable pair ${fill} / ${behind}`);
  if (top.a < 1) throw new Error(`${fill} is translucent, so a panel painted with it does not occlude`);
  return contrastRatio(top, bottom);
}

describe("resolveRaisedSurface", () => {
  /**
   * The defect, stated as a measurement.
   *
   * `--popover` was `p.surface`, the string `--card` also gets, so a dropdown opened over a `bg-card`
   * surface painted that surface's own colour and existed only as its shadow - 1.000, in all six
   * built-in theme/mode pairs. This is the assertion that fails the moment that comes back, on both
   * surfaces a panel can be opened over.
   */
  it("separates from both surfaces a panel is opened over, for every built-in theme and mode", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const popover = resolveRaisedSurface(palette);
        // The defect this replaces, named so a regression reads as one rather than as a floor miss.
        expect(popover, `${theme.id} ${mode} is the card again`).not.toBe(palette.surface);
        for (const [name, behind] of [["card", palette.surface], ["background", palette.bg]] as const) {
          expect(fillOn(popover, behind), `${theme.id} ${mode} on ${name}`).toBeGreaterThanOrEqual(
            MIN_RAISED_SURFACE_CONTRAST,
          );
        }
        // `--popover-foreground` is `p.fg`, and menu labels are 10-12px body text on this fill.
        expect(fillOn(palette.fg, popover), `${theme.id} ${mode} label`).toBeGreaterThanOrEqual(
          MIN_BODY_TEXT_CONTRAST,
        );
      }
    }
  });

  /**
   * The property that makes this a derivation rather than two hand-picked greys: a panel must
   * **occlude**, so the token cannot be a wash that composites with whatever it was opened over.
   * `--accent` is deliberately translucent and this deliberately is not; `fillOn` throws on an alpha
   * channel, so the assertion is the call.
   */
  it("emits an opaque colour, because a menu you can read the transcript through is not a menu", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const popover = resolveRaisedSurface(theme[mode]);
        expect(popover, `${theme.id} ${mode}`).toMatch(/^#[0-9a-f]{6}$/);
        expect(parseColor(popover)!.a).toBe(1);
      }
    }
  });

  /**
   * Most built-ins stop on the *first* rung, the same
   * {@link ACCENT_ALPHA} the hover fill is calibrated to. So a panel is one hover-step off its card
   * rather than an unrelated colour, and this change cannot alter a built-in beyond making the
   * invisible panel visible. Alaya Lab light has a darker canvas than its panels, so this wash
   * lands too close to the canvas and needs a stronger rung to remain distinct from both layers.
   */
  it("is the base foreground wash of the card for a palette whose foreground is usable", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const alpha = Math.round(ACCENT_ALPHA * 255) / 255;
        const expected = toHex(quantize(composite(parseColor(palette.fg)!, alpha, parseColor(palette.surface)!))!);
        if (theme.id === "alaya-lab" && mode === "light") {
          const raised = resolveRaisedSurface(palette);
          expect(fillOn(expected, palette.bg)).toBeLessThan(MIN_RAISED_SURFACE_CONTRAST);
          expect(raised).toBe("#e5e6e6");
          expect(fillOn(raised, palette.bg)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
          expect(fillOn(raised, palette.surface)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
        } else expect(resolveRaisedSurface(palette), `${theme.id} ${mode}`).toBe(expected);
      }
    }
  });

  /**
   * The direction argument from `resolveRaisedSurface`'s doc comment, as a measurement.
   *
   * In the built-in light palettes the card (`#f7f7f8`) is *darker* than the page (`#ffffff`), so a
   * panel lightened off the card lands on or past the window and is invisible against it. Nothing in
   * the derivation branches on mode; the direction falls out of the palette's own layering, and this
   * is what would fail if someone "fixed" it by lightening for light mode.
   */
  it("steps away from the window rather than towards it, when the card already is", () => {
    const palette = { bg: "#ffffff", surface: "#f7f7f8", fg: "#17171c", accent: "#5b5bd6", muted: "#70707c" };
    const popover = parseColor(resolveRaisedSurface(palette))!;
    const card = parseColor(palette.surface)!;
    expect(popover.r).toBeLessThan(card.r);
    // And the reason lightening is not available: white is 1.076 off this card, under the floor, so
    // the only lighter colour that clears it against the card is *past* the window it must also clear.
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, card)).toBeLessThan(MIN_RAISED_SURFACE_CONTRAST);
  });

  it("escalates when a foreground wash at the base alpha would leave the panel invisible", () => {
    // `fg` one step off `surface` - a configuration, not a corruption, and the base wash of it moves
    // the card by nothing. Same class of palette `resolveFocusRing` and `resolveAccent` must survive.
    const palette = { bg: "#101014", surface: "#15151a", fg: "#17171c", accent: "#4f6bff", muted: "#8a8a97" };
    const alpha = Math.round(ACCENT_ALPHA * 255) / 255;
    const base = toHex(quantize(composite(parseColor(palette.fg)!, alpha, parseColor(palette.surface)!))!);
    expect(fillOn(base, palette.surface)).toBeLessThan(MIN_RAISED_SURFACE_CONTRAST);

    const popover = resolveRaisedSurface(palette);
    expect(popover).not.toBe(base);
    expect(fillOn(popover, palette.surface)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
    expect(fillOn(popover, palette.bg)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
  });

  /**
   * The fallback mixes into the **card**, where `resolveAccent`'s mixes into `transparent`.
   *
   * That is the whole difference, and it is the difference between an unreadable palette getting
   * solid dropdowns and getting see-through ones. Asserting the string alone would be close to
   * vacuous, so the alpha the engine will compute is asserted too - `color-mix()` interpolates alpha
   * with the channels, so what this promises is `0.08*alpha(fg) + 0.92*alpha(card)` rather than an
   * unconditional 1. Restated here because vitest has no CSS engine to ask.
   */
  it("falls back to a mix into the card, not into transparent, for a palette it cannot read", () => {
    // `lab()` is valid CSS and deliberately outside what `parseColor` reads, so this is the real
    // trigger rather than a malformed string.
    const palette = { bg: "lab(20% 5 -10)", surface: "#15151a", fg: "#ededf3", accent: "#4f6bff", muted: "#8a8a97" };
    expect(resolveRaisedSurface(palette)).toBe("color-mix(in srgb, var(--foreground) 8%, var(--card))");
    expect(resolveRaisedSurface(palette)).not.toContain("transparent");

    const mixedAlpha = (fg: number, card: number) => ACCENT_ALPHA * fg + (1 - ACCENT_ALPHA) * card;
    expect(mixedAlpha(1, 1)).toBe(1); // every shipped palette
    expect(mixedAlpha(0.5, 1)).toBeCloseTo(0.96, 5); // a translucent label costs at most 8%
    // And the case that does bite, recorded rather than repaired: `--card` is this same translucent
    // value, so the surface the panel floats over is equally see-through. See `resolveRaisedSurface`.
    expect(mixedAlpha(1, 0.2)).toBeLessThan(0.3);
  });

  /**
   * The measured path is the one with the real guarantee, so the guarantee is only worth as much as
   * the shipped palettes staying on it. Nothing else checks that: every assertion above would hold
   * just as well if a built-in silently started taking the fallback, because the fallback returns a
   * plausible-looking string rather than throwing.
   */
  it("never reaches that fallback for a shipped palette", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        expect(resolveRaisedSurface(theme[mode]), `${theme.id} ${mode}`).not.toContain("color-mix");
      }
    }
  });

  it("reads the notations a hand-written palette actually uses", () => {
    const palette = {
      bg: "oklch(0.15 0.02 260)", surface: "oklch(0.2 0.02 260)", fg: "oklch(0.95 0 0)",
      accent: "oklch(0.7 0.2 260)", muted: "oklch(0.6 0.02 260)",
    };
    const popover = resolveRaisedSurface(palette);
    expect(popover).toMatch(/^#[0-9a-f]{6}$/);
    expect(fillOn(popover, palette.surface)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
    expect(fillOn(popover, palette.bg)).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
  });

  it("is a panel floor, not a text floor or a hover floor", () => {
    // A fill behind text, not text: 4.5 between a menu and its card would be a slab of colour.
    expect(MIN_RAISED_SURFACE_CONTRAST).toBeLessThan(MIN_BODY_TEXT_CONTRAST);
    // And not SC 1.4.11's 3:1 either - see the constant's own note on why the border carries that.
    expect(MIN_RAISED_SURFACE_CONTRAST).toBeLessThan(MIN_UI_COMPONENT_CONTRAST);
  });
});

describe("paletteContrastFailures", () => {
  /** A palette that clears every pairing, so a test can break exactly one thing and see only that. */
  const PASSING: AuditPalette = {
    bg: "#ffffff", surface: "#f7f7f8", fg: "#17171c", muted: "#70707c", border: "#8f8f94",
    accent: "#4c67fb", accentFg: "#ffffff", ok: "#007d4a", warn: "#936303", err: "#c0362c",
  };

  it("passes a palette that clears every pairing", () => {
    expect(paletteContrastFailures(PASSING)).toEqual([]);
  });

  it("names the pairing, the ratio and the floor for a colour that misses", () => {
    // The shipped Technical Precision border before this calibration: 1.23 against the window. It
    // no longer outlines a text field - nothing in the app draws a border - but `--input` is still
    // this value, and it is the whole of an unchecked switch's track.
    const failures = paletteContrastFailures({ ...PASSING, border: "#e7e7ec" });
    // Reported as `input`, the role being measured, which reads `border` for a palette without one.
    expect(failures.map((f) => `${f.source}/${f.behind}`)).toEqual(["input/bg", "input/surface"]);
    expect(failures[0]!.ratio).toBeCloseTo(1.23, 2);
    expect(failures[0]!.floor).toBe(MIN_UI_COMPONENT_CONTRAST);
    expect(failures[0]!.why).toContain("switch track");
  });

  it("moves the field-edge floor onto `input` when a palette names one, freeing `border` to be a hairline", () => {
    const hairline = "#e7e7ec"; // 1.23 against the window, the failure in the case above
    expect(paletteContrastFailures({ ...PASSING, border: hairline, input: "#8f8f94" })).toEqual([]);
    expect(paletteContrastFailures({ ...PASSING, input: hairline }).map((f) => `${f.source}/${f.behind}`))
      .toEqual(["input/bg", "input/surface"]);
  });

  it("measures the accent's page floors on a named ink, and holds that ink to body text", () => {
    // A pale fill carrying a dark label - Alaya Lab's light cyan - is 1.6 on white and fails as the
    // accent itself; with an ink named it is judged as a labelled fill, and its label still is.
    const fill = { ...PASSING, accent: "#4fd8f5", accentFg: "#06323d" };
    expect(paletteContrastFailures(fill).map((f) => `${f.source}/${f.behind}`))
      .toEqual(["accentInk/bg", "accentInk/surface"]);
    expect(paletteContrastFailures({ ...fill, accentInk: "#1a7690" })).toEqual([]);
    // The ink is text (`--primary-ink`), so 3:1 is not enough for it.
    const faint = paletteContrastFailures({ ...fill, accentInk: "#0895bb" });
    expect(faint.map((f) => `${f.source}/${f.behind}/${f.floor}`))
      .toEqual(["accentInk/bg/4.5", "accentInk/surface/4.5"]);
    // And the label on the fill is measured whether or not there is an ink.
    expect(paletteContrastFailures({ ...fill, accentInk: "#1a7690", accentFg: "#ffffff" }).map((f) => f.source))
      .toEqual(["accentFg"]);
  });

  it("holds text to 4.5 and a boundary to 3, rather than one number for both", () => {
    // 3.5:1 against the window: legible enough to *outline* a field, not enough to *be* text. A
    // single floor would either fail the border for a ratio the specification allows or pass the
    // status text at one it does not.
    const grey = "#8a8a8a";
    expect(paletteContrastFailures({ ...PASSING, border: grey }).length).toBe(0);
    expect(paletteContrastFailures({ ...PASSING, ok: grey }).map((f) => `${f.source}/${f.behind}`))
      .toEqual(["ok/bg", "ok/surface"]);
  });

  it("measures a translucent colour as painted, not as its opaque channels", () => {
    // A half-transparent foreground on white composites to a mid grey at 3.4:1 - a fifth of what its
    // channels claim. Reading those instead would report 17.9 and certify text nobody can read.
    const failures = paletteContrastFailures({ ...PASSING, fg: "#17171c80" });
    expect(failures.map((f) => `${f.source}/${f.behind}`)).toEqual(["fg/bg", "fg/surface"]);
    expect(failures[0]!.ratio).toBeCloseTo(3.42, 2);
  });

  it("reports a colour it cannot read instead of passing it", () => {
    // `lab()` is a notation `parseColor` does not parse. Skipping the pairing silently would let a
    // palette clear the floors by being unmeasurable, which is the one way to fail without failing.
    const failures = paletteContrastFailures({ ...PASSING, ok: "lab(50% 40 59.5)" });
    expect(failures.map((f) => `${f.source}/${f.behind}`)).toEqual(["ok/bg", "ok/surface"]);
    expect(failures[0]!.ratio).toBeUndefined();
  });
});
