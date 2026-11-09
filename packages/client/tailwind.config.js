import typography from "@tailwindcss/typography";
import animate from "tailwindcss-animate";

// Runtime themes supply complete CSS colors. Tailwind 4 handles alpha with color-mix().
const paletteToken = (name) => `var(${name})`;

export default {
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        background: paletteToken("--background"), foreground: paletteToken("--foreground"),
        card: { DEFAULT: paletteToken("--card"), foreground: paletteToken("--card-foreground") },
        popover: { DEFAULT: paletteToken("--popover"), foreground: paletteToken("--popover-foreground") },
        primary: { DEFAULT: paletteToken("--primary"), foreground: paletteToken("--primary-foreground"), ink: paletteToken("--primary-ink") },
        secondary: { DEFAULT: paletteToken("--secondary"), foreground: paletteToken("--secondary-foreground") },
        muted: { DEFAULT: paletteToken("--muted"), foreground: paletteToken("--muted-foreground") },
        accent: { DEFAULT: paletteToken("--accent"), foreground: paletteToken("--accent-foreground") },
        destructive: { DEFAULT: paletteToken("--destructive"), foreground: paletteToken("--destructive-foreground") },
        row: { hover: paletteToken("--row-hover"), selected: paletteToken("--row-selected") },
        border: paletteToken("--border"), divider: paletteToken("--divider"), input: paletteToken("--input"), ring: paletteToken("--ring"),
        ok: paletteToken("--color-ok"), warn: paletteToken("--color-warn"),
      },
      borderRadius: { lg: "var(--radius-lg)", md: "var(--radius)", sm: "var(--radius-sm)" },
      fontFamily: { display: "var(--font-display)", sans: "var(--font-body)", mono: "var(--font-mono)" },
      height: { control: "var(--control-h)" },
      maxWidth: { tab: "var(--tab-max-width)", chat: "var(--chat-measure)" },
      fontSize: { "2xs": ["0.6875rem", { lineHeight: "1rem" }] },
      typography: {
        DEFAULT: {
          css: {
            "--tw-prose-body": "var(--foreground)", "--tw-prose-headings": "var(--foreground)",
            "--tw-prose-lead": "var(--muted-foreground)", "--tw-prose-links": "var(--primary-ink)",
            "--tw-prose-bold": "var(--foreground)", "--tw-prose-counters": "var(--muted-foreground)",
            "--tw-prose-bullets": "var(--input)", "--tw-prose-hr": "var(--border)",
            "--tw-prose-quotes": "var(--muted-foreground)", "--tw-prose-quote-borders": "var(--border)",
            "--tw-prose-captions": "var(--muted-foreground)", "--tw-prose-code": "var(--foreground)",
            "--tw-prose-pre-code": "var(--foreground)", "--tw-prose-pre-bg": "transparent",
            "--tw-prose-th-borders": "var(--border)", "--tw-prose-td-borders": "var(--border)",
          },
        },
      },
    },
  },
  plugins: [typography, animate],
};
