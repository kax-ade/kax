/**
 * workbench strings. Key scheme: `workbench.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Small on purpose. Most of `workbench/` is VS Code service plumbing whose user-visible text comes
 * from the `@codingame/monaco-vscode-*` packages, which ship their own English UI and their own
 * locale mechanism -- see the spec's §11. This covers only the chrome this repo actually renders.
 */
export const workbench = {
  markdownPane: {
    groupAria: "Markdown view",
    modeSource: "Source",
    modePreview: "Preview",
    modeSideBySide: "Side by side",
  },
};
