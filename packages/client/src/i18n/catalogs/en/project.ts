/**
 * project strings. Key scheme: `project.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Several subjects carry an `...Aria` twin of a visible label whose capitalisation differs -- the
 * switcher's `add project` beside its `Add project…`, the rail's `open settings` beside `Settings`.
 * They are two different strings in the DOM today and tests select on both, so collapsing either
 * pair into one key would break a test and change what a screen reader announces.
 */
export const project = {
  moveFolder: {
    title: "Move this folder?",
    lead: "{{path}} is already part of {{project}}.",
    // Substituted for `{{project}}` when the holder has no name to give: the relay's 409 names the
    // holding project only when it may, and the sentence has to stay a sentence either way.
    unnamedHolder: "another project",
    explain: "A folder can belong to only one project, so adding it here removes it from {{project}}.",
    keeps: "Nothing on disk changes: the folder keeps its git detection and any worktrees, and only the project it is filed under moves.",
    cancel: "Cancel",
    confirm: "Move it here",
  },
  /** The local workspace's "add folder to project" dialog (#914). */
  addFolder: {
    title: "Add a folder to {{project}}",
    lead: "Folders on {{machine}} that sessions have run in, or that are in another project. A folder is in one project at a time, so adding it here moves it.",
    browse: "Browse…",
    added: "Added {{path}} to {{project}}.",
    failed: "Could not add {{path}}: {{message}}",
  },
  addProjectDialog: {
    // NewOrgProjectDialog: a name, and nothing else.
    newProjectTitle: "New project",
    nameLabel: "Name",
    nameAria: "project name",
    // One aria-label for all four failure lines, exactly as the component had it.
    errorAria: "add project error",
    // Its own label, and not `errorAria`: a folder resolved onto its repository root is a report,
    // not a failure, and a test that matched both could not tell them apart.
    noticeAria: "add project notice",
    cancel: "Cancel",
    createCta: "Create",
    // NewLocalProjectDialog: pick the machine, name the directory.
    addProjectTitle: "Add project",
    machineLabel: "Machine",
    machineAria: "project machine",
    machinePlaceholder: "No machine available",
    pathLabel: "Folder",
    pathAria: "project path",
    // D8: the picker, never a native dialog - so this opens `PathPicker` on the selected machine.
    browseCta: "Browse",
    machineGone: "{{machine}} is no longer connected. Pick another machine.",
    noMachine: "No machine is connected, so there is nowhere to add a project.",
    addCta: "Add",
  },

  orgDialogs: {
    // NewWorkspaceDialog.
    newWorkspaceTitle: "New workspace",
    nameLabel: "Name",
    nameAria: "workspace name",
    errorAria: "new workspace error",
    cancel: "Cancel",
    createCta: "Create",
    // AddCheckoutDialog.
    addCheckoutTitle: "Add checkout",
    machineLabel: "Machine",
    machineAria: "checkout machine",
    machinePlaceholder: "Select machine",
    pathLabel: "Path",
    pathAria: "checkout path",
    browseCta: "Browse",
    checkoutErrorAria: "add checkout error",
    addCta: "Add",
  },

  workspaceDialog: {
    title: "Add a workspace",
    // A whole line, not the word "on": the host is interpolated so the preposition can move.
    onHost: "on {{host}}",
    noServer: "Workspaces live on a server. Join one, and this is where you add workspaces to it.",
    joinServerCta: "Join a server",
    tabsAria: "create or join",
    createTab: "Create",
    joinTab: "Join",
    nameLabel: "Name",
    nameAria: "new workspace name",
    // Curly quotes, because the component renders `&ldquo;`/`&rdquo;` and `virtual-server.spec.ts`
    // asserts the alert's text exactly.
    duplicateName: "“{{name}}” is already a workspace on this server.",
    createCta: "Create workspace",
    trustLabel: "Trust mode",
    trustAria: "trust mode",
    trustTrusted: "Trusted relay",
    trustTrustedHint: "The server is trusted with this workspace's sessions. Traffic is encrypted in transit.",
    trustPrivate: "Private (end-to-end encrypted)",
    trustPrivateSoon: "Coming in a later release.",
    inviteLabel: "Invite link or code",
    inviteAria: "invite link or code",
    inviteHint: "Paste the invite link or code someone with access to the workspace sent you. A machine auth key works here too, and adds this computer as it joins you.",
    joinCta: "Join workspace",
  },

  workspaceRail: {
    navAria: "workspaces",
    localAria: "local workspace",
    localTitle: "Local",
    addWorkspaceAria: "add workspace",
    addWorkspaceTitle: "Add a workspace",
    settingsAria: "open settings",
    settingsTitle: "Settings",
  },

  /**
   * Per-project settings: the `Project settings…` item in the switcher's menu.
   *
   * Its own subject under `project` rather than keys on `projectSwitcher`, because the switcher is
   * the *door* and this is the room: the modal is a page of its own with a rail built to take a
   * second section, and lumping its strings in with a dropdown's would make the two indistinguishable
   * the moment either grows.
   *
   * `unnamed` is the one sentence here that is not about a control. A folder no workspace project
   * claims is named after its directory, so there is nothing to write -- and a disabled field with no
   * explanation beside it reads as a bug rather than as an answer.
   */
  settings: {
    title: "Project settings",
    navAria: "project settings sections",
    closeAria: "close project settings",
    general: "General",
    nameLabel: "Name",
    nameAria: "project name",
    renameCta: "Rename",
    renameAria: "rename project",
    renameErrorAria: "rename project error",
    renamed: "Renamed.",
    // The relay's gate is wider than a workspace role (a project manager may rename too), so this
    // says both halves rather than only the one the org tree can see.
    cannotRename: "Only this workspace's owner and admins, or a manager of the project, can rename it.",
    unnamedAria: "project settings unnamed",
    unnamed: "{{name}} is a folder on a machine rather than a project in this workspace, so it is named after its directory. Add it to the workspace to give it a name of its own.",
  },

  /**
   * The window's scope selector, which names the **machine** the sidebar is showing.
   *
   * It replaced the project switcher in this slot (design 2026-09-12). The project moved down into
   * the list as a group heading, because a project is the axis a reader navigates *by* and a machine
   * is the axis they switch *between* -- and the old arrangement had those two exactly backwards, so
   * a single-machine user got one heading over an undifferentiated list while the structure that
   * would have organised it was folded away inside a dropdown.
   *
   * The list preferences live in this menu for the same reason: the machine row they used to sit on
   * (`MachineRowMenu`) no longer exists, and they are per machine, so this is the one control that
   * knows which machine they apply to.
   */
  machineSwitcher: {
    trigger: "Switch machine",
    selectMachineAria: "show {{name}}",
    noMachines: "No machines yet",
    notConnected: "Not connected",
    online: "online",
    offline: "offline",
    groupBy: "Group by",
    groupByProject: "Project",
    groupByFolder: "Folder",
    /** Says what the two readings actually differ on, which the two words alone do not. */
    groupByHint: "A project folds in every worktree cut from it.",
    sortBy: "Sort by",
    sortActivity: "Last response",
    sortCreated: "Date created",
    show: "Show",
    /**
     * How many rows a heading draws before it offers the rest.
     *
     * Named for the batch rather than for a page, because there are no pages: nothing is hidden that
     * one click does not reveal, and there is nothing to go back to.
     */
    batch: "Load in batches of",
    machineSettings: "Machine settings…",
    newChat: "New chat",
  },
  projectSwitcher: {
    triggerAria: "active project",
    noProject: "No project",
    nothingRunning: "Nothing running yet",
    notConnected: "Not connected",
    workspaceAria: "active workspace",
    projectSettingsAria: "project settings",
    projectSettings: "Project settings…",
    workspaceSettingsAria: "workspace settings",
    invitePeopleAria: "invite people",
    workspaceSettings: "Workspace settings…",
    invitePeople: "Invite people…",
    selectProjectAria: "select project {{name}}",
    addProjectAria: "add project",
    addProject: "Add project…",
    loadingWorkspaces: "Loading workspaces…",
    addCheckoutAria: "add checkout",
    addCheckout: "Add checkout…",
    newWorkspaceAria: "new workspace",
    newWorkspace: "New workspace…",
    noPathBadge: "no path",
    unregisteredBadge: "unregistered",
    healthAria: "{{name}} needs attention",
    signInBadge: "sign in",
    offlineBadge: "offline",
  },

  projectActions: {
    /*
     * Starting a chat, on the machine whose row carries the `+`.
     *
     * It opens a **draft chat** rather than a spawn dialog (design 2026-08-21 §3.6), so both of these
     * name the thing they create rather than the act of spawning.
     *
     * All three interpolate the machine, and that is the point: the `+` spent one release on the
     * CHATS heading, where it had to *infer* a target and could only be labelled "new chat" -- a
     * button whose effect the reader could not read off it. Back on the row, the label can say where
     * (design 2026-08-28), and `newChatAny*` / `newChatNoMachine` are deleted with the inference.
     *
     * `newChatUnknown` is the one refusal left: a synthetic machine row, invented because a session
     * named a machine the roster does not have. There is nothing to advertise capabilities and nobody
     * to ask about it, so a draft aimed there could offer nothing and explain nothing.
     */
    newChatAria: "new chat on {{machine}}",
    newChatTitle: "New chat on {{machine}}",
    newChatUnknown: "{{machine}} is not in this workspace's machine list",

    /*
     * Share, and reconnect below it, are plurals whose two branches say *different things* rather
     * than differing by an "s": with one checkout the project is the unambiguous subject and the
     * item names it, with several the machine is what tells them apart and the item names that.
     * Both placeholders are always supplied; each branch uses the one it needs.
     */
    permissionsAria_one: "permissions for {{project}}",
    permissionsAria_other: "permissions for {{machine}}",
    permissionsLabel_one: "Permissions…",
    permissionsLabel_other: "Permissions for {{machine}}…",

    reconnectAria_one: "reconnect {{project}}",
    reconnectAria_other: "reconnect {{project}} on {{machine}}",
    // The machine suffix is inside the sentence rather than a fragment concatenated after it, so a
    // translation can put it where it belongs. U+00B7, the separator the button already drew.
    reconnectLabel_one: "Reconnect",
    reconnectLabel_other: "Reconnect · {{machine}}",
    signInLabel_one: "Sign in",
    signInLabel_other: "Sign in · {{machine}}",
  },

  pathPicker: {
    title: "Browse {{machine}}",
    entriesAria: "directory entries",
    // The field above the tree. "Go" rather than "Open": it moves the tree to a path, and the thing
    // that opens anything here is `Select`.
    pathAria: "path",
    pathPlaceholder: "Type or paste a path",
    go: "Go",
    listing: "Listing this folder...",
    errorPath: "Could not open {{path}}: {{message}}.",
    // A directory the daemon did not list in full. The tree cannot show what it was not sent, so
    // saying which folder is short is the only way the user learns to look with something else.
    truncated: "Some entries in {{path}} were not listed.",
    noSuchPath: "no such folder on this machine",
    noSuchFile: "no such file on this machine",
    errorMachine: "Could not browse this machine: {{message}}.",
    cancel: "Cancel",
    // What `Select` will actually do. The flat list this replaced never said, because "the folder
    // you are standing in" is not a thing the screen showed.
    selecting: "Selecting {{path}}",
    selectNothing: "Pick a folder to continue.",
    selectNoFile: "Pick a file to continue.",
    select: "Select",
  },
};
