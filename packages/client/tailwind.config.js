/**
 * The palette bridge between the theme layer and Tailwind.
 *
 * ## Why these are functions and not `"var(--x)"` strings
 *
 * They used to be strings, and that made **every alpha modifier in this project compile to
 * nothing**. Tailwind 3 resolves `bg-accent/60` by parsing the token's value and re-emitting it
 * with an alpha channel (`util/withAlphaVariable.js`); `var(--accent)` is not a colour it can
 * parse, so `withAlphaValue` returned its `defaultValue` - which the modifier path calls with
 * *undefined* - and the utility was dropped **without a rule and without a warning**. Not a
 * transparent colour, not a fallback: `dist/assets/*.css` simply had no `.hover\:bg-accent\/60`
 * selector in it. Sixteen call sites were dead CSS, including the only hover feedback on a chat
 * row and the only hover state on a primary button. It was noticed and documented locally at
 * least four times (`transcript/parts.tsx`, `markdown/Markdown.tsx`, `SessionPanel.tsx`,
 * `SessionViewSwitch.tsx`) and worked around each time instead of fixed.
 *
 * A theme colour may also be a **function**, and Tailwind hands it the alpha it wants. That is the
 * seam this uses.
 *
 * ## Why `color-mix()` and not shadcn's channel triples
 *
 * The usual fix on Tailwind 3 is to store channels (`--accent: 240 240 243`) and write
 * `rgb(var(--accent) / <alpha-value>)`. Rejected here, because the tokens are not ours to
 * reformat: they are written at runtime by `theme/resolve.ts` from a **user-supplied** palette
 * whose schema accepts any CSS colour string (`theme/schema.ts`), and they are read back and
 * re-parsed by `workbench/theme.ts` to build the VS Code theme. Channel triples would mean
 * (a) every palette colour must be parsed to channels before it can be a token at all, so any
 * notation our parser does not know - and `oklab()`, `lab()`, `color()` are all valid CSS today -
 * turns from "works, the browser understands it" into `rgb(color(display-p3 1 0 0) / 1)`, which is
 * invalid CSS and paints *nothing*; and (b) a translucent palette colour could no longer be
 * expressed at all. `color-mix()` keeps the token exactly as the palette wrote it.
 *
 * The failure mode also differs in the right direction. If an engine lacks `color-mix()` the
 * declaration is dropped and that one alpha state is missing - today's behaviour, no worse. A
 * broken channel triple takes the *base* colour down with it.
 *
 * `in srgb` rather than `in oklab`: no round trip through another space, so for an opaque token the
 * result is bit-identical to `rgb(<colour> / <alpha>)`.
 *
 * ## One semantic difference from Tailwind 3, stated because it is a choice
 *
 * Tailwind 3 *replaces* a colour's alpha (`formatColor({ ...parsed, alpha })`). Mixing with
 * `transparent` **multiplies** it. Identical for an opaque token, which every built-in palette uses;
 * different for a translucent one, where `bg-primary/90` on a `rgb(20 40 60 / 0.5)` primary lands at
 * 0.45 rather than 0.9. Multiplying is kept, for three reasons: it is what **Tailwind 4** does
 * (`color-mix(in oklab, var(--color) 90%, transparent)`), it is the reading that composes - "90% of
 * whatever this colour is" stays meaningful when the colour is itself a wash - and the alternative
 * that replaces alpha is channel triples, which cannot express a translucent token at all. For
 * reference, the behaviour being replaced emitted *no rule* for either case.
 *
 * @param {string} name the custom property, e.g. `--accent`
 */
function paletteToken(name) {
  const color = `var(${name})`;
  const mix = (percentage) => `color-mix(in srgb, ${color} ${percentage}, transparent)`;
  /**
   * `opacityValue` is Tailwind's, and it arrives in four shapes:
   *
   * - **undefined** - `toColorValue()`, i.e. a utility with no modifier at all. Emit the token.
   * - **a number** - `bg-accent/60` gives `"0.6"` off the opacity scale, `bg-accent/[0.08]` gives
   *   `"0.08"` through the arbitrary-modifier path, and a gradient's implicit transparent stop gives
   *   `0`. This is the case that was broken for the whole life of the project.
   * - **a percentage** - `bg-accent/[50%]`, which CSS accepts as an alpha and Tailwind passes
   *   through verbatim. Used by nobody here, but *dropping* it would be the same silent-no-op defect
   *   this file exists to remove, so it is handled rather than left as a trap.
   * - **`var(--tw-bg-opacity, 1)`** - the legacy `bg-opacity-*` plumbing, which Tailwind wires up
   *   for every colour utility whether or not the class is used. This one is deliberately **not**
   *   honoured: emitting a mix here would put a `color-mix()` in *every* colour declaration in the
   *   bundle to serve `bg-opacity-50`, which nothing in this app writes and which never worked on
   *   these tokens anyway. The bare token is exactly what shipped before.
   *
   * Anything else - `/[var(--a)]`, `/[calc(...)]` - is wrapped in a `calc()` so the author's value
   * still reaches the declaration. Same principle: a modifier that compiles to a no-op is worse
   * than one that compiles to something a browser can reject visibly.
   */
  return ({ opacityValue } = {}) => {
    if (opacityValue === undefined) return color;
    const raw = String(opacityValue).trim();
    if (/^var\(--tw-[\w-]*opacity/.test(raw)) return color;
    const numeric = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(raw);
    if (!numeric) return mix(`calc(${raw} * 100%)`);
    const alpha = numeric[2] === "%" ? Number(numeric[1]) / 100 : Number(numeric[1]);
    if (!Number.isFinite(alpha) || alpha >= 1) return color;
    // `toFixed` because 0.6 * 100 is 60.00000000000001, and a percentage that long is noise in
    // every diff of the built CSS.
    return mix(`${Number((alpha * 100).toFixed(4))}%`);
  };
}

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ["class"],
  /**
   * Test files are excluded (a leading `!` is a fast-glob negation, verified against this version).
   * Tailwind's extractor cannot tell a `className` from a string in an assertion, so without this
   * `src/styles.test.ts` - which necessarily *names* utility classes in order to check them -
   * injects rules for them into the shipped stylesheet. A test should not be able to add CSS to the
   * product.
   */
  content: ["./index.html", "./src/**/*.{ts,tsx}", "!./src/**/*.test.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        background: paletteToken("--background"),
        foreground: paletteToken("--foreground"),
        card: { DEFAULT: paletteToken("--card"), foreground: paletteToken("--card-foreground") },
        popover: { DEFAULT: paletteToken("--popover"), foreground: paletteToken("--popover-foreground") },
        primary: { DEFAULT: paletteToken("--primary"), foreground: paletteToken("--primary-foreground") },
        secondary: { DEFAULT: paletteToken("--secondary"), foreground: paletteToken("--secondary-foreground") },
        muted: { DEFAULT: paletteToken("--muted"), foreground: paletteToken("--muted-foreground") },
        accent: { DEFAULT: paletteToken("--accent"), foreground: paletteToken("--accent-foreground") },
        destructive: {
          DEFAULT: paletteToken("--destructive"),
          foreground: paletteToken("--destructive-foreground"),
        },
        border: paletteToken("--border"),
        divider: paletteToken("--divider"),
        input: paletteToken("--input"),
        ring: paletteToken("--ring"),
        ok: paletteToken("--color-ok"),
        warn: paletteToken("--color-warn"),
      },
      borderRadius: { lg: "var(--radius-lg)", md: "var(--radius)", sm: "var(--radius-sm)" },
      fontFamily: { display: "var(--font-display)", sans: "var(--font-body)", mono: "var(--font-mono)" },
      height: { control: "var(--control-h)" },
      maxWidth: { tab: "var(--tab-max-width)", chat: "var(--chat-measure)" },
      /*
        **The one size below Tailwind's scale, and the floor.** Before this the app wrote its small
        text as five arbitrary pixel sizes - `text-[8px]` through `text-[12px]`, 184 call sites - so
        "a caption" had no single answer and the smallest of them sat well under what a reader can
        take in at 100% scaling. `2xs` is 11px on a 16px line: every badge, timestamp, eyebrow and
        piece of row metadata uses it, and nothing in the product is smaller
        except avatar initials, which scale with the avatar itself (`Avatar.tsx`).

        Explanatory, error and path text - anything a user reads to make a decision - is `text-xs`
        or larger, not `2xs`. `src/design-tokens.test.ts` fails on a new arbitrary pixel size, so
        the scale stays the scale. See docs/design-system.md.
      */
      fontSize: { "2xs": ["0.6875rem", { lineHeight: "1rem" }] },
      /*
        `@tailwindcss/typography`, driven by **this app's tokens rather than by `prose-invert`.**

        The plugin ships a light palette and a `prose-invert` modifier for dark, which is a two-mode
        model. CADRE has runtime themes: `theme/resolve.ts` writes the custom properties below at
        run time and there are six built-in theme/mode pairs, so a component that picked one of two
        prose palettes would be right in two of them. Every `--tw-prose-*` is therefore pointed at
        the token that already carries the answer, and the plugin follows the theme for free —
        including a theme nobody has written yet.

        `pre` is deliberately transparent. Prose paints fenced code on its own near-black, which is
        a *third* surface on top of the two the app has, and it would be the wrong one on a filled
        chat bubble. `Markdown.tsx` keeps supplying `codeSurface`, which already knows which of the
        two surfaces the fence is sitting on.
      */
      typography: {
        DEFAULT: {
          css: {
            "--tw-prose-body": "var(--foreground)",
            "--tw-prose-headings": "var(--foreground)",
            "--tw-prose-lead": "var(--muted-foreground)",
            "--tw-prose-links": "var(--primary)",
            "--tw-prose-bold": "var(--foreground)",
            "--tw-prose-counters": "var(--muted-foreground)",
            "--tw-prose-bullets": "var(--border)",
            "--tw-prose-hr": "var(--border)",
            "--tw-prose-quotes": "var(--muted-foreground)",
            "--tw-prose-quote-borders": "var(--border)",
            "--tw-prose-captions": "var(--muted-foreground)",
            "--tw-prose-code": "var(--foreground)",
            "--tw-prose-pre-code": "var(--foreground)",
            "--tw-prose-pre-bg": "transparent",
            "--tw-prose-th-borders": "var(--border)",
            "--tw-prose-td-borders": "var(--border)",
          },
        },
      },
    },
  },
  plugins: [
    require("@tailwindcss/typography"),
    require("tailwindcss-animate"),
    /*
      `any-pointer-coarse:` -- Tailwind 4 ships this variant, Tailwind 3 does not, and a row action
      that is revealed by `group-hover` needs it: a touch device never hovers, so an `opacity-0`
      control stays invisible there while remaining perfectly tappable. That is the worst of both, an
      affordance you can hit only by already knowing it is there.

      **`any-pointer`, not `pointer`.** `pointer` describes only the *primary* input, so a touchscreen
      laptop driven mainly by its trackpad reports `pointer: fine` -- and would have kept the exact
      invisible-but-tappable button this exists to prevent, on the one class of device where both
      inputs are in reach. `any-pointer: coarse` asks the question actually being asked: is there a
      coarse pointer available at all. The cost is that such a laptop paints the control even while
      the mouse is in use, which is a visible extra glyph rather than an unreachable action.

      Named as Tailwind 4 names it, so the call sites survive that upgrade unchanged.
    */
    require("tailwindcss/plugin")(({ addVariant }) => {
      addVariant("any-pointer-coarse", "@media (any-pointer: coarse)");
    }),
  ],
};
