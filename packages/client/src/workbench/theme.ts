/** CADRE token -> VS Code colour id. */
const COLOR_MAP: ReadonlyArray<readonly [string, string]> = [
  ["--background", "editor.background"],
  ["--foreground", "editor.foreground"],
  ["--muted-foreground", "editorLineNumber.foreground"],
  ["--accent", "editor.selectionBackground"],
  ["--primary", "editorCursor.foreground"],
  ["--popover", "editorWidget.background"],
  ["--border", "editorWidget.border"],
];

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
