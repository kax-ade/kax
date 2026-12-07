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
  feedback: {
    close: "Close",
    title: "Prepare feedback",
    hint: "Describe the problem, review the report, then save it to share. Opening the issue tracker sends no report content; attach the saved file yourself.",
    subject: "Subject",
    description: "What happened? What did you expect?",
    diagnostics: "Include redacted diagnostics",
    picture: "Choose a screenshot (optional)",
    pictureHint: "PNG, JPEG or WebP, up to 5 MiB and 16 million pixels. Image contents are not redacted: check the preview for private information. Original filenames and image metadata are omitted.",
    imageLoading: "Preparing screenshot…",
    imageFailed: "Could not prepare this screenshot. Choose a valid PNG, JPEG or WebP within the size and pixel limits.",
    picturePreview: "Screenshot included in feedback",
    removePicture: "Remove screenshot",
    review: "Review report",
    preview: "Report text (redacted)",
    save: "Save report (.json)",
    saving: "Saving…",
    saved: "Report saved. Attach it to your feedback when ready.",
    downloaded: "Report handed to the browser to download. Attach it to your feedback when ready.",
    cancelled: "Nothing was saved.",
    saveFailed: "Could not save the report. Your draft is still here.",
    previewFailed: "Could not prepare diagnostics. Try again or leave diagnostics out.",
    openIssue: "Open issue tracker",
    browserFailed: "Could not open the issue tracker. Open {{url}} in your browser.",
  },
  quickSetup: {
    heading: "Setup this machine",
    appearance: "Appearance",
    appearanceLead: "Choose your language, mode and theme.",
    import: "Import sessions",
    importLead: "Choose which local session folders to import.",
    engineAddress: "Connection settings",
    process: "Process ID",
    startedBy: "Started by",
    stateDirectory: "State directory",
    logFile: "Log file",
    runtimeStatus: "Runtime status",
    runtimeUnchecked: "Not checked",
    runtimeUnavailable: "Unavailable",
    runtimeError: "Node.js error",
    available: "Available",
    authenticated: "Authenticated",
    version: "Version",
    source: "Source",
    executable: "Executable",
    runtimeTooOld: "Node.js {{current}} is too old. Update to {{minimum}} or newer.",
    selectAll: "Select all folders",
    sessions: "Sessions: {{count}}",
    importSelected: "Import selected folders ({{count}})",
    autoRegister: "Auto register",
    autoRegisterOnHint: "Every detected folder becomes a project when you finish setup, and so does any folder detected later.",
    autoRegisterOffHint: "Detected folders stay out of the workspace. Only the folders you import below become projects.",
    importNotice: "If this machine is shared with a workspace, chats in imported folders can be seen there.",
    imported: "Imported folders: {{count}}",
    // The machine's verdict on a detected folder (#1382, `project.vetFolders`). A cautioned folder is
    // listed but not ticked, and auto register skips it; a refused one is not offered at all.
    vetting: "Checking which folders are worth importing…",
    cautionMissing: "No longer exists",
    cautionTemp: "Temporary folder",
    cautionInstall: "CADRE's install folder",
    cautionSystem: "System folder",
    cautionScratch: "Scratch folder from a chat with no project",
    cautionOther: "Not ticked by default",
    autoSkipped: "{{reason}} · not registered automatically",
    refusedHeading: "Not offered",
    refusedHome: "Your home directory can't be a project: everything inside it could be written to. Import the project's own folder instead.",
    refusedContainsHome: "This folder contains your home directory, so it can't be a project.",
    refusedRoot: "The root of a drive can't be a project.",
    refusedSystem: "A system directory can't be a project.",
    refusedOther: "This folder can't be a project.",
    title: "Quick setups",
    full: "Set up this machine",
    resume: "Resume setup",
    engine: "Daemon",
    node: "Node runtime",
    agent: "Agents",
    connection: "Agent connection",
    project: "Project",
    complete: "Ready to work",
    back: "Back",
    next: "Continue",
    later: "Set up later",
    workspace: "Open workspace",
    resumeDraft: "Resume draft",
    completionChanged: "This machine's setup changed. Review the steps and try again.",
    review: "Review steps",
    finish: "Done",
    checking: "Checking this machine…",
    closing: "Finishing the current operation…",
    engineLead: "Check the local engine and its version.",
    nodeLead: "Choose the Node.js runtime your agents and plugins use.",
    agentLead: "Choose an agent and configure its connection.",
    connectionLead: "Connect {{vendor}} to its account or model provider.",
    projectLead: "Choose a folder to work in, or import your existing local sessions.",
    completeLead: "Your configuration is saved on this machine.",
    installed: "Installed",
    missing: "Not installed",
    unknown: "Checking installation…",
    desktopOnly: "Local machine setup is available in the desktop app.",
    switchLocal: "Setup switches to This machine. Running sessions continue; your workspace is restored when you close setup.",
    prerequisite: "An earlier step needs attention.",
    refresh: "Check again",
    advanced: "Provider settings",
    step: "Step {{current}} of {{count}}",
    stale: "This setup is no longer connected to its machine. Check the connection and try again.",
    workspaceChanged: "The workspace connection changed. Try again.",
    projects: "{{count}} projects",
    sandbox: "Agent process sandbox",
    sandboxReady: "The sandbox is ready. Agent processes are isolated from your account and restricted to the project workspace.",
    sandboxNeedsSetup: "Windows needs one elevated setup step before agent processes can be sandboxed.",
    sandboxSetup: "Enable sandbox",
    sandboxUninstall: "Uninstall sandbox",
    sandboxUninstalling: "Removing sandbox...",
    sandboxUninstallCancel: "Cancel",
    sandboxUninstallConfirm: "Stop running agents first. Remove the shared Windows sandbox account and network filters? This also affects Gear Zero and other apps using this runtime. New agent sessions will require sandbox setup again.",
    sandboxSettingUp: "Opening Windows setup…",
    sandboxShowLogs: "Show detailed logs",
    sandboxLogAria: "Sandbox setup logs",
    sandboxSuccess: "Sandbox setup completed.",
  },
  localProfile: {
    heading: "Local workspace",
    displayName: "Display name",
    save: "Save name",
  },
  appearance: {
    theme: "Theme",
    themeAria: "theme",
    mode: "Mode",
    modeLight: "light",
    modeDark: "dark",
    modeSystem: "System",
    fonts: "Fonts",
    useThemeFonts: "Use theme fonts",
    fontDisplay: "display",
    fontBody: "body",
    fontMono: "mono",
    // One key for three controls. English resolves to "display font" / "body font" / "mono font",
    // which is what AppearanceSettings.test.tsx:33 selects on.
    fontAria: "{{role}} font",
    exportTheme: "Export theme",
    language: "Language",
    languageAria: "language",
    /** #1383: the language agents are asked to reply in, restated with every message. */
    replyLanguage: "Agent reply language",
    replyLanguageAria: "agent reply language",
    replyLanguageOff: "Not set",
    replyLanguageApp: "Same as the app ({{language}})",
    replyLanguageHint: "Added as a short reminder to every message you send, in both Claude and Codex chats, so a long conversation does not drift into another language.",
    /**
     * The transcript's machinery-row filter. Lives in Appearance because it is about what the
     * reader sees, beside the theme, the language and the fonts.
     *
     * The level **ids** are not translated and are not in this catalog: they are the conventional
     * tokens of every logger. The activity rows translate their accessible severity names. What is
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
    // The This machine group's door to the Machine settings dialog, which replaces App settings.
    machineSettings: "Machine settings…",
    /** The header over a grouped page: "This machine › Engine", "This machine › General". */
    thisMachineCrumb: "This machine › {{page}}",
    /** The header over one agent's page under This machine, naming both groups it sits in. */
    engine: "Daemon",
    /**
     * This machine's sections with no machine to be about: the web build, or a daemon that has not
     * connected yet. Said rather than rendering nothing, because a rail entry that opens onto a
     * header and a close button reads as broken -- and it points at the page that fixes it.
     */
    noLocalMachine: "There is no daemon on this machine, so there is nothing to configure yet. Start one under Daemon.",
    account: "Account",
    // `settings.account.*` lives below, beside this. The rest of the Account section is hard-coded
    // English -- see the note on `deviceApprovals`.
    keybindings: "Keybindings",
    experiments: "Experiments",
    notifications: "Notifications",
    about: "About",
  },
  /**
   * Desktop notifications (`notifications/mode.ts`). Each mode says when it posts, because "on" alone
   * does not say whether a window in front still gets one.
   */
  notifications: {
    lead: "CADRE can tell you on the desktop when a session needs you: a task finished, a permission to approve, a question from the agent, or someone @-mentioned you. Clicking the notification opens that session.",
    mode: "Show notifications",
    modeOff: "Never",
    modeOffHint: "No desktop notifications at all.",
    modeBackground: "When CADRE is in the background",
    modeBackgroundHint: "Only while CADRE is minimised, hidden or behind another window.",
    modeAlways: "Always",
    modeAlwaysHint: "Even while CADRE is the window in front.",
    blocked: "Your browser is blocking notifications from this page. Allow them in the browser's site settings.",
    unsupported: "This browser cannot show notifications.",
    perDevice: "This setting is per device.",
    systemHint: "If nothing appears, check that notifications for CADRE are allowed in your system settings.",
    /** The stalled-step threshold (#1396). `{{minutes}}` is a whole number. */
    stall: "Warn when a step makes no progress",
    stallHint: "When a running chat has shown no progress for this long, CADRE says so under the chat, offers Interrupt and continue, and sends a notification.",
    stallOff: "Never",
    stallAfter: "After {{minutes}} min",
    /** The background-tasks switch (#1387). */
    backgroundTasks: "Notify about background tasks",
    backgroundTasksHint: "Tell me when a background task such as an image generation finishes, fails or gets stuck. A task is stuck when nothing has been heard of it for the time above, or its plugin says it stopped responding.",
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
    /*
      The first public release is local-only. The hint says what appears, and that switching it off
      takes the window back to this machine, so nobody is surprised by where they land.
    */
    remoteFeatures: "Remote workspaces",
    remoteFeaturesAria: "remote workspaces experiment",
    remoteFeaturesHint: "By default CADRE works with this machine only. With this on, you can sign in to a relay server, join or create workspaces, and reach machines and people through it. Switching it off again returns you to this machine and hides those servers; it does not sign you out.",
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
    // `storageLocal` without the relay, for a desktop with remote workspaces switched off.
    storageLocalOnly: "A session's transcript and history are kept only on the machine that ran it. CADRE does not back them up anywhere else, so if that machine's engine or its data is lost, its sessions are lost with it.",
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
    nodeNoEngine: "There is no daemon on this machine, so there is no runtime to configure. Start one under Daemon.",
    nodeChecking: "Asking this machine which Node.js it would use…",
    nodeReadFailed: "Could not check Node.js runtime: {{message}}",
    nodeRetry: "Retry",
    nodeUsing: "Using {{source}} Node v{{version}} at {{path}}",
    nodeResolvedSource: "Resolved from {{source}} Node.",
    nodeSourceConfigured: "the configured",
    nodeSourceSystem: "the system",
    nodeSourceManaged: "the downloaded",

    /*
      The three sources, as a radiogroup — the shape the Providers page gives its auth modes
      (design 2026-09-06 §4). Every row is always shown; one that cannot be chosen is disabled with
      the machine's own reason on it rather than hidden.
    */
    nodeSourceAria: "which Node.js to use",
    nodeSystemTitle: "Auto-detect",
    nodeSystemHint: "Whatever `node` is on this machine's PATH.",
    nodeCustomTitle: "Path",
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
    nodePathSave: "Use this path",
    nodePathSaveAria: "save node path",
    nodeManageDenied: "Only the machine's owner and this workspace's admins can change its Node runtime.",
    nodeSaved: "Saved.",
    nodeErrorAria: "node runtime error",
    nodeDownload: "Download Node v{{version}} (about 30 MB)",
    nodeDownloadCompact: "Download",
    nodeUpdateCompact: "Update",
    nodeDownloadingCompact: "Downloading…",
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
    whatsNew: "What's new",
  },
  /** The release-notes dialog (`changelog/WhatsNewDialog.tsx`). */
  whatsNew: {
    titleSince: "What's new in {{version}}",
    titleFull: "Changelog",
    viewFull: "View full changelog",
    close: "Close",
    loading: "Loading…",
    failed: "The changelog could not be loaded.",
  },
  keybindings: {
    navBack: "Navigate back",
    navForward: "Navigate forward",
    openSearch: "Search all chats",
    closeSession: "Close the open chat",
    toggleSidebar: "Hide or show the sidebar",
    toggleRailAutoHide: "Auto-hide or pin the workspace rail",
    enhancePrompt: "Enhance the prompt",
    rejection: "That key types text. Add Ctrl, Alt or Meta - a bare key would be taken away from every text field.",
    listeningAria: "press the keys for {{label}}",
    rebindAria: "rebind {{label}}, currently {{combo}}",
    pressKeys: "Press keys...",
    resetDefaults: "Reset to defaults",
  },

  /**
   * The approval panel -- translated first, and ahead of the rest of the Account section, because
   * its `compare` line **is** the security mechanism: the user is being asked to reject an approval
   * whose digits do not match, and a sentence they cannot read is not a mechanism.
   *
   * `deleteAccount` below followed (#998). `AccountSettings` and
   * `RegenerateRecoveryCode` are still hard-coded English.
   */
  deviceApprovals: {
    heading: "Machines waiting to be added",
    compare:
      "Check that the code below matches the one shown on the machine you are adding. If it does not match, do not approve -- the key would belong to something else.",
    none: "None. A new machine appears here after it signs in to this account.",
    noneLeft: "Nothing else is waiting. An approved machine picks up the key the next time it signs in.",
    loading: "Checking for machines waiting to be added...",
    unreachable: "Could not list this account's machines: {{detail}}",
    retry: "Retry",
    signedOut: "Sign in on this server to see machines waiting for approval.",
    unnamed: "Unnamed machine",
    approveCta: "Approve",
    approvingCta: "Approving...",
    // Spelled as the idle label so the accessible name does not change mid-request; the screenshot
    // scenarios drive buttons by `aria-label`, so this is load-bearing rather than decorative.
    approveAria: "Approve this machine",
  },
  /**
   * The read-only note on an account that chose Secure tier on purpose (#980, owner decision
   * 2026-10-26). The switch that set it was retired with #1487; the choice is kept, never migrated,
   * and this note is all that is left of it -- so it offers no control, only what recovery takes.
   */
  secureMode: {
    heading: "Secure mode",
    body: "This account is in Secure mode. Your password alone cannot unlock it on a new device.",
    recovery:
      "To recover it, you need your recovery code (or an exported recovery key), or another device that holds this account's key to approve the new one.",
    docs: "How recovery works: the user guide, \"Accounts in Secure mode\" (docs/user-guide.md).",
  },
  /** Deleting this membership's account on its relay -- see `components/settings/DeleteAccount.tsx`. */
  /** Download everything the relay stores about the account (#992) -- see `DownloadMyData.tsx`. */
  exportData: {
    open: "Download my data",
    /** Stable while the request is in flight, so a screen reader does not re-announce it. */
    openAria: "Download my data",
    exporting: "Preparing...",
    /** `{{host}}` is the relay's host. */
    hint: "A JSON file with everything {{host}} stores about your account. Password and token hashes are not included.",
    saved: "Your data was saved.",
    /** The web build hands the file to the browser, which cannot report whether it was kept. */
    handedOff: "Your data was handed to the browser to download.",
    cancelled: "Nothing was saved.",
    signedOut: "Your sign-in on this server has expired. Sign in again, then download your data.",
  },
  account: {
    retry: "Retry",
  },
  deleteAccount: {
    openBrowser: "Open account in browser",
    /** The notice once the account is gone. `{{host}}` is the relay's host. */
    deleted: "Your account on {{host}} was deleted.",
    open: "Delete account...",
    openAria: "Delete account...",
    /** `{{host}}` is the relay's host, e.g. `relay.example.com`. */
    warning:
      "This deletes your account on {{host}}, and it cannot be undone. Your devices and sign-ins, the machines you enrolled and their sessions, your archives, and any workspace only you use are deleted. Other people lose access to your machines. You are removed from workspaces you share.",
    passwordLabel: "Your account password",
    confirm: "Delete account permanently",
    /** Stable while the request is in flight, so a screen reader does not re-announce it. */
    confirmAria: "Delete account permanently",
    deleting: "Deleting...",
    cancel: "Cancel",
    close: "Close",
    passwordRequired: "Enter your account password to delete the account.",
    passwordIncorrect: "That password is not right. Nothing was deleted.",
    signedOut: "Your sign-in on this server has expired. Sign in again, then delete the account.",
    administrator: "Administrator accounts cannot delete themselves here. Ask the relay's operator.",
    blocked: "Nothing was deleted. These workspaces would be orphaned or destroyed with your account:",
    /** One list item: the workspace's name, then why it blocks. */
    blockedItem: "{{workspace}}: {{reason}}",
    blockedSoleOwner: "other people use it and you are its only owner",
    blockedInUse: "it still holds another person's machine or archive",
    /** A reason the relay sent that this build does not know by name -- described, not guessed. */
    blockedOther: "deleting your account would affect other people's data in it",
    blockedRemedy: "Remove the other members and what they left there, or ask the relay's operator.",
  },
};
