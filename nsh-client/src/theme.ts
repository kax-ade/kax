import { setTheme, type Theme } from "nsh";

export type KaxThemeId =
  | "alaya-lab"
  | "quiet-editorial"
  | "technical-precision"
  | "warm-refined";

export interface KaxThemePreset {
  id: KaxThemeId;
  name: string;
  description: string;
  theme: Theme;
}

/**
 * Exact 1:1 color and radius tokens mirrored from `packages/client/src/theme/builtins/*.json`
 * and `packages/client/src/styles.css` in the Tauri client.
 */
export const KAX_THEMES: Record<KaxThemeId, KaxThemePreset> = {
  "alaya-lab": {
    id: "alaya-lab",
    name: "Alaya Lab",
    description: "Default Kax palette — deep teal-charcoal & Alaya cyan",
    theme: {
      cssVars: {
        theme: {
          radius: "0.5rem",
        },
        light: {
          background: "#f3f7f7",
          foreground: "#131d20",
          card: "#ffffff",
          "card-foreground": "#131d20",
          popover: "#e2e4e4",
          "popover-foreground": "#131d20",
          primary: "#80eaff",
          "primary-foreground": "#131d20",
          secondary: "#e2e4e4",
          "secondary-foreground": "#131d20",
          muted: "#e2e4e4",
          "muted-foreground": "#4b6064",
          accent: "#e2e8e9",
          "accent-foreground": "#131d20",
          destructive: "#bd3428",
          "destructive-foreground": "#ffffff",
          border: "#d3d9dc",
          input: "#7f8b8f",
          ring: "#066b80",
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
          secondary: "#2e3c3f",
          "secondary-foreground": "#d4e2e5",
          muted: "#2e3c3f",
          "muted-foreground": "#a5babe",
          accent: "#283639",
          "accent-foreground": "#d4e2e5",
          destructive: "#f28276",
          "destructive-foreground": "#131d20",
          border: "#364447",
          input: "#667f85",
          ring: "#80eaff",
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
        theme: {
          radius: "0.7rem",
        },
        light: {
          background: "#ffffff",
          foreground: "#17171c",
          card: "#f7f7f8",
          "card-foreground": "#17171c",
          popover: "#f0f0f2",
          "popover-foreground": "#17171c",
          primary: "#5b5bd6",
          "primary-foreground": "#ffffff",
          secondary: "#f0f0f2",
          "secondary-foreground": "#17171c",
          muted: "#f0f0f2",
          "muted-foreground": "#70707c",
          accent: "#ececef",
          "accent-foreground": "#17171c",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          border: "#d8d8de",
          input: "#8f8f94",
          ring: "#5b5bd6",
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
          secondary: "#202029",
          "secondary-foreground": "#ededf3",
          muted: "#202029",
          "muted-foreground": "#8a8a97",
          accent: "#23232d",
          "accent-foreground": "#ededf3",
          destructive: "#ef6a5e",
          "destructive-foreground": "#0e0e12",
          border: "#2e2e38",
          input: "#63636d",
          ring: "#5c68e9",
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
        theme: {
          radius: "0.375rem",
        },
        light: {
          background: "#ffffff",
          foreground: "#17171c",
          card: "#f7f7f8",
          "card-foreground": "#17171c",
          popover: "#eeeef0",
          "popover-foreground": "#17171c",
          primary: "#4c67fb",
          "primary-foreground": "#ffffff",
          secondary: "#eeeef0",
          "secondary-foreground": "#17171c",
          muted: "#eeeef0",
          "muted-foreground": "#70707c",
          accent: "#e8eaf2",
          "accent-foreground": "#17171c",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          border: "#d4d6dc",
          input: "#8f8f94",
          ring: "#4c67fb",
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
          secondary: "#1b1e28",
          "secondary-foreground": "#ededf3",
          muted: "#1b1e28",
          "muted-foreground": "#8a8a97",
          accent: "#202431",
          "accent-foreground": "#ededf3",
          destructive: "#ef6a5e",
          "destructive-foreground": "#0a0c11",
          border: "#2b2f3d",
          input: "#5d6270",
          ring: "#4c67fb",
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
        theme: {
          radius: "0.8rem",
        },
        light: {
          background: "#fbf9f6",
          foreground: "#241f1a",
          card: "#f3efe8",
          "card-foreground": "#241f1a",
          popover: "#ebe5dc",
          "popover-foreground": "#241f1a",
          primary: "#b75e35",
          "primary-foreground": "#ffffff",
          secondary: "#ebe5dc",
          "secondary-foreground": "#241f1a",
          muted: "#ebe5dc",
          "muted-foreground": "#776b5f",
          accent: "#e8e1d7",
          "accent-foreground": "#241f1a",
          destructive: "#c0362c",
          "destructive-foreground": "#ffffff",
          border: "#d5cec3",
          input: "#90897f",
          ring: "#b75e35",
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
          secondary: "#2a231c",
          "secondary-foreground": "#f1ece4",
          muted: "#2a231c",
          "muted-foreground": "#9b9081",
          accent: "#2e261f",
          "accent-foreground": "#f1ece4",
          destructive: "#ef6a5e",
          "destructive-foreground": "#15120f",
          border: "#3b342c",
          input: "#6b665f",
          ring: "#b75e35",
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

export function applyKaxTheme(themeId: KaxThemeId) {
  const preset = KAX_THEMES[themeId] ?? KAX_THEMES["alaya-lab"];
  try {
    setTheme(preset.theme);
  } catch {
    // Headless or non-themed host
  }
}
