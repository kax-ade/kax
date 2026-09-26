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
    goneNoBundle: "This build of CADRE cannot show {{plugin}}.",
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
  /** The page behind the nav's `Archived` row. */
  archivedPage: {
    empty: "Nothing archived yet. Filing a conversation from its row in the chat list puts it here.",
  },
  nav: {
    /** The `aria-label` of the nav region between the workspace title and the chat list. */
    regionAria: "workspace",
    search: "Search",
    plugins: "Plugin Store",
    settings: "Settings",
    members: "Members",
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
    setupLead: "Three things, in order, for new chats.",
    /** The same, when the import section below is on the page: it does not wait for the steps. */
    setupLeadWithImport: "Three things, in order, for new chats. Importing sessions below does not have to wait.",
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
    importTitle: "Import all local sessions",
    /**
     * What the import does, including the part that matters to a machine that is shared: a folder
     * that is a project may publish its chats (`cadred::mirror::publish_scope`).
     */
    importLead: "Adds a project for each folder your Claude and Codex sessions ran in on this machine. A worktree joins its repository, and a folder that is already in a project stays where it is. If this machine is shared with a workspace, chats in these folders can be seen there.",
    importCta_one: "Import {{count}} folder",
    importCta_other: "Import {{count}} folders",
    importAria: "import every folder with local sessions as a project",
    importNone: "No local sessions outside a project.",
    importing: "Importing…",
    importDone_one: "Added {{count}} project.",
    importDone_other: "Added {{count}} projects.",
    /** Composed after `importDone`: the folders the daemon refused, each with its own message. */
    importFailed: "Not added: {{path}} ({{message}})",

    linksHeading: "Settings",
    linksAria: "settings for this machine",
    appSettings: "App settings",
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
    /** The home page's chrome title. It has no back button; see `WorkspacePageHost`'s `backOf`. */
    homeTitle: "This machine",
    /** The same page in a shared workspace, where it is about the workspace rather than a machine. */
    startTitle: "Start",
    searchTitle: "Search all chats",
    pluginsTitle: "Plugin Store",
    settingsTitle: "Workspace settings",
    membersTitle: "Members",
    archivedTitle: "Archived",
    /**
     * The `<` in the header names its destination, not the page it leaves.
     *
     * There is no `x` and no window to shut: dismissing a page puts the conversation back. Two
     * strings rather than one interpolated with the page's title, because the two backs land in
     * different places - see `WorkspacePageHost`'s `backOf`.
     */
    backAria: "back to the conversation",
    /** The same `<` when no conversation or draft is open, so closing the page shows home again. */
    backToHomeAria: "back to this machine's page",
    backToStartAria: "back to Start",
    backToEditorAria: "back to the editor",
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
    filterAria: "Filter by contribution type",
    filterAll: "All",
    catalogSection: "Official plugins",
    catalogCount_one: "{{count}} available",
    catalogCount_other: "{{count}} available",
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
