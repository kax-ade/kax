/**
 * CADRE token -> VS Code colour id.
 *
 * Before the views cutover only the editor was VS Code's, so seven editor ids
 * were enough. Now the sidebar, the tab bar, the trees, the menus and the
 * quick-pick are all workbench chrome, and every id left unmapped falls back to
 * the base `vs`/`vs-dark` palette - which is how you get a white sidebar in dark
 * mode next to a dark rail. The list below is therefore the *chrome* CADRE owns,
 * not a full theme: anything not mounted (status bar, panel, activity bar) is
 * deliberately absent.
 */
const COLOR_MAP: ReadonlyArray<readonly [string, string]> = [
  ["--background", "editor.background"],
  ["--background", "tab.activeBackground"],
  ["--background", "breadcrumb.background"],
  ["--foreground", "foreground"],
  ["--foreground", "editor.foreground"],
  ["--foreground", "sideBar.foreground"],
  ["--foreground", "tab.activeForeground"],
  ["--foreground", "list.activeSelectionForeground"],
  ["--foreground", "list.hoverForeground"],
  ["--card", "sideBar.background"],
  ["--card", "sideBarSectionHeader.background"],
  ["--card", "editorGroupHeader.tabsBackground"],
  ["--card", "editorGroupHeader.noTabsBackground"],
  ["--card", "tab.inactiveBackground"],
  ["--muted-foreground", "editorLineNumber.foreground"],
  ["--muted-foreground", "descriptionForeground"],
  ["--muted-foreground", "sideBarTitle.foreground"],
  ["--muted-foreground", "tab.inactiveForeground"],
  ["--accent", "editor.selectionBackground"],
  ["--primary", "editorCursor.foreground"],
  ["--primary", "focusBorder"],
  ["--primary", "tab.activeBorderTop"],
  ["--popover", "editorWidget.background"],
  ["--popover", "menu.background"],
  ["--popover", "quickInput.background"],
  ["--popover", "dropdown.background"],
  ["--popover-foreground", "menu.foreground"],
  ["--popover-foreground", "quickInput.foreground"],
  ["--border", "editorWidget.border"],
  ["--border", "sideBar.border"],
  ["--border", "sideBarSectionHeader.border"],
  ["--border", "editorGroupHeader.tabsBorder"],
  ["--border", "editorGroup.border"],
  ["--border", "tab.border"],
  ["--border", "menu.border"],
  ["--border", "widget.border"],
  ["--border", "panel.border"],
];

/**
 * The list ids, which are a *wash* of a token rather than a token.
 *
 * These three used to be `--accent`, and that made every one of them invisible:
 * `resolveTheme` defines `--accent` as `p.surface`, the same value it gives
 * `--card`, and `--card` is `sideBar.background`. So a hovered row, a selected
 * row and the sidebar behind them were all one colour, and the Explorer had no
 * selection feedback at all - which is nothing like VS Code, where the selected
 * row is the most obvious thing in the tree.
 *
 * A wash of a palette colour rather than a fixed grey (VS Code's own `#2a2d2e` /
 * `#e8e8e8`) because CADRE themes are user-supplied: an opaque colour picked for
 * one palette is wrong for the next. Alphas are ordered hover < inactive
 * selection < active selection, the same ranking VS Code's built-ins use, so a
 * selected row still reads as selected while the pointer is somewhere else.
 *
 * The wash stays **translucent** rather than being flattened to an opaque colour,
 * even though `selectionWash` composites it to measure it: these ids paint over
 * every list in the workbench, and the quick input's rows sit on `--popover`
 * rather than on the sidebar. One translucent value is right on both surfaces;
 * one opaque value can only be right on the one it was mixed for.
 *
 * `list.activeSelectionForeground` and `list.hoverForeground` stay `--foreground`
 * (see above), which is the other reason `--primary` is not the first choice
 * here: a saturated fill would need its own contrasting foreground.
 */
const SELECTION_IDS: ReadonlyArray<readonly [string, number]> = [
  ["list.hoverBackground", 0.08],
  ["list.inactiveSelectionBackground", 0.12],
  ["list.activeSelectionBackground", 0.16],
];

/**
 * Palette tokens a selection wash may be drawn from, best first.
 *
 * `--foreground` is the one that is right by construction for a sane palette: it
 * is the colour already guaranteed to be legible against the surface, so a wash
 * of it moves in the right direction and by the right amount. The rest exist for
 * palettes where it is not - see `selectionWash`.
 */
const SELECTION_SOURCES = ["--foreground", "--primary", "--muted-foreground"] as const;

/**
 * How much the composited selection must differ from the sidebar behind it.
 *
 * A contrast ratio, on the same 1..21 scale as the text one, but a *separation*
 * threshold rather than a legibility one: a selected row is a fill, not text on
 * a background, and 4.5:1 between a selection and its surface would be a slab of
 * colour nothing like VS Code's own tree. 1.2 is calibrated against the three
 * built-in palettes, whose 12% wash lands at 1.28 (light) and 1.37 (dark) - so
 * this floor changes nothing for a normal theme and only engages for one whose
 * foreground has collapsed onto its surface.
 */
const MIN_SELECTION_CONTRAST = 1.2;

/**
 * Multipliers tried on the three alphas, together, before giving up on a source.
 *
 * Applied to all three at once so the hover < inactive < active ranking survives:
 * scaling them independently could make a hover row darker than the selection
 * underneath the pointer. The floor is checked against the *middle* level, which
 * is the one that has to stay visible when focus is elsewhere; hover is allowed
 * to stay subtler, exactly as VS Code's own is.
 */
const SELECTION_SCALES = [1, 1.5, 2, 2.75] as const;

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * A CSS colour, as 0..255 channels plus alpha, or undefined for a form this does
 * not understand.
 *
 * The palette schema is deliberately permissive - `Color` is any non-empty
 * string, documented as "hex or oklch(...)" (`theme/schema.ts`) - and a value
 * this cannot read is not a reason to guess. But *dropping* one is not free
 * either: it used to fall the list ids back to the base `vs`/`vs-dark` greys,
 * which are unrelated to a user's sidebar and may be indistinguishable from it,
 * so an `oklch(...)` palette silently lost the visible-selection fix. Hence the
 * four notations a hand-written theme actually uses. Anything else (a named
 * colour, `color-mix()`, `lab()`) still returns undefined, and the caller says
 * what it does about that.
 */
function parseColor(input: string): Rgba | undefined {
  const value = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
      a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
    };
  }
  const call = /^(rgba?|hsla?|oklch)\(([^)]*)\)$/.exec(value);
  if (!call) return undefined;
  // One grammar for both the legacy comma form and the CSS Color 4 space form,
  // including the `/ alpha` slash. Percentages are resolved by the reader below.
  const parts = call[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  const num = (raw: string | undefined, scale = 1): number | undefined => {
    if (raw === undefined) return undefined;
    // `deg` because `oklch(0.9 0.02 250deg)` is the same colour as `250`; every
    // other dimension in these notations is unitless or a percentage.
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(%|deg)?$/.exec(raw);
    if (!match) return undefined;
    const magnitude = Number(match[1]);
    return match[2] === "%" ? (magnitude / 100) * scale : magnitude;
  };
  const alpha = parts.length > 3 ? num(parts[3], 1) : 1;
  if (alpha === undefined) return undefined;
  const a = Math.min(Math.max(alpha, 0), 1);
  const kind = call[1]!;
  if (kind === "rgb" || kind === "rgba") {
    const [r, g, b] = [num(parts[0], 255), num(parts[1], 255), num(parts[2], 255)];
    if (r === undefined || g === undefined || b === undefined) return undefined;
    return { r, g, b, a };
  }
  if (kind === "hsl" || kind === "hsla") {
    const [h, s, l] = [num(parts[0]), num(parts[1], 100), num(parts[2], 100)];
    if (h === undefined || s === undefined || l === undefined) return undefined;
    return { ...hslToRgb(h, s / 100, l / 100), a };
  }
  const [lightness, chroma, hue] = [num(parts[0], 1), num(parts[1], 0.4), num(parts[2])];
  if (lightness === undefined || chroma === undefined || hue === undefined) return undefined;
  // CSS clamps both: a negative chroma is zero, not chroma in the opposite hue, and lightness
  // outside 0..1 is the nearest of black and white.
  return { ...oklchToRgb(Math.min(Math.max(lightness, 0), 1), Math.max(chroma, 0), hue), a };
}

function hslToRgb(hue: number, s: number, l: number): { r: number; g: number; b: number } {
  const h = ((hue % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * Math.min(Math.max(s, 0), 1);
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0]
    : h < 120 ? [x, c, 0]
    : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c]
    : h < 300 ? [x, 0, c]
    : [c, 0, x];
  return { r: (r! + m) * 255, g: (g! + m) * 255, b: (b! + m) * 255 };
}

/** sRGB transfer function, linear light -> 0..255. Out-of-gamut channels are clipped. */
function encodeChannel(linear: number): number {
  const v = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(Math.max(linear, 0), 1 / 2.4) - 0.055;
  return Math.min(Math.max(v, 0), 1) * 255;
}

/**
 * Oklch -> sRGB, by the CSS Color 4 matrices (oklch -> oklab -> LMS -> linear
 * sRGB). Out-of-gamut colours are clipped per channel rather than gamut-mapped:
 * this feeds a translucent wash whose job is to be *visible*, and the few tenths
 * of a percent a proper mapping would recover are not worth the algorithm.
 */
function oklchToRgb(l: number, c: number, hue: number): { r: number; g: number; b: number } {
  const h = (hue * Math.PI) / 180;
  const a = c * Math.cos(h);
  const b = c * Math.sin(h);
  const lms = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((value) => value ** 3) as [number, number, number];
  return {
    r: encodeChannel(4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2]),
    g: encodeChannel(-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2]),
    b: encodeChannel(-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2]),
  };
}

/** A parsed colour back as `#RRGGBB` or `#RRGGBBAA`, which is all VS Code parses. */
function toHex({ r, g, b, a }: Rgba): string {
  const byte = (value: number) => Math.round(Math.min(Math.max(value, 0), 255)).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}${a >= 1 ? "" : byte(a * 255)}`;
}

/** WCAG relative luminance. */
function luminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const channel = (value: number) => {
    const c = Math.min(Math.max(value, 0), 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/**
 * The channels a colour is emitted with, so a contrast measured here is a
 * contrast of the value that ships. `toHex` rounds to bytes, and a pair that
 * clears a floor before rounding can fall under it after.
 */
function quantize(color: Rgba | undefined): Rgba | undefined {
  return color && { ...color, r: Math.round(color.r), g: Math.round(color.g), b: Math.round(color.b) };
}

/**
 * `source` painted over `surface` at `alpha`, as the opaque colour that results.
 * `alpha` is the **effective** coverage - the source's own translucency is
 * already folded in by the caller.
 */
function composite(source: Rgba, alpha: number, surface: Rgba): { r: number; g: number; b: number } {
  const weight = Math.min(Math.max(alpha, 0), 1);
  return {
    r: source.r * weight + surface.r * (1 - weight),
    g: source.g * weight + surface.g * (1 - weight),
    b: source.b * weight + surface.b * (1 - weight),
  };
}

/**
 * The three list washes, chosen so a selected row is visible **against this
 * palette's own sidebar**.
 *
 * The version this replaces washed `--foreground` at a fixed 8/12/16% and called
 * that correct for any pair by construction. It is not: a wash is only visible
 * to the extent the two colours differ, so a palette whose `fg` sits near its
 * `surface` reproduces the exact bug this code was written to fix - an Explorer
 * with no selection feedback - and reaches it through configuration rather than
 * through a code change. So the pair is measured, not assumed.
 *
 * The ladder is **source outermost**: each source is tried at every scale before
 * the next source is considered, because a stronger wash of the palette's own
 * foreground is a better answer than a faint wash of some other colour - the
 * alternatives are alternatives to a colour that did not work, not improvements
 * on one that did. So:
 *
 * 1. `--foreground` at the base alphas. Every normal palette stops on this line,
 *    with exactly the values this shipped with.
 * 2. `--foreground` at larger alphas, when it is in the right direction but too
 *    close to the surface to carry an 8% wash.
 * 3. `--primary`, then `--muted-foreground`, the same way.
 * 4. Black or white, whichever is further from the surface. Not a palette colour
 *    and deliberately so: it is the only source that cannot itself collapse, and
 *    a neutral wash is what VS Code's own fixed greys are. Reaching it means the
 *    palette had nothing to offer, which is a statement about the palette.
 *
 * With no readable surface there is nothing to measure against, so the base wash
 * of `--foreground` is emitted unchecked - the pre-existing behaviour, and the
 * only honest one when the sidebar colour is unknown.
 */
function selectionWash(read: (token: string) => string): Record<string, string> {
  // The source's own alpha **multiplies** rather than being overwritten: `alpha`
  // is the strength of a wash, so an already-translucent foreground has to end
  // up fainter than an opaque one, not as strong.
  const washAlpha = (source: Rgba, alpha: number, scale: number) => Math.min(alpha * scale, 1) * source.a;
  const emit = (source: Rgba, scale: number): Record<string, string> =>
    Object.fromEntries(
      SELECTION_IDS.map(([id, alpha]) => [id, toHex({ ...source, a: washAlpha(source, alpha, scale) })]),
    );

  const surface = quantize(parseColor(read("--card").trim()));
  const fallback = parseColor(read("--foreground").trim());
  if (!surface) return fallback ? emit(fallback, 1) : {};

  const sources = SELECTION_SOURCES.map((token) => quantize(parseColor(read(token).trim()))).filter(
    (color): color is Rgba => color !== undefined,
  );
  // Black or white, whichever the surface is further from.
  const black: Rgba = { r: 0, g: 0, b: 0, a: 1 };
  const white: Rgba = { r: 255, g: 255, b: 255, a: 1 };
  const extreme = contrast(black, surface) >= contrast(white, surface) ? black : white;
  const [, checked] = SELECTION_IDS[1]!;
  for (const source of [...sources, extreme]) {
    for (const scale of SELECTION_SCALES) {
      // Measured on the value that will actually be **emitted**: `toHex` rounds
      // both the channels and the alpha to bytes, and a pair that clears the
      // floor by a hair before rounding can fall under it afterwards. `quantize`
      // above does the channels; this does the alpha.
      const alpha = Math.round(washAlpha(source, checked, scale) * 255) / 255;
      if (contrast(composite(source, alpha, surface), surface) >= MIN_SELECTION_CONTRAST) {
        return emit(source, scale);
      }
    }
  }
  return emit(extreme, SELECTION_SCALES[SELECTION_SCALES.length - 1]!);
}

/**
 * Read resolved values, never the `var()` strings - Monaco cannot parse those.
 * An empty value means the token was read before theme/apply.ts wrote the root;
 * emit nothing rather than an invalid colour.
 *
 * Mapped values are normalised to hex where they can be: VS Code's theme reader
 * is `Color.fromHex`, which understands nothing else, so an `oklch()` palette
 * would otherwise be dropped id by id and fall back to the base `vs`/`vs-dark`
 * chrome. A value `parseColor` cannot read is passed through untouched rather
 * than dropped - that is what shipped, and it is right for any notation VS Code
 * grows before this function does.
 */
export function buildThemeColors(read: (token: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [token, id] of COLOR_MAP) {
    const value = read(token).trim();
    if (!value) continue;
    const parsed = parseColor(value);
    out[id] = parsed ? toHex(parsed) : value;
  }
  return { ...out, ...selectionWash(read) };
}

interface TokenRule {
  scope: string[];
  settings: { foreground: string };
}

/**
 * Syntax colours are not derived from CADRE tokens - none exist (design doc 6).
 * These are Monaco's own `vs` / `vs-dark` palettes, taken verbatim from
 * `monaco-editor/vscode/src/vs/editor/standalone/common/themes.js`, with the
 * Monarch token names that file uses translated to the TextMate root scopes the
 * grammars actually emit (`number` -> `constant.numeric`, `type` ->
 * `entity.name.type`, and so on). An empty list would leave every token the
 * editor foreground, i.e. no highlighting at all.
 */
const TOKEN_COLORS: Record<"dark" | "light", TokenRule[]> = {
  dark: [
    { scope: ["comment"], settings: { foreground: "#608B4E" } },
    { scope: ["string"], settings: { foreground: "#CE9178" } },
    { scope: ["string.regexp"], settings: { foreground: "#B46695" } },
    { scope: ["constant.numeric"], settings: { foreground: "#B5CEA8" } },
    { scope: ["constant.language"], settings: { foreground: "#569CD6" } },
    { scope: ["keyword", "storage"], settings: { foreground: "#569CD6" } },
    { scope: ["keyword.control"], settings: { foreground: "#C586C0" } },
    { scope: ["variable"], settings: { foreground: "#74B0DF" } },
    { scope: ["variable.parameter"], settings: { foreground: "#9CDCFE" } },
    { scope: ["entity.name.type", "support.type"], settings: { foreground: "#3DC9B0" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#569CD6" } },
    { scope: ["invalid"], settings: { foreground: "#f44747" } },
  ],
  light: [
    { scope: ["comment"], settings: { foreground: "#008000" } },
    { scope: ["string"], settings: { foreground: "#A31515" } },
    { scope: ["string.regexp"], settings: { foreground: "#800000" } },
    { scope: ["constant.numeric"], settings: { foreground: "#098658" } },
    { scope: ["constant.language"], settings: { foreground: "#dd0000" } },
    { scope: ["keyword", "storage"], settings: { foreground: "#0000FF" } },
    { scope: ["keyword.control"], settings: { foreground: "#AF00DB" } },
    { scope: ["variable"], settings: { foreground: "#001188" } },
    { scope: ["variable.parameter"], settings: { foreground: "#4864AA" } },
    { scope: ["entity.name.type", "support.type"], settings: { foreground: "#008080" } },
    { scope: ["entity.name.tag"], settings: { foreground: "#800000" } },
    { scope: ["invalid"], settings: { foreground: "#cd3131" } },
  ],
};

const THEMES = [
  { id: "cadre-dark", label: "CADRE Dark", uiTheme: "vs-dark", kind: "dark", file: "dark.json" },
  { id: "cadre-light", label: "CADRE Light", uiTheme: "vs", kind: "light", file: "light.json" },
] as const;

function readFromRoot(token: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(token);
}

/** The theme document VS Code loads, as a data URL registerFileUrl can serve. */
function themeDataUrl(theme: (typeof THEMES)[number]): string {
  const contents = {
    name: theme.id,
    type: theme.kind,
    colors: buildThemeColors(readFromRoot),
    tokenColors: TOKEN_COLORS[theme.kind],
  };
  return `data:application/json,${encodeURIComponent(JSON.stringify(contents))}`;
}

export async function registerCadreThemes(): Promise<void> {
  // Imported lazily, not at module scope: the extensions entrypoint drags in
  // VS Code's CSS, which only the Vite ?inline plugin can load, so a static
  // import would break every jsdom test that reaches this file (design doc 3.1).
  const { ExtensionHostKind, registerExtension } = await import("@codingame/monaco-vscode-api/extensions");

  // LocalProcess is the kind the library's own README uses for a manifest
  // registered by hand; it is the only overload that yields registerFileUrl
  // alongside whenReady. No extension host runs - a themes contribution is read
  // off the manifest, never activated (design doc 3.3).
  const { registerFileUrl, whenReady } = registerExtension(
    {
      name: "cadre-themes",
      publisher: "cadre",
      version: "0.0.0",
      engines: { vscode: "*" },
      contributes: {
        themes: THEMES.map((theme) => ({
          id: theme.id,
          label: theme.label,
          uiTheme: theme.uiTheme,
          path: `./${theme.file}`,
        })),
      },
    },
    ExtensionHostKind.LocalProcess,
  );

  for (const theme of THEMES) registerFileUrl(`./${theme.file}`, themeDataUrl(theme));
  await whenReady();
}

/** The `contributes.iconThemes` id inside `vscode-theme-seti`, and the value `workbench.iconTheme` is defaulted to. */
export const FILE_ICON_THEME_ID = "vs-seti";

/**
 * Register VS Code's built-in **file icon theme** (Seti), the one a stock VS Code
 * ships enabled.
 *
 * Without it the Explorer renders every row as bare text plus a twisty. That is
 * not a styling gap in our tree - it is VS Code's own tree with its icon theme
 * switched off, which looks exactly this plain in real VS Code too.
 *
 * Unlike the colour themes above there is no manifest to build: the package
 * *is* the extension, and importing it calls `registerExtension` and
 * `registerFileUrl` for the manifest, `vs-seti-icon-theme.json` and `seti.woff`
 * as a side effect. Dynamic for the same reason as everything else here - a
 * static import would drag VS Code's CSS into every jsdom test that reaches
 * this module (design doc 3.1).
 *
 * Selection goes through `workbench.iconTheme` in `configurationDefaults`
 * (`services.ts`), **not** through a `setFileIconTheme(id)` call, and that is
 * what spares this the bounded retry `applyWorkbenchTheme` needs. The colour
 * path has to resolve a theme object because `setColorTheme` looks an id up
 * once and silently does nothing on a miss; the icon path is driven from the
 * configuration instead, and `WorkbenchThemeService.installRegistryListeners`
 * re-runs `restoreFileIconTheme()` - which re-reads `workbench.iconTheme` -
 * every time the icon-theme registry changes. So registering late is not a
 * race: the registration itself is what re-triggers the lookup.
 */
export async function registerFileIconTheme(): Promise<void> {
  const { whenReady } = await import("@codingame/monaco-vscode-theme-seti-default-extension");
  await whenReady();
}

/**
 * Select the workbench colour theme, and re-apply the CADRE palette on top of it.
 *
 * Two mechanisms, because one is not enough:
 *
 * - `setColorTheme` picks the right *base* (`vs` vs `vs-dark`), which decides the
 *   dozens of ids `COLOR_MAP` deliberately does not name, and the syntax palette.
 * - `workbench.colorCustomizations` re-applies our tokens **live**. A registered
 *   theme is a static JSON document snapshotted from `:root` at registration
 *   time, and `:root` only ever carries the *active* mode's palette - so both
 *   registered themes are built from whichever mode happened to be current at
 *   boot. Reading the tokens again on every switch is what makes the workbench
 *   follow a theme change instead of freezing at the boot palette.
 *
 * Called from `AppShell` whenever the effective mode changes.
 */
let appliedTheme: string | undefined;

interface ColorThemeLister<Theme> {
  getColorThemes(): Promise<readonly Theme[]>;
}

/** The registered theme with this `settingsId`, or undefined if not there yet. */
async function findTheme<Theme extends { settingsId: string | null }>(
  themeService: ColorThemeLister<Theme>,
  settingsId: string,
): Promise<Theme | undefined> {
  return (await themeService.getColorThemes()).find((theme) => theme.settingsId === settingsId);
}

export async function applyWorkbenchTheme(mode: "light" | "dark"): Promise<void> {
  const { isWorkbenchStarted } = await import("./host.js");
  if (!isWorkbenchStarted()) return;

  // Not merely "after initialize" - after `registerCadreThemes()`, which is part
  // of the same promise. `setColorTheme("cadre-light")` for a theme that is not
  // registered yet **fails silently**: the workbench keeps the built-in `__vs`
  // theme, which carries no `tokenColors`, so every TextMate scope resolves to
  // the same foreground and the whole buffer renders in one colour. That looks
  // exactly like "the grammars never loaded" and sends you hunting in the wrong
  // place. AppShell starts watching from a React effect, which is early enough to
  // hit this on every cold start.
  const { workbenchReady } = await import("./services.js");
  await workbenchReady();

  const colors = buildThemeColors(readFromRoot);
  const fingerprint = `${mode}:${JSON.stringify(colors)}`;
  // Idempotent, and not as an optimization: a theme change tears down and
  // rebuilds TextMate tokenization, so re-applying an identical theme on every
  // observed DOM mutation would restart it repeatedly.
  if (fingerprint === appliedTheme) return;

  const { getService, IWorkbenchThemeService, IConfigurationService } = await import(
    "@codingame/monaco-vscode-api"
  );
  const [themeService, configurationService] = await Promise.all([
    getService(IWorkbenchThemeService),
    getService(IConfigurationService),
  ]);
  const wanted = mode === "dark" ? "cadre-dark" : "cadre-light";
  /**
   * Resolve the theme *object* rather than passing its id.
   *
   * `setColorTheme("cadre-light", …)` looks the id up in the colour-theme
   * registry and, when it misses, returns `undefined` and **changes nothing** -
   * no throw, no warning. The registry is populated by the `themes` extension
   * point handler, which runs on a later tick than `registerExtension().whenReady()`,
   * so an id lookup immediately after registration loses that race and the
   * workbench silently keeps the built-in `__vs` theme. `__vs` carries no
   * `tokenColors`, so every TextMate scope collapses onto one `mtk1` class and
   * the buffer renders in a single colour - indistinguishable from "the grammars
   * never loaded", which is where the investigation goes if you trust the id.
   */
  let theme = await findTheme(themeService, wanted);
  for (let attempts = 0; attempts < 40 && !theme; attempts += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    theme = await findTheme(themeService, wanted);
  }
  if (!theme) return;
  await themeService.setColorTheme(theme, undefined);
  await configurationService.updateValue("workbench.colorCustomizations", colors);
  // Cache only a *successful* application. Caching a failed one would make the
  // silent fallback permanent, since nothing would ever try again.
  if (themeService.getColorTheme().settingsId === wanted) appliedTheme = fingerprint;
}

/**
 * Keep the workbench in step with the app's palette, whatever changed it.
 *
 * Watching the DOM rather than a store field is deliberate: `applyTheme` writes
 * the resolved tokens as inline custom properties on `<html>` and toggles
 * `data-mode`/`.dark` there, and it is reached from the mode setting, a user
 * theme, a platform theme import and the first-paint bootstrap. One observer on
 * that element covers all of them; a `themeMode` dependency would cover one.
 */
export function watchWorkbenchTheme(): () => void {
  if (typeof MutationObserver === "undefined") return () => {};
  const root = document.documentElement;
  const apply = () => void applyWorkbenchTheme(root.dataset.mode === "dark" ? "dark" : "light");
  apply();
  let queued = false;
  const observer = new MutationObserver(() => {
    // Coalesced: `applyTheme` sets one property per token, so a theme switch is
    // dozens of mutations for one palette.
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      apply();
    });
  });
  observer.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-mode"] });
  return () => observer.disconnect();
}
