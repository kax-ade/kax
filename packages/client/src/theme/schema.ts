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

export const ThemeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "id must be kebab-case ([a-z0-9-])"),
  name: z.string().min(1),
  author: z.string().optional(),
  fonts: z.object({
    display: z.string().min(1),
    body: z.string().min(1),
    mono: z.string().min(1),
  }),
  radius: z.string().min(1),
  density: z.enum(["compact", "comfortable", "spacious"]),
  light: Palette,
  dark: Palette,
});

export type Theme = z.infer<typeof ThemeSchema>;
export type ThemePalette = z.infer<typeof Palette>;
export type ThemeMode = "light" | "dark" | "system";

export function decodeTheme(input: unknown): Theme {
  return ThemeSchema.parse(input);
}

export function safeDecodeTheme(input: unknown): z.SafeParseReturnType<unknown, Theme> {
  return ThemeSchema.safeParse(input);
}
