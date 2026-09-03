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
});

/**
 * The fonts a theme was designed around. Optional, and a *recommendation*: `store.fonts` is its own
 * persisted preference with its own three controls, so choosing a theme never rewrites it. The one
 * place that applies these is the Plugin Store's explicit "Apply" action (`PluginStorePage.tsx`).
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
 * Absent means flat -- `resolve.ts` emits a 0px border and a transparent shadow, which is what every
 * built-in theme draws today.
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
});

export type Theme = z.infer<typeof ThemeSchema>;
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
