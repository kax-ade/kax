import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { MIN_RING_CONTRAST, contrastRatio, parseRgb, resolveFocusRing } from "./contrast.js";

/** The measurement the app makes, re-made here against the value that is actually emitted. */
function ringContrast(ring: string, surface: string): number {
  const a = parseRgb(ring);
  const b = parseRgb(surface);
  if (!a || !b) throw new Error(`unmeasurable pair ${ring} / ${surface}`);
  return contrastRatio(a, b);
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

describe("contrastRatio", () => {
  it("agrees with the WCAG reference values", () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 5);
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    // #767676 on white is the canonical 4.5:1 boundary colour.
    expect(contrastRatio({ r: 0x76, g: 0x76, b: 0x76 }, { r: 255, g: 255, b: 255 })).toBeGreaterThanOrEqual(4.5);
  });
});

describe("resolveFocusRing", () => {
  it("keeps the accent for every built-in theme, in both modes", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const palette = theme[mode];
        const ring = resolveFocusRing(palette);
        expect(ring, `${theme.id} ${mode}`).toEqual({ color: palette.accent, style: "solid" });
        // Not merely "it chose the accent": the accent is measurably visible on both surfaces.
        expect(ringContrast(ring.color, palette.bg), `${theme.id} ${mode} bg`).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
        expect(ringContrast(ring.color, palette.surface), `${theme.id} ${mode} surface`).toBeGreaterThanOrEqual(MIN_RING_CONTRAST);
      }
    }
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
