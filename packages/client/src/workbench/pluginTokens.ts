/**
 * The design tokens a plugin frame is handed, as data.
 *
 * A frame is a `sandbox="allow-scripts"` iframe with no `allow-same-origin` -- an opaque origin, so
 * CSS custom properties do not cross into it and it can read none of this page. It used to bring a
 * *copy* of the host's palette (the bundled frames ship their own `--background`, `--foreground` and
 * so on), which is why a plugin frame looks like a screenshot of an older CADRE. This module is the
 * other answer: read the resolved values off the document and send them, so the frame writes the
 * host's real values into its own stylesheet.
 *
 * # Why the values are read from the document rather than from the chosen theme
 *
 * Because the document is where they are *resolved*, and reading anything upstream would mean
 * re-deriving two things the document already knows. `theme/resolve.ts` emits some tokens as
 * `color-mix(in srgb, var(--foreground) …, …)` when a palette cannot be parsed
 * (`theme/contrast.ts`), and a frame handed that string would have to resolve a reference to a
 * token it was not given. The document is also the only place that sees **every** writer: the
 * first-paint block in `styles.css`, the theme engine (`theme/apply.ts`), a plugin theme, a
 * platform theme import. A reader keyed on a store field would see one of those.
 *
 * # Why the token list is a written-out table and not a scan
 *
 * A frame must not be handed the host's whole computed style. This is a **read** of the palette,
 * deliberately narrow: named tokens, and only the ones `docs/design-system.md` tells a component to
 * use. `--scrollbar-*` and `--cadre-editor-seam` are host chrome a frame has no use for, and a
 * blanket copy would make every future token a silent addition to a public contract. The table is
 * a subset of `styles.css`'s, and `pluginTokens.test.ts` holds it to that.
 */

/**
 * The resolved tokens, as the host sends them. Every field is optional and every map is open: this
 * is data a frame *may* use, and a token this build does not carry is absent rather than empty, so
 * a frame can tell "not provided" from "deliberately blank" and keep its own fallback.
 *
 * Declared here rather than in `@cadre/protocol` because the whole bridge wire is client-side --
 * plugin traffic rides a `MessagePort`, never the protocol unions (a new union member would be a
 * `PROTOCOL_VERSION` bump that refuses every older peer). Same reason `PluginBridgeInit` lives in
 * `pluginBridge.ts`.
 */
export interface PluginFrameTokens {
  /** Which mode the values were resolved for, so a frame can key its own two-mode CSS off one field. */
  readonly mode: "light" | "dark";
  /** CSS custom property name (without the leading `--`) to its resolved value. */
  readonly colors: Readonly<Record<string, string>>;
  /** Radii, the control height and the row padding. */
  readonly shape: Readonly<Record<string, string>>;
  /** The three font stacks: `font-display`, `font-body`, `font-mono`. */
  readonly fonts: Readonly<Record<string, string>>;
  /** The type scale, by the Tailwind class name a component writes. */
  readonly type: Readonly<Record<string, { readonly size: string; readonly lineHeight: string }>>;
  /** The focus ring's colour travels in `colors.ring`; this is the `--ring-style` that gates it. */
  readonly ringStyle?: string;
}

/**
 * The colour tokens, and what they mean. The names are the CSS custom properties verbatim, so a
 * frame writes `var(--background)` against the value it was sent and the two cannot drift.
 */
const COLOR_TOKENS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-foreground",
  "border",
  "input",
  "divider",
  "ring",
  "color-ok",
  "color-warn",
] as const;

/** The shape tokens: radii, the control height, the row padding a themed density sets. */
const SHAPE_TOKENS = ["radius", "radius-sm", "radius-lg", "control-h", "row-py"] as const;

/** The three font stacks, which the user sets separately from the theme (`store.fonts`). */
const FONT_TOKENS = ["font-display", "font-body", "font-mono"] as const;

/**
 * The type scale: the class name a component writes, and the two custom-property-free values that
 * back it (`tailwind.config.js`'s `fontSize`). `text-base`/`text-lg` are Tailwind's own defaults and
 * are included so a frame has the whole documented scale rather than the bottom half of it.
 */
const TYPE_SCALE: Readonly<Record<string, readonly [string, string]>> = {
  "2xs": ["0.6875rem", "1rem"],
  xs: ["0.75rem", "1rem"],
  sm: ["0.875rem", "1.25rem"],
  base: ["1rem", "1.5rem"],
  lg: ["1.125rem", "1.75rem"],
};

/**
 * The one value that is not a custom property: the ring's *style*, which travels with the ring
 * because a colour alone is not a focus ring. All three built-in themes suppress the browser's own
 * ring in favour of `outline: 2px var(--ring-style, solid) var(--ring)`, and `--ring-style: auto`
 * is a contrast verdict meaning "the colour is not visible here, let the browser draw one". A frame
 * given only `--ring` would draw a ring that is invisible exactly where the host decided it would
 * be -- so both travel, and the frame reproduces the same gating.
 */
const RING_STYLE_TOKEN = "ring-style";

/** Read one custom property off an element, trimmed, or `undefined` when it is unset or empty. */
function readToken(computed: CSSStyleDeclaration, name: string): string | undefined {
  const value = computed.getPropertyValue(`--${name}`).trim();
  return value.length > 0 ? value : undefined;
}

/**
 * The tokens as they stand right now, resolved against `root` (the document element by default).
 *
 * Absent when there is no document to read (a headless test), and every field is optional: a token
 * the document does not carry is left out rather than sent as an empty string, so a frame can tell
 * "not provided" from "deliberately empty" and fall back to its own value. `styles.css` is the one
 * source that declares all of them, and `theme/apply.ts` rewrites them, so a partial answer means
 * the reader ran before first paint rather than that the token does not exist.
 */
export function readPluginFrameTokens(
  root?: HTMLElement,
  getComputedStyleFn?: (element: Element) => CSSStyleDeclaration,
): PluginFrameTokens | undefined {
  if (typeof getComputedStyleFn !== "function" && typeof getComputedStyle !== "function") return undefined;
  const read = getComputedStyleFn ?? getComputedStyle;
  const element = root ?? (typeof document === "undefined" ? undefined : document.documentElement);
  if (element === undefined) return undefined;
  const computed = read(element);

  const colors: Record<string, string> = {};
  for (const name of COLOR_TOKENS) {
    const value = readToken(computed, name);
    if (value !== undefined) colors[name] = value;
  }
  const shape: Record<string, string> = {};
  for (const name of SHAPE_TOKENS) {
    const value = readToken(computed, name);
    if (value !== undefined) shape[name] = value;
  }
  const fonts: Record<string, string> = {};
  for (const name of FONT_TOKENS) {
    const value = readToken(computed, name);
    if (value !== undefined) fonts[name] = value;
  }
  const type = Object.fromEntries(
    Object.entries(TYPE_SCALE).map(([name, [size, lineHeight]]) => [name, { size, lineHeight }]),
  );

  return {
    mode: element.classList.contains("dark") ? "dark" : "light",
    colors,
    shape,
    fonts,
    type,
    ringStyle: readToken(computed, RING_STYLE_TOKEN),
  };
}

/** The names this module reads, for the test that holds the table to `styles.css`. */
export const PLUGIN_FRAME_TOKEN_NAMES = {
  colors: COLOR_TOKENS,
  shape: SHAPE_TOKENS,
  fonts: FONT_TOKENS,
  type: Object.keys(TYPE_SCALE),
} as const;

/**
 * Watch the host document for a theme or locale change, and tell `onChange` which of the two it was.
 *
 * The same observation `watchWorkbenchTheme` makes, for the same reason: `theme/apply.ts` rewrites
 * the tokens as inline custom properties on `<html>` and toggles `data-mode`/`.dark` there, and it
 * is reached from the mode setting, a user theme, a plugin theme and a platform import -- one
 * observer on that element covers all of them, while a `themeId` dependency would cover one.
 *
 * `lang` is on the same element (`i18n/index.ts`'s `applyLocale` is its only writer after boot), so
 * one observer covers both and the two cannot be told apart from the mutation record -- hence the
 * `onChange` argument, which compares the values the caller last saw.
 *
 * **The mutation is coalesced but the read is not deferred.** `applyTheme` sets one property per
 * token, so a theme switch is dozens of records for one palette; the microtask collapses them. What
 * is deliberately *not* done is reading the tokens inside the observer callback: the frame re-reads
 * at push time (`pushTokens`), which is after the whole write has landed.
 */
export function watchPluginFrameTheme(
  onChange: (change: "theme" | "locale") => void,
): () => void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return () => {};
  const root = document.documentElement;
  let lastLang = root.lang;
  let themeQueued = false;
  const observer = new MutationObserver((records) => {
    let styleChanged = false;
    for (const record of records) {
      if (record.attributeName === "lang") {
        if (root.lang !== lastLang) {
          lastLang = root.lang;
          onChange("locale");
        }
      } else {
        styleChanged = true;
      }
    }
    if (!styleChanged || themeQueued) return;
    themeQueued = true;
    queueMicrotask(() => {
      themeQueued = false;
      onChange("theme");
    });
  });
  observer.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-mode", "lang"] });
  return () => observer.disconnect();
}
