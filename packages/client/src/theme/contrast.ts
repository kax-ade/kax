/**
 * Colour maths for the palette, and the focus-ring measurement built on it.
 *
 * `--ring` used to be `p.accent`, unchecked, and `theme/schema.ts` accepts any non-empty string for
 * a colour - so a palette whose accent collapses onto its background left the app with **no focus
 * indication at all**, because every control also sets `focus-visible:outline-none`. That is a
 * keyboard user losing the ability to tell where they are, reached through configuration rather
 * than through a code change. So the pair is measured.
 *
 * The approach is `workbench/theme.ts`'s, applied to a different question: a measured floor, a
 * ladder of sources tried in order of how much we would prefer them, and an honest fallback when
 * nothing can be measured. This file is the **shared** home of the primitives both use
 * (`theme/` is where palette maths belongs); `workbench/theme.ts` imports them. They were copied
 * rather than shared when this was written and drifted apart for a while - see task #79.
 *
 * ## Two parsers, deliberately
 *
 * The primitives are shared but the *parsing* is not, because the two callers want opposite things
 * from an input they cannot read:
 *
 * - {@link parseRgb} is the strict one, and it is the one the ring measurement uses. It reads only
 *   hex and `rgb()`, only fully opaque, and only unambiguously well-formed separators. Anything
 *   else is "unmeasurable", and an unmeasurable palette falls back to the **user agent's own**
 *   focus ring (`outline-style: auto`), which Chromium and WebKit draw as a two-tone ring designed
 *   to be visible on any background. That is a *correct* answer rather than a degraded one, so
 *   there is no need to out-measure the browser and no reason to accept a doubtful colour.
 * - {@link parseColor} is the wide one, and it is the one the workbench uses. It reads `hsl()` and
 *   `oklch()` too, and keeps alpha. It has to: dropping a colour there falls the workbench back to
 *   the base `vs`/`vs-dark` greys, which are unrelated to the user's own sidebar - a silent wrong
 *   answer, and the bug that motivated writing it.
 *
 * So `parseRgb` is **not** `parseColor` with a filter, and must not become one: it is a different
 * answer to "I cannot read this", and merging them would give one of the two callers the other's.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** A colour with alpha; `a` is 0..1. */
export interface Rgba extends Rgb {
  a: number;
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

/**
 * A CSS colour, as 0..255 channels plus alpha, or undefined for a form this does
 * not understand. The wide parser - see the module note on why there are two.
 *
 * The palette schema is deliberately permissive - `Color` is any non-empty
 * string, documented as "hex or oklch(...)" (`theme/schema.ts`) - and a value
 * this cannot read is not a reason to guess. But *dropping* one is not free
 * either: it used to fall the workbench's list ids back to the base `vs`/`vs-dark`
 * greys, which are unrelated to a user's sidebar and may be indistinguishable
 * from it, so an `oklch(...)` palette silently lost the visible-selection fix.
 * Hence the four notations a hand-written theme actually uses. Anything else (a
 * named colour, `color-mix()`, `lab()`) still returns undefined, and the caller
 * says what it does about that.
 */
export function parseColor(input: string): Rgba | undefined {
  const value = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
      a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
    };
  }
  const call = /^(rgba?|hsla?|oklch)\(([^)]*)\)$/.exec(value);
  if (!call) return undefined;
  // One grammar for both the legacy comma form and the CSS Color 4 space form,
  // including the `/ alpha` slash. Percentages are resolved by the reader below.
  const parts = call[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  const num = (raw: string | undefined, scale = 1): number | undefined => {
    if (raw === undefined) return undefined;
    // `deg` because `oklch(0.9 0.02 250deg)` is the same colour as `250`; every
    // other dimension in these notations is unitless or a percentage.
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(%|deg)?$/.exec(raw);
    if (!match) return undefined;
    const magnitude = Number(match[1]);
    return match[2] === "%" ? (magnitude / 100) * scale : magnitude;
  };
  const alpha = parts.length > 3 ? num(parts[3], 1) : 1;
  if (alpha === undefined) return undefined;
  const a = Math.min(Math.max(alpha, 0), 1);
  const kind = call[1]!;
  if (kind === "rgb" || kind === "rgba") {
    const [r, g, b] = [num(parts[0], 255), num(parts[1], 255), num(parts[2], 255)];
    if (r === undefined || g === undefined || b === undefined) return undefined;
    return { r, g, b, a };
  }
  if (kind === "hsl" || kind === "hsla") {
    const [h, s, l] = [num(parts[0]), num(parts[1], 100), num(parts[2], 100)];
    if (h === undefined || s === undefined || l === undefined) return undefined;
    return { ...hslToRgb(h, s / 100, l / 100), a };
  }
  const [lightness, chroma, hue] = [num(parts[0], 1), num(parts[1], 0.4), num(parts[2])];
  if (lightness === undefined || chroma === undefined || hue === undefined) return undefined;
  // CSS clamps both: a negative chroma is zero, not chroma in the opposite hue, and lightness
  // outside 0..1 is the nearest of black and white.
  return { ...oklchToRgb(Math.min(Math.max(lightness, 0), 1), Math.max(chroma, 0), hue), a };
}

function hslToRgb(hue: number, s: number, l: number): Rgb {
  const h = ((hue % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * Math.min(Math.max(s, 0), 1);
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0]
    : h < 120 ? [x, c, 0]
    : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c]
    : h < 300 ? [x, 0, c]
    : [c, 0, x];
  return { r: (r! + m) * 255, g: (g! + m) * 255, b: (b! + m) * 255 };
}

/** sRGB transfer function, linear light -> 0..255. Out-of-gamut channels are clipped. */
function encodeChannel(linear: number): number {
  const v = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(Math.max(linear, 0), 1 / 2.4) - 0.055;
  return Math.min(Math.max(v, 0), 1) * 255;
}

/**
 * Oklch -> sRGB, by the CSS Color 4 matrices (oklch -> oklab -> LMS -> linear
 * sRGB). Out-of-gamut colours are clipped per channel rather than gamut-mapped:
 * this feeds a translucent wash whose job is to be *visible*, and the few tenths
 * of a percent a proper mapping would recover are not worth the algorithm.
 */
function oklchToRgb(l: number, c: number, hue: number): Rgb {
  const h = (hue * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const lms = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((value) => value ** 3) as [number, number, number];
  return {
    r: encodeChannel(4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2]),
    g: encodeChannel(-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2]),
    b: encodeChannel(-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2]),
  };
}

/**
 * A parsed colour as `#rrggbb`, or `#rrggbbaa` when it is translucent.
 *
 * Both callers emit hex and nothing else: `resolveFocusRing` because
 * `outline: 2px solid <invalid>` is invalid *as a whole* and would leave the element with no ring,
 * and the workbench because VS Code's theme reader is `Color.fromHex`. An absent `a` is opaque, so
 * a plain {@link Rgb} round-trips to six digits.
 */
export function toHex({ r, g, b, a }: Rgb & { a?: number }): string {
  const byte = (value: number) => Math.round(Math.min(Math.max(value, 0), 255)).toString(16).padStart(2, "0");
  const alpha = a ?? 1;
  return `#${byte(r)}${byte(g)}${byte(b)}${alpha >= 1 ? "" : byte(alpha * 255)}`;
}

/** WCAG relative luminance. */
function luminance({ r, g, b }: Rgb): number {
  const channel = (value: number) => {
    const c = Math.min(Math.max(value, 0), 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * WCAG contrast ratio, 1..21.
 *
 * The one measurement both floors in this app are expressed in - `MIN_RING_CONTRAST` here and
 * `MIN_SELECTION_CONTRAST` in `workbench/theme.ts`. The *thresholds* differ because they answer
 * different questions (a focus indicator against its surround, versus a selected row against the
 * list behind it); sharing this function is what stops the numbers behind them drifting.
 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/**
 * `source` painted over `surface` at `alpha`, as the opaque colour that results.
 * `alpha` is the **effective** coverage - the source's own translucency is
 * already folded in by the caller.
 */
export function composite(source: Rgb, alpha: number, surface: Rgb): Rgb {
  const weight = Math.min(Math.max(alpha, 0), 1);
  return {
    r: source.r * weight + surface.r * (1 - weight),
    g: source.g * weight + surface.g * (1 - weight),
    b: source.b * weight + surface.b * (1 - weight),
  };
}

/**
 * The channels a colour is emitted with, so a contrast measured on it is a
 * contrast of the value that ships. {@link toHex} rounds to bytes, and a pair
 * that clears a floor before rounding can fall under it after.
 */
export function quantize<T extends Rgb>(color: T | undefined): T | undefined {
  return color && { ...color, r: Math.round(color.r), g: Math.round(color.g), b: Math.round(color.b) };
}

/**
 * How far a boundary or a fill must sit from what is behind it.
 *
 * 3:1, which is WCAG 2.2 SC 1.4.11 Non-text Contrast. It governs anything whose *shape* carries
 * the information rather than its text: the outline of a text field, the fill of a button against
 * the page, a focus indicator. Not a judgement call like the separation floors in
 * `workbench/theme.ts` - these are the cases the specification names.
 */
export const MIN_UI_COMPONENT_CONTRAST = 3;

/**
 * How far the focus ring must sit from the surface behind it.
 *
 * The same criterion as {@link MIN_UI_COMPONENT_CONTRAST}, named separately because
 * {@link resolveFocusRing} is a *runtime* ladder rather than an audit: this is the number a
 * candidate colour has to beat before the ring is drawn `solid` instead of handed to the user
 * agent, and reading that code should not require knowing that the palette audit shares the value.
 */
export const MIN_RING_CONTRAST = MIN_UI_COMPONENT_CONTRAST;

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
/**
 * How far a hover fill must sit from the surface it is painted on.
 *
 * **1.1, and the number is VS Code's.** Its own `list.hoverBackground` over its own
 * `sideBar.background` measures **1.104** in both the light and the dark built-in
 * (`#e8e8e8` on `#f3f3f3`, `#2a2d2e` on `#252526` - the same ratio in both modes, which is not a
 * coincidence but a tuned pair). That is the faintest hover a mature editor ships, so it is the
 * right place to put the floor: below it and we would certify fills weaker than anything shipped,
 * above it and we would reject VS Code's own.
 *
 * It sits deliberately **below** `MIN_SELECTION_CONTRAST` (1.2 in `workbench/theme.ts`). A hover is
 * allowed to be subtler than a selection - that is the ranking VS Code's built-ins use and the one
 * `workbench/theme.ts` already preserves by checking its floor against the *middle* wash level. And
 * it is nowhere near 4.5:1: this is a fill behind text, not text, and 4.5 between a hover and its
 * card would be a slab of colour nothing like the trees in the same window.
 *
 * The base wash below clears it with headroom on every built-in (1.169 is the worst of the six), so
 * like every other floor here it changes nothing for a normal palette and engages only for one whose
 * foreground has collapsed onto its surface.
 */
export const MIN_ACCENT_CONTRAST = 1.1;

/**
 * How legible `--accent-foreground` must stay on the fill derived below.
 *
 * WCAG AA for body text: the accent carries menu rows, tab labels and nav entries at 10-12px. It is
 * a **preference among candidates**, not a veto - see `resolveAccent`.
 */
export const MIN_ACCENT_FG_CONTRAST = 4.5;

/**
 * How far a floating panel must sit from the surface it is opened over.
 *
 * **1.1, and the number is the same measurement {@link MIN_ACCENT_CONTRAST} rests on.** VS Code's
 * dark `menu.background` / `editorSuggestWidget.background` (`#252526`) over the editor it floats on
 * (`#1e1e1e`) measures **1.089**, and the hand-picked one-step-off-the-card values this app shipped
 * before the accent calibration (`#f0f0f3` / `#1e1e26`, recorded in `styles.css`) measured 1.062 and
 * 1.089 against their cards. So 1.1 sits a hair above what a mature editor draws for exactly this
 * job, which is the right place for a floor that has to hold for palettes nobody has looked at.
 *
 * Named separately from {@link MIN_ACCENT_CONTRAST} despite sharing the value, because it answers a
 * different question - a panel's whole fill against the surface behind it, rather than a hover fill
 * against the row it lands on - and the two are free to diverge without one silently dragging the
 * other. Not {@link MIN_UI_COMPONENT_CONTRAST}: 3:1 between a menu and its card would be a slab of
 * unrelated colour, which no shipped application draws and SC 1.4.11 does not ask for. What the
 * specification wants identified here is the *panel*, and a panel is identified by its boundary -
 * see `resolveRaisedSurface` on why the fill is only half of that.
 */
export const MIN_RAISED_SURFACE_CONTRAST = 1.1;

/**
 * The strength of the hover fill, as a wash of a palette colour.
 *
 * 0.08 is not a fresh judgement: it is the alpha `workbench/theme.ts` calibrated for
 * `list.hoverBackground`, and `ChatList` already washes `--foreground` at the same value. Using it
 * here makes a hovered ghost button, a hovered chat row and a hovered Explorer row **the same
 * colour** rather than three unrelated greys - the two derivations produce a byte-identical value for
 * a palette whose foreground is usable.
 */
export const ACCENT_ALPHA = 0.08;

/**
 * Multipliers tried on {@link ACCENT_ALPHA}, in order, before giving up on a source. The same ladder
 * `workbench/theme.ts` uses, for the same reason: a stronger wash of the right colour beats a faint
 * wash of the wrong one.
 */
const ACCENT_SCALES = [1, 1.5, 2, 2.75] as const;

/**
 * Palette colours a hover fill may be washed from, best first - the same order, and the same
 * argument, as `workbench/theme.ts`'s `SELECTION_SOURCES`. `fg` is right by construction for a sane
 * palette (it is the colour already guaranteed legible against the surface, so a wash of it moves in
 * a visible direction); `accent` and `muted` exist for palettes where it is not.
 */
const ACCENT_SOURCES = ["fg", "accent", "muted"] as const;

/**
 * The palette {@link resolveAccent} reads: two surfaces to measure against, three sources to wash,
 * and an optional fourth tried ahead of them.
 */
export interface AccentPalette {
  fg: string;
  bg: string;
  surface: string;
  accent: string;
  muted: string;
  /** A hue to try ahead of the others; `theme/resolve.ts` passes the palette's `wash` for list rows. */
  wash?: string;
}

/**
 * The value `--accent` is set to: the hover/highlight fill, **measured** against the surfaces it is
 * painted on.
 *
 * ## The defect this replaces
 *
 * `--accent` was `p.surface`, which is the value `--card`, `--popover`, `--secondary` and `--muted`
 * also get. So `hover:bg-accent` was *literally the same pixels* as the card behind it, and every
 * state expressed that way - a ghost button, an outline button, a dropdown row, the settings nav, the
 * active tab in the session view switch, the whole rail - had no visible hover or selection at all.
 * Not a subtle one: a contrast ratio of exactly 1.000 in all six built-in theme/mode pairs. Sites
 * were being repaired one at a time (`ChatList` washes `--foreground` by hand, the menu rows got an
 * inset focus ring); this fixes the token instead, so a call site can go back to meaning what it says.
 *
 * ## Why a translucent wash rather than an opaque colour
 *
 * The fill is painted on three surfaces - `--card`, `--popover` and `--background` - and the same
 * argument `workbench/theme.ts` makes for the list washes applies: *one translucent value is right on
 * all of them; one opaque value can only be right on the one it was mixed for.* An opaque accent also
 * has to be shown distinct from each surface **separately**, and a palette whose background and card
 * sit far apart admits no single opaque colour that is distinct from both. As a wash there is one
 * condition per surface and it is the condition that matters: what the wash *composites to* differs
 * from what is underneath it.
 *
 * ## Whose colour is this?
 *
 * The palette has an `accent` field and this token is called `--accent`, and they are **not the same
 * thing**. `p.accent` is the brand colour: `theme/resolve.ts` gives it to `--primary` and offers it
 * to the focus ring, and that is honoured unchanged. shadcn's `--accent` is the low-emphasis
 * hover/highlight surface - a colour the schema has no field for at all. So nothing a user stated is
 * being overridden here; a token they cannot express is being computed. Where their stated colour
 * *can* inform it, it does: `p.accent` is the second rung of the ladder, so a palette whose
 * foreground is unusable still gets its own brand colour tinting the hover rather than a neutral grey.
 *
 * The one thing that is never honoured is a fill that cannot be seen. An invisible hover is a broken
 * control, reached through configuration rather than through a code change, and "the palette asked
 * for it" is not a defence a user would recognise as one - they asked for a colour scheme, not for
 * dead buttons.
 *
 * ## The ladder
 *
 * Every (source, scale) pair is measured on the value that would actually be **emitted** - channels
 * and alpha quantized to bytes, because a pair that clears a floor by a hair before rounding can fall
 * under it after - and judged on two questions:
 *
 * - **visible**: the composite differs from *every* surface by at least {@link MIN_ACCENT_CONTRAST}.
 * - **legible**: `p.fg`, which stays `--accent-foreground`, keeps {@link MIN_ACCENT_FG_CONTRAST}
 *   against the composite on every surface.
 *
 * The first candidate that is both wins; failing that, the first that is visible; failing that, the
 * strongest neutral. Legibility is a **preference, not a veto**, and that is deliberate: a wash of
 * `fg` necessarily moves the surface *towards* `fg`, so demanding a fixed text ratio would reject the
 * base wash for any palette that was already near the 4.5 boundary and trade a working hover for a
 * hundredth of a contrast point. As a preference it can only improve the outcome - it picks a source
 * on which the label stays readable when one exists, and otherwise changes nothing.
 *
 * ## What this does not promise
 *
 * The guarantee is *per surface*: the fill differs from `--card`/`--popover` and from `--background`.
 * It is **not** a promise about every opaque fill a call site might replace with the hover. A control
 * that paints `bg-background` at rest and `hover:bg-accent` on hover - the outline button variant,
 * `ProjectSwitcher`, `WorkspaceRail` - swaps an opaque colour for a wash over its *parent*, because
 * CSS backgrounds do not stack. If `bg` happened to coincide with what the wash composites to on the
 * card, that one control would change by nothing under the pointer.
 *
 * Deliberately not guarded here. The general form of it - "differ from every opaque fill any call site
 * might pair this with" - is a property of the pairing, not of the token, and the specific form (also
 * require the card composite to differ from `bg`) misfires badly: for the entirely reasonable palette
 * family whose page is slightly darker than its cards, `bg` sits *exactly* where an 8% wash of the
 * card lands, so the condition would escalate every hover in the app to 16% to fix one button. The
 * shipped palettes are 1.25-1.32 clear of that coincidence, and `e2e/palette-alpha.spec.ts` measures
 * the outline button's rest-to-hover step in both modes, which is where a palette that hit it would
 * show up.
 *
 * With an unreadable surface there is nothing to measure against, so the base wash is emitted as
 * `color-mix()` and the engine does the mixing. That keeps the hover visible for the notations this
 * file does not parse (`lab()`, `color()`, a named colour) instead of falling back to the invisible
 * `p.surface` this replaces; the cost is that `workbench/theme.ts` cannot re-read it, so the editor's
 * text selection falls back to VS Code's own - a reasonable colour, and a strictly better outcome
 * than the surface-coloured selection that shipped.
 */
export function resolveAccent(palette: AccentPalette): string {
  /**
   * `parseColor`, the wide parser, not `parseRgb`: this token has no user-agent fallback to hand the
   * job back to, so an `oklch()` palette losing its hover states is a silent wrong answer rather than
   * a degraded-but-correct one. Same choice `workbench/theme.ts` makes, and for the same reason. A
   * surface's own alpha is ignored - what a translucent card composites over is unknowable here.
   */
  const surfaces = [parseColor(palette.bg), parseColor(palette.surface)].map(quantize);
  if (surfaces.some((surface) => surface === undefined)) {
    // `var(--foreground)` rather than the palette string: `theme/resolve.ts` writes both onto the
    // same element, so this stays correct if the palette changes, and the raw string only has to be
    // valid CSS once.
    return `color-mix(in srgb, var(--foreground) ${ACCENT_ALPHA * 100}%, transparent)`;
  }
  const measured = surfaces as Rgba[];
  const fg = quantize(parseColor(palette.fg));
  /**
   * A `wash`, when given, goes first, ahead of `fg`: it is the hue the caller asked for. It is
   * measured like the rest, so a tint too faint to see escalates or yields to `fg`.
   */
  const sources = [palette.wash, ...ACCENT_SOURCES.map((key) => palette[key])]
    .map((value) => (value === undefined ? undefined : quantize(parseColor(value))))
    .filter((color): color is Rgba => color !== undefined);
  /**
   * The two neutrals, tried after every palette colour has failed.
   *
   * - **The extreme**: black or white, whichever is further from the *worst* surface for it. It is
   *   what VS Code's own fixed greys are, and for surfaces that sit near each other - which is every
   *   sane palette - it is the source that cannot itself have collapsed.
   * - **Mid-grey**, and it is not redundant. When the two surfaces sit at *opposite ends* of the
   *   range, both extremes necessarily collapse onto one of them: for a black window with white cards
   *   a black wash is invisible on the background by construction, and a white one is invisible on the
   *   cards. A mid-tone is the only thing far from both, and it is what the geometry leaves. Reached
   *   only when no palette colour and neither extreme works, so it never displaces a better answer.
   */
  const black: Rgba = { r: 0, g: 0, b: 0, a: 1 };
  const white: Rgba = { r: 255, g: 255, b: 255, a: 1 };
  const grey: Rgba = { r: 128, g: 128, b: 128, a: 1 };
  const worst = (color: Rgb) => Math.min(...measured.map((surface) => contrastRatio(color, surface)));
  const extreme = worst(black) >= worst(white) ? black : white;

  const candidates = [...sources, extreme, grey].flatMap((source) =>
    ACCENT_SCALES.map((scale) => {
      // The source's own alpha **multiplies**: an already-translucent foreground has to end up
      // fainter than an opaque one, not as strong.
      const alpha = Math.round(Math.min(ACCENT_ALPHA * scale, 1) * source.a * 255) / 255;
      const blends = measured.map((surface) => composite(source, alpha, surface));
      return {
        color: toHex({ ...source, a: alpha }),
        visible: blends.every((blend, index) => contrastRatio(blend, measured[index]!) >= MIN_ACCENT_CONTRAST),
        /**
         * The label **as painted**, which for a translucent `fg` is not `fg`.
         *
         * `p.fg` is emitted verbatim as `--accent-foreground`, so a half-transparent one composites
         * over the fill before anyone reads it. Measuring its opaque channels overstates the result by
         * a factor of two for `rgba(255,255,255,0.5)` (5.19 claimed, 2.56 painted) and can hand the
         * preference below to a candidate whose text is not in fact legible. Identity for the opaque
         * foreground every built-in has, so this changes no shipped palette.
         *
         * An unmeasurable foreground gets no opinion rather than a veto on every candidate.
         */
        legible:
          fg === undefined ||
          blends.every((blend) => contrastRatio(composite(fg, fg.a, blend), blend) >= MIN_ACCENT_FG_CONTRAST),
      };
    }),
  );
  const chosen =
    candidates.find((candidate) => candidate.visible && candidate.legible) ??
    candidates.find((candidate) => candidate.visible) ??
    // Nothing separates from both surfaces at any strength from any source, neutrals included. The
    // strongest mid-grey is the best available answer and is at least visible on one of them.
    candidates[candidates.length - 1]!;
  return chosen.color;
}

/**
 * The five palette fields {@link resolveRaisedSurface} reads - structurally identical to
 * {@link AccentPalette}, and identical for the same reason: two surfaces a derived token has to be
 * distinguishable on, and three palette colours it may be derived *from*, best first.
 */
export type RaisedSurfacePalette = AccentPalette;

/**
 * **The one surface a step off the card**, measured against both surfaces it can be painted on.
 * `--popover`, `--secondary` and `--muted` are all set to it.
 *
 * ## Why one value for three tokens
 *
 * They ask the same question — *"a fill that is distinguishable from the card it sits on and from the
 * window behind it"* — and the app has exactly one answer to give, because there is only one direction
 * with room in it (see "Which direction" below). Three separate derivations would produce three names
 * for the same colour, or worse, three colours a designer never chose and nobody can tell apart.
 *
 * It was called `resolvePopover` when only `--popover` used it (#462), and the rename came with
 * #513: a function named for one caller, assigned to `--muted`, is exactly the sort of thing that
 * makes the next reader think the assignment is a mistake.
 *
 * The three are still *semantically* distinct and should stay separate tokens — a panel, a chip and a
 * recessed fill are different things and may want to diverge later. What they may not be is
 * accidentally identical to the surface behind them, which is what they were.
 *
 * ## The defect this replaces
 *
 * All three were `p.surface`, the string `--card` also gets, so a dropdown opened over a `bg-card`
 * surface painted the card's own colour - 1.000 against what was behind it, in all six built-in
 * theme/mode pairs. The panel existed only as its shadow. That is the same pathology `resolveAccent`
 * was written for and the same family of tokens; the accent was fixed and this one was left, which
 * `resolve.ts`'s own comment recorded without closing.
 *
 * ## Why opaque, when `--accent` is a wash
 *
 * A hover fill *wants* to be translucent: it is painted on three different surfaces and one
 * translucent value is right on all of them. A popover wants the opposite. Its job is to **occlude**
 * - a menu you can read the transcript through is not a menu - so the token has to resolve to an
 * opaque colour rather than something that composites with whatever it was opened over. So this
 * derivation washes internally and emits the *result*: `toHex` of the composite, fully opaque.
 *
 * ## Which direction, and why the palette chooses it rather than the mode
 *
 * The wash source ladder is `fg` first, exactly as in {@link resolveAccent}, and for a popover that
 * turns out to be forced rather than preferred. Consider the built-in light palettes: `bg` is
 * `#ffffff` and `surface` is `#f7f7f8`, so the *card is already darker than the page*. A panel
 * lightened off the card lands on or past `#ffffff` and is then invisible against the window - and
 * popovers do open over the window, not only over cards. Darker is the only direction with room in
 * both. In the dark palettes `fg` is light and `surface` sits above `bg`, so a wash of `fg`
 * lightens - which is elevation in the conventional sense, and the same rule produced it.
 *
 * That is the property worth naming: nothing here branches on light versus dark. The direction falls
 * out of *the palette's own layering*, because for a **sane** palette `fg` is the colour with the
 * most room away from both surfaces - it is the one already guaranteed legible on them - so a wash
 * of it is the largest step in whichever direction the palette left. "Sane" is doing real work in
 * that sentence and is not enforced anywhere: `ThemePalette` accepts any non-empty string per field,
 * so `fg` may sit *on* `surface`, and then a wash of it moves nothing. That is not a hypothetical -
 * it is the palette `escalates when a foreground wash at the base alpha would leave the panel
 * invisible` is built from. It is what the rest of the ladder is for; `fg` is the preferred source,
 * never a relied-upon one.
 *
 * ## What this does not buy, and what still has to
 *
 * A fill that clears {@link MIN_RAISED_SURFACE_CONTRAST} makes the panel *distinguishable*; it does not make
 * it *delineated*. 1.1 is a boundary you can find when you look for it, not one that announces
 * itself, which is why VS Code pairs its 1.089 widget with a `menu.border` and why the primitives in
 * `ui/` pair this token with a `border` and a shadow. Both halves are load-bearing, so do not read a
 * green measurement here as licence to drop the border - `styles.test.ts` pins the token wiring, and
 * the border is the reason this floor can stay at what shipped software actually uses instead of
 * escalating to a colour nobody wants.
 *
 * ## The ladder
 *
 * Every (source, scale) pair is measured on the value that would actually be **emitted** - channels
 * quantized to bytes, since a pair that clears a floor by a hair before rounding can fall under it
 * after - and judged on two questions:
 *
 * - **visible**: the opaque result differs from *both* `surface` and `bg` by at least
 *   {@link MIN_RAISED_SURFACE_CONTRAST}. Both, because a dropdown may be opened over either, and a panel
 *   that is visible on a card and invisible on the window has merely moved the bug.
 * - **legible**: `p.fg`, which stays `--popover-foreground`, keeps {@link MIN_BODY_TEXT_CONTRAST}
 *   against the result. Menu labels are 10-12px body text, so this is the real floor for them.
 *
 * The first candidate that is both wins; failing that, the first that is visible; failing that, the
 * strongest neutral. Legibility is a **preference, not a veto**, for the reason it is one in
 * `resolveAccent` and one more specific to this token: the winning direction is *towards* `fg`, so
 * every step necessarily spends some of the label's contrast. Vetoing on it would reject the whole
 * ladder for a palette that was already near 4.5 and hand back the invisible panel this replaces -
 * trading a working menu for a hundredth of a contrast point. As a preference it can only help.
 *
 * ## The unreadable-palette fallback, and exactly what it promises
 *
 * With an unreadable surface there is nothing to measure, so the base wash is emitted as a
 * `color-mix()` against `var(--card)` and the engine does the mixing. Note the second operand: the
 * accent's fallback mixes with `transparent` because a wash is what it wants, and this one must not -
 * mixing into the card is what keeps the result solid.
 *
 * **It is as opaque as its operands, not unconditionally opaque, and the difference is worth
 * stating.** `color-mix()` interpolates alpha along with the channels, so the result carries
 * `0.08 * alpha(fg) + 0.92 * alpha(card)`. Both opaque - every shipped palette, held there by
 * `builtins/builtins.test.ts` - gives exactly 1. A translucent `fg` costs at most 8% of it, which is
 * imperceptible. A translucent `surface` is the case that actually bites: at `alpha(surface) = 0.2`
 * the panel lands near 0.26 and is see-through. That is not repaired here on purpose - `--card`
 * *is* that same translucent value, so the card the panel floats over is equally see-through, and a
 * popover forced opaque over a deliberately translucent surface would be the odd one out rather than
 * the fixed one. What matters is that the guarantee is written down: this path is reached only for a
 * notation {@link parseColor} cannot read, and the measured path above is unconditional.
 */
export function resolveRaisedSurface(palette: RaisedSurfacePalette): string {
  /**
   * `parseColor`, the wide parser, for `resolveAccent`'s reason: this token has no user-agent
   * fallback to defer to, so an `oklch()` palette silently losing panel fills is a wrong answer
   * rather than a degraded-but-correct one. A surface's own alpha is ignored - what a translucent
   * card composites over is not knowable here.
   */
  const surfaces = [parseColor(palette.bg), parseColor(palette.surface)].map(quantize);
  if (surfaces.some((surface) => surface === undefined)) {
    // `var(--card)` rather than the palette string, as `resolveAccent` uses `var(--foreground)`:
    // `theme/resolve.ts` writes both onto the same element, so this stays correct if the palette
    // changes, and the raw string only has to be valid CSS once.
    return `color-mix(in srgb, var(--foreground) ${ACCENT_ALPHA * 100}%, var(--card))`;
  }
  const [bg, surface] = surfaces as [Rgba, Rgba];
  const fg = quantize(parseColor(palette.fg));
  const sources = ACCENT_SOURCES.map((key) => quantize(parseColor(palette[key]))).filter(
    (color): color is Rgba => color !== undefined,
  );
  // The two neutrals, and the same argument as `resolveAccent`'s: the extreme is the source that
  // cannot itself have collapsed for surfaces that sit near each other, and mid-grey is what the
  // geometry leaves when they sit at opposite ends of the range and both extremes therefore land on
  // one of them.
  const black: Rgba = { r: 0, g: 0, b: 0, a: 1 };
  const white: Rgba = { r: 255, g: 255, b: 255, a: 1 };
  const grey: Rgba = { r: 128, g: 128, b: 128, a: 1 };
  const worst = (color: Rgb) => Math.min(contrastRatio(color, bg), contrastRatio(color, surface));
  const extreme = worst(black) >= worst(white) ? black : white;

  const candidates = [...sources, extreme, grey].flatMap((source) =>
    ACCENT_SCALES.map((scale) => {
      // The source's own alpha **multiplies**, as in `resolveAccent`: an already-translucent
      // foreground has to move the surface less than an opaque one, not the same.
      const alpha = Math.round(Math.min(ACCENT_ALPHA * scale, 1) * source.a * 255) / 255;
      // Composited over the *card* and then emitted opaque. The card is what a popover is usually
      // opened over, so deriving from it keeps the panel a recognisable relative of the surface it
      // came from rather than an unrelated colour; `bg` is a constraint below, not the base.
      const fill = quantize(composite(source, alpha, surface))!;
      return {
        color: toHex(fill),
        visible: [bg, surface].every((behind) => contrastRatio(fill, behind) >= MIN_RAISED_SURFACE_CONTRAST),
        /**
         * The label **as painted**, which for a translucent `p.fg` is not `p.fg`: it is emitted
         * verbatim as `--popover-foreground`, so a half-transparent one composites over this fill
         * before anyone reads it. Identity for the opaque foreground every built-in has. An
         * unmeasurable foreground gets no opinion rather than a veto on every candidate.
         */
        legible:
          fg === undefined || contrastRatio(composite(fg, fg.a, fill), fill) >= MIN_BODY_TEXT_CONTRAST,
      };
    }),
  );
  const chosen =
    candidates.find((candidate) => candidate.visible && candidate.legible) ??
    candidates.find((candidate) => candidate.visible) ??
    // Nothing clears the floor against both surfaces at any strength from any source, neutrals
    // included. The strongest mid-grey is the best available answer and is at least visible on one.
    candidates[candidates.length - 1]!;
  return chosen.color;
}

export function resolveFocusRing(palette: {
  accent: string;
  accentInk?: string;
  fg: string;
  bg: string;
  surface: string;
}): FocusRing {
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

  // `accentInk` between the two: a palette whose accent is a light fill names there the accent that
  // reads on the page, which is what a ring is.
  for (const candidate of [palette.accent, palette.accentInk, palette.fg]) {
    if (candidate === undefined) continue;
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

/**
 * How legible text has to be against the surface it is painted on.
 *
 * 4.5:1, WCAG 2.2 SC 1.4.3 Contrast (Minimum), for text below the large-text threshold. Every
 * palette colour that reaches the screen as *type* is held to it: status text renders at 10-12px
 * here and the 3:1 large-text allowance would be claiming a size nothing in this app uses.
 */
export const MIN_BODY_TEXT_CONTRAST = 4.5;

/** One pairing of the audit below: a colour, what it is painted on, and the floor that applies. */
export interface PalettePair {
  /** The palette field painted in front. */
  source: keyof AuditPalette;
  /** The palette field painted behind. */
  behind: keyof AuditPalette;
  floor: number;
  /** What ships this pairing, so a failure names the thing that is broken rather than two hexes. */
  why: string;
}

/** The palette fields {@link paletteContrastFailures} reads - structurally a `ThemePalette`. */
export interface AuditPalette {
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  border: string;
  accent: string;
  accentFg: string;
  ok: string;
  warn: string;
  err: string;
  /** Optional; read through {@link auditColor}, which falls back to `border`. */
  input?: string;
  /** Optional; read through {@link auditColor}, which falls back to `accent`. */
  accentInk?: string;
}

/**
 * The colour a pairing measures for `key`: the palette's own, or for an optional field the one it
 * falls back to in `theme/resolve.ts`. So a palette without `input` or `accentInk` is audited on
 * exactly the colours it was audited on before those fields existed.
 */
export function auditColor(palette: AuditPalette, key: keyof AuditPalette): string {
  if (key === "input") return palette.input ?? palette.border;
  if (key === "accentInk") return palette.accentInk ?? palette.accent;
  return palette[key];
}

/**
 * Every pairing of two palette colours that lands on the screen, with the floor that governs it.
 *
 * ## Why this list and not "all pairs"
 *
 * A palette is ten colours, so there are ninety ordered pairs and almost none of them ever touch.
 * Auditing all of them would reject `surface` on `bg` - a 1.07 layering the designers chose on
 * purpose - and say nothing about whether the app is usable. So the list is the pairings the
 * components actually paint, each one traceable to a call site, and the floor is the criterion for
 * *that* use rather than a blanket number.
 *
 * ## Which floor, and why it differs
 *
 * - **{@link MIN_BODY_TEXT_CONTRAST} (4.5, SC 1.4.3)** wherever a colour reaches the screen as
 *   type. `--muted-foreground`, `text-ok`, `text-warn` and `text-destructive` are all 10-12px, and
 *   `--primary-foreground` is the label on the primary button *and* the user's own chat bubbles.
 * - **{@link MIN_UI_COMPONENT_CONTRAST} (3, SC 1.4.11)** where the shape carries the meaning. The
 *   accent is the fill of the primary button against the page as well as the first rung of
 *   {@link resolveFocusRing}'s ladder, and `border` is now audited for what `--input` does with it:
 *   `ui/switch.tsx` paints the *unchecked track* `bg-input`, and a switch whose off state is the
 *   same value as the surface behind it has no off state.
 *
 *   **Two optional fields move these floors rather than lifting them.** A palette that names an
 *   `input` has its field edges and switch tracks measured on that, and its `border` is then a
 *   hairline with no floor (a divider, a card outline). A palette that names an `accentInk` has the
 *   focus-ring floor measured on the ink, and its `accent` is then a fill that must carry an
 *   `accentFg` label legible at 4.5 - which still is measured - rather than stand out from the page
 *   by itself. SC 1.4.11 asks that of a control's *identifying* visual, and a labelled button is
 *   identified by its label; Alaya Lab's cyan fill is 1.68 on its light page by design. Without
 *   either field, {@link auditColor} reads `border` and `accent` exactly as this list always has.
 *
 *   `border` is also the edge of a text field again, and the floor is load-bearing for two readers
 *   rather than one. `ui/input.tsx` is still filled (`bg-accent`) and separates by fill - but
 *   `composer-chrome.ts` draws the composer card's edge from this token and *fades* it, 45% towards
 *   `--card` at rest, and that faded edge is the affordance telling the reader where the field is.
 *
 *   **What this audit does and does not buy that card.** It measures the whole token against its
 *   surface; a `color-mix` of it has no floor here or anywhere else. The card learned that the hard
 *   way: its edge was briefly the *only* focus indicator, which put a mix in a position the audit
 *   had never underwritten, and on a palette whose `border` sits near `surface` the state change
 *   fell to 1.47:1. The composer now indicates focus with `--ring` for that reason. So: keep this
 *   floor for the resting edge and the switch track, and do not read it as cover for a mix.
 *
 * ## What this list assumes, and where it stops
 *
 * It reads the palette, not the DOM, so it is only as true as the mapping in `theme/resolve.ts` -
 * `--primary` is `accent`, `--input` is `input` falling back to `border`, and so on. That mapping is
 * pinned by `resolve.test.ts`, which is what keeps these pairings pointed at the tokens they claim
 * to be about. What it cannot see is a *component* that paints something else behind the text, and
 * the next section is the case where that happens.
 *
 * ## Four pairings that look like they belong here and do not
 *
 * - **`accent` as text, unless the palette names an ink.** This used to say the accent was never
 *   body text; it is now `--primary-ink` on links and highlighted labels, which falls back to
 *   `accent`. The three other built-ins sit at 3.8-4.3 there, a calibration this list did not make
 *   and does not reopen, so the 4.5 floor is {@link ACCENT_INK_PAIRS}, applied only to a palette
 *   that states an `accentInk` - the one case where the colour exists *in order* to be read.
 * - **The derived tokens.** The `--accent` wash and `--ring` are measured at runtime by
 *   {@link resolveAccent} and {@link resolveFocusRing}; a fixed audit of them would restate those
 *   ladders rather than check them.
 * - **The primary button *on hover*, which does fail and is not the palette's to fix.** The default
 *   variant is `bg-primary ... hover:bg-primary/90`, and 90% of the fill over a *light* page
 *   composites **towards the page** - the wrong direction for a filled button - so the white label
 *   drops to 3.85 / 4.43 / 3.81 in the three light palettes (measured in the browser; dark mode
 *   moves the other way and improves to ~5.2). It is not new, and this calibration improved it from
 *   3.66 / 4.43 / 3.38, but it does not clear 4.5. Closing it from here would mean darkening the
 *   accents by a further 0.044 in Oklab lightness - Technical Precision to `#4158ec` and Warm
 *   Refined to `#a85127`, both then sitting at 5.4-5.5 at rest - which is a visibly deeper brand
 *   colour in every state, bought to compensate for one hover that moves the wrong way. The
 *   proportionate fix is a hover that darkens rather than lightens on a light page, in
 *   `ui/button.tsx`.
 * - **`accentFg` on `err`**, which is the omission worth arguing. `theme/resolve.ts` does pair them
 *   (`--destructive-foreground` on `--destructive`) and in dark mode they measure **3.05** - so this
 *   list could name it and all three built-ins would fail. It does not, because the palette cannot
 *   fix it: the same dark `err` is `text-destructive` on the window at 6.42, and darkening it far
 *   enough for a white label to clear 4.5 (`#cc4b41`) drops that shipped text to 4.33. The two
 *   floors pull in opposite directions, so a dark destructive button needs a *dark* label - a
 *   derivation `theme/resolve.ts` would have to make and does not. Nothing paints the pair today
 *   (the `destructive` variant in `ui/button.tsx` has no call site, and `bg-destructive` reaches the
 *   screen only as a status dot with no text on it), but note what that means for this guard: the
 *   day someone writes `<Button variant="destructive">` the label will be at 3.05 and these tests
 *   will still be green. The derivation is the fix, not a floor here.
 */
/**
 * How much of the brand colour survives on a hovered primary button — the `88%` in
 * `ui/button.tsx`'s `hover:bg-[color-mix(in_srgb,var(--primary)_88%,#000)]`.
 *
 * **Duplicated here on purpose, and it must be kept in step.** Tailwind needs a static class string,
 * so the number cannot be interpolated from this constant; what this buys instead is a test that
 * fails if a palette stops clearing the floor *at that mix*, which is the failure that actually
 * matters. If you change the class, change this, and the test will tell you whether the palettes
 * still hold.
 *
 * Why a mix towards black rather than the `hover:bg-primary/90` it replaced: an alpha fade
 * composites the fill towards whatever is *behind* it, so on a light page hovering **lightens** the
 * button and the white label fell to 3.84 — measured, below the 4.5 body-text floor, in the one
 * state where the user is certainly looking at it. Darkening moves it the other way in both themes,
 * so the label's contrast only ever rises on hover (measured 4.53 at rest, 5.58 hovered).
 */
export const BUTTON_HOVER_DARKEN = 0.88;

export const PALETTE_PAIRS: readonly PalettePair[] = [
  { source: "fg", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "--foreground on the window" },
  { source: "fg", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "--card-foreground on a card" },
  { source: "muted", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "--muted-foreground on the window" },
  { source: "muted", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "--muted-foreground on a card" },
  { source: "ok", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "text-ok on the window" },
  { source: "ok", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "text-ok on a card" },
  { source: "warn", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "text-warn on the window" },
  { source: "warn", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "text-warn on a card" },
  { source: "err", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "text-destructive on the window" },
  { source: "err", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "text-destructive on a card" },
  { source: "accentFg", behind: "accent", floor: MIN_BODY_TEXT_CONTRAST, why: "the primary button label, and the user's own chat bubbles" },
  { source: "input", behind: "bg", floor: MIN_UI_COMPONENT_CONTRAST, why: "--input, the unchecked switch track on the window" },
  { source: "input", behind: "surface", floor: MIN_UI_COMPONENT_CONTRAST, why: "--input, the unchecked switch track on a card" },
  { source: "accentInk", behind: "bg", floor: MIN_UI_COMPONENT_CONTRAST, why: "the primary button against the window, and the focus ring" },
  { source: "accentInk", behind: "surface", floor: MIN_UI_COMPONENT_CONTRAST, why: "the primary button on a card, and the focus ring" },
] as const;

/**
 * The floor a palette takes on only by naming an `accentInk`: that field *is* the accent as text
 * (`--primary-ink` paints links, a speaker's name, a highlighted label), so it is body text.
 *
 * Not in {@link PALETTE_PAIRS}, because there it would read through to `accent` for every palette
 * without one, and the three other built-ins put their accent at 3.8-4.3 on their surfaces - a
 * calibration made when the accent was never text, which this does not reopen.
 */
export const ACCENT_INK_PAIRS: readonly PalettePair[] = [
  { source: "accentInk", behind: "bg", floor: MIN_BODY_TEXT_CONTRAST, why: "--primary-ink, link text on the window" },
  { source: "accentInk", behind: "surface", floor: MIN_BODY_TEXT_CONTRAST, why: "--primary-ink, link text on a card" },
] as const;

/** A pairing that misses its floor, or one this cannot read. `ratio` is absent when unmeasurable. */
export interface ContrastFailure extends PalettePair {
  ratio?: number;
}

/**
 * The pairings of {@link PALETTE_PAIRS} this palette fails, empty for one that passes.
 *
 * A **report**, not a repair: unlike `resolveAccent` and `resolveFocusRing`, which derive a token a
 * user cannot express or cannot be allowed to break, this touches nothing. `border`, `ok` and
 * `accent` are colours a theme author chose and named, and silently repainting them would mean no
 * palette in the app looked like the file that defined it. So the built-ins are held to the floors
 * by a test (`builtins.test.ts`) and a third-party theme is measured only if someone asks.
 *
 * A colour is composited over what is behind it at its own alpha, because that is what a
 * half-transparent foreground does on screen; the *surface's* alpha is ignored, since what sits
 * under a card is not knowable here - so a palette whose `bg` or `surface` is translucent is not
 * fully measurable by this, and `builtins.test.ts` holds the built-ins to opaque backgrounds rather
 * than letting the gap pass unnoticed. A pairing where either colour is in a notation
 * {@link parseColor} does not read comes back with no `ratio` - unmeasurable is reported, never
 * assumed to pass.
 *
 * Unlike {@link resolveAccent}, this does **not** {@link quantize} first. That step exists there
 * because the value it returns is emitted through {@link toHex}, so the byte rounding is real and a
 * pair that clears a floor before it can fall under it after. A palette colour is emitted *verbatim*
 * by `theme/resolve.ts` - `--primary: #4c67fb`, the author's own string - and the browser composites
 * it at full precision, so rounding here would measure a colour the screen never shows. Identical
 * for six-digit hex, which is every built-in; the difference is in a decimal `rgb()` or an `oklch()`.
 */
export function paletteContrastFailures(palette: AuditPalette): ContrastFailure[] {
  const failures: ContrastFailure[] = [];
  const pairs = palette.accentInk === undefined ? PALETTE_PAIRS : [...PALETTE_PAIRS, ...ACCENT_INK_PAIRS];
  for (const pair of pairs) {
    const source = parseColor(auditColor(palette, pair.source));
    const behind = parseColor(auditColor(palette, pair.behind));
    if (source === undefined || behind === undefined) {
      failures.push({ ...pair });
      continue;
    }
    const ratio = contrastRatio(composite(source, source.a, behind), behind);
    if (ratio < pair.floor) failures.push({ ...pair, ratio });
  }
  return failures;
}
