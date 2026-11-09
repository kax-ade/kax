/**
 * The palette maths lives in `theme/contrast.ts` and is imported, not repeated here.
 *
 * It was repeated here - `parseColor`, `luminance`, the contrast ratio, `composite`, `toHex` and the
 * oklch/hsl conversions all existed twice, because these primitives were module-private when the
 * focus-ring measurement was written and copying was the only way in. Two copies of colour maths is
 * two ladders that can be recalibrated independently. The *floors* are still separate and meant to
 * be (`MIN_SELECTION_CONTRAST` below is a fill-separation judgement; `MIN_RING_CONTRAST` there is
 * WCAG SC 1.4.11) - it is the arithmetic under them that has to be one thing.
 */
import {
  composite,
  contrastRatio,
  parseColor,
  quantize,
  toHex,
  type Rgba,
} from "../theme/contrast.js";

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
  // The VCS status badges on tabs (`fileDecorations.ts`), in the theme's own ok / warn / error,
  // so a tab's "M" is the yellow of the lists' "M" rather than VS Code's stock one.
  ["--color-warn", "list.warningForeground"],
  ["--destructive", "list.errorForeground"],
  ["--color-ok", "charts.green"],
  ["--muted-foreground", "sideBarTitle.foreground"],
  ["--muted-foreground", "tab.inactiveForeground"],
  ["--accent", "editor.selectionBackground"],
  // `editor.inactiveSelectionBackground` is deliberately absent: it is *derived* from the value
  // above rather than mapped from a token. See `inactiveSelectionWash`.
  ["--primary-ink", "editorCursor.foreground"],
  ["--primary-ink", "focusBorder"],
  ["--primary-ink", "tab.activeBorderTop"],
  ["--popover", "editorWidget.background"],
  ["--popover", "menu.background"],
  ["--popover", "quickInput.background"],
  ["--popover", "dropdown.background"],
  ["--popover-foreground", "menu.foreground"],
  ["--popover-foreground", "quickInput.foreground"],
  /*
    **No `--border` id below draws a line any more, and the two ways of getting there are not
    interchangeable.** The shell stopped separating by rules - panels are `bg-card` against
    `bg-background`, fields are filled, dividers are gone - and chrome that still drew `--border`
    (#8f8f94 in the light palettes) left the embedded editor ruled while everything around it was
    not. So each id is either *dropped*, when `registerColor`'s own default is `null` and dropping
    therefore paints nothing, or *pointed at the fill behind it*, when the default is a real colour
    and dropping would only trade CADRE's hairline for VS Code's. Which case an id is in was read
    off the registry, not guessed:

    - `sideBarSectionHeader.border` -> `contrastBorder`, `editorGroupHeader.tabsBorder` -> `null`,
      `menu.border` -> `null`, `widget.border` -> `null`: all null outside high contrast, where a
      border is the point. Dropped.
    - `tab.border` -> `#252526` / `#F3F3F3`, `editorGroup.border` -> `#444444` / `#E7E7E7`,
      `editorWidget.border` -> a 20% wash of the widget foreground: opaque or near enough, and
      fixed rather than themed. Mapped to the surface each one sits on so it composites away.

    `--primary -> tab.activeBorderTop` stays: it is a selected-state marker, not a divider, and
    marking state by colour is the treatment the rest of the sweep moved *towards*.
  */
  // The floating chrome - find/replace, the peek view - carries its edge the way `ui/dialog.tsx`
  // and `ui/popover.tsx` now do: `widget.shadow` alone. Same value as `editorWidget.background`.
  ["--popover", "editorWidget.border"],
  // The seam between editor groups, which `styles.css` already repaints as the 6px gap between the
  // two buddy columns. Naming `--background` here makes the theme agree with the stylesheet
  // instead of being overridden by it.
  ["--background", "editorGroup.border"],
  // The rule between tabs, on a tab strip that is `--card`. VS Code writes it as a `border-right`
  // on every tab, so the active tab - which is `--background` - paints a `--card` line inside its
  // own right edge; that edge is against the strip or the next inactive tab, both `--card`, so it
  // composites away there too. Measured on `workbench-mode-tabs`: white to strip in one step.
  ["--card", "tab.border"],
  // `sideBar.border` is deliberately absent, and absent rather than overridden in CSS because VS
  // Code writes it **inline** (`border-right: 1px solid ...` on `.part.sidebar`) whenever the id
  // resolves, so a stylesheet could only win it back with `!important`. Undefined, it paints no
  // edge at all - which is what the shell wants: `AppShell` gives the sidebar a `bg-card` panel
  // with a radius and a 6px gap, and this border landed *inside* that rounded corner as a
  // hairline. One other part reads this id - `auxiliaryBarPart.js:99,157` takes it for the
  // secondary side bar's edge - but CADRE never mounts that part, so today it costs no other
  // surface. Restoring the id if the auxiliary bar is ever contributed would put the sidebar
  // hairline straight back, so give it its own token instead.
  //
  // `sideBarSectionHeader.border`, `editorGroupHeader.tabsBorder`, `menu.border`, `widget.border`
  // and `panel.border` are absent for the reasons in the block above - the first four default to
  // nothing outside high contrast, and the panel part is not mounted at all, which is the same
  // rule that keeps the status bar and activity bar out of this map.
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
  const extreme = contrastRatio(black, surface) >= contrastRatio(white, surface) ? black : white;
  const [, checked] = SELECTION_IDS[1]!;
  for (const source of [...sources, extreme]) {
    for (const scale of SELECTION_SCALES) {
      // Measured on the value that will actually be **emitted**: `toHex` rounds
      // both the channels and the alpha to bytes, and a pair that clears the
      // floor by a hair before rounding can fall under it afterwards. `quantize`
      // above does the channels; this does the alpha.
      const alpha = Math.round(washAlpha(source, checked, scale) * 255) / 255;
      if (contrastRatio(composite(source, alpha, surface), surface) >= MIN_SELECTION_CONTRAST) {
        return emit(source, scale);
      }
    }
  }
  return emit(extreme, SELECTION_SCALES[SELECTION_SCALES.length - 1]!);
}

/**
 * Fractions of the focused selection's alpha tried for the **unfocused** one, loudest first.
 *
 * The first is `SELECTION_IDS`' own inactive:active ratio - 0.12 / 0.16 - taken from the ladder above
 * rather than chosen here, so the editor and the trees in the same window drop by the same amount
 * when focus moves away. Every built-in stops on it.
 *
 * The rest exist because the ordering has to be **measured**, not assumed - see
 * `inactiveSelectionWash`. They descend, so each rung is a quieter wash than the last.
 */
const INACTIVE_SELECTION_RATIOS = [
  SELECTION_IDS[1]![1] / SELECTION_IDS[2]![1],
  0.5,
  0.35,
  0.25,
] as const;

/**
 * `editor.inactiveSelectionBackground`, derived from the focused selection rather than mapped.
 *
 * ## What was actually wrong
 *
 * The id was unmapped, and the assumption was that an unmapped id falls back to the base `vs` /
 * `vs-dark` palette - which for most ids it does, and which is how the sidebar ended up white in
 * dark mode before the list above was written. **This one does not.** Its default in
 * `platform/theme/common/colors/editorColors.ts` is not a hex string but a `ColorFunction`,
 * `transparent(editorSelectionBackground, 0.5)`, and `resolveDefaultColor` evaluates it against
 * `theme.getColor("editor.selectionBackground")` - which reads `customColorMap` first, i.e. *our*
 * `workbench.colorCustomizations`. So the unfocused selection was already tracking the accent, at
 * half its alpha.
 *
 * Measured in a running workbench (`--vscode-editor-inactiveSelectionBackground` on
 * `.monaco-workbench`) it read `rgba(23,23,28,0.04)` light and `rgba(237,237,243,0.04)` dark against
 * an `--accent` of `0.08` - exactly the transform, and **not** the `1.20`/`1.71` the static hex
 * defaults would have given. The signal was never inverted.
 *
 * What it *was*, is invisible. Half of an 8% wash is a 4% wash, which measures **1.070-1.084**
 * against the editor background across the six built-in theme/mode pairs - below
 * `theme/contrast.ts`'s `MIN_ACCENT_CONTRAST`, the 1.1 floor calibrated from VS Code's own `list.hoverBackground`,
 * i.e. fainter than the faintest fill a mature editor ships. Clicking into the Explorer therefore
 * lost sight of what was selected, in every built-in theme.
 *
 * ## Why the ordering is measured and not proved
 *
 * The first version of this reasoned that a smaller alpha is necessarily a quieter fill: the
 * composite travels linearly from the surface at `a = 0` to the source at `a = 1`, so surely the
 * contrast ratio against the surface rises with `a`. **That is false**, and a Codex review produced
 * the counterexample. Alpha mixes the *encoded* channels linearly, while luminance weights them
 * after the sRGB transfer, so channels can move in opposite directions with opposite leverage: a
 * green `#0afc04` washed over a plum `#7f0b36` has its red channel fall from 127 (where the transfer
 * curve is steep, so the loss of light is large) while its green rises from 11 (where the curve is
 * flat, so the gain is small). The composite's luminance therefore dips *through* the surface's, and
 * the contrast ratio is non-monotone: 1.0072 at `a = 0.06`, 1.0018 at `a = 0.078`. A fixed fraction
 * of that accent is **louder** than the accent - precisely the inversion this function exists to
 * prevent, arrived at through a proof rather than through a palette.
 *
 * So the ratio is a candidate, not a conclusion. Each rung of {@link INACTIVE_SELECTION_RATIOS} is
 * measured on the value that would actually be **emitted** (channels and alpha quantized to bytes,
 * the same discipline as every other ladder here) against `editor.background`, which is the surface
 * the editor's selection is painted on, and the first rung that does not out-contrast the focused
 * selection wins. The rungs descend, so the loudest acceptable one is taken: a faint unfocused
 * selection is a nuisance, a loud one is a lie.
 *
 * If **no** rung is quieter - no fraction of this accent is quieter than the accent, which is the
 * plum/green pair above - nothing is emitted, and VS Code's own `transparent(…, 0.5)` default applies
 * unchanged. That is the honest answer: the ordering could not be established, so it is not asserted,
 * and the palette is left where it would have been without this function.
 *
 * That branch is **defensive, not live**, and the reason is worth writing down: the dip is exactly the
 * region `resolveAccent`'s own 1.1 visibility floor rejects, so it escalates the plum palette to alpha
 * 0.22 and the accent the app ships can never sit in a dip. It is kept because it is the only thing
 * between a future recalibration of that floor and a silently inverted selection, and `theme.test.ts`
 * fences it by feeding the dip value to `buildThemeColors` directly.
 *
 * ## The floor, and why it is not a search constraint
 *
 * Every built-in stops on the first rung at **1.115-1.136** against its editor background - above
 * `theme/contrast.ts`'s `MIN_ACCENT_CONTRAST` (1.1, VS Code's own faintest shipped fill), and below
 * the focused 1.164-1.196. `theme.test.ts` asserts both bounds for all six pairs, and
 * `e2e/palette-alpha.spec.ts` re-measures them on the `.selected-text` element the workbench actually
 * paints - which is what proves these values are honoured rather than merely emitted.
 *
 * But the floor is a *checked property of the outcome*, not a condition inside the search, and that is
 * deliberate. Every rung is below 1.0 by construction, so "escalate until the floor is met" has
 * nowhere to go except toward the focused value itself - and an earlier draft of this comment claimed
 * such a ladder "could only" overtake it, which is false whenever the focused selection sits well
 * above 1.1 (a Codex review caught the overstatement). It is not offered because it would add rungs
 * whose sole justification is a floor the first rung already clears on every palette that reaches
 * this code, and each of them would be a louder unfocused selection than the one below it.
 *
 * Nothing is emitted either when `--accent` or `--background` is unreadable. `--accent` unreadable is
 * the `color-mix()` form `resolveAccent` falls back to for a notation this file cannot parse, and
 * `editor.selectionBackground` is then unreadable to VS Code too - so both ids fall back together,
 * which is more consistent than a half-derived pair. `--background` unreadable leaves nothing to
 * measure against, and this function's only guarantee is a measurement.
 */
function inactiveSelectionWash(read: (token: string) => string): Record<string, string> {
  const accent = quantize(parseColor(read("--accent").trim()));
  const background = quantize(parseColor(read("--background").trim()));
  if (!accent || !background) return {};
  // The focused selection as it is emitted, so both sides of the comparison are the shipped values.
  const emitted = (ratio: number) => Math.round(accent.a * ratio * 255) / 255;
  const separation = (alpha: number) =>
    contrastRatio(composite(accent, alpha, background), background);
  const focused = separation(emitted(1));

  const alpha = INACTIVE_SELECTION_RATIOS.map(emitted).find((candidate) => separation(candidate) <= focused);
  if (alpha === undefined) return {};
  return { "editor.inactiveSelectionBackground": toHex({ ...accent, a: alpha }) };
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
  return { ...out, ...selectionWash(read), ...inactiveSelectionWash(read) };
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
