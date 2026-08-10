import { resolveFocusRing } from "./contrast.js";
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
  return {
    "--radius": theme.radius,
    "--control-h": d.controlH,
    "--row-py": d.rowPy,

    "--background": p.bg,
    "--foreground": p.fg,
    "--card": p.surface,
    "--card-foreground": p.fg,
    "--popover": p.surface,
    "--popover-foreground": p.fg,
    "--primary": p.accent,
    "--primary-foreground": p.accentFg,
    "--secondary": p.surface,
    "--secondary-foreground": p.fg,
    "--muted": p.surface,
    "--muted-foreground": p.muted,
    "--accent": p.surface,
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
