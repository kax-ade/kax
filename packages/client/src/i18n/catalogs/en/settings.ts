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
    /** #977: the switch for sessions `claude -p`, Agent SDK jobs and `codex exec` started. */
    showAutomated: "Show sessions started by scripts and agents",
    showAutomatedHint: "Runs like claude -p, Agent SDK jobs and codex exec. Off keeps them out of the session list, search and imports; a session you open or take over always stays.",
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
    /**
     * The group over Engine and Node.js (design 2026-09-06 §D2).
     *
     * **"This machine", not "Machine".** A `MachineSettingsPage` already owns that word, and both
     * surfaces carry a field for this box's name — two different places called the same thing, one
     * of which is reachable for *any* machine. "This" is what says which.
     */
    thisMachine: "This machine",
    /** The header over a grouped page: "This machine › Engine", "This machine › General". */
    thisMachineCrumb: "This machine › {{page}}",
    /** The header over one agent's page under This machine, naming both groups it sits in. */
    thisMachineProviderCrumb: "This machine › Providers › {{vendor}}",
    engine: "Engine",
    /**
     * This machine's sections with no machine to be about: the web build, or a daemon that has not
     * connected yet. Said rather than rendering nothing, because a rail entry that opens onto a
     * header and a close button reads as broken -- and it points at the page that fixes it.
     */
    noLocalMachine: "There is no engine on this machine, so there is nothing to configure yet. Start one under Engine.",
    account: "Account",
    // `settings.account.*` lives below, beside this. The rest of the Account section is hard-coded
    // English -- see the note on `deviceApprovals`.
    keybindings: "Keybindings",
    experiments: "Experiments",
    about: "About",
  },
  /**
   * Things that are built and that the alpha is testing, each off until somebody switches it on.
   *
   * Every entry says what it replaces, because the reader choosing it is deciding between two ways
   * of working, and "experimental" alone does not say which one they already have.
   */
  experiments: {
    lead: "Experiments are finished enough to try, and not yet the way CADRE works by default. Each one is off until you switch it on, and only on this device.",
    /** The chip beside each entry's name, and beside Gemini wherever a vendor is chosen. */
    badge: "Experimental",
    turnLock: "Turn lock",
    turnLockAria: "turn lock experiment",
    turnLockHint: "By default everyone in a shared session types into one queue, and turns run in order. With this on, one person holds the keyboard at a time: a row above the message box says who, and anyone else can take it after confirming.",
    /*
      Named for what it does rather than what it is: "plugin confirmations" would leave a reader to
      guess which direction the switch moves. This is the bypass, so the label says bypass and the
      hint says both halves — what it covers, and the one thing it was never able to cover.
    */
    pluginConfirmationsOff: "Let plugins act without asking",
    pluginConfirmationsOffAria: "let plugins act without asking",
    pluginConfirmationsOffHint: "Normally CADRE asks before a plugin types into a chat, writes files on a machine, or sends anything off it, and shows you exactly what it is about to do. With this on, every installed plugin does those things without asking. It cannot cover a plugin that runs a background service: such a service runs with the same access as CADRE's own engine and was never gated either way.",
  },
  /**
   * Still `connection`, although the page is called Engine now.
   *
   * The catalog key is not the label: renaming it would touch every string in the block for a word
   * only one of them contains, and `settings.modal.engine` is where the *name* lives. See the alias
   * `SettingsModal.normalizeSection` keeps for the same reason at the route level.
   */
  connection: {
    /** One line saying whose engine this is, above two fields that address it. */
    engineLead: "The engine on this machine, and where CADRE looks for it.",
    daemonUrl: "Daemon URL",
    daemonUrlAria: "daemon url",
    applyOnNextConnect: "Changes apply on next connect.",
    /**
     * Where a session lives (#752, #169 §0). The alpha keeps no copy anywhere else, so the loss is
     * stated as a loss rather than implied by the absence of a backup setting.
     */
    storageHeading: "Where your sessions are stored",
    storageLocal: "A session's transcript and history are kept only on the machine that ran it. CADRE does not back them up to the relay, so if that machine's engine or its data is lost, its sessions are lost with it.",
    storageRelay: "The relay still sees that a session exists, which machine it is on, whether it is running, and when it last changed, so it can route you to it; its title is stored there encrypted. The conversation itself is not stored on the relay, and what you send from another device is end-to-end encrypted.",
    /*
      Where the Plugin Store looks for packages. One registry, not a list (spec 2026-09-08 §3.5).
      The four refusals are drawn beside the box and nothing is stored while one stands, so each has
      to say what to change rather than only that something is wrong.
    */
    registryUrl: "Registry URL",
    registryUrlAria: "plugin registry url",
    registryUrlHint: "Where the Plugin Store looks for packages.",
    registryUrlEmpty: "Enter a registry address.",
    registryUrlUnparsable: "That is not a plain registry address. Remove any username, query or #fragment.",
    registryUrlScheme: "A registry address has to start with https:// or http://.",
    registryUrlTooLong: "That address is too long.",
    /*
      `displayName*` is deleted (design 2026-09-06 §D4). The field wrote `state.name`, the identity a
      local `client.hello` carries -- and on a relay the *username* identifies you, so the box
      appeared to set your name and did not. The value survives with its `gui-<random6>` default;
      nothing edits it, so nothing needs a label for it.

      Its `displayNameHint` existed only to disambiguate it from the machine-name field below. With
      the person's name gone there is one "name" on the page, so that hint went with it.
    */
    /*
      `machineName*` is gone too (design 2026-09-07 §D3): the daemon's default name is edited on the
      machine's General page for every machine, this one included, under `machine.settings.defaultName*`.
    */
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
      The Node runtime page.

      `nodeUsing` is deliberately separate from the three rows below it: it says what a plugin
      service *will* run on, and the selected row says what the machine is *set to*. They differ in
      the case that matters — a custom path that will not run leaves the daemon on the system Node.

      The composed sentences this block used to carry (`nodeConfiguredBroken`, `nodeSystemDetail`,
      `nodeManagedInstalled`) are gone with the evidence list they filled: each row now shows the
      daemon's own words for its own state, so a page-level paraphrase would be a second, weaker
      account of the same fact. `nodePathClear` went with the Clear button — clearing is choosing
      System now, which names where you are going.
    */
    node: "Node runtime",
    nodeHint:
      "Plugin services such as 2D Asset Studio run on Node.js. CADRE uses the Node on this machine; choose a different one, or download one, if none is found.",
    /*
      The two things a *page* says when it has no runtime to describe. As a section it said nothing,
      which was right among other content and became an apparently broken rail entry the moment
      Node.js became a destination of its own. Two strings rather than one because they are different
      facts: the first names a prerequisite and is durable, the second lasts one round trip.
    */
    nodeNoEngine: "There is no engine on this machine, so there is no runtime to configure. Start one under Engine.",
    nodeChecking: "Asking this machine which Node.js it would use…",
    nodeUsing: "Using {{source}} Node v{{version}} at {{path}}",
    nodeSourceConfigured: "the configured",
    nodeSourceSystem: "the system",
    nodeSourceManaged: "the downloaded",

    /*
      The three sources, as a radiogroup — the shape the Providers page gives its auth modes
      (design 2026-09-06 §4). Every row is always shown; one that cannot be chosen is disabled with
      the machine's own reason on it rather than hidden.
    */
    nodeSourceAria: "which Node.js to use",
    nodeSystemTitle: "System",
    nodeSystemHint: "Whatever `node` is on this machine's PATH.",
    nodeCustomTitle: "Custom",
    nodeCustomHint: "A Node.js you choose on this machine.",
    nodeBundledTitle: "Bundled",
    nodeBundledHint: "A copy CADRE downloads and keeps in its own folder.",
    /** What a row would supply. `path` is the daemon's own spelling, never re-joined here. */
    nodeSourceFound: "v{{version}} — {{path}}",
    /** Bundled before a download. Not a failure — the button beside it is what fixes it. */
    nodeBundledAbsent: "Not downloaded yet (Node.js {{version}}).",
    nodeBrowse: "Browse…",
    nodeBrowseAria: "browse this machine for a Node.js executable",
    nodeNotFound: "Node.js was not found on this machine.",
    nodePathAria: "node path",
    nodePathPlaceholder: "Path to a node executable",
    nodePathSave: "Save",
    nodePathSaveAria: "save node path",
    nodeManageDenied: "Only the machine's owner and this workspace's admins can change its Node runtime.",
    nodeSaved: "Saved.",
    nodeErrorAria: "node runtime error",
    nodeDownload: "Download Node v{{version}} (about 30 MB)",
    nodeDownloadAria: "download node runtime",
    /** Same button, when one is already installed and CADRE now ships a different version. */
    nodeUpdate: "Update to Node v{{version}}",
    nodeDownloading: "Downloading Node v{{version}}…",
    nodeDownloaded: "Downloaded Node v{{version}}.",
  },
  about: {
    tagline: "Multi-agent, multi-machine, multi-human control plane for Claude Code / Codex.",
    version: "Version",
    connection: "Connection",
    /** The alpha's known-issues page on the official relay (#756); the page itself is English-only. */
    knownIssues: "Known issues in this alpha",
    /** DESIGN.md Appendix B, verbatim. Not translated in spirit: the zh copy says the same thing. */
    trademark:
      "Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.",
    license: "Open source under the MIT licence.",
    showNotices: "Show third-party notices",
    hideNotices: "Hide third-party notices",
    noticesLoading: "Loading…",
    noticesFailed: "The third-party notices could not be loaded.",
    noticesAria: "third-party notices",
  },
  keybindings: {
    navBack: "Navigate back",
    navForward: "Navigate forward",
    openSearch: "Search all chats",
    closeSession: "Close the open chat",
    rejection: "That key types text. Add Ctrl, Alt or Meta - a bare key would be taken away from every text field.",
    listeningAria: "press the keys for {{label}}",
    rebindAria: "rebind {{label}}, currently {{combo}}",
    pressKeys: "Press keys...",
    resetDefaults: "Reset to defaults",
  },

  /**
   * The approval panel, and the one part of the Account section that is translated.
   *
   * That inconsistency is deliberate rather than overlooked. `AccountSettings`, `SecurityTier` and
   * `RegenerateRecoveryCode` are hard-coded English, and translating the whole section is its own
   * change; but this panel's `compare` line **is** the security mechanism -- the user is being asked
   * to reject an approval whose digits do not match, and a sentence they cannot read is not a
   * mechanism. Leaving it in English would have been the one untranslated string in the product that
   * costs something more than inconvenience.
   */
  deviceApprovals: {
    heading: "Machines waiting to be added",
    compare:
      "Check that the code below matches the one shown on the machine you are adding. If it does not match, do not approve -- the key would belong to something else.",
    none: "None. A new machine appears here after it signs in to this account.",
    noneLeft: "Nothing else is waiting. An approved machine picks up the key the next time it signs in.",
    loading: "Checking for machines waiting to be added...",
    unreachable: "Could not list this account's machines: {{detail}}",
    signedOut: "Sign in on this server to see machines waiting for approval.",
    unnamed: "Unnamed machine",
    approveCta: "Approve",
    approvingCta: "Approving...",
    // Spelled as the idle label so the accessible name does not change mid-request; the screenshot
    // scenarios drive buttons by `aria-label`, so this is load-bearing rather than decorative.
    approveAria: "Approve this machine",
  },
};
