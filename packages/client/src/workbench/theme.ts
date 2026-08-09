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
 * A wash of `--foreground` rather than a fixed grey (VS Code's own `#2a2d2e` /
 * `#e8e8e8`) because CADRE themes are user-supplied: an opaque colour picked for
 * one palette is wrong for the next, whereas foreground-over-surface is correct
 * for any pair by construction and gets lighter/darker in the right direction on
 * its own. Alphas are ordered hover < inactive selection < active selection, the
 * same ranking VS Code's built-ins use, so a selected row still reads as
 * selected while the pointer is somewhere else.
 *
 * `list.activeSelectionForeground` and `list.hoverForeground` stay `--foreground`
 * (see above) and stay correct, which is the other reason not to use `--primary`
 * here: a saturated fill would need its own contrasting foreground.
 */
const ALPHA_MAP: ReadonlyArray<readonly [string, string, number]> = [
  ["--foreground", "list.hoverBackground", 0.08],
  ["--foreground", "list.inactiveSelectionBackground", 0.12],
  ["--foreground", "list.activeSelectionBackground", 0.16],
];

/**
 * A hex colour scaled to `alpha`, as `#RRGGBBAA`, or undefined for anything else.
 *
 * Undefined rather than a guess because the palette schema is deliberately
 * permissive ("hex or oklch(...)", `theme/schema.ts`), and `#` + `oklch(...)` +
 * an alpha byte is not a colour. Dropping the id falls back to the base
 * `vs`/`vs-dark` value, which is a real VS Code colour; emitting a malformed one
 * is parsed as red.
 *
 * All four hex lengths are accepted, and the two that already carry alpha are
 * **multiplied** rather than overwritten: `alpha` is the strength of a wash, so
 * an already-translucent foreground has to end up fainter than an opaque one,
 * not equally strong.
 */
function withAlpha(value: string, alpha: number): string | undefined {
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value)?.[1];
  if (!hex) return undefined;
  const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
  const existing = full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1;
  const byte = Math.round(Math.min(Math.max(alpha, 0), 1) * existing * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${full.slice(0, 6)}${byte}`;
}

/**
 * Read resolved values, never the `var()` strings - Monaco cannot parse those.
 * An empty value means the token was read before theme/apply.ts wrote the root;
 * emit nothing rather than an invalid colour.
 */
export function buildThemeColors(read: (token: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [token, id] of COLOR_MAP) {
    const value = read(token).trim();
    if (value) out[id] = value;
  }
  for (const [token, id, alpha] of ALPHA_MAP) {
    const value = withAlpha(read(token).trim(), alpha);
    if (value) out[id] = value;
  }
  return out;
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
