import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { resolveSurface, resolveTheme, resolveWeights, type Mode } from "./resolve.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import {
  BUTTON_HOVER_DARKEN,
  MIN_ACCENT_CONTRAST,
  MIN_RAISED_SURFACE_CONTRAST,
  composite,
  contrastRatio,
  parseColor,
  quantize,
  resolveAccent,
  resolveRaisedSurface,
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
   * measurement below is made on `styles.css`'s own `bg`/`surface`/`fg`, so it diagnoses stale derived
   * tokens separately from the full default-theme agreement checked above it.
   */
  for (const mode of ["light", "dark"] as const) {
    it(`paints the default Alaya Lab theme before bootstrap in ${mode}`, () => {
      const theme = BUILTIN_THEMES.find((theme) => theme.id === "alaya-lab")!;
      const tokens = { ...firstPaintTokens("light"), ...firstPaintTokens(mode) };
      for (const [key, value] of Object.entries(resolveTheme(theme, mode))) {
        if (key === "--ring-style" || key === "--surface-style") continue;
        expect(tokens[key], key).toBe(value);
      }
      expect(tokens["--font-body"]).toBe('"Geologica", ui-sans-serif, system-ui, sans-serif');
      expect(tokens["--font-display"]).toBe(tokens["--font-body"]);
    });

    it(`derives --accent and the raised surface to the values the ${mode} block hard-codes`, () => {
      const tokens = firstPaintTokens(mode);
      const palette = {
        bg: tokens["--background"]!,
        surface: tokens["--card"]!,
        fg: tokens["--foreground"]!,
        accent: tokens["--primary"]!,
        muted: tokens["--muted-foreground"]!,
      };
      const raised = resolveRaisedSurface(palette);
      // All three, because #513 gave `--secondary` and `--muted` the same value and a literal that
      // drifts is a visible flash of the old defect on every cold start.
      for (const token of ["--popover", "--secondary", "--muted"] as const) {
        expect(tokens[token], `${mode} ${token}`).toBe(raised);
        // And the property the literals exist to preserve, stated directly: not the card.
        expect(tokens[token], `${mode} ${token} is --card again`).not.toBe(tokens["--card"]);
      }
      expect(tokens["--accent"], `${mode} --accent`).toBe(resolveAccent(palette));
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
   * `--popover`, `--secondary` and `--muted` are the fills of every dropdown, chip, code surface and
   * tab strip in the app, and all three used to be `p.surface` - the *same string* `--card` is given
   * - so each painted the card onto the card. This is the token-level guard: the identity, then the
   * measurement, because "a different string" is not the property that matters, and finally that
   * they agree, because #513's argument is that there is one raised surface and not three.
   * `theme/contrast.ts` holds the ladder itself.
   */
  it("gives every raised-surface token a fill distinct from the surfaces behind it", () => {
    for (const theme of [...BUILTIN_THEMES, THEME]) {
      for (const mode of ["light", "dark"] as const) {
        const v = resolveTheme(theme, mode);
        for (const token of ["--popover", "--secondary", "--muted"] as const) {
          const raised = v[token]!;
          expect(raised, `${theme.id} ${mode} ${token}`).not.toBe(v["--card"]);
          expect(raised, `${theme.id} ${mode} ${token}`).not.toBe(v["--background"]);

          // Opaque, and measured directly: these occlude, so unlike `--accent` there is nothing to
          // composite. An alpha channel here would be the bug, not a subtler version of the fix.
          const fill = quantize(parseColor(raised))!;
          expect(fill.a, `${theme.id} ${mode} ${token} is translucent`).toBe(1);
          for (const behindToken of ["--card", "--background"] as const) {
            const behind = quantize(parseColor(v[behindToken]!))!;
            expect(
              contrastRatio(fill, behind),
              `${theme.id} ${mode} ${token} on ${behindToken}`,
            ).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
          }
        }
        // One surface, not three near-misses. Three separate derivations would give three colours
        // nobody chose and nobody could tell apart; this is what makes them one decision.
        expect(v["--secondary"], `${theme.id} ${mode}`).toBe(v["--popover"]);
        expect(v["--muted"], `${theme.id} ${mode}`).toBe(v["--popover"]);
      }
    }
  });

  /**
   * **`--muted-foreground` is not legible on `--muted`, and nothing may paint the pair.**
   *
   * The one cost of #513. `--muted-foreground` is `p.muted`, a different palette field, and the
   * raised surface moves *towards* `fg` and therefore towards the mid-grey it sits at: 4.52-5.51 on
   * the card, 3.88-4.53 on the raised surface. There is no ladder answer, because every candidate
   * visible enough to clear the fill floor is at least that far along.
   *
   * So the fix was at the two call sites that painted it (`WorktreeHeader`, `UserProfile`), and this
   * records the measurement that forced it — as a *fact about the palette*, so a later reader who
   * reaches for `text-muted-foreground` on a muted fill finds the number rather than the surprise.
   */
  it("records that --muted-foreground is not reliably body-legible on the raised surface", () => {
    const failing: string[] = [];
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const v = resolveTheme(theme, mode);
        const fill = quantize(parseColor(v["--muted"]!))!;
        const text = quantize(parseColor(v["--muted-foreground"]!))!;
        if (contrastRatio(composite(text, text.a, fill), fill) < 4.5) failing.push(`${theme.id} ${mode}`);

        // The foreground the call sites moved to *is* legible on every one, which is what makes that
        // a fix rather than a different shade of the same problem.
        const fg = quantize(parseColor(v["--foreground"]!))!;
        expect(
          contrastRatio(composite(fg, fg.a, fill), fill),
          `${theme.id} ${mode} --foreground on --muted`,
        ).toBeGreaterThan(4.5);
      }
    }
    /*
      **The exact set, not a count and not a range.**

      Five of six: `warm-refined dark` measures 4.53 and squeaks over. A first draft asserted all six
      were under the floor and went red on the sixth — the test doing its job on its own author — and
      the fix for that was `> 0 && < 6`, which an independent review then correctly called too weak:
      it passes if four of six become legible, or if a *different* pair is the lone survivor.

      Listing them is the honest middle. It is deliberately brittle: a palette retune that moves this
      set is a change somebody should look at, because the call-site rule it justifies — never write
      `text-muted-foreground` on `bg-muted` — is only as good as the measurement under it. Failing
      loudly with the new set in the message is the behaviour wanted, not a maintenance cost to
      engineer away.
    */
    // `alaya-lab light` left the set on 2026-10-28, when it took Gear Zero's darker muted ink.
    expect(failing).toEqual([
      "quiet-editorial light",
      "quiet-editorial dark",
      "technical-precision light",
      "technical-precision dark",
      "warm-refined light",
    ]);
  });

  /**
   * **A separator inside a panel must not be the panel.** The #513 near-miss, as a measurement.
   *
   * `ui/dropdown-menu` and `ui/select` drew their `h-px` separators with `bg-muted`, which worked
   * only by accident: `--muted` was still the *card* while `--popover` had already moved (#462). The
   * moment #513 gave them one value, every divider was 1.000 against the panel it divided —
   * invisible, in the two components a menu is made of. Caught by an independent review, not by this
   * suite, which is why the property is now pinned here rather than left to the next reader.
   *
   * `--border` is the token for a boundary and `PALETTE_PAIRS` already holds it to 3:1 against both
   * surfaces; this checks it against the *derived* one, which no fixed audit covers.
   */
  it("keeps a boundary token visible on the raised surface it divides", () => {
    /*
      **Built-ins only**, which is the policy `paletteContrastFailures` already states: the shipped
      palettes are held to the floors, a third-party one is measured only if somebody asks. The
      synthetic `THEME` here is exactly the case that policy exists for — its `#ddd` border on `#eee`
      surface is 1.09 and already fails the existing 3:1 border audit, so holding it to this one too
      would only re-report a palette nobody ships.

      Worth naming rather than quietly excluding: **a theme whose `border` sits near its `surface`
      gets a faint separator**, and always did. That is not something #513 introduced and not
      something this token change can fix — it is the border being wrong, on a palette the audit
      cannot reach.
    */
    for (const theme of BUILTIN_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const v = resolveTheme(theme, mode);
        const border = quantize(parseColor(v["--border"]!))!;
        const panel = quantize(parseColor(v["--popover"]!))!;
        expect(
          contrastRatio(composite(border, border.a, panel), panel),
          `${theme.id} ${mode}: a separator on a menu`,
        ).toBeGreaterThanOrEqual(MIN_RAISED_SURFACE_CONTRAST);
        // And the thing that went wrong: the raised tokens are one colour, so none of them can serve
        // as a divider on a panel. Stated so a future author reaching for `bg-muted` finds the reason.
        expect(v["--muted"], `${theme.id} ${mode}`).toBe(v["--popover"]);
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

describe("the surface tokens", () => {
  it("are flat for a theme with no surface block -- a 0px border and Tailwind's own no-shadow value", () => {
    const vars = resolveTheme(THEME, "light");
    expect(vars["--surface-border-width"]).toBe("0px");
    expect(vars["--shadow-pop"]).toBe("0 0 #0000");
    expect(vars["--surface-style"]).toBe("flat");
  });

  it("paint a hard offset shadow in the border colour for a pop theme", () => {
    const vars = resolveTheme({ ...THEME, surface: { borderWidth: "2px", popShadow: "4px" } }, "dark");
    expect(vars["--surface-border-width"]).toBe("2px");
    expect(vars["--shadow-pop"]).toBe("4px 4px 0 0 var(--border)");
    expect(vars["--surface-style"]).toBe("pop");
  });

  it("count either half of the surface block as opting in", () => {
    expect(resolveSurface({ surface: { borderWidth: "2px" } })["--surface-style"]).toBe("pop");
    expect(resolveSurface({ surface: { popShadow: "3px" } })["--surface-style"]).toBe("pop");
    expect(resolveSurface({ surface: {} })["--surface-style"]).toBe("flat");
    expect(resolveSurface({})["--surface-style"]).toBe("flat");
  });

  it("outline without popping when a border asks to keep the soft shadows, and pop beside an offset regardless", () => {
    const outline = resolveSurface({ surface: { borderWidth: "1px", keepShadows: true } });
    expect(outline["--surface-style"]).toBe("flat");
    expect(outline["--surface-border-width"]).toBe("1px");
    expect(outline["--shadow-pop"]).toBe("0 0 #0000");
    expect(resolveSurface({ surface: { borderWidth: "2px", popShadow: "4px", keepShadows: true } })["--surface-style"]).toBe("pop");
  });

  it("match the first-paint defaults styles.css hard-codes, which are the default theme's", () => {
    const tokens = firstPaintTokens("light");
    const surface = resolveSurface(BUILTIN_THEMES.find((theme) => theme.id === "alaya-lab")!);
    expect(tokens["--surface-border-width"]).toBe(surface["--surface-border-width"]);
    expect(tokens["--shadow-pop"]).toBe(surface["--shadow-pop"]);
  });
});

describe("the optional palette roles", () => {
  it("fall back to the field they split from, so a palette without them resolves as before", () => {
    const vars = resolveTheme(THEME, "light");
    expect(vars["--input"]).toBe(THEME.light.border);
    expect(vars["--primary-ink"]).toBe(THEME.light.accent);
  });

  it("give --input and --primary-ink their own colours when a palette names them", () => {
    const vars = resolveTheme({ ...THEME, light: { ...THEME.light, input: "#888", accentInk: "#06c" } }, "light");
    expect(vars["--input"]).toBe("#888");
    expect(vars["--border"]).toBe(THEME.light.border);
    expect(vars["--primary-ink"]).toBe("#06c");
    expect(vars["--primary"]).toBe(THEME.light.accent);
  });

  it("keep accentFg as the destructive label, unless a named ink says accentFg is only for a pale fill", () => {
    expect(resolveTheme(THEME, "light")["--destructive-foreground"]).toBe(THEME.light.accentFg);
    // Alaya Lab light: its ink `#06323d` on `#c0392b` was 2.52:1 on Delete Account and its kin.
    const alaya = BUILTIN_THEMES.find((theme) => theme.id === "alaya-lab")!;
    const v = resolveTheme(alaya, "light");
    expect(v["--destructive-foreground"]).toBe("#ffffff");
    const label = parseColor(v["--destructive-foreground"]!)!;
    const fill = parseColor(v["--destructive"]!)!;
    expect(contrastRatio(label, fill)).toBeGreaterThanOrEqual(4.5);
    // And hovered, where `ui/button.tsx` mixes the fill 12% towards black.
    expect(contrastRatio(label, composite({ r: 0, g: 0, b: 0 }, 1 - BUTTON_HOVER_DARKEN, fill))).toBeGreaterThanOrEqual(4.5);
  });

  it("pick the destructive label on the worse of rest and hover, and leave a translucent red alone", () => {
    const inked = { ...THEME.light, accentInk: "#06c", accentFg: "#06323d" };
    // Black reads better at rest (4.68) but falls to 3.80 on the darkened hover; white's worst is higher.
    expect(resolveTheme({ ...THEME, light: { ...inked, err: "#bf5656" } }, "light")["--destructive-foreground"]).toBe("#ffffff");
    // What a 20%-opaque red composites to depends on what is under the button: not measurable here.
    expect(resolveTheme({ ...THEME, light: { ...inked, err: "#c0392b33" } }, "light")["--destructive-foreground"]).toBe("#06323d");
  });

  it("paint list rows with the foreground washes they always had, until a palette names a wash", () => {
    // Exactly what Tailwind compiled `hover:bg-foreground/[0.08]` and `bg-foreground/[0.16]` to.
    const plain = resolveTheme(THEME, "light");
    expect(plain["--row-hover"]).toBe("color-mix(in oklab, var(--foreground) 8%, transparent)");
    expect(plain["--row-selected"]).toBe("color-mix(in oklab, var(--foreground) 16%, transparent)");
    // With one: the measured hover, and the current row at twice its strength.
    // Alaya Lab's wash until it took Gear Zero's neutral rows (2026-10-28), on its old page colours.
    const tinted = resolveTheme({ ...THEME, light: { ...THEME.light, bg: "#f5f9fa", surface: "#ffffff", wash: "#27a6c0" } }, "light");
    expect(tinted["--row-hover"]).toBe("#27a6c01f");
    expect(tinted["--row-selected"]).toBe("#27a6c03e");
  });
});

describe("the font weight tokens", () => {
  it("are Tailwind's own for a theme that sets none, so switching away from one resets them", () => {
    expect(resolveWeights({})).toEqual({
      "--font-weight-normal": "400",
      "--font-weight-medium": "500",
      "--font-weight-semibold": "600",
      "--font-weight-bold": "700",
    });
  });

  it("take a theme's weights, leaving the ones it does not name at the default", () => {
    const vars = resolveTheme({ ...THEME, weights: { normal: 250, medium: 400 } }, "dark");
    expect(vars["--font-weight-normal"]).toBe("250");
    expect(vars["--font-weight-medium"]).toBe("400");
    expect(vars["--font-weight-semibold"]).toBe("600");
  });
});
