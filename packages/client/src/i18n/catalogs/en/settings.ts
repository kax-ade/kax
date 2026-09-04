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
    /**
     * The transcript's machinery-row filter. Lives in Appearance because it is about what the
     * reader sees, beside the theme, the language and the fonts.
     *
     * The level **ids** are not translated and are not in this catalog: they are the conventional
     * tokens of every logger, and `LogPart` prints the same word in the transcript's own marker, so
     * translating them here would make the setting and the rows it governs disagree. What is
     * translated is the sentence beside each one — a reader choosing between `info` and `debug` is
     * choosing between "things that happened" and "and the machinery too", and neither id implies
     * the other.
     */
    logLevel: "Transcript detail",
    logLevelAria: "transcript detail level",
    /**
     * Said under the control because the filter is silent: a row below the level is absent from the
     * transcript, with nothing in its place. A reader who does not know that has no way to find out
     * — which is the one real cost of dropping the rows rather than collapsing them into a count.
     */
    logLevelHint: "Quieter levels hide machinery rows. Nothing is deleted — raise the level to see them again.",
    logLevelErrorHint: "failures only",
    logLevelWarnHint: "and warnings",
    logLevelInfoHint: "and what happened to the conversation",
    logLevelDebugHint: "and vendor machinery",
    logLevelTraceHint: "and raw payloads",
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
    /**
     * Says whose name it is, because the field directly below is a *machine's*.
     *
     * Two unqualified "name" boxes in one column is the pair a reader fills in the wrong order, and
     * the cost of that mistake is asymmetric: a person's name is cosmetic, while a machine's is what
     * every workspace calls the box.
     */
    displayNameHint: "Your own name, shown to the people you share machines with.",
    machineName: "This machine's name",
    machineNameAria: "default machine name",
    machineNameSave: "Save",
    machineNameSaveAria: "save default machine name",
    machineNameSaved: "Saved.",
    machineNameErrorAria: "machine name error",
    /**
     * Both halves of the rule, because each is surprising on its own.
     *
     * The first sentence is what makes the setting worth having -- one value, every workspace -- and
     * the second is the one a reader would otherwise get wrong: clearing this stops the machine
     * steering its name rather than putting every workspace back to the hostname. A Clear that
     * quietly means "stop" is indistinguishable from one that means "undo" unless the page says.
     */
    machineNameHint:
      "Used in every workspace that has not renamed this machine. Clearing it leaves those names as they are.",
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
    /*
      The Node runtime section. `nodeUsing` and `nodeFound` are two sentences on purpose: the first
      says what a plugin service *will* run on, the second says what else the daemon can see, and
      a reader with a configured path that does not work needs both to understand the difference.
    */
    node: "Node runtime",
    nodeHint:
      "Plugin services such as Asset Studio run on Node.js. CADRE uses the Node on this machine; choose a different one, or download one, if none is found.",
    nodeUsing: "Using {{source}} Node v{{version}} at {{path}}",
    nodeSourceConfigured: "the configured",
    nodeSourceSystem: "the system",
    nodeSourceManaged: "the downloaded",
    nodeNotFound: "Node.js was not found on this machine.",
    nodeSystemDetail: "On PATH: {{detail}}",
    nodeConfiguredBroken: "The configured path {{path}} cannot be used: {{error}}",
    nodePath: "Node path",
    nodePathAria: "node path",
    nodePathPlaceholder: "Leave empty to use the Node found on this machine",
    nodePathSave: "Save",
    nodePathSaveAria: "save node path",
    nodePathClear: "Clear",
    nodePathClearAria: "clear node path",
    nodeSaved: "Saved.",
    nodeErrorAria: "node runtime error",
    nodeDownload: "Download Node v{{version}} (about 30 MB)",
    nodeDownloadAria: "download node runtime",
    nodeDownloading: "Downloading Node v{{version}}…",
    nodeDownloaded: "Downloaded Node v{{version}}.",
    nodeManagedInstalled: "Downloaded Node v{{version}} is installed at {{path}}.",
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
