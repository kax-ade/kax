/**
 * workspace strings. Key scheme: `workspace.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * # What is in here, and what deliberately is not
 *
 * The nav, the page chrome, and the two things the Members page says that no other surface does:
 * what a role may do, and which machines a person can reach. The *bodies* of the settings sections
 * (`components/workspace/GeneralSection.tsx` and its siblings) are hardcoded English and stay that
 * way for now -- they were never translated, and translating them is a job of its own rather than
 * a thing to bury inside a layout change.
 *
 * # The capability phrases are clauses, not a sentence
 *
 * `roles.*` are the individual things a role may do, joined by the page with a separator. Splitting
 * them is what lets a translator reorder them, and it is why there is no "can rename, invite and
 * manage members" key: that string would have to be rewritten in full every time the lattice grew
 * a capability, in every locale.
 */
export const workspace = {
  pluginTab: {
    waitingMachineUnknown: "Waiting for {{machine}} to appear on this connection.",
    waitingMachineOffline: "Waiting for {{machine}} to come online.",
    waitingRoster: "Waiting for {{machine}}'s plugins.",
    waitingSession: "Waiting for the chat this tab belongs to.",
    waitingDocument: "Loading {{plugin}}…",
    goneDisabled: "{{plugin}} is turned off on {{machine}}.",
    goneNotInstalled: "{{plugin}} is not installed.",
    goneNoDocument: "{{plugin}} has no document CADRE can show here.",
    goneNoLoader: "This build of CADRE ships no plugin loader, so it cannot show {{plugin}}.",
    goneSessionEnded: "The chat this tab belonged to has ended.",
    openStore: "Open Plugin Store",
    reopenForProject: "Reopen for {{directory}}",
    close: "Close",
  },
  pluginSidebar: {
    resumeChat: "{{chat}} (resumes on send)",
    toggle: "Toggle plugin shortcuts",
    browse: "Browse Plugin Store",
    heading: "Plugins",
    noProject: "Select a project with a checkout to open plugins.",
    offline: "The project’s machines are offline.",
    loading: "Loading plugins…",
    upgrade: "Update this machine’s background service to open plugins without a chat.",
    readFailed: "Could not load plugins. Click to retry.",
    empty: "No editor plugins are enabled.",
    openFailed: "Could not open the plugin. Please try again.",
    chooseTarget: "Choose a machine and directory",
    chooseChat: "Choose a chat",
    noChats: "No writable chats in this checkout. Create a chat before sending to AI.",
    cancel: "Cancel",
    send: "Send",
  },
  nav: {
    /** The `aria-label` of the nav region between the workspace title and the chat list. */
    regionAria: "workspace",
    search: "Search",
    plugins: "Plugin Store",
    settings: "Settings",
    members: "Members",
    /**
     * Why all four rows are inert while the engine is down (design 2026-09-06 §D6). Every one of
     * them needs a daemon to answer, so this is a reason rather than a refusal.
     */
    needsEngine: "Not available until the engine is running",
  },
  /**
   * The local workspace's home page — the setup checklist while things are outstanding, the hub for
   * this machine once they are not. See `components/workspacePages/LocalHomePage.tsx`.
   */
  home: {
    setupTitle: "Set up this machine",
    setupLead: "Three things, in order. Only the next one is available.",
    readyTitle: "This machine",
    readyLead: "Everything is set up. Start a chat, or change how this machine is configured.",

    engineTitle: "Engine",
    engineRunning: "Running.",
    engineStarting: "Starting…",
    /** Nothing has answered the probe yet. Milliseconds, but it must not read as "stopped". */
    engineChecking: "Checking…",
    engineStopped: "Not running. CADRE runs your agents through it, watches your folders, and keeps going after you close this window.",
    /**
     * Not running and not startable from here — a port held by something else, a start the engine
     * refused, or a build with no host to start one on. The failure panel carries the engine's own
     * words for each, so this points there rather than paraphrasing a diagnosis it does not have.
     */
    engineBlocked: "Not running, and it can't be started from here. The message on screen says why.",
    startEngine: "Start the engine",
    startEngineAria: "start the engine on this machine",

    agentTitle: "Agent",
    agentLead: "CADRE drives an agent you have installed. It never signs in for you.",
    agentDone: "Ready.",
    agentWaiting: "Waiting for the engine.",
    /** The roster has not answered yet, so every agent's state is unknown - said, not left blank. */
    agentChecking: "Asking this machine what it can run…",
    /** Never composed: `reason` is the daemon's own sentence about why it cannot launch the vendor. */
    agentMissing: "{{vendor}} is not installed — {{reason}}",
    /**
     * "No sign-in", not "not signed in as anybody" — and the positive form below is **"configured"**
     * rather than "signed in".
     *
     * One word has to cover both vendors, and what CADRE reads is not the same fact for each: for
     * Claude it is an OAuth account's email, for Codex the selected provider and its base URL, which
     * says a provider is configured and nothing about a credential behind it. So the weaker word is
     * the only true one. It is the same honesty the page's header owes §D10 - configured, never
     * verified.
     */
    agentSignedOut: "{{vendor}} is installed, but CADRE found no sign-in for it.",
    agentReady: "{{vendor}} is configured.",
    install: "Install {{vendor}}",
    installAria: "open the {{vendor}} install instructions",
    copyCommandAria: "copy the {{vendor}} sign-in command",
    copy: "Copy",
    copied: "Copied",

    folderTitle: "Folder",
    folderLead: "Pick a folder to work in. You can add more later.",
    folderWaiting: "Waiting for an agent.",
    folderDone_one: "{{count}} folder.",
    folderDone_other: "{{count}} folders.",
    addFolder: "Choose a folder",
    addFolderAria: "add a folder on this machine",

    newChat: "New chat",
    newChatAria: "start a new chat on this machine",
    /** One line of what is set up. `vendors` is a joined list, so it stays a single substitution. */
    summary_one: "{{vendors}} ready · {{count}} folder",
    summary_other: "{{vendors}} ready · {{count}} folders",

    linksHeading: "Settings",
    linksAria: "settings for this machine",
    appSettings: "App settings",
    /** The fallback name when the roster has not said what this box is called. */
    thisMachine: "This machine",
  },
  page: {
    /** The home page's chrome title. It has no back button; see `WorkspacePageHost`'s `backOf`. */
    homeTitle: "This machine",
    searchTitle: "Search all chats",
    pluginsTitle: "Plugin Store",
    settingsTitle: "Workspace settings",
    membersTitle: "Members",
    /**
     * The `<` in the header names its destination, not the page it leaves.
     *
     * There is no `x` and no window to shut: dismissing a page puts the conversation back. Two
     * strings rather than one interpolated with the page's title, because the two backs land in
     * different places - see `WorkspacePageHost`'s `backOf`.
     */
    backAria: "back to the conversation",
    /** The one page reachable from another page goes up to it instead. */
    backToSettingsAria: "back to workspace settings",
  },
  pluginStore: {
    /** The page's own heading; the host chrome above it already says "Plugin Store". */
    title: "Plugins",
    lead: "Extend CADRE on {{machine}} with editors, widgets and services.",
    searchPlaceholder: "Search plugins",
    /** The strip of tiles for what is turned on, named for the machine because that is where "installed" holds. */
    installedSection: "Installed plugins",
    installedCount_one: "{{count}} plugin",
    installedCount_other: "{{count}} plugins",
    installedNone: "Nothing installed yet. Pick a plugin below to get started.",
    installedTileAria: "{{plugin}}, installed. View details",
    /**
     * Where a package came from, on its tile and card. Only the two sources a person can act on
     * are named: a bundled package ships with the app and cannot be removed; a sideloaded one was
     * put there by hand (a URL or a local directory) and is theirs to keep in step. A registry
     * install is the ordinary case and wears nothing.
     */
    badgeBundled: "Bundled",
    badgeSideloaded: "Sideloaded",
    /**
     * Package directories the daemon found and could not load, each with its reason. Named rather
     * than dropped: a package a person installed that vanished from the catalog with no word would
     * read as the Store losing it.
     */
    notLoaded: "Not loaded",
    notLoadedLead: "Package directories on {{machine}} that could not be loaded.",
    filterAria: "Filter by contribution type",
    filterAll: "All",
    catalogSection: "Official plugins",
    catalogCount_one: "{{count}} available",
    catalogCount_other: "{{count}} available",
    /*
      The registry's catalog, under the machine's own list (spec 2026-09-08 §3.5).

      **The button is `catalogGet`, never "Install".** This page already spends Install/Uninstall on
      the app-wide layer and Add/Delete package on package files, so a third verb is what keeps the
      three layers tellable apart. `catalogUnreachable` is one sentence for all three
      `RegistryError` kinds on purpose: offline, refused and malformed are one fact to a reader, and
      the detail rides in the row's `title` for whoever needs it.
    */
    catalogRegistrySection: "From the registry",
    catalogRegistryCount_one: "{{count}} package",
    catalogRegistryCount_other: "{{count}} packages",
    catalogLoading: "Reading the registry…",
    catalogUnreachable: "The registry could not be reached.",
    catalogEmpty: "The registry lists no packages yet.",
    catalogNoMatches: "No packages in the registry match “{{query}}”.",
    catalogPublisher: "by {{publisher}}",
    catalogVersion: "v{{version}}",
    /*
      **Not "Installed".** This says the package's *files* are on the machine at that version, which
      is the package layer; whether the plugin is offered anywhere is the app-wide record that
      Install/Uninstall own, and the two can disagree. A catalog row that borrowed the word would
      claim the one thing that might be false. Raised by an independent review.
    */
    catalogOnMachine: "On this machine",
    /** A version this daemon could not load, so *Get* would only ever earn a refusal. */
    catalogIncompatible: "Needs a newer CADRE",
    catalogIncompatibleAria: "{{plugin}} {{version}} needs a newer version of CADRE",
    catalogGet: "Get",
    catalogGetAria: "Get {{plugin}} {{version}} from the registry",
    catalogGetting: "Getting…",
    /** The registry answered a version document for a different plugin or version than was asked for. */
    catalogMismatch: "The registry answered with a different package than {{plugin}}. Nothing was installed.",
    catalogYanked: "{{plugin}} {{version}} has been withdrawn from the registry. Nothing was installed.",
    catalogNoAsset: "{{plugin}} {{version}} has no archive to download. Nothing was installed.",
    /** On an *installed* row, when the catalog has a newer version this daemon can run. */
    catalogUpdate: "Update to {{version}}",
    catalogUpdateAria: "Update {{plugin}} to {{version}} from the registry",
    /** The workspace nav's Plugins badge, and what a screen reader hears instead of a bare number. */
    catalogUpdatesAria_one: "{{count}} plugin update available",
    catalogUpdatesAria_other: "{{count}} plugin updates available",
    /*
      What the confirmation can say about a registry package that it cannot say about a file or a
      URL: the registry answered a version document, so there is a name, a publisher, a version and
      -- when the release ships one archive -- the digest the daemon will verify against.
    */
    catalogConfirmPlugin: "Plugin",
    catalogConfirmPublisher: "Publisher",
    catalogConfirmVersion: "Version",
    catalogConfirmDigest: "sha256",
    noMatches: "No plugins match “{{query}}”.",
    noMatchesKind: "No plugins of this type.",
    clearFilters: "Clear search and filters",
    permissionsNone: "This plugin asks for no permissions.",
    noMachine: "CADRE could not identify a machine for plugins.",
    machinePicker: "Machine:",
    machinePickerAria: "machine whose plugins to show",
    loading: "Loading plugins…",
    loadFailed: "Plugins could not be loaded: {{message}}",
    retry: "Try again",
    empty: "This build includes no plugins.",
    offline: "{{machine}} is offline. Installed plugins are visible, but cannot be changed.",
    official: "Official",
    installed: "Installed",
    unavailable: "Unavailable",
    offlineBadge: "Offline",
    // A plugin with a background service needs Node.js on the machine that runs it. Two strings:
    // the badge names the fact, the button names the fix.
    needsNode: "Requires Node.js — not found",
    needsNodeAria: "{{plugin}} requires Node.js, which was not found on this machine",
    setUpNode: "Set up Node…",
    setUpNodeAria: "open Settings to choose or download Node.js",
    version: "Version {{version}}",
    install: "Install",
    installAria: "Install {{plugin}}",
    installing: "Installing…",
    uninstall: "Uninstall",
    uninstallAria: "Uninstall {{plugin}}",
    enabledOn: "On {{machine}}",
    disabledOn: "Off on {{machine}}",
    enableOnAria: "Turn {{plugin}} on for {{machine}}",
    disableOnAria: "Turn {{plugin}} off for {{machine}}",
    uninstalling: "Uninstalling…",
    statusNotInstalled: "{{plugin}} is not installed",
    statusInstalled: "{{plugin}} installed",
    statusInstalling: "Installing {{plugin}}…",
    statusUninstalling: "Uninstalling {{plugin}}…",
    open: "Open",
    openAria: "Open {{plugin}}",
    refusedDisabled: "{{plugin}} is turned off on this machine.",
    refusedNotInstalled: "{{plugin}} is not installed.",
    refusedOffline: "This machine is offline.",
    refusedNoProject: "{{plugin}} needs a project on this machine to open.",
    refusedNoBundle: "This build of CADRE cannot show {{plugin}}.",
    refusedOutdated: "This machine's engine is too old to open {{plugin}} without a chat.",
    details: "View details for {{plugin}}",
    permissions: "Permissions",
    contributions: "Contributions",
    permissionNetwork: "Network",
    permissionStorage: "Storage",
    permissionDownloads: "Downloads",
    kindEditor: "Editor",
    kindWidget: "Widget",
    kindTheme: "Theme",
    kindService: "Service",
    /** Beside a theme contribution in the drawer: make it this window's theme (and take its fonts). */
    applyTheme: "Apply",
    applyThemeAria: "Apply the {{theme}} theme",
    themeApplied: "Applied",
    openHint: "Open a chat on {{machine}} to use this plugin.",
    /** The settings form in the details drawer, drawn from the manifest's `settings`. */
    settings: "Settings",
    settingsLoading: "Reading settings…",
    settingsReadFailed: "Settings could not be read: {{message}}",
    settingsSave: "Save settings",
    settingsSaving: "Saving…",
    settingsSaved: "Settings saved.",
    settingsFailed: "Settings could not be saved: {{message}}",
    settingsReadOnly: "Only the machine's owner can change these settings.",
    secretSet: "Set. Leave blank to keep it.",
    secretUnset: "Not set.",
    secretClear: "Clear the saved value",
    /*
      The **package** layer: files on one machine. Named apart from `install*`/`uninstall*` above,
      which this Store spends on the *app-wide* record of whether a plugin is offered anywhere -- two
      orthogonal questions that would otherwise share a word and teach a reader that one control
      undoes the other. Hence "Add"/"Delete package" here and "Install"/"Uninstall" there; never
      reuse an `install*` key for one of these.
    */
    packageAddFromFile: "Add from file…",
    packageAddFromFileAria: "Add a plugin package from a file on this machine",
    packageAddFromUrl: "Add from URL…",
    packageAddFromUrlAria: "Add a plugin package from a URL",
    /** The inline prompt the URL button opens. Refusals are reported here, beside the box. */
    packageUrlLabel: "Package URL",
    packageUrlPlaceholder: "https://example.com/plugin-1.0.0.tgz",
    packageUrlSubmit: "Add",
    packageUrlCancel: "Cancel",
    packageUrlEmpty: "Enter the URL of a plugin package.",
    packageUrlUnparsable: "That is not a URL CADRE can read.",
    packageUrlScheme: "Only http and https URLs can be added.",
    packageUrlTooLong: "That URL is too long to send.",
    /*
      The confirmation every add goes through. There is no manifest yet -- the daemon is what opens
      the archive -- so this confirms the *source* and the permission posture, not a plugin's name.
      `packageConfirmPermissions` is the release's whole security disclosure at this point: there is
      no per-permission prompt, so it is said here every time.
    */
    packageConfirmTitle: "Add this plugin package?",
    /*
      Two leads, because only one of them is true of a given source: a URL is fetched over the
      daemon's own link, a path is a file already sitting on that machine's disk. One shared "download
      and unpack" sentence told a person picking a local file that CADRE was about to go to the
      network, in the one dialog whose job is to say accurately what is about to happen.
    */
    packageConfirmLead: "CADRE will download and unpack it on {{machine}}.",
    packageConfirmLeadFile: "CADRE will read and unpack it on {{machine}}.",
    packageConfirmSource: "Source",
    packageConfirmPermissions:
      "This release grants every permission a plugin declares; a service runs with the same access as the daemon.",
    packageConfirmAdd: "Add",
    packageConfirmCancel: "Cancel",
    /** On an installed package's card: take its files off this machine. Not "Uninstall" -- see above. */
    packageDelete: "Delete package",
    packageDeleteAria: "Delete {{plugin}}'s package from this machine",
    /** Same command, different meaning: deleting the installed copy lets the bundled twin load again. */
    packageRevert: "Revert to bundled",
    packageRevertAria: "Revert {{plugin}} to the bundled version on this machine",
    packageDeleteTitle: "Delete from this machine",
    packageDeleteBody: "{{plugin}} will be removed from {{machine}}. Its settings are left alone.",
    packageRevertTitle: "Revert to bundled",
    packageRevertBody: "The installed copy of {{plugin}} will be removed from {{machine}}, and the bundled version loads again.",
    packageDeleteConfirm: "Delete",
    packageDeleteCancel: "Cancel",
    /** On a *Not loaded* row, which has no id to name it by -- only its root-relative directory. */
    packageDeleteDirectory: "Delete",
    packageDeleteDirectoryAria: "Delete the package directory {{directory}} from this machine",
    packageDeleteDirectoryBody: "{{directory}} will be removed from {{machine}}.",
    /** An install the daemon says is still running: a spinner, and this plugin's actions disabled. */
    packageAdding: "Adding…",
    packageAddingAria: "Adding {{plugin}} to {{machine}}…",
  },
  /**
   * The headings on the settings page, one per section.
   *
   * Here rather than left as the literals they were, because the page's *title* is translated and
   * the headings under it were not: a zh-CN reader got "工作区设置" over "General"/"Invite"/
   * "Connection"/"Machines", which reads as a half-finished page rather than as a deliberate line.
   * The section *bodies* are still hardcoded English (see this file's header) - a heading is one
   * word and a job of its own; translating the controls under it is not.
   */
  section: {
    general: "General",
    invite: "Invite",
    connection: "Connection",
    machines: "Machines",
  },
  members: {
    /** The heading over the roster. */
    title: "Members of {{workspace}}",
    /** Prefix on the line listing what this person's role may do. */
    can: "can",
    /** Prefix on the line listing the machines this person can reach. */
    machines: "machines",
    /** Some machine's access could not be read, and the reason is ownership rather than absence. */
    machinesUnknown_one:
      "Access on 1 machine you don't own isn't shown here — only a machine's owner may read who can reach it.",
    machinesUnknown_other:
      "Access on {{count}} machines you don't own isn't shown here — only a machine's owner may read who can reach it.",
    /** Not a permission claim: the read failed, which is a different thing from "no access". */
    machinesUnreadable_one:
      "1 machine couldn't be read just now, so access on it isn't shown.",
    machinesUnreadable_other:
      "{{count}} machines couldn't be read just now, so access on them isn't shown.",
    /** A person the relay says reaches none of the machines whose permissions we could read. */
    machinesNone: "none of the machines you own",
  },
  roles: {
    everything: "everything in this workspace",
    rename: "rename the workspace",
    invite: "invite people",
    manageMembers: "manage members",
    startSessions: "start and join sessions",
    readOnly: "read sessions, and nothing else",
  },
};
