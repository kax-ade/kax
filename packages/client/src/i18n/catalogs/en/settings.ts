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
  modal: {
    title: "Settings",
    navAria: "settings sections",
    closeAria: "close settings",
    appearance: "Appearance",
    connection: "Connection",
    account: "Account",
    keybindings: "Keybindings",
    about: "About",
  },
  connection: {
    daemonUrl: "Daemon URL",
    daemonUrlAria: "daemon url",
    applyOnNextConnect: "Changes apply on next connect.",
    displayName: "Display name",
    displayNameAria: "display name",
    // Trailing colon included in the value, and the space that follows it left in the JSX, so the
    // rendered run stays byte-identical to the literal it replaced.
    status: "Status:",
    transport: "Transport:",
    // Transport modes. "P2P" is an acronym and stays; the other two are ordinary words a reader
    // is meant to understand, so they translate.
    transportP2p: "P2P",
    transportRelay: "Relay",
    transportDirect: "Direct",
    transportUnknown: "-",
  },
  about: {
    tagline: "Multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.",
    version: "Version",
    connection: "Connection",
  },
  keybindings: {
    navBack: "Navigate back",
    navForward: "Navigate forward",
    openSearch: "Search all chats",
    rejection: "That key types text. Add Ctrl, Alt or Meta - a bare key would be taken away from every text field.",
    listeningAria: "press the keys for {{label}}",
    rebindAria: "rebind {{label}}, currently {{combo}}",
    pressKeys: "Press keys...",
    resetDefaults: "Reset to defaults",
  },
};
