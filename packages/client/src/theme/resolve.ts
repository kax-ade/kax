import { resolveAccent, resolveFocusRing, resolvePopover } from "./contrast.js";
import type { Theme, ThemePalette } from "./schema.js";

export type Mode = "light" | "dark";

const DENSITY: Record<Theme["density"], { controlH: string; rowPy: string }> = {
  compact: { controlH: "1.9rem", rowPy: "0.3rem" },
  comfortable: { controlH: "2.25rem", rowPy: "0.45rem" },
  spacious: { controlH: "2.6rem", rowPy: "0.6rem" },
};

export function resolveTheme(theme: Theme, mode: Mode): Record<string, string> {
  const p: ThemePalette = theme[mode];
  const d = DENSITY[theme.density];
  /**
   * The focus ring is the one token that cannot be taken on the palette's word.
   *
   * Every other value here is a preference: get it wrong and the app looks wrong. Get `--ring`
   * wrong - an accent that has collapsed onto the background - and a keyboard user cannot tell
   * which control they are on, because the controls all suppress the browser's own ring in favour
   * of this one. `resolveFocusRing` therefore measures it, and `--ring-style` carries the verdict:
   * `solid` for a colour we have shown to be visible, `auto` to hand the job back to the user agent.
   */
  const ring = resolveFocusRing(p);
  /**
   * `--accent` is the second token that cannot be taken on the palette's word, for the same class of
   * reason and a wider blast radius.
   *
   * It used to be `p.surface` - the identical value then given to `--card`, `--popover`,
   * `--secondary` and `--muted`; `--popover` has since been derived too, see below - so every state
   * written as `hover:bg-accent` or `bg-accent` painted the card colour
   * onto the card: ghost and outline buttons, dropdown and select rows, the settings nav, the session
   * view switch's active tab, the workspace rail. Exactly 1.000 contrast in all six built-in
   * theme/mode pairs, which is not a subtle miscalibration but the same pixels. `resolveAccent`
   * measures a wash instead; see `theme/contrast.ts` for the floor and where it came from.
   *
   * `--accent-foreground` stays the palette's own `fg`: the derivation is what adapts, and it prefers
   * a fill this foreground remains legible on rather than re-colouring the user's text.
   */
  const accent = resolveAccent(p);
  /**
   * `--popover` is the third token that cannot be taken on the palette's word, and it is the last
   * member of the `p.surface` family to be fixed.
   *
   * It was `p.surface` - the identical value given to `--card` - so a dropdown opened over a
   * `bg-card` surface painted that surface's own colour and the panel existed only as its shadow.
   * Exactly 1.000 against what was behind it, the same arithmetic as the `--accent` defect above,
   * and the comment above used to list `--popover` among the tokens sharing the value without
   * noticing that one of them still floated a whole panel on it. `resolvePopover` measures a step
   * off both surfaces instead; unlike the accent it emits an **opaque** colour, because a menu you
   * can read the transcript through is not a menu. See `theme/contrast.ts` for the direction
   * argument - it falls out of the palette's own layering rather than out of light-versus-dark.
   *
   * `--popover-foreground` stays the palette's own `fg`, on the same principle as
   * `--accent-foreground`: the derivation adapts, rather than re-colouring the user's text.
   *
   * **`--secondary` and `--muted` are still `p.surface`, and that is a known gap rather than a
   * cleared one.** They carry fills too - `bg-muted` is the Markdown code surface and the tab strip
   * in `signin/CredentialsStep`, `bg-secondary` is the search facet chips - and on a card those are
   * the card's own colour, exactly as this token was. They are left here because they are a
   * different question: a code block flush with its card is a defensible design, an invisible
   * dropdown is not, and deciding what those two fills should be is not something to settle inside a
   * popover fix. Tracked separately; do not read their absence from this list as a measurement.
   * (`--muted-foreground` is unaffected either way - it is a *different* palette field, `p.muted`,
   * and `PALETTE_PAIRS` already audits it on both surfaces.)
   */
  const popover = resolvePopover(p);
  return {
    "--radius": theme.radius,
    "--control-h": d.controlH,
    "--row-py": d.rowPy,

    "--background": p.bg,
    "--foreground": p.fg,
    "--card": p.surface,
    "--card-foreground": p.fg,
    "--popover": popover,
    "--popover-foreground": p.fg,
    "--primary": p.accent,
    "--primary-foreground": p.accentFg,
    "--secondary": p.surface,
    "--secondary-foreground": p.fg,
    "--muted": p.surface,
    "--muted-foreground": p.muted,
    "--accent": accent,
    "--accent-foreground": p.fg,
    "--destructive": p.err,
    "--destructive-foreground": p.accentFg,
    "--border": p.border,
    "--input": p.border,
    "--ring": ring.color,
    "--ring-style": ring.style,

    "--color-ok": p.ok,
    "--color-warn": p.warn,
  };
}
