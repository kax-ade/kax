# Desktop Theme System — Design

> Status: Approved · Date: 2026-06-08 · Component: `desktop` / `client` (DESIGN.md §4.4, §11) · Phase 1b follow-up

## Purpose

Give the `@cadre/client` desktop GUI a **serializable, fully configurable theme
system**: aesthetic directions expressed as plain JSON token files, switchable at
runtime, with no rebuild. The three aesthetic directions explored during
brainstorming — *Quiet Editorial*, *Technical Precision*, *Warm Refined* — ship
as the first built-in themes; users can drop their own theme JSON into a folder
and pick it from settings.

This is the presentation layer only. It introduces **zero business logic** into
the client and does not touch the engine/store/transport seams — it changes only
how the same events are rendered, consistent with the thin-client thesis
(DESIGN.md §4).

## Foundation (prerequisite, separate work)

The theme system sits on top of a **shadcn/ui (Radix + Tailwind)** component
foundation in `packages/client`. That migration — adding Tailwind + the shadcn
toolchain and porting the existing five components (`ConnectionBar`,
`SessionSidebar`, `TranscriptView`, `PermissionPrompt`, `MessageInput`) — is its
own increment. This spec assumes Tailwind is present and components consume CSS
custom properties for color, font, radius, and spacing. The theme system
**replaces shadcn's static `:root` theme block** with the dynamic, data-driven
one described here.

## Constraints & decisions

- **Themes are data, not code** — a theme is a JSON document validated by a Zod
  schema, mirroring the project's Zod-everywhere + `decode*` pattern from
  `@cadre/protocol`. Built-in themes are bundled JSON; user themes are loaded
  from disk at startup.
- **Curated token surface** — a theme controls exactly the tokens that differ
  between good directions: a complete light **and** dark color palette, a base
  border-radius, and a density setting. No spacing/size ramps, shadow scales,
  motion tokens, or per-component overrides in v1 (YAGNI — they rarely differ
  between good themes and multiply the ways a hand-written theme can look
  broken).
- **Fonts are a separate axis, NOT part of a theme** — font selection
  (`display` / `body` / `mono`) is chosen independently of the color theme and
  of light/dark mode, each role picked from the bundled font registry, and
  persisted on its own. Any font pairing composes with any theme + mode. See
  "Font selection" below. (This decoupling supersedes the earlier draft where a
  theme bundled a font triplet.)
- **Both themes complete light + dark** — every theme defines both palettes;
  light and dark have equal priority. Theme choice, font selection, and
  light/dark **mode** are three independent axes.
- **CSS custom properties as the application mechanism** — a theme resolves to a
  flat map of CSS variables set on the document root, plus a `data-mode`
  attribute. Tailwind utilities and shadcn components read these vars. Switching
  theme or mode rewrites the vars — no reload, no rebuild. This is the only
  mechanism that supports runtime-loaded user JSON; prebuilt per-theme CSS files
  (need a build step) and CSS-in-JS injection (fights Tailwind) were rejected.
- **Full color values, not HSL triplets** — unlike stock shadcn (which stores
  bare `H S% L%` channels), token colors are full values (`#rrggbb` or
  `oklch(...)`) so hand-authored themes are readable and free to use any color
  space. Tailwind maps to the vars directly (`var(--primary)`), not via
  `hsl(var(...))`. The resolver emits **shadcn-canonical variable names** (see
  "Mapping to shadcn variable names") so stock components work unmodified.
- **Offline-first fonts** — every selectable font family is self-hosted via
  `@fontsource` packages, not a CDN. A selection naming an unavailable family
  falls back through a system stack.
- **Minimal new Tauri surface** — the only shell additions are a scoped read of
  one app-data `themes/` folder and a write for "export current theme". The Rust
  shell otherwise stays minimal, consistent with the Phase 1b GUI spec.
- **Mono default** — `JetBrains Mono` is the default and currently the only
  built-in monospace option (transcript/tool output requires monospace); the
  `mono` role remains a selectable slot so more monospace families can be added
  later.

## Theme schema (the serialized format)

A Zod `ThemeSchema` with inferred `Theme` type and a `decodeTheme()` helper:

A theme carries **no font fields** — fonts are selected separately (see "Font
selection").

```jsonc
{
  "id": "quiet-editorial",          // unique slug; [a-z0-9-]
  "name": "Quiet Editorial",        // display name
  "author": "cadre",                // optional
  "radius": "0.7rem",               // base radius; sm/md/lg derived from it
  "density": "comfortable",         // "compact" | "comfortable" | "spacious"
  "light": {
    "bg": "#ffffff", "surface": "#f7f7f8", "fg": "#17171c", "muted": "#70707c",
    "border": "#e7e7ec", "accent": "#5b5bd6", "accentFg": "#ffffff",
    "ok": "#1a8f5a", "warn": "#9a6a12", "err": "#c0362c"
  },
  "dark": {
    "bg": "#0e0e12", "surface": "#16161c", "fg": "#ededf3", "muted": "#8a8a97",
    "border": "#26262f", "accent": "#6d7cff", "accentFg": "#ffffff",
    "ok": "#3ecb8a", "warn": "#e0a84a", "err": "#ef6a5e"
  }
}
```

### Palette keys (per mode)

| Key | Role |
| --- | --- |
| `bg` | Window / base background |
| `surface` | Raised surfaces — sidebar, bars, inputs |
| `fg` | Primary text |
| `muted` | Secondary text, metadata, disabled |
| `border` | Hairline borders, dividers |
| `accent` | Primary action / active state / brand accent |
| `accentFg` | Foreground on `accent` (e.g. Allow button text) |
| `ok` / `warn` / `err` | Status — running / permission / error |

Colors accept hex (`#rgb`, `#rrggbb`) or `oklch(...)`. Both `light` and `dark`
are required and must define every key.

### Derived values

- **Radius**: `radius` is the base (`md`); `sm` and `lg` are derived
  (`calc(base - 0.25rem)`, `calc(base + 0.35rem)`, clamped at 0).
- **Density**: maps to a small set of spacing / control-height vars
  (`--space-unit`, `--control-h`, list-row padding) — `compact`,
  `comfortable`, `spacious`.

## Font selection (independent axis)

Fonts live outside the theme. A **`FontSelection`** is `{ display, body, mono }`
where each value is a CSS family name chosen from a bundled **font registry**
(`AVAILABLE_FONTS`), with a `DEFAULT_FONTS` fallback. The selection is persisted
on its own (like `mode`) and composes with any theme.

```ts
interface FontSelection { display: string; body: string; mono: string }

const AVAILABLE_FONTS = {
  display: ["Fraunces", "Instrument Serif", "Schibsted Grotesk", "Hanken Grotesk", "Figtree"],
  body:    ["Hanken Grotesk", "Figtree", "Schibsted Grotesk", "Fraunces"],
  mono:    ["JetBrains Mono"],
};

const DEFAULT_FONTS: FontSelection = {
  display: "Fraunces", body: "Hanken Grotesk", mono: "JetBrains Mono",
};
```

Every family listed in `AVAILABLE_FONTS` is self-hosted via `@fontsource`. The
registry is the single source of truth for both the pickers and which font CSS
is bundled. (User-supplied font *files* remain out of scope — see Deferred.)

## Resolution & application

Two pure resolvers, applied together — the theme axis and the font axis are
independent, so they map to disjoint variable sets:

```
resolveTheme(theme, mode) -> {
  "--radius": "...", "--radius-sm": "...", "--radius-lg": "...",
  "--density-...": "...",
  // shadcn-canonical color names (so stock components work unmodified):
  "--background": "...", "--foreground": "...", "--card": "...",
  "--popover": "...", "--primary": "...", "--primary-foreground": "...",
  "--muted": "...", "--muted-foreground": "...", "--border": "...",
  "--input": "...", "--ring": "...", "--destructive": "...",
  // extra status vars shadcn lacks:
  "--color-ok": "...", "--color-warn": "..."
}

resolveFonts(selection) -> {
  "--font-display": "...", "--font-body": "...", "--font-mono": "..."
}
```

- `resolve.ts` / `fonts.ts` resolvers are **pure** (no DOM, no Tauri) and
  headless-testable — the way `engine/` and `store/` prove the client.
- `apply.ts` is thin DOM glue: writes the merged var map
  (`{ ...resolveTheme(theme, mode), ...resolveFonts(fonts) }`) to
  `document.documentElement.style` and sets `data-mode="light|dark"`.

### Mapping to shadcn variable names

The theme schema uses friendly semantic keys; `resolve.ts` emits the
**shadcn-canonical CSS variable names** so every stock shadcn/Radix component
works unmodified, plus the two status vars shadcn does not define. This is the
concrete reuse of shadcn's theming *mechanism* (see "Foundation"): shadcn
supplies the variable-driven components and Tailwind mapping; this layer drives
the variables at runtime from JSON.

| Schema key | shadcn CSS var(s) |
| --- | --- |
| `bg` | `--background` |
| `surface` | `--card`, `--popover` |
| `fg` | `--foreground`, `--card-foreground`, `--popover-foreground` |
| `muted` | `--muted-foreground` (and `--muted` from `surface`) |
| `border` | `--border`, `--input` |
| `accent` | `--primary`, `--ring` |
| `accentFg` | `--primary-foreground` |
| `err` | `--destructive` |
| `ok` / `warn` | `--color-ok` / `--color-warn` (custom; not in shadcn) |

shadcn's own `--accent`/`--secondary` slots are derived from `surface`/`muted`
so hover and secondary states stay coherent. Colors are emitted as full
`oklch()`/hex values — matching current shadcn (Tailwind v4), not the legacy HSL
channel-triplet convention. Tailwind is configured to read the vars directly
(`var(--primary)`), not via `hsl(var(...))`.

## File layout

```
packages/client/src/theme/
  schema.ts        # Zod ThemeSchema (colors/radius/density) + Theme type + decodeTheme()
  fonts.ts         # FontSelection type, AVAILABLE_FONTS registry, DEFAULT_FONTS, resolveFonts()  [pure]
  builtins/        # quiet-editorial.json, technical-precision.json, warm-refined.json
  resolve.ts       # resolveTheme(theme, mode) -> color/radius/density CSS-var map   [pure, headless]
  apply.ts         # write merged theme+font vars + data-mode to document root   [thin DOM glue]
  load.ts          # scan user themes dir via Tauri fs, validate, skip+warn
  index.ts
```

## Loading model

- **Built-ins** (the three directions) ship as bundled JSON, always available.
- **User themes**: at startup, scan an app-data `themes/` folder (path via
  Tauri's path API) for `*.json`. Each file is Zod-validated; invalid files are
  **skipped with a devtools warning**, never crashing the picker. On `id`
  collision, the **built-in wins**.
- **Export current theme**: writes the active theme's JSON into the `themes/`
  folder to seed user edits.

## State, settings & UI

- A `theme` slice in the existing Zustand store:
  `{ themeId, mode: "light" | "dark" | "system", fonts: FontSelection, available: Theme[] }`.
  Components read from the store; `apply.ts` is the only DOM writer.
- `mode: "system"` follows `prefers-color-scheme`; an explicit light/dark toggle
  overrides it. **Theme choice, font selection, and mode are three independent
  axes** — changing any of the three re-applies.
- Selection (`themeId`, `mode`, `fonts`) persists in the existing Tauri-backed
  settings, alongside daemon URL and `userId`.
- Settings UI: a theme picker (built-ins + user themes), a light/dark/system
  toggle, **three font pickers** (display / body / mono, each populated from
  `AVAILABLE_FONTS`), and an "Export current theme" button.

## Built-in themes (v1)

Themes now carry only color/radius/density (no fonts):

| id | Name | Accent | Character |
| --- | --- | --- | --- |
| `quiet-editorial` | Quiet Editorial | indigo | cool grays, airy, rounded |
| `technical-precision` | Technical Precision | cobalt | tight density, small radii |
| `warm-refined` | Warm Refined | terracotta | warm stone neutrals, soft radii |

## Built-in fonts (v1)

Self-hosted via `@fontsource`; selectable per role. Defaults: display
`Fraunces`, body `Hanken Grotesk`, mono `JetBrains Mono`.

| Family | Offered for |
| --- | --- |
| Fraunces | display, body |
| Instrument Serif | display |
| Schibsted Grotesk | display, body |
| Hanken Grotesk | display, body |
| Figtree | display, body |
| JetBrains Mono | mono |

## Testing

Mirrors the existing engine/store discipline:

- **Schema** — round-trip + `decodeTheme` coverage (now color/radius/density,
  **no fonts**); all three built-ins validate; malformed/partial themes rejected;
  a theme with a stray `fonts` field is still accepted/ignored or rejected per
  the schema's strictness (documented either way).
- **`resolve.ts`** (pure, headless) — given theme + mode, produces the exact
  expected color/radius/density CSS-var map and **emits no `--font-*` vars**.
- **`fonts.ts`** (pure, headless) — `resolveFonts(selection)` emits the three
  `--font-*` vars; `DEFAULT_FONTS` are all present in `AVAILABLE_FONTS`.
- **`load.ts`** — a folder with one valid + one invalid file yields only the
  valid theme plus a warning; built-in-wins-collision holds.
- **Store** — defaults include `fonts: DEFAULT_FONTS`; the font setter updates
  and persists; `themeId`/`mode`/`fonts` all round-trip across instances.
- **Component** — bootstrap applies the merged theme+font vars to the document
  root and reacts to store changes; theme / font / mode changes each re-apply;
  light ↔ dark ↔ system updates `data-mode`. Font pickers emit the right setter.
- **Manual verification** — `pnpm tauri dev`, switch across all three built-ins
  and both modes, drop a user theme JSON into the folder and confirm it appears
  and applies. Reported with observations; no UI success claimed without running.

## Deferred / out of scope (v1)

- **In-app theme editor** — live JSON editing/preview inside the app. Authoring
  is via editing files in the `themes/` folder + "Export current theme".
- **User-supplied font files** — user themes reference installed/bundled font
  families only; dropping in custom font files is a later extension.
- **Extended token surface** — spacing/size ramps, shadow scales, motion tokens,
  per-component overrides.
- **Theme sharing / marketplace**, hot-reload-on-file-change (startup scan only
  in v1; re-scan requires a manual refresh or restart).
