import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { resolveTheme, type Mode } from "./resolve.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import {
  MIN_ACCENT_CONTRAST,
  MIN_POPOVER_CONTRAST,
  composite,
  contrastRatio,
  parseColor,
  quantize,
  resolveAccent,
  resolvePopover,
} from "./contrast.js";
import type { Theme } from "./schema.js";

const THEME: Theme = {
  id: "t",
  name: "T",
  radius: "0.7rem",
  density: "compact",
  light: { bg: "#fff", surface: "#eee", fg: "#111", muted: "#777", border: "#ddd", accent: "#55f", accentFg: "#fef", ok: "#0a0", warn: "#a60", err: "#c00" },
  dark: { bg: "#111", surface: "#222", fg: "#eee", muted: "#999", border: "#333", accent: "#77f", accentFg: "#fef", ok: "#3c8", warn: "#ea4", err: "#e66" },
};

/**
 * `styles.css`'s first-paint defaults, as `{ "--popover": "#e5e5e7", ... }` per mode.
 *
 * Read out of the real file rather than restated, because a literal restated here would agree with
 * itself forever while the shipped stylesheet drifted.
 */
function firstPaintTokens(mode: Mode): Record<string, string> {
  const css = readFileSync(resolve(fileURLToPath(import.meta.url), "../../styles.css"), "utf8");
  // The two blocks are `:root {` and `.dark {`, and only the first of each - later `:root` rules in
  // the file set unrelated things. Non-greedy to the first closing brace at the start of a line.
  const block = new RegExp(String.raw`^\s*${mode === "dark" ? String.raw`\.dark` : ":root"}\s*\{([\s\S]*?)^\s*\}`, "m")
    .exec(css);
  if (!block) throw new Error(`styles.css has no ${mode} block`);
  const out: Record<string, string> = {};
  for (const [, name, value] of block[1]!.matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) out[name!] = value!.trim();
  return out;
}

describe("the first-paint defaults in styles.css", () => {
  /**
   * The derived tokens are written out as literals so a cold start does not flash the *underived*
   * value, and nothing has ever checked that the literals are what the derivation would produce.
   *
   * That gap is not theoretical for `--popover`: its literal was `--card`'s own value, which is the
   * whole of #462, and it would have gone on being that after the derivation landed - so the fix
   * would have shipped with the defect still visible for the first frame of every launch. The
   * measurement is made on `styles.css`'s *own* `bg`/`surface`/`fg`, not on a built-in palette,
   * because the stylesheet has drifted from Quiet Editorial elsewhere (`--primary`, `--border` and
   * the semantic colours are all pre-calibration values) and this should fail for a stale *derived*
   * token rather than for that.
   */
  for (const mode of ["light", "dark"] as const) {
    it(`derives --accent and --popover to the values the ${mode} block hard-codes`, () => {
      const tokens = firstPaintTokens(mode);
      const palette = {
        bg: tokens["--background"]!,
        surface: tokens["--card"]!,
        fg: tokens["--foreground"]!,
        accent: tokens["--primary"]!,
        muted: tokens["--muted-foreground"]!,
      };
      expect(tokens["--popover"], `${mode} --popover`).toBe(resolvePopover(palette));
      expect(tokens["--accent"], `${mode} --accent`).toBe(resolveAccent(palette));
      // And the property the literal exists to preserve, stated directly: the panel is not the card.
      expect(tokens["--popover"], `${mode} --popover is --card again`).not.toBe(tokens["--card"]);
    });
  }
});

describe("resolveTheme", () => {
  it("maps the dark palette to shadcn-canonical vars", () => {
    const v = resolveTheme(THEME, "dark");
    expect(v["--background"]).toBe("#111");
    expect(v["--foreground"]).toBe("#eee");
    expect(v["--card"]).toBe("#222");
    expect(v["--primary"]).toBe("#77f");
    expect(v["--primary-foreground"]).toBe("#fef");
    expect(v["--muted-foreground"]).toBe("#999");
    expect(v["--border"]).toBe("#333");
    expect(v["--input"]).toBe("#333");
    // Canonical 6-digit hex, not the author's "#77f": the ring is emitted as the value it was
    // *measured* as, so a notation CSS might reject can never reach `outline`. See `theme/contrast.ts`.
    expect(v["--ring"]).toBe("#7777ff");
    expect(v["--destructive"]).toBe("#e66");
    expect(v["--color-ok"]).toBe("#3c8");
    expect(v["--color-warn"]).toBe("#ea4");
  });

  /**
   * `--ring` is the focus indicator, and every control suppresses the browser's own in favour of it,
   * so an unchecked accent is the difference between a keyboard user seeing where they are and not.
   * `resolveTheme` publishes the verdict alongside the colour; see `theme/contrast.ts`.
   */
  it("emits a measured focus ring, and says how it is to be drawn", () => {
    expect(resolveTheme(THEME, "dark")["--ring-style"]).toBe("solid");

    const hostile: Theme = { ...THEME, dark: { ...THEME.dark, accent: "#121212" } }; // bg is #111
    const v = resolveTheme(hostile, "dark");
    expect(v["--ring"]).not.toBe("#121212");
    expect(v["--ring"]).toBe("#eeeeee"); // the palette's own foreground (#eee), which is visible on it
    expect(v["--ring-style"]).toBe("solid");
    // `--primary` is a preference and stays the author's; only the ring is overridden.
    expect(v["--primary"]).toBe("#121212");
  });

  /**
   * `--accent` is the hover and highlight fill, and it used to be `p.surface` - the *same string*
   * `--card`, `--popover`, `--secondary` and `--muted` are given. Every `hover:bg-accent` in the app
   * therefore painted the card colour onto the card. This is the token-level guard: the identity, and
   * then the measurement, because "a different string" is not the property that matters.
   */
  it("gives the accent fill a value distinct from the surfaces it is painted on", () => {
    for (const theme of [...BUILTIN_THEMES, THEME]) {
      for (const mode of ["light", "dark"] as const) {
        const v = resolveTheme(theme, mode);
        const accent = v["--accent"]!;
        expect(accent, `${theme.id} ${mode}`).not.toBe(v["--card"]);
        expect(accent, `${theme.id} ${mode}`).not.toBe(v["--popover"]);
        expect(accent, `${theme.id} ${mode}`).not.toBe(v["--background"]);

        // The fill is translucent, so the string being different is necessary and not sufficient:
        // what it *composites to* has to differ from what is underneath it.
        for (const token of ["--card", "--popover", "--background"] as const) {
          const wash = quantize(parseColor(accent))!;
          const surface = quantize(parseColor(v[token]!))!;
          const separation = contrastRatio(composite(wash, wash.a, surface), surface);
          expect(separation, `${theme.id} ${mode} ${token}`).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
        }
      }
    }
  });

  /**
   * `--popover` is the fill of every dropdown, select and popover in the app, and it used to be
   * `p.surface` - the *same string* `--card` is given - so a menu opened over a card painted the
   * card. This is the token-level guard: the identity, and then the measurement, because "a
   * different string" is not the property that matters. `theme/contrast.ts` holds the ladder itself.
   */
  it("gives the popover a fill distinct from the surfaces it is opened over", () => {
    for (const theme of [...BUILTIN_THEMES, THEME]) {
      for (const mode of ["light", "dark"] as const) {
        const v = resolveTheme(theme, mode);
        const popover = v["--popover"]!;
        expect(popover, `${theme.id} ${mode}`).not.toBe(v["--card"]);
        expect(popover, `${theme.id} ${mode}`).not.toBe(v["--background"]);

        // Opaque, and measured directly: a panel occludes, so unlike `--accent` there is nothing to
        // composite. An alpha channel here would be the bug, not a subtler version of the fix.
        const fill = quantize(parseColor(popover))!;
        expect(fill.a, `${theme.id} ${mode} is translucent`).toBe(1);
        for (const token of ["--card", "--background"] as const) {
          const behind = quantize(parseColor(v[token]!))!;
          expect(contrastRatio(fill, behind), `${theme.id} ${mode} on ${token}`).toBeGreaterThanOrEqual(
            MIN_POPOVER_CONTRAST,
          );
        }
      }
    }
  });

  it("emits radius", () => {
    const v = resolveTheme(THEME, "light");
    expect(v["--radius"]).toBe("0.7rem");
  });

  it("maps density to control height + row padding", () => {
    expect(resolveTheme(THEME, "light")["--control-h"]).toBe("1.9rem"); // compact
    expect(resolveTheme({ ...THEME, density: "spacious" }, "light")["--control-h"]).toBe("2.6rem");
  });
});
