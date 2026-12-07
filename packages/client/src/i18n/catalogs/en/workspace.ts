/**
 * workspace strings. Key scheme: `workspace.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * # What is in here, and what deliberately is not
 *
 * The nav, the page chrome, the Members page, and the Machines section's body (#998). The other
 * settings sections' *bodies* (`components/workspace/GeneralSection.tsx` and its siblings) are
 * hardcoded English and stay that way for now -- they were never translated, and translating them
 * is a job of its own rather than a thing to bury inside a layout change.
 *
 * # The capability phrases are clauses, not a sentence
 *
 * `roles.*` are the individual things a role may do, joined by the page with a separator. Splitting
 * them is what lets a translator reorder them, and it is why there is no "can rename, invite and
 * manage members" key: that string would have to be rewritten in full every time the lattice grew
 * a capability, in every locale.
 */
export const workspace = {
  /** `components/workspace/errors.ts`: a refused workspace write, as a reader can act on it. */
  writeError: {
    /** For a 401 *and* a 403: permission, never existence -- see that file for why. */
    notManager: "You may not manage this workspace.",
    ownerFixed: "The workspace owner cannot be changed here.",
    badRequest: "The relay refused that: check the role and try again.",
    /** Any other status. The number stays, because it is the clue a bug report needs. */
    failed: "The relay could not complete that (HTTP {{status}}).",
  },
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
    readFailed: "Could not load plugins.",
    retry: "Try again",
    empty: "No editor plugins are enabled.",
    openFailed: "Could not open the plugin. Please try again.",
    chooseTarget: "Choose a machine and directory",
    chooseChat: "Choose a chat",
    noChats: "No writable chats in this checkout. Create a chat before sending to AI.",
    cancel: "Cancel",
    send: "Send",
  },
  /**
   The delegation rule's own copy (D4). Four clauses, and the last is the one a reader would
   otherwise have to infer: this answer is about *this call*, a plugin can ask again, and a person
   who wants to stop being asked at all can say so in Settings — which is the honest place to say it,
   because the alternative is an exemption nobody can find.
  */
  pluginConfirm: {
    setAllowance: "Set allowance",
    titleAllowance: "Confirm {{plugin}} generation allowance",
    effectAllowance: "Authorize the finite total shown for the named generation budget and account.",
    limitAllowance: "Future generations can use this allowance. Agent tool approvals still apply. Revoking blocks new admission; already admitted requests may still charge.",

    titlePurchase: "Confirm {{plugin}} purchase",
    effectPurchase: "Buy account ownership of this asset at the exact coin price shown.",
    limitPurchase: "CADRE asks for every purchase, whatever your settings. This does not approve future spending.",
    effectArcade: "Publish a playable version or change remix permission on Gear Zero.",
    limitEveryArcade: "CADRE asks for each public change, whatever your settings. Check the game, account, environment and effect before allowing it.",
    title: "{{plugin}} wants to act",
    effectSendInput: "Send this into the chat \u2039{{chat}}\u203a on \u2039{{machine}}\u203a.",
    effectWriteFile: "Write files on \u2039{{machine}}\u203a.",
    effectOffMachine: "Read from the plugin and act on \u2039{{machine}}\u203a.",
    /** Always shown: what this answer does *not* do. */
    limit: "This allows one action. The plugin can ask again, and Settings can turn these confirmations off entirely.",
    allow: "Allow once",
    deny: "Don't allow",
    allowForChat: "Allow for this chat",
    /**
     The `cadre-plugin-bridge.openExternal` variant (#1103). The address itself is drawn under the
     sentence, host first; `limitEveryTime` replaces `limit` because neither "allow for this chat"
     nor the Settings switch applies to an address.
    */
    titleOpenUrl: "{{plugin}} wants to open a web address",
    effectOpenUrl: "Open this address in your web browser:",
    limitEveryTime: "CADRE asks every time a plugin opens a web address, whatever your settings. Check the address before you open it.",
    openUrl: "Open in browser",
  },
  /** The page behind the nav's `Archived` row. */
  archivedPage: {
    empty: "Nothing archived yet. Filing a conversation from its row in the chat list puts it here.",
    /** Under the page title. Sending is what brings a conversation back: the daemon un-archives on an accepted message. */
    hint: "Open a conversation to read it. Sending a message in it moves it back to the chat list.",
    /** The `aria-label` of the list of archived conversations. */
    listAria: "archived conversations",
    /** Shown when the editor area could not put an archived conversation on screen. */
    openFailed: "Could not open the session",
  },
  nav: {
    /** The `aria-label` of the nav region between the workspace title and the chat list. */
    regionAria: "workspace",
    /**
     * The nav's first row, which starts a chat on the machine the switcher names. Its tooltip is
     * `project.projectActions.newChatTitle`, which names that machine.
     */
    newChat: "New chat",
    /** Its reason when the roster has no machine at all to start one on. */
    newChatNoMachine: "No machine to start a chat on",
    search: "Search",
    plugins: "Plugin Store",
    // The sidebar row, which opens the selected machine's settings.
    machineSettings: "Machine settings",
    /** Its reason when the roster has no machine whose settings it could open. */
    machineSettingsNoMachine: "No machine to open settings for",
    /**
     * Where archived conversations went.
     *
     * A nav row rather than a heading in the list, because the archive is the one place the sidebar
     * deliberately does *not* show: a list you can finish is the whole point of filing something,
     * and a collapsed section at the bottom would be the sink `done` already was.
     */
    archived: "Archived",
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
    /** An experimental agent's name inside the agent rows' sentences (#752): Claude and Codex are the alpha's agents. */
    experimentalVendor: "{{vendor}} (experimental)",
    setupTitle: "Set up this machine",
    setupLead: "Four things, in order, for new chats.",
    /** The same, when the import section below is on the page: it does not wait for the steps. */
    setupLeadWithImport: "Four things, in order, for new chats. Importing sessions below does not have to wait.",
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

    /**
     * Node.js is a requirement (the Claude driver and every plugin service run on it) and CADRE does
     * not ship one. The lead says both, because "why is a chat app asking me for Node" is the
     * question a reader arrives with.
     */
    nodeTitle: "Node.js",
    nodeLead: "Claude and plugins run on Node.js {{major}} or newer. CADRE doesn't bundle it: it uses this machine's own, or downloads one just for CADRE.",
    nodeChecking: "Checking this machine for Node.js…",
    nodeReadFailed: "Could not check Node.js on this machine.",
    nodeDownloading: "Downloading Node.js…",
    nodeDone: "Node.js {{version}}.",
    nodeWaiting: "Waiting for the engine.",
    nodeDownload: "Download Node.js {{version}}",
    nodeDownloadAria: "download Node.js for CADRE on this machine",
    /** Offered only after a download failed: the route to the page that takes a path of your own. */
    nodeChooseOwn: "Use my own Node.js instead",

    agentTitle: "Agent",
    agentLead: "CADRE drives an agent you have installed. It never signs in for you.",
    agentDone: "Ready.",
    agentWaiting: "Waiting for Node.js.",
    /** The roster has not answered yet, so every agent's state is unknown - said, not left blank. */
    agentChecking: "Asking this machine what it can run…",
    agentReadFailed: "Could not check the agents on this machine.",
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
    /**
     * The **only** string on this page allowed to say a vendor works, and the difference from
     * `agentReady` is the whole provider-probe spec: that one reports what a file says, this one
     * reports that a real turn against the resolved route completed.
     */
    agentWorking: "{{vendor}} is working.",
    /** Never composed: `reason` is the vendor's own error text from the failed turn. */
    agentBroken: "{{vendor}} is configured but a test message failed — {{reason}}",
    agentTesting: "Testing {{vendor}}…",
    install: "Install {{vendor}}",
    installAria: "open the {{vendor}} install instructions",
    copyCommandAria: "copy the {{vendor}} sign-in command",
    copy: "Copy",
    copied: "Copied",

    /**
     * The environment check (#1380): `components/home/environmentChecks.ts` produces the findings and
     * `EnvironmentCheckPanel` renders them. Each `message.*` is one finding's sentence; the daemon's or
     * the vendor's own words go beneath it, never into it.
     */
    checks: {
      title: "Environment check",
      redetect: "Check again",
      checking: "Checking…",
      pending: "Checking this machine…",
      allClear: "No problems found on this machine.",
      summary_one: "{{count}} thing to look at.",
      summary_other: "{{count}} things to look at.",
      copyUnavailable: "Could not copy. Run {{command}} in a terminal.",
      severity: { error: "problem", warning: "warning", info: "note" },
      message: {
        nodeMissing: "No usable Node.js {{major}} or newer. Claude and plugin services need it.",
        nodeConfiguredBroken: "The Node.js path chosen for CADRE does not run: {{path}}",
        nodeReadFailed: "Could not check Node.js on this machine.",
        providersReadFailed: "Could not check the agents on this machine.",
        agentNotInstalled: "{{vendor}} is not installed.",
        noAgentInstalled: "No agent is installed, so no chat can start on this machine.",
        executableNotFound: "The {{vendor}} program CADRE was told to use is not there: {{path}}",
        executableRejected: "{{vendor}} was found but would not run: {{path}}",
        executableShim: "{{vendor}} starts through a .cmd shim ({{path}}). CADRE can use it, but a native executable is preferred — choose one in Machine settings › Agents if you have it.",
        executableIdentity: "The {{vendor}} program at {{path}} may not be {{vendor}}.",
        signedOut: "CADRE could not see a sign-in for {{vendor}}. If its chats fail to start, run {{command}} in a terminal.",
        settingsUnreadable: "{{vendor}}'s settings file could not be read: {{path}}",
        probeFailed: "{{vendor}} is configured, but a test message failed.",
        probeFailedAt: "{{vendor}} is configured, but a test message to {{endpoint}} failed. Check that the address is right and reachable from this machine.",
        cliOutdated: "{{vendor}} {{version}} is older than {{recommended}}, the version CADRE was tested with.",
        idleWorktrees: "Idle worktrees on this machine: {{count}}. Their chats have ended and nothing in them is uncommitted or unpushed, so they can be removed.",
        idleWorktreesSized: "Idle worktrees on this machine: {{count}}, about {{size}}. Their chats have ended and nothing in them is uncommitted or unpushed, so they can be removed.",
        godotMissing: "Godot is needed by {{plugins}}, and none was found on this machine. Install Godot 4, or set its path in the plugin's settings.",
        godotSeveral: "{{count}} Godot installs were found; {{plugins}} will use {{path}}. Choose another in the plugin's settings if you prefer.",
        environmentReadFailed: "Could not check this machine's MCP servers, config files and proxy settings.",
        mcpUnreachable: "{{vendor}}'s MCP server {{subject}} does not answer at {{target}}. Every chat that loads it waits on it.",
        mcpCommandMissing: "{{vendor}}'s MCP server {{subject}} runs {{target}}, which is not installed on this machine.",
        configUnknownKey: "Codex ignores {{subject}} in its config.toml. It may be misspelled or no longer supported.",
        notifyMissing: "Codex's notify setting runs {{target}}, which is not on this machine.",
        endpointUnreachable: "{{subject}} points at {{target}}, and nothing answers there. Requests that go through it will fail.",
        endpointUnreachableIn: "{{subject}} in {{file}} points at {{target}}, and nothing answers there.",
        modelsNotServed_one: "{{count}} model in Codex's list is not served by {{subject}}.",
        modelsNotServed_other: "{{count}} models in Codex's list are not served by {{subject}}.",
        environmentOther: "{{subject}}: this machine reported a problem this version of CADRE cannot describe.",
      },
      fix: {
        redetect: "Check again",
        retest: "Test again",
        openProviders: "Open Agents settings",
        openNode: "Open Node.js settings",
        openInstall: "Install instructions",
        copyCommand: "Copy {{command}}",
        reviewIdleWorktrees: "Review idle worktrees…",
        openPluginStore: "Open the Plugin Store",
        disableMcp: "Disable this server…",
        removeKey: "Remove this setting…",
        hideModels_one: "Hide it in CADRE",
        hideModels_other: "Hide {{count}} in CADRE",
      },
      hid_one: "{{count}} model hidden from CADRE's model menus on this machine.",
      hid_other: "{{count}} models hidden from CADRE's model menus on this machine.",
      edit: {
        title: "Change a setting in the agent's own file?",
        lead: "CADRE will change only this key. Everything else in the file, including comments, stays as it is.",
        file: "File",
        key: "Setting",
        before: "Now",
        after: "After",
        notSet: "not set",
        removed: "removed",
        backup: "A copy of the file is saved beside it first, and you can undo the change from here.",
        cancel: "Cancel",
        confirm: "Change it",
        changing: "Changing…",
        changed: "Changed {{key}} in {{file}}.",
        restoredFile: "Restored {{file}} from the backup.",
        restoredKey: "Restored {{key}} in {{file}} from the backup. Changes made to the rest of the file since were kept.",
        backupAt: "Backup: {{backup}}",
        undo: "Undo",
      },
    },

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

    /**
     * The warning banner. Closable, and it returns on the next mount — see `AgentWarning`, where
     * the dismissal is deliberately component state rather than a stored preference.
     */
    warnBrokenTitle: "An agent on this machine is not working",
    warnBrokenVendor: "{{vendor}}: {{reason}}",
    warnNoneTitle: "No agent is set up on this machine",
    warnNoneLead: "CADRE drives an agent you have installed and signed in yourself. Until one is, a chat has nothing to run.",
    warnConfigure: "Configure",
    warnRetry: "Test again",
    warnTesting: "Testing…",
    warnDismissAria: "hide this warning",

    /**
     * Projects on this machine (#944). A local workspace no longer makes a project out of every
     * folder a session ran in, so the page offers the two ways one comes in: create it, or import
     * the folders the discovered sessions are in.
     */
    projectsHeading: "Projects",
    createProject: "Create project",
    createProjectAria: "create a project on this machine",
    importNone: "No local sessions outside a project.",
    // A folder an import did not reach because the workspace was switched away from the local one.
    importStopped: "Not imported: you switched away from your local workspace.",
    // The home page's link to the Import projects page, which holds the import itself.
    importProjects: "Import projects",
    importProjectsHint: "Choose which folders your local sessions ran in become projects.",
    // The quick setup's "Auto register" switch, offered again here (`SessionState.autoRegisterFolders`).
    autoRegisterOnHint: "Every detected folder becomes a project, and so does any folder detected later.",
    autoRegisterOffHint: "Detected folders stay out of the workspace until you import them.",
    importing: "Importing…",
    importDone_one: "Added {{count}} project.",
    importDone_other: "Added {{count}} projects.",
    /** Composed after `importDone`: the folders the daemon refused, each with its own message. */
    importFailed: "Not added: {{path}} ({{message}})",

    /** The fallback name when the roster has not said what this box is called. */
    thisMachine: "This machine",
  },
  /**
   * A shared workspace's start page (#944): what the editor area shows when nothing is open. See
   * `components/workspacePages/WorkspaceHomePage.tsx`.
   */
  start: {
    title: "Start",
    lead: "Open a chat from the sidebar, or start something new here.",
    createProject: "Create project",
    createProjectAria: "create a project in this workspace",
    createLead: "A project is a name the workspace shares. Add folders on its machines to it once it exists.",
    /** The workspace tree has not arrived, so whether this user may create a project is not known yet. */
    createPending: "Loading this workspace…",
    createNone: "Your role in this workspace can't create projects.",
    searchLead: "Find a chat on any machine you can reach.",
  },
  page: {
    /** The home page's chrome title. It has no close button; see `WorkspacePageHost`'s `closeOf`. */
    homeTitle: "This machine",
    /** The same page in a shared workspace, where it is about the workspace rather than a machine. */
    startTitle: "Start",
    searchTitle: "Search all chats",
    pluginsTitle: "Plugin Store",
    settingsTitle: "Workspace settings",
    /** The `aria-label` of the rail down the settings page's left side. */
    settingsNavAria: "workspace settings sections",
    archivedTitle: "Archived",
    projectsTitle: "Projects",
    projectsCount: "{{count}} projects",
    projectsEmpty: "No projects in this workspace yet.",
    projectsAria: "workspace projects",
    editProjectAria: "edit {{name}}",
    projectDetails: "{{checkouts}} locations · {{sessions}} chats",
    importProjectsTitle: "Import projects",
    // Auto register on, on the Import projects page: nothing is registered while the page is open.
    importAutoOnHint: "Every detected folder becomes a project when you leave this page, and so does any folder detected later.",
    // Shown instead of the import while a shared workspace is active: it would register local folders into it.
    importProjectsLocalOnly: "Importing local folders is available in your local workspace. A shared workspace keeps its own projects.",
    /**
     * The `x` in the header names what closing reveals, not the act itself.
     *
     * It sits on the right, where the session panel's own close sits, and it puts the conversation
     * back. Two strings rather than one interpolated with the page's title, because "the
     * conversation" and "home" are different places - see `WorkspacePageHost`'s `closeOf`.
     */
    closeAria: "close, back to the conversation",
    /** The same `x` when no conversation or draft is open, so closing the page shows home again. */
    closeToHomeAria: "close, back to this machine's page",
    closeToStartAria: "close, back to Start",
    closeToEditorAria: "close, back to the editor",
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
    notLoadedLead: "Packages on {{machine}} that could not be loaded or read.",
    /*
      A package that arrived and could not be read, named for what went wrong rather than for what
      it is. The categories are the closed `PluginUnreadableReason` set; `unreadableUnknownContribution`
      is the one that says "a newer CADRE would read this", which is a thing a person can act on,
      where the others are usually a package's own defect. `unreadableUnknown` is the name of last
      resort, for an entry whose manifest failed before it could say which plugin it was.
    */
    unreadableUnknown: "A plugin",
    unreadableUnknownContribution: "Made for a newer version of CADRE — update to read this package.",
    unreadableMalformedManifest: "This package's manifest could not be read.",
    unreadableMissingFile: "This package is missing a file its manifest names.",
    unreadableIncompatibleEngines: "This package needs a different version of CADRE.",
    unreadableOther: "This package could not be read.",
    /** The rows past the Store's window (#1118). `_one`/`_other` are i18next's plural suffixes. */
    unreadableMore_one: "And 1 more entry that could not be read.",
    unreadableMore_other: "And {{count}} more entries that could not be read.",
    /** The expander under the not-loaded packages (#1196); each hidden row has a Delete. */
    brokenMore_one: "Show 1 more package that could not be loaded",
    brokenMore_other: "Show {{count}} more packages that could not be loaded",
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
    /*
      The registry's copy of the manifest's `permissions`, shown before install (#1103). Attributed
      to the registry because that is whose claim it is: the archive is not open yet, and once the
      package is installed the Store row shows the package's own list.
    */
    catalogConfirmPermissions: "Permissions",
    catalogConfirmPermissionsNote: "As the registry lists them. Once installed, the plugin's row shows the package's own list.",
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
    dismissError: "Dismiss",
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
    disable: "Disable",
    enable: "Enable",
    disabling: "Disabling…",
    enabling: "Enabling…",
    disabled: "Disabled",
    disableAria: "Disable {{plugin}}",
    enableAria: "Enable {{plugin}}",
    statusDisabled: "{{plugin}} disabled",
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
    /*
      Each label says what the permission *reaches*, not that it was checked: a chip reading
      "Session data" on a plugin that never asked is the disclosure working, and a chip reading
      "Enforced" would be a promise this build does not keep.

      One chip is now backed by a real check, and the copy does not say so on purpose. A manifest
      declaring **no** `data:*` value is refused the whole family (#1113), so a row showing no data
      chip is a row describing a plugin that cannot read — but the chips are still a statement about
      what a plugin *asked for*, and which ones it declared is still not enforced (a plugin listing
      only `data:git` reads sessions). Marking the chips as enforced would promise the member-level
      rule this build does not have; the honest place for the distinction is the row with *no* chip,
      which is the case the rule is about. See `PluginPermission`'s comment and spec §5.3.1.
    */
    permissionPanel: "Panels",
    permissionDataSessions: "Session data",
    permissionDataGit: "Git data",
    permissionDataFiles: "File contents",
    kindEditor: "Editor",
    kindWidget: "Widget",
    kindTheme: "Theme",
    kindService: "Service",
    kindPanelSection: "Panel section",
    kindPanelView: "Panel view",
    kindExtensionPoint: "Extension point",
    kindExtension: "Extension",
    /** Claude, Codex, Gemini: a plugin that adds an agent chats can be started with. */
    kindAgentProvider: "Agent",
    /** On a card whose requirements are not met: the daemon's own sentences follow. */
    blocked: "Cannot run here",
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
    /** #1384: a value the daemon found on its machine (an installed Godot). */
    detectedFilled: "Found on this machine. Save to keep it.",
    detectedChoose: "Found on this machine — choose one:",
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
    /*
      Three clauses, and the second is the one a reader would otherwise have to infer. The first
      states the grant; the second states that the grant is a *disclosure* rather than a check, which
      is the honest form of the owner's deferral and the sentence a person deciding whether to add a
      package actually needs; the third is the service posture, unchanged. Naming the deferral here
      rather than only in the spec is deliberate: a permission chip that the sentence does not
      mention is a disclosure that did not happen, and a sentence that implied enforcement would be
      worse than either.
    */
    /*
      **The release's whole security disclosure**, by the comment above — so every clause here is one
      a person needs in order to decide, and the list is what the owner's answers on 2026-10-01 added:

      - the grant, and that it is a *disclosure* rather than a check (the owner's deferral) — **with
        the one exception #1113 landed**, which the clause names rather than leaving the reader to
        find `PluginPermission`'s comment. A manifest declaring no `data:*` value is refused the whole
        data family, so "a plugin that declares nothing can still read them" stopped being true the
        day that merged, and a disclosure that overstates what is allowed is the failure §10.2 exists
        to prevent. The clause says what *is* checked and what is not, because naming only the first
        would read as enforcement arriving;
      - that a gesture rule exists for a plugin's actions on a session, and that it has a **limit** —
        a `node` service runs as the daemon's user and is not covered by it (§6.1), which is a
        sentence a reader cannot be expected to infer from "a service runs with the same access";
      - that the gestures can be **turned off** by the person, which is a capability the install
        screen owes them a way to know about before they install rather than after (§11 answer 2).

      **And attribution, which §10.2 required and this sentence did not say at all** — the fourth
      clause, added when the rest of the item was found to be one short. §10.2's requirement is that
      the sentence state "the attribution rule's actual reach (§6.3) rather than implying a
      plugin-injected turn is labelled everywhere", and the failure it names is a reader learning
      *nothing* about attribution rather than learning something too broad. So it says what the
      reach is, in one clause, and does not enumerate the gaps: an install screen is read by somebody
      deciding whether to install, and a list of the three places a label is lost is a paragraph they
      will not finish.

      **The clause was held until the image path was fixed, and that is why it says "every turn"
      now.** `host.sendImage` staged its bytes and typed the prompt through the text path's send
      without the plugin's origin, so an image turn was unattributed whatever the confirm said — the
      claim would have been false of a real method at the moment it was written. That is fixed
      (#1111): both senders go through one `sendPluginTurn`, so *every* turn a plugin sends carries
      its identity. A wider sentence than the one that was true last week is only worth writing once
      the code makes it true.

      **The archive gap is the one thing here that is permanent, and it is deliberately not in this
      sentence.** §6.3 and §10 both say an archive is the vendor's own transcript bytes, so no field
      CADRE adds can put an attribution in it; §10.2 closes by saying whatever this string claims has
      to be true of the archive too. The clause below is therefore written about *this app's* turns
      and the viewer's own history, not about a sealed archive — `docs/known-limitations.md` carries
      the archive limit, which is where a person goes to read limits. This is a disclosure, not a
      manual.
    */
    packageConfirmPermissions:
      "This release grants every permission a plugin declares — including session and git data — and mostly does not enforce them: it does not check which data permissions a plugin declared, so one declaring session data can still read git data. It does refuse every data method to a plugin declaring no data permission at all. A plugin's actions on a chat go through a confirmation you see first, and you can turn those confirmations off in Settings. Neither covers a plugin that runs a background service: it runs with the same access as the daemon. Every turn a plugin sends into a chat is labelled as coming from that plugin — including when the confirmations above are turned off; the label records who acted, so the bypass skips the question and not the record.",
    packageConfirmAdd: "Add",
    packageConfirmCancel: "Cancel",
    /*
      The **re-raised** screen (spec 2026-09-30 §5.3): the same dialog, shown a second time because
      the version that just landed declares something the one it replaced did not, or has stopped
      declaring something it did.

      Four things this wording owes the reader, each of which a shorter sentence loses:

      - it is a **confirmation and not a prompt**, so it has to say the thing already happened:
        "the plugin is installed and switched off until you answer";
      - what changed, named, so the answer is about one fact rather than the whole declaration;
      - that answering **yes** turns it on, because the buttons are otherwise ambiguous about whether
        they are being asked about an install that has not happened;
      - that answering **no** leaves it off and does not undo anything — the files are on disk either
        way, and a person who thinks "no" uninstalls it has been misled about the state of their
        machine.
    */
    packageConfirmChangedTitle: "This update changes what the plugin may do",
    packageConfirmChangedAdded:
      "{{version}} is installed on {{machine}}, and it asks for permissions the version you had did not — listed below. It is switched off on that machine until you answer.",
    /*
      The removal case, and a different sentence rather than the same one with an empty list. §5.3's
      withdrawal paragraph is why this raises at all: the declaration the person agreed to is not the
      one now in force, and the screen exists so it is re-read. A version that declares *less* is the
      one case where "it asks for more" would be a false statement about what happened — and a person
      who is told a plugin widened when it narrowed learns not to read these screens.
    */
    /*
      The neutral one, for a daemon that raised the question without naming a delta. It asserts only
      what is known -- the declaration is not the one you agreed to -- and lists nothing, because
      `permissionsChanged: true` with no `addedPermissions` says nothing about the direction. Both of
      the other sentences claim a direction, which is exactly what makes them wrong here.
    */
    packageConfirmChanged:
      "{{version}} is installed on {{machine}}, and CADRE cannot show you what it declares compared with what you had. It is switched off on that machine until you answer.",
    packageConfirmChangedRemoved:
      "{{version}} is installed on {{machine}}, and it no longer asks for everything the version you had did. It is switched off on that machine until you answer.",
    /*
      The buttons, which are **not** Add/Cancel.

      "Add" would say the package had not been added yet, and "Cancel" would say pressing it undoes
      something — both false by the time this screen is up. The two answers are what happens to the
      enable bit and nothing else: **Turn it on** is the state change, and **Leave it off** is
      explicitly *not* an undo, which is what a person needs to know before they press it and go
      looking for an uninstall that is the *Delete package* button on the card.
    */
    packageConfirmChangedAccept: "Turn it on",
    packageConfirmChangedDecline: "Leave it off",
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
   * The section *bodies* are still hardcoded English, Machines' aside (see this file's header) - a
   * heading is one word and a job of its own; translating the controls under it is not.
   */
  section: {
    view: "Chat list",
    local: "Local settings",
    remote: "Remote settings",
    localDescription: "Saved on this computer.",
    remoteDescription: "Saved on the server and shared with workspace members.",
    general: "General",
    invite: "Invite",
    connection: "Connection",
    machines: "Machines",
    archives: "Archives",
    /** The roster, which was a page of its own before it became the rail's last row. */
    members: "Members",
  },
  /** The body of the settings page's Machines section - see `components/workspace/MachinesSection.tsx`. */
  machines: {
    /** On a server, but this workspace is not one of its workspaces. */
    noServerHere: "No server for this workspace",
    noServerHereLead: "Machines and sharing belong to a server workspace. Pick or add one in the sidebar.",
    noServer: "Not on a server",
    noServerLead: "Join a server from the corner of the rail to connect this desktop to one.",
    addThis: "Add this machine",
    adding: "Adding…",
    connect: "Connect",
    permissions: "permissions",
    permissionsTitle: "permissions for {{machine}}",
    /** Empty, with this machine offered: the empty state is the offer, not a dead end (#51). */
    emptyAddable: "No machines here yet. Add this one to start working on it.",
    empty: "no machines paired",
  },
  members: {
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
    localNone: "The local workspace has no members.",
    readOnlyNote: "Only the workspace owner and admins can change roles or remove people.",
    machinesNotShownAria: "machines not shown",
    errorAria: "members error",
    loading: "Loading members…",
    empty: "Nobody else is in this workspace yet.",
    listAria: "workspace members",
    aboutAria: "about {{name}}",
    you: "you",
    /** `{{date}}` is the day only (YYYY-MM-DD); the full instant is in the tooltip. */
    joined: "joined {{date}}",
    roleAria: "role for {{name}}",
    roleRefused: "Only the workspace owner and admins can change roles.",
    removeRefused: "Only the workspace owner and admins can remove people.",
    removeAria: "remove {{name}}",
    remove: "Remove",
    addHeading: "Add someone already on this server",
    addNobody: "There is nobody on this server to add. Use Invite to bring someone new in.",
    retry: "Retry",
    directoryLoading: "Loading directory…",
    directoryFailed: "Could not load the directory of people to add.",
    addWhoAria: "member to add",
    addWhoPlaceholder: "Choose someone…",
    addRoleAria: "role to add with",
    addAria: "add member",
    add: "Add",
    /**
     * A role's name as this page shows it. Lowercase in English because the tests and the e2e pick
     * options by these exact words; the wire value is `role` itself and never goes through here.
     */
    role: {
      owner: "owner",
      admin: "admin",
      member: "member",
      viewer: "viewer",
    },
    /** How a person reaches a machine, in the `machines:` line. `none` is never drawn. */
    permission: {
      read: "read",
      write: "write",
    },
  },
  roles: {
    everything: "everything in this workspace",
    rename: "rename the workspace",
    invite: "invite people",
    manageMembers: "manage members",
    startSessions: "start and join sessions",
    readOnly: "read sessions, and nothing else",
  },
  copyField: {
    copy: "Copy",
    copyAria: "Copy {{label}}",
  },
};
