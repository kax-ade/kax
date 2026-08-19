/**
 * settings strings. Key scheme: `settings.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Note `theme` and `themeAria` -- one capitalised, one not. They are two different strings in the
 * DOM today (a visible heading, and an `aria-label`), and `AppearanceSettings.test.tsx:26` selects
 * on the lowercase one. Collapsing them into a single key breaks that test and, worse, silently
 * changes what a screen reader announces. The same reasoning applies to the mode and font values,
 * which are lowercase in the DOM and capitalised by CSS.
 */
export const settings = {
  appearance: {
    theme: "Theme",
    themeAria: "theme",
    mode: "Mode",
    modeLight: "light",
    modeDark: "dark",
    modeSystem: "system",
    fonts: "Fonts",
    fontDisplay: "display",
    fontBody: "body",
    fontMono: "mono",
    // One key for three controls. English resolves to "display font" / "body font" / "mono font",
    // which is what AppearanceSettings.test.tsx:33 selects on.
    fontAria: "{{role}} font",
    exportTheme: "Export theme",
    language: "Language",
    languageAria: "language",
  },
};
