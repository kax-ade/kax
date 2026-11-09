import {
  BUTTON_HOVER_DARKEN,
  composite,
  contrastRatio,
  parseColor,
  resolveAccent,
  resolveFocusRing,
  resolveRaisedSurface,
  toHex,
} from "./contrast.js";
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
   * `--secondary` and `--muted`; all three of those are derived now too, see below, and `--card` is
   * the only one left holding it - so every state
   * written as `hover:bg-accent` or `bg-accent` painted the card colour
   * onto the card: ghost and outline buttons, dropdown and select rows, the settings nav, the session
   * view switch's active tab, the workspace rail. Exactly 1.000 contrast in all six built-in
   * theme/mode pairs, which is not a subtle miscalibration but the same pixels. `resolveAccent`
   * measures a wash instead; see `theme/contrast.ts` for the floor and where it came from.
   *
   * `--accent-foreground` stays the palette's own `fg`: the derivation is what adapts, and it prefers
   * a fill this foreground remains legible on rather than re-colouring the user's text.
   */
  // Without the palette's `wash`, which tints list rows only - see `resolveRows`.
  const accent = resolveAccent({ ...p, wash: undefined });
  /**
   * The raised surface: `--popover`, `--secondary` and `--muted`, which were the last three members
   * of the `p.surface` family to be fixed.
   *
   * Each was `p.surface` - the identical value given to `--card` - so a dropdown opened over a
   * `bg-card` surface painted that surface's own colour and the panel existed only as its shadow.
   * Exactly 1.000 against what was behind it, the same arithmetic as the `--accent` defect above,
   * and the comment above used to list `--popover` among the tokens sharing the value without
   * noticing that one of them still floated a whole panel on it. `resolveRaisedSurface` measures a step
   * off both surfaces instead; unlike the accent it emits an **opaque** colour, because a menu you
   * can read the transcript through is not a menu. See `theme/contrast.ts` for the direction
   * argument - it falls out of the palette's own layering rather than out of light-versus-dark.
   *
   * `--popover-foreground` stays the palette's own `fg`, on the same principle as
   * `--accent-foreground`: the derivation adapts, rather than re-colouring the user's text.
   *
   * **`--secondary` and `--muted` take the same value** as of #513, which closes the family: every
   * token that was `p.surface` except `--card` itself is now derived. They carry fills too -
   * `bg-muted` is the Markdown code surface, the signin tab strip and the segmented control in
   * `workbench/markdownPane`; `bg-secondary` is the search facet chips and the selected filter - and
   * on a card each of those *was* the card's own colour.
   *
   * One value for all three, because they ask one question and there is one direction with room in
   * it; see `resolveRaisedSurface`. They stay separate tokens so they can diverge later.
   *
   * ## The cost `--muted` carried, and where it was paid
   *
   * `--muted-foreground` is `p.muted`, a *different* palette field, and it is the one thing this
   * move could break: on the card it clears the 4.5 body-text floor (4.52-5.51 across the built-ins)
   * and on the raised surface it does **not** (3.88-4.53), because the step moves the surface toward
   * `fg` and therefore toward the mid-grey `muted` sits at. There is no ladder answer - every
   * candidate visible enough to clear the fill floor is at least that far along.
   *
   * So the two call sites that actually painted the pair - `WorktreeHeader`'s clean-status pill and
   * `UserProfile`'s note - now use `text-foreground`, which is 14.2 on the same fill. That is the
   * right shape as well as the legible one: a chip is secondary because of its *fill*, not because
   * its text is faint, and every other `bg-muted` site in the app already did this. Measured before
   * the change rather than discovered after it; `builtins.test.ts` holds the floor.
   */
  const raised = resolveRaisedSurface(p);
  const surface = resolveSurface(theme);
  return {
    "--radius": theme.radius,
    "--control-h": d.controlH,
    "--row-py": d.rowPy,
    ...surface,
    ...resolveWeights(theme),

    "--background": p.bg,
    "--foreground": p.fg,
    "--card": p.surface,
    "--card-foreground": p.fg,
    "--popover": raised,
    "--popover-foreground": p.fg,
    "--primary": p.accent,
    "--primary-foreground": p.accentFg,
    // The accent as text or a thin line: links, a highlighted label. See `accentInk` in `schema.ts`.
    "--primary-ink": p.accentInk ?? p.accent,
    "--secondary": raised,
    "--secondary-foreground": p.fg,
    "--muted": raised,
    "--muted-foreground": p.muted,
    "--accent": accent,
    "--accent-foreground": p.fg,
    "--destructive": p.err,
    "--destructive-foreground": destructiveForeground(p),
    "--border": p.border,
    "--input": p.input ?? p.border,
    "--ring": ring.color,
    "--ring-style": ring.style,

    "--color-ok": p.ok,
    "--color-warn": p.warn,
    ...resolveRows(p),
  };
}

/**
 * The label on a destructive button: the palette's `accentFg`, as it has always been - unless the
 * palette names an `accentInk`.
 *
 * Naming one says the accent is a pale fill and `accentFg` is the *dark ink for that fill* (Alaya
 * Lab's `#06323d` on cyan), which says nothing about red: that ink on Alaya Lab's light `err` is
 * 2.52:1, on Delete Account, Delete Project and Remove Worktree. So such a palette gets whichever of
 * white and black reads better on its `err` - judged on the *worse* of the button at rest and
 * hovered, since `ui/button.tsx` darkens the fill on hover and that moves the two in opposite
 * directions. Palettes without an ink are untouched, including the dark built-ins' known 3.05 that
 * `PALETTE_PAIRS` documents and leaves alone; so is a translucent `err`, whose fill depends on what
 * is under the button and cannot be measured here.
 */
function destructiveForeground(p: ThemePalette): string {
  const err = p.accentInk === undefined ? undefined : parseColor(p.err);
  if (err === undefined || err.a < 1) return p.accentFg;
  const hovered = composite({ r: 0, g: 0, b: 0 }, 1 - BUTTON_HOVER_DARKEN, err);
  const worst = (label: { r: number; g: number; b: number }) =>
    Math.min(contrastRatio(label, err), contrastRatio(label, hovered));
  return worst({ r: 255, g: 255, b: 255 }) >= worst({ r: 0, g: 0, b: 0 }) ? "#ffffff" : "#000000";
}

/**
 * The hovered and the current row of a navigation list (the chat list, the pinned plugin band).
 *
 * Those rows were `hover:bg-foreground/[0.08]` and `bg-foreground/[0.16]` - a hover and a selection
 * twice as strong - and without a `wash` these are exactly the two values Tailwind compiled those
 * classes to, so nothing changes for such a palette. With one, the rows take the palette's tint,
 * measured by the same ladder as `--accent` with the wash tried first, and the current row keeps
 * the 2:1 ratio by doubling its alpha.
 *
 * **Rows only, not `--accent`.** That token is also the resting fill of outline buttons, text fields
 * and the settings nav, and tinting those turned whole columns of the window cyan; the design system
 * keeps them neutral and tints only the hovered and current item.
 */
function resolveRows(p: ThemePalette): Record<string, string> {
  const wash = p.wash === undefined ? undefined : parseColor(resolveAccent(p));
  if (wash === undefined) {
    return {
      "--row-hover": "color-mix(in oklab, var(--foreground) 8%, transparent)",
      "--row-selected": "color-mix(in oklab, var(--foreground) 16%, transparent)",
    };
  }
  return { "--row-hover": toHex(wash), "--row-selected": toHex({ ...wash, a: Math.min(wash.a * 2, 1) }) };
}

/**
 * The three surface tokens, from `theme.surface`.
 *
 * `--surface-border-width` and `--shadow-pop` are consumed by the `.surface-pop` component class in
 * `styles.css`, which every raised primitive carries (buttons, fields, menus, dialogs, the card
 * panels). Their defaults are what makes the class inert for every theme that does not opt in: a
 * `0px` border is no border, and `0 0 #0000` is the shadow Tailwind itself uses for "none" -- the
 * keyword `none` is not a value the `box-shadow` list the utilities build can hold.
 *
 * `--surface-style` is `pop` or `flat` and is mirrored to `data-surface` on `<html>` by `apply.ts`.
 * The shadow rule is gated on that attribute rather than on the class alone, because a Tailwind
 * `shadow-*` utility and this class would otherwise fight over `box-shadow` in every theme: the gate
 * is what keeps the built-ins pixel-identical while letting the pop theme win where it applies.
 */
export function resolveSurface(theme: Pick<Theme, "surface">): Record<string, string> {
  const width = theme.surface?.borderWidth;
  const offset = theme.surface?.popShadow;
  return {
    "--surface-border-width": width ?? "0px",
    "--shadow-pop": offset ? `${offset} ${offset} 0 0 var(--border)` : "0 0 #0000",
    // Either half opts in to the pop gate, which replaces the soft `shadow-*` utilities - unless the
    // theme asks to keep them, which turns a border into a plain outline (Alaya Lab's hairlines).
    "--surface-style": offset || (width && !theme.surface?.keepShadows) ? "pop" : "flat",
  };
}

/** Tailwind's own weights, emitted when a theme sets none so that switching away from one resets them. */
const DEFAULT_WEIGHTS = { normal: 400, medium: 500, semibold: 600, bold: 700 } as const;

/**
 * The four `--font-weight-*` tokens Tailwind's `font-*` utilities read, from `theme.weights`.
 *
 * Always all four, defaults included, for `resolveSurface`'s reason: `applyTheme` only ever *sets*
 * properties, so a token a theme left out would keep the previous theme's value.
 */
export function resolveWeights(theme: Pick<Theme, "weights">): Record<string, string> {
  const weights = { ...DEFAULT_WEIGHTS, ...theme.weights };
  return {
    "--font-weight-normal": String(weights.normal),
    "--font-weight-medium": String(weights.medium),
    "--font-weight-semibold": String(weights.semibold),
    "--font-weight-bold": String(weights.bold),
  };
}
