import { setTheme, type Theme } from "nsh";
import { displayFamily, family, monoFamily } from "./fonts";
import type { FontSelection } from "../../packages/client/src/theme/fonts";

export type KaxThemeId =
  | "alaya-lab"
  | "quiet-editorial"
  | "technical-precision"
  | "warm-refined";

export interface KaxThemePreset {
  id: KaxThemeId;
  name: string;
  description: string;
  fonts?:Partial<FontSelection>;
  theme: Theme;
}

/**
 * Exact 1:1 semantic color and radius tokens mirrored from
 * `packages/client/src/theme/builtins/*.json`, `styles.css`, and `docs/design-system.md`.
 */
export const KAX_THEMES: Record<KaxThemeId, KaxThemePreset> = {
  "alaya-lab": {
    id: "alaya-lab",
    fonts:{display:"Geologica",body:"Geologica"},
    name: "Alaya Lab",
    description: "Default Kax palette — deep teal-charcoal & Alaya cyan",
    theme: {
      cssVars: {
        theme: { radius: "0.5rem" },
        light: {
          background: "#f3f7f7",
          foreground: "#131d20",
          card: "#ffffff",
          "card-foreground": "#131d20",
          popover: "#e2e4e4",
          "popover-foreground": "#131d20",
          primary: "#80eaff",
          "primary-foreground": "#131d20",
          "primary-ink": "#066b80",
          secondary: "#e2e4e4",
          "secondary-foreground": "#131d20",
          muted: "#e2e4e4",
          "muted-foreground": "#4b6064",
          accent: "#131d2014",
          "accent-foreground": "#131d20",
          destructive: "#bd3428",
          "destructive-foreground": "#ffffff",
          ok: "#186f45",
          warn: "#855700",
          border: "#d3d9dc",
          divider: "#131d200f",
          input: "#7f8b8f",
          ring: "#066b80",
          "row-hover": "#131d2014",
          "row-selected": "#131d2026",
          sidebar: "#ffffff",
          "sidebar-foreground": "#131d20",
          "sidebar-accent": "#131d2014",
          "sidebar-accent-foreground": "#131d20",
          "sidebar-border": "#d3d9dc",
        },
        dark: {
          background: "#131d20",
          foreground: "#d4e2e5",
          card: "#202e31",
          "card-foreground": "#d4e2e5",
          popover: "#2e3c3f",
          "popover-foreground": "#d4e2e5",
          primary: "#80eaff",
          "primary-foreground": "#131d20",
          "primary-ink": "#80eaff",
          secondary: "#2e3c3f",
          "secondary-foreground": "#d4e2e5",
          muted: "#2e3c3f",
          "muted-foreground": "#a5babe",
          accent: "#d4e2e514",
          "accent-foreground": "#d4e2e5",
          destructive: "#f28276",
          "destructive-foreground": "#131d20",
          ok: "#3ecb8a",
          warn: "#e0a84a",
          border: "#364447",
          divider: "#d4e2e50d",
          input: "#667f85",
          ring: "#80eaff",
          "row-hover": "#d4e2e514",
          "row-selected": "#d4e2e529",
          sidebar: "#202e31",
          "sidebar-foreground": "#d4e2e5",
          "sidebar-accent": "#d4e2e514",
          "sidebar-accent-foreground": "#d4e2e5",
          "sidebar-border": "#364447",
        },
      },
    },
  },
  "quiet-editorial": {
    id: "quiet-editorial",
    name: "Quiet Editorial",
    description: "Clean neutral surfaces with indigo accent",
    theme: {
      cssVars: {
        theme: { radius: "0.7rem" },
        light: {
          background: "#ffffff",
          foreground: "#17171c",
          card: "#f7f7f8",
          "card-foreground": "#17171c",
          popover: "#f0f0f2",
          "popover-foreground": "#17171c",
          primary: "#5b5bd6",
          "primary-foreground": "#ffffff",
          "primary-ink": "#5b5bd6",
          secondary: "#f0f0f2",
          "secondary-foreground": "#17171c",
          muted: "#f0f0f2",
          "muted-foreground": "#70707c",
          accent: "#17171c12",
          "accent-foreground": "#17171c",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          ok: "#007d4a",
          warn: "#936303",
          border: "#d8d8de",
          divider: "#17171c0f",
          input: "#8f8f94",
          ring: "#5b5bd6",
          "row-hover": "#17171c12",
          "row-selected": "#17171c22",
          sidebar: "#f7f7f8",
          "sidebar-foreground": "#17171c",
          "sidebar-accent": "#17171c12",
          "sidebar-accent-foreground": "#17171c",
          "sidebar-border": "#d8d8de",
        },
        dark: {
          background: "#0e0e12",
          foreground: "#ededf3",
          card: "#16161c",
          "card-foreground": "#ededf3",
          popover: "#202029",
          "popover-foreground": "#ededf3",
          primary: "#5c68e9",
          "primary-foreground": "#ffffff",
          "primary-ink": "#7c87ff",
          secondary: "#202029",
          "secondary-foreground": "#ededf3",
          muted: "#202029",
          "muted-foreground": "#8a8a97",
          accent: "#ededf314",
          "accent-foreground": "#ededf3",
          destructive: "#ef6a5e",
          "destructive-foreground": "#0e0e12",
          ok: "#3ecb8a",
          warn: "#e0a84a",
          border: "#2e2e38",
          divider: "#ededf30d",
          input: "#63636d",
          ring: "#5c68e9",
          "row-hover": "#ededf314",
          "row-selected": "#ededf326",
          sidebar: "#16161c",
          "sidebar-foreground": "#ededf3",
          "sidebar-accent": "#ededf314",
          "sidebar-accent-foreground": "#ededf3",
          "sidebar-border": "#2e2e38",
        },
      },
    },
  },
  "technical-precision": {
    id: "technical-precision",
    name: "Technical Precision",
    description: "Crisp compact radii with cobalt accent",
    theme: {
      cssVars: {
        theme: { radius: "0.375rem" },
        light: {
          background: "#ffffff",
          foreground: "#17171c",
          card: "#f7f7f8",
          "card-foreground": "#17171c",
          popover: "#eeeef0",
          "popover-foreground": "#17171c",
          primary: "#4c67fb",
          "primary-foreground": "#ffffff",
          "primary-ink": "#4c67fb",
          secondary: "#eeeef0",
          "secondary-foreground": "#17171c",
          muted: "#eeeef0",
          "muted-foreground": "#70707c",
          accent: "#17171c12",
          "accent-foreground": "#17171c",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          ok: "#007d4a",
          warn: "#936303",
          border: "#d4d6dc",
          divider: "#17171c0f",
          input: "#8f8f94",
          ring: "#4c67fb",
          "row-hover": "#17171c12",
          "row-selected": "#17171c22",
          sidebar: "#f7f7f8",
          "sidebar-foreground": "#17171c",
          "sidebar-accent": "#17171c12",
          "sidebar-accent-foreground": "#17171c",
          "sidebar-border": "#d4d6dc",
        },
        dark: {
          background: "#0a0c11",
          foreground: "#ededf3",
          card: "#12141b",
          "card-foreground": "#ededf3",
          popover: "#1b1e28",
          "popover-foreground": "#ededf3",
          primary: "#4c67fb",
          "primary-foreground": "#ffffff",
          "primary-ink": "#738aff",
          secondary: "#1b1e28",
          "secondary-foreground": "#ededf3",
          muted: "#1b1e28",
          "muted-foreground": "#8a8a97",
          accent: "#ededf314",
          "accent-foreground": "#ededf3",
          destructive: "#ef6a5e",
          "destructive-foreground": "#0a0c11",
          ok: "#3ecb8a",
          warn: "#e0a84a",
          border: "#2b2f3d",
          divider: "#ededf30d",
          input: "#5d6270",
          ring: "#4c67fb",
          "row-hover": "#ededf314",
          "row-selected": "#ededf326",
          sidebar: "#12141b",
          "sidebar-foreground": "#ededf3",
          "sidebar-accent": "#ededf314",
          "sidebar-accent-foreground": "#ededf3",
          "sidebar-border": "#2b2f3d",
        },
      },
    },
  },
  "warm-refined": {
    id: "warm-refined",
    name: "Warm Refined",
    description: "Warm stone paper & terracotta accent",
    theme: {
      cssVars: {
        theme: { radius: "0.8rem" },
        light: {
          background: "#fbf9f6",
          foreground: "#241f1a",
          card: "#f3efe8",
          "card-foreground": "#241f1a",
          popover: "#ebe5dc",
          "popover-foreground": "#241f1a",
          primary: "#b75e35",
          "primary-foreground": "#ffffff",
          "primary-ink": "#b75e35",
          secondary: "#ebe5dc",
          "secondary-foreground": "#241f1a",
          muted: "#ebe5dc",
          "muted-foreground": "#776b5f",
          accent: "#241f1a12",
          "accent-foreground": "#241f1a",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          ok: "#007d4a",
          warn: "#936303",
          border: "#d5cec3",
          divider: "#241f1a0f",
          input: "#90897f",
          ring: "#b75e35",
          "row-hover": "#241f1a12",
          "row-selected": "#241f1a22",
          sidebar: "#f3efe8",
          "sidebar-foreground": "#241f1a",
          "sidebar-accent": "#241f1a12",
          "sidebar-accent-foreground": "#241f1a",
          "sidebar-border": "#d5cec3",
        },
        dark: {
          background: "#15120f",
          foreground: "#f1ece4",
          card: "#1f1a15",
          "card-foreground": "#f1ece4",
          popover: "#2a231c",
          "popover-foreground": "#f1ece4",
          primary: "#b75e35",
          "primary-foreground": "#ffffff",
          "primary-ink": "#e0875c",
          secondary: "#2a231c",
          "secondary-foreground": "#f1ece4",
          muted: "#2a231c",
          "muted-foreground": "#9b9081",
          accent: "#f1ece414",
          "accent-foreground": "#f1ece4",
          destructive: "#ef6a5e",
          "destructive-foreground": "#15120f",
          ok: "#3ecb8a",
          warn: "#e0a84a",
          border: "#3b342c",
          divider: "#f1ece40d",
          input: "#6b665f",
          ring: "#b75e35",
          "row-hover": "#f1ece414",
          "row-selected": "#f1ece426",
          sidebar: "#1f1a15",
          "sidebar-foreground": "#f1ece4",
          "sidebar-accent": "#f1ece414",
          "sidebar-accent-foreground": "#f1ece4",
          "sidebar-border": "#3b342c",
        },
      },
    },
  },
};

export const KAX_THEME_LIST: KaxThemePreset[] = [
  KAX_THEMES["alaya-lab"],
  KAX_THEMES["quiet-editorial"],
  KAX_THEMES["technical-precision"],
  KAX_THEMES["warm-refined"],
];

export function isKaxThemeId(value: unknown): value is KaxThemeId {
  return (
    value === "alaya-lab" ||
    value === "quiet-editorial" ||
    value === "technical-precision" ||
    value === "warm-refined"
  );
}

export function applyKaxTheme(themeId: KaxThemeId,fonts:FontSelection) {
  const preset = KAX_THEMES[themeId] ?? KAX_THEMES["alaya-lab"];
  const mono=family(fonts,"mono");
  const display=family(fonts,"display");
  monoFamily.set(mono);
  displayFamily.set(display);
  const withFonts: Theme = {
    cssVars: {
      ...preset.theme.cssVars,
      theme: {
        ...(preset.theme.cssVars.theme ?? {}),
        "font-sans": family(fonts,"body"),
        "font-mono": mono,
        "font-display": display,
      },
    },
  };
  try {
    setTheme(withFonts);
  } catch {
    // Headless or non-themed host
  }
}
