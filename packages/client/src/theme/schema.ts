import { z } from "zod";

const Color = z.string().min(1); // hex or oklch(...); kept permissive on purpose

const Palette = z.object({
  bg: Color,
  surface: Color,
  fg: Color,
  muted: Color,
  border: Color,
  accent: Color,
  accentFg: Color,
  ok: Color,
  warn: Color,
  err: Color,
  /**
   * The three optional fields below let a palette split a role the ten above give to one colour.
   * Each defaults to the field it splits from, so a palette without them resolves exactly as before.
   *
   * `input`: the edge of a text field and the off track of a switch (`--input`). Without it that is
   * `border`, and `border` then has to clear the 3:1 component floor; with it, `border` is free to
   * be a hairline and this carries the floor instead (`contrast.ts`, `PALETTE_PAIRS`).
   */
  input: Color.optional(),
  /**
   * The accent where it is *read* rather than filled: link text, a highlighted label, a thin
   * indicator line (`--primary-ink`). Without it that is `accent`. A palette whose accent is a light
   * fill carrying a dark `accentFg` label - which cannot also be legible as text on a light page -
   * names a deeper ink here, and the focus ring and the accent floors are measured on it.
   */
  accentInk: Color.optional(),
  /**
   * The hue a navigation list's hovered and current rows are tinted with (`--row-hover`,
   * `--row-selected`). Without it they are a wash of `fg`. Still measured: `resolveAccent`'s ladder
   * escalates its strength until the fill is visible. `--accent` itself stays a wash of `fg`.
   */
  wash: Color.optional(),
});

/**
 * The fonts a theme was designed around. Optional, and a *recommendation*: `store.fonts` is its own
 * persisted preference with its own three controls, so choosing a theme never rewrites it. The one
 * actions that apply these are the Plugin Store's "Apply" and Appearance's "Use theme fonts".
 */
const FontFamily = z.string().min(1);
export const ThemeFonts = z.object({
  display: FontFamily.optional(),
  body: FontFamily.optional(),
  mono: FontFamily.optional(),
});

/**
 * The "pop" surface style: a solid border and a hard offset shadow on every raised surface (the
 * Zero theme's sticker look). Both are CSS lengths; the colour is always the palette's `border`.
 * Absent means flat -- `resolve.ts` emits a 0px border and a transparent shadow.
 *
 * Either half opts the theme into the pop style, which replaces the soft shadows. `keepShadows`
 * opts a `borderWidth` back out of that: the raised surfaces (panels, menus, dialogs, filled
 * buttons) are outlined and keep their own shadows, which is how Alaya Lab draws its cards as
 * hairlines. It has no effect beside a `popShadow`, which always pops.
 */
/**
 * A CSS length in `px` or `rem` only, matching `PluginThemeLength` on the wire.
 *
 * `radius` above stays permissive because user theme files have always been allowed any CSS length
 * there and tightening it would reject themes people already have. These two are new, and they are
 * interpolated into a `box-shadow` value, so they are held to the protocol's own rule here as well:
 * `pluginThemeOf` calls this schema its safety boundary, and a boundary that accepts `calc(...)`
 * would not be one.
 */
const SurfaceLength = z.string().regex(/^\d+(?:\.\d+)?(?:px|rem)$/, "must be a px or rem length");
export const ThemeSurface = z.object({
  borderWidth: SurfaceLength.optional(),
  /** The shadow's offset: `4px` paints `4px 4px 0 0 var(--border)`. */
  popShadow: SurfaceLength.optional(),
  /** With a `borderWidth` and no `popShadow`: outline the surfaces, keep their soft shadows. */
  keepShadows: z.boolean().optional(),
});

/**
 * The font weights a theme sets in place of Tailwind's `font-normal` / `font-medium` /
 * `font-semibold` / `font-bold` (400 / 500 / 600 / 700). `normal` is also the body text weight.
 *
 * A weight the user's chosen family does not carry falls back to the nearest one it does, so a light
 * `normal` reads as intended only in a variable family; Geologica is bundled as one (`src/fonts/`).
 */
const FontWeight = z.number().int().min(100).max(900);
export const ThemeWeights = z.object({
  normal: FontWeight.optional(),
  medium: FontWeight.optional(),
  semibold: FontWeight.optional(),
  bold: FontWeight.optional(),
});

export const ThemeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "id must be kebab-case ([a-z0-9-])"),
  name: z.string().min(1),
  author: z.string().optional(),
  radius: z.string().min(1),
  density: z.enum(["compact", "comfortable", "spacious"]),
  light: Palette,
  dark: Palette,
  fonts: ThemeFonts.optional(),
  surface: ThemeSurface.optional(),
  weights: ThemeWeights.optional(),
});

export type Theme = z.infer<typeof ThemeSchema>;
export type ThemeWeightsSpec = z.infer<typeof ThemeWeights>;
export type ThemePalette = z.infer<typeof Palette>;
export type ThemeFontsSpec = z.infer<typeof ThemeFonts>;
export type ThemeSurfaceSpec = z.infer<typeof ThemeSurface>;
export type ThemeMode = "light" | "dark" | "system";

export function decodeTheme(input: unknown): Theme {
  return ThemeSchema.parse(input);
}

export function safeDecodeTheme(input: unknown): z.SafeParseReturnType<unknown, Theme> {
  return ThemeSchema.safeParse(input);
}
