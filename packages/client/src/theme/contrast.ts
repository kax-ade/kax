/**
 * Palette measurement for the focus ring.
 *
 * `--ring` used to be `p.accent`, unchecked, and `theme/schema.ts` accepts any non-empty string for
 * a colour - so a palette whose accent collapses onto its background left the app with **no focus
 * indication at all**, because every control also sets `focus-visible:outline-none`. That is a
 * keyboard user losing the ability to tell where they are, reached through configuration rather
 * than through a code change. So the pair is measured.
 *
 * The approach is `workbench/theme.ts`'s, applied to a different question: a measured floor, a
 * ladder of sources tried in order of how much we would prefer them, and an honest fallback when
 * nothing can be measured. The colour math is duplicated from that file rather than shared, which
 * is not where it should end up - the primitives there are module-private and that file is owned
 * elsewhere while this is written. Whoever consolidates them should keep *this* copy as the shared
 * one (`theme/` is where palette maths belongs) and have `workbench/theme.ts` import it.
 *
 * The one deliberate difference: this parses fewer notations. `workbench/theme.ts` must parse
 * `oklch()` because dropping a colour there falls the workbench back to unrelated greys - a silent
 * wrong answer. Here an unparseable palette falls back to the **user agent's own** focus ring
 * (`outline-style: auto`), which Chromium and WebKit draw as a two-tone ring designed to be visible
 * on any background. That is a correct answer rather than a degraded one, so there is no need to
 * out-measure the browser.
 */

interface Rgb {
  r: number;
  g: number;
  b: number;
}

/**
 * A CSS colour as 0..255 channels, or undefined for a notation this does not read.
 *
 * Hex (3/4/6/8 digits) and `rgb()`/`rgba()` in either the legacy comma form or the space form.
 * Alpha is *parsed and then ignored*: what a translucent ring composites to depends on the control
 * under it, which this cannot know, so a colour it cannot measure honestly is treated as
 * unmeasurable - see the `auto` fallback above.
 */
export function parseRgb(input: string): Rgb | undefined {
  const value = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)?.[1];
  if (hex !== undefined) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    const alpha = full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1;
    if (alpha < 1) return undefined;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
    };
  }
  const call = /^rgba?\(([^)]*)\)$/.exec(value);
  if (!call) return undefined;
  // One separator run per position, not "any run of separators anywhere": splitting loosely accepted
  // malformed CSS like `rgb(0,,0,,0)` and `rgb(0/0/0)`, and a colour that parses here but is invalid
  // in CSS is the worst possible outcome - `outline: 2px solid <invalid>` is invalid *as a whole*, so
  // the element ends up with no outline at all.
  const parts = /^\s*([^,\s/]+)\s*(?:,\s*|\s+)([^,\s/]+)\s*(?:,\s*|\s+)([^,\s/]+)\s*(?:(?:,|\/)\s*([^,\s/]+)\s*)?$/.exec(call[1]!);
  if (!parts) return undefined;
  const channel = (raw: string): number | undefined => {
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(raw);
    if (!match) return undefined;
    const magnitude = Number(match[1]);
    return match[2] === "%" ? (magnitude / 100) * 255 : magnitude;
  };
  if (parts[4] !== undefined) {
    // Numerically, not textually: `1.0`, `+1` and `100.0%` are all fully opaque, and rejecting them
    // as unreadable would drop a perfectly measurable colour down to the user agent's ring. Alpha is
    // 0..1 rather than 0..255, so it cannot share `channel`.
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(parts[4]);
    if (!match) return undefined;
    const alpha = match[2] === "%" ? Number(match[1]) / 100 : Number(match[1]);
    if (alpha < 1) return undefined;
  }
  const [r, g, b] = [channel(parts[1]!), channel(parts[2]!), channel(parts[3]!)];
  if (r === undefined || g === undefined || b === undefined) return undefined;
  return { r, g, b };
}

/** A parsed colour as `#rrggbb`, which is what gets emitted; see `resolveFocusRing`. */
function toHex({ r, g, b }: Rgb): string {
  const byte = (value: number) => Math.round(Math.min(Math.max(value, 0), 255)).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/** WCAG relative luminance. */
function luminance({ r, g, b }: Rgb): number {
  const channel = (value: number) => {
    const c = Math.min(Math.max(value, 0), 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio, 1..21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/**
 * How far the focus ring must sit from the surface behind it.
 *
 * 3:1, which is WCAG 2.2 SC 1.4.11 Non-text Contrast - the criterion written for exactly this
 * component. Unlike the 1.2 separation floor `workbench/theme.ts` calibrated for a *fill*, this one
 * is not a judgement call: a focus indicator is the case the specification names.
 */
export const MIN_RING_CONTRAST = 3;

export interface FocusRing {
  /** The value `--ring` is set to: `#rrggbb` for a measured colour, the palette's accent for `auto`. */
  color: string;
  /**
   * `solid` - our measured colour, drawn at 2px. `auto` - the user agent's own focus ring, used
   * when no colour of this palette can be shown to be visible against its own surfaces.
   */
  style: "solid" | "auto";
}

/**
 * The colour to draw a focus ring in for this palette, and whether we could establish one at all.
 *
 * The ring is drawn with an `outline-offset`, so it lands on the surface *around* the control - the
 * window background or a card - rather than on the control's own fill. Both are therefore measured,
 * and a candidate has to clear the floor against both: a ring that is visible on the page but not
 * inside a dialog is not a focus indicator, it is a coin toss.
 *
 * The ladder, in order:
 *
 * 1. **`accent`.** The palette's own focus colour, and what shipped. All three built-in themes stop
 *    here in both modes (3.4:1 is the worst of the six), so this measurement changes nothing for a
 *    normal theme and engages only for one where it has to.
 * 2. **`fg`.** The colour already guaranteed legible against both surfaces, so where the accent has
 *    collapsed this one almost certainly has not.
 * 3. **Black or white**, whichever is further from the surfaces. Not a palette colour deliberately:
 *    it is the only candidate that cannot itself collapse.
 * 4. **The user agent's ring.** Reached when the palette is unreadable (a notation this does not
 *    parse) or genuinely impossible - a background and a card at opposite ends of the range have no
 *    single colour that clears 3:1 against both. The browser's two-tone ring solves that by drawing
 *    two colours, which is the right answer and not one a single token can express.
 */
export function resolveFocusRing(palette: { accent: string; fg: string; bg: string; surface: string }): FocusRing {
  const surfaces = [parseRgb(palette.bg), parseRgb(palette.surface)];
  /**
   * **Both** surfaces, or nothing.
   *
   * Dropping the one we cannot read and measuring against the other is worse than not measuring at
   * all: for `bg: oklch(0 0 0)` with `surface: #fff` it would certify black as "visible", against a
   * background it is invisible on. A partially readable palette is an unreadable palette.
   */
  if (surfaces.some((surface) => surface === undefined)) return { color: palette.accent, style: "auto" };
  const measured = surfaces as Rgb[];

  const clears = (color: Rgb): boolean =>
    measured.every((surface) => contrastRatio(color, surface) >= MIN_RING_CONTRAST);

  for (const candidate of [palette.accent, palette.fg]) {
    const parsed = parseRgb(candidate);
    // Emitted as hex rather than as the author's own string. Preserving the notation is a nicety;
    // emitting a value that CSS might reject is a hazard, because `outline: 2px solid <invalid>` is
    // invalid *as a whole* and leaves the element with no outline. Both notations this parses are
    // sRGB, so the conversion loses nothing.
    if (parsed && clears(parsed)) return { color: toHex(parsed), style: "solid" };
  }

  const black: Rgb = { r: 0, g: 0, b: 0 };
  const white: Rgb = { r: 255, g: 255, b: 255 };
  // Whichever extreme is further from the *worst* surface for it; ties go to black, as any order
  // does when the two are equally distant.
  const worst = (color: Rgb) => Math.min(...measured.map((surface) => contrastRatio(color, surface)));
  const extreme = worst(black) >= worst(white) ? { color: "#000000", rgb: black } : { color: "#ffffff", rgb: white };
  if (clears(extreme.rgb)) return { color: extreme.color, style: "solid" };

  return { color: palette.accent, style: "auto" };
}
