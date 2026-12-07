/**
 * project strings. Key scheme: `project.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Several subjects carry an `...Aria` twin of a visible label whose capitalisation differs -- the
 * sidebar's `add project` beside its `Add project`, the rail's `open settings` beside `Settings`.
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
    already: "{{path}} is already in {{project}}.",
    failed: "Could not add {{path}}: {{message}}",
  },
  /**
   * The new-project and edit-project panels: pages in the editor area that replaced the add-project
   * and project-settings dialogs.
   */
  panel: {
    newTitle: "New project",
    newLeadLocal: "A project is one or more folders on a machine. The first folder names it; the rest are filed under it.",
    newLeadOrg: "A project in {{workspace}}: a name, and the folders it is checked out in, on any machine.",
    newFormAria: "new project",
    editTitle: "Edit {{name}}",
    gone: "{{name}} is no longer a project here — it was removed, or the workspace changed.",
    nameLabel: "Name",
    nameAria: "project name",
    foldersLabel: "Folders",
    foldersHintLocal: "One machine, as many folders as you like",
    foldersHintOrg: "Optional — add them now or later",
    foldersLead: "Where this project lives. Folders on this machine can be added and removed here; other machines' are listed so you can see the whole project.",
    stagedAria: "folders to add",
    addedAria: "added",
    rootFolder: "names the project",
    unregistered: "not registered yet",
    unstageAria: "don't add {{path}}",
    errorAria: "add project error",
    noticeAria: "add project notice",
    folderFailed: "Could not add {{path}}: {{message}}",
    alreadyListed: "{{path}} is already in the list.",
    machineLabel: "Machine",
    machineAria: "project machine",
    machinePlaceholder: "No machine available",
    machineLocked: "A project's folders are on one machine in this workspace. Remove the folders above to pick another.",
    noLongerWritable: "You can no longer add to {{workspace}}, so this folder was not added.",
    machineGone: "{{machine}} is no longer connected. Pick another machine.",
    noMachine: "No machine is connected, so there is nowhere to add a folder.",
    pathLabel: "Folder",
    pathAria: "project path",
    browseCta: "Browse…",
    stageCta: "Add to list",
    suggestionsLabel: "Folders sessions have run in",
    suggestionAria: "add {{path}}",
    cancel: "Cancel",
    done: "Done",
    createCta: "Create",
    createWithFolders: "Create with {{count}} folders",
    thisMachine: "On {{machine}}",
    noThisMachine: "On this machine",
    noFoldersHere: "No folders on this machine yet.",
    hereListAria: "folders on this machine",
    addFolderCta: "Add folder",
    detectedCta: "Choose from detected folders…",
    alreadyInProject: "{{path}} is already in {{project}}.",
    // Two removals, because a folder leaves a project in two ways: out of the project and kept on the
    // machine (an unfile), or off the machine altogether. The second was the only one, and it was
    // also how a folder left a project -- so taking it out meant the machine forgot it too.
    remove: "Remove from this machine",
    removeAria: "remove {{path}} from this machine",
    unfile: "Take out of the project",
    unfileAria: "take {{path}} out of the project",
    unfileFailed: "Could not take {{path}} out of the project: {{message}}",
    unfiledLocal: "{{path}} is a project of its own now.",
    unfiledOrg: "{{path}} is no longer in {{project}}. It is still registered on this machine.",
    unfiledOrgOnly: "{{path}} is no longer in {{project}}.",
    // The removal landed and the re-registration did not, so the folder is now off the machine: said
    // outright, with the way back, because its row has just disappeared from the list.
    unfileReAddFailed: "{{path}} was removed from the project but could not be registered on this machine again: {{message}}. Add it again with Add folder.",
    otherMachines: "On other machines",
    noOtherMachines: "This project has no folders on any other machine.",
    machineGroupAria: "folders on {{machine}}",
    machineOffline: "offline",
    otherMachinesHint: "A folder is changed from the machine it is on: open that machine in the sidebar to add or remove its folders.",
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
    trustPrivateHint: "End-to-end encrypted between devices. The relay sees only ciphertext and never holds keys.",
    trustedConsentLabel: "I understand this server can read and drive sessions on this machine in this trusted workspace.",
    inviteLabel: "Invite link or code",
    inviteAria: "invite link or code",
    inviteHint: "Paste the invite link or code someone with access to the workspace sent you. A machine auth key works here too, and adds this computer as it joins you.",
    joinCta: "Join workspace",
    pendingInvitationsHeading: "Pending invitations",
    invitationMeta: "{{role}} · invited by {{inviter}}",
    acceptInvitation: "Accept",
    declineInvitation: "Decline",
    publicWorkspacesHeading: "Public workspaces",
    memberCount: "{{count}} members",
    memberCountOne: "1 member",
    requestToJoin: "Request to join",
    requested: "Requested",
  },

  workspaceRail: {
    navAria: "workspaces",
    localAria: "local workspace",
    localTitle: "Local",
    addWorkspaceAria: "add workspace",
    addWorkspaceTitle: "Add a workspace",
    settingsAria: "open settings",
    settingsTitle: "Settings",
    hideSidebarAria: "hide sidebar",
    hideSidebarTitle: "Hide sidebar",
    showSidebarAria: "show sidebar",
    showSidebarTitle: "Show sidebar",
    // The rail's pin: auto-hide it, or keep it open once it has slid in.
    autoHideRailAria: "auto-hide workspace rail",
    autoHideRailTitle: "Auto-hide workspace rail",
    keepRailOpenAria: "keep workspace rail open",
    keepRailOpenTitle: "Keep workspace rail open",
  },

  sessionSidebar: {
    resizeAria: "resize sidebar",
    resizeTitle: "Drag to resize, double-click to reset",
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
    navAria: "project settings sections",
    general: "General",
    folders: "Folders",
    permissions: "Permissions",
    ownerHeading: "Owner",
    ownerUnknown: "Owner not available",
    localPermissions: "No user permissions for local projects.",
    permissionsLoading: "Loading project permissions…",
    permissionUsersAria: "project users",
    roleAria: "role for {{name}}",
    inheritRole: "Workspace role ({{role}})",
    removeOverride: "Remove project role",
    transferLead: "Transfer ownership",
    transferRecipient: "New owner",
    transferConfirm: "The new owner takes over this project. Your access will revert to your workspace role.",
    transferTo: "Transfer to {{name}}",
    nameLabel: "Name",
    nameAria: "project name",
    renameCta: "Rename",
    renameAria: "rename project",
    renameErrorAria: "rename project error",
    renamed: "Renamed.",
    // The relay's gate is wider than a workspace role (a project manager may rename too), so this
    // says both halves rather than only the one the org tree can see. A local project has no members
    // and no roles, so this sentence is never drawn for one.
    cannotRename: "Only this workspace's owner and admins, or a manager of the project, can rename it.",
    unnamedAria: "project settings unnamed",
    unnamed: "{{name}} is a folder that no project holds yet, so it is named after its directory. Add it to a project to give it a name of its own.",
  },

  /**
   * Deleting a project: the panel's last section, and its confirm.
   *
   * Every sentence says what is **kept** as well as what goes, for `moveFolder`'s reason: a confirm
   * that states only the destructive half gets declined, or accepted, for the wrong reason -- and what
   * a delete keeps (the files, the chats, every machine's registration) is most of the answer.
   */
  delete: {
    heading: "Delete project",
    leadOrg: "Deletes {{name}} for everyone in {{workspace}}. Its folders stay on their machines and on disk, and its chats are kept.",
    leadLocal: "Deletes {{name}} from this machine's projects. Its folders and their files stay on disk, and its chats are kept.",
    cta: "Delete project…",
    ctaAria: "delete project",
    // The relay's gate is `canManageProject`, as for a rename, so this says both halves for the same
    // reason `settings.cannotRename` does.
    cannotDelete: "Only this workspace's owner and admins, or a manager of the project, can delete it.",
    confirmTitle: "Delete {{name}}?",
    confirmOrg: "The project, its folder list and its members are deleted for everyone in {{workspace}}. No machine's folders are unregistered, and no file is touched.",
    confirmLocal_one: "Its folder is removed from this machine's projects. No file is touched, and chats that ran in it are kept.",
    confirmLocal_other: "Its {{count}} folders are removed from this machine's projects. No file is touched, and chats that ran in them are kept.",
    cancel: "Cancel",
    confirm: "Delete project",
    errorAria: "delete project error",
    failed: "{{name}} was not deleted: {{message}}",
  },

  /**
   * Worktrees: a project's linked checkouts, listed and managed (#1138).
   *
   * Its own subject because it is its own section of project settings, and because the strings are
   * about *checkouts* rather than about the project they were cut from. Every sentence that
   * describes a consequence is written here rather than assembled from fragments: what a remove
   * loses is the one thing a reader must not have to infer from a checkbox.
   */
  worktrees: {
    section: "Worktrees",
    reloadAria: "reload worktrees",
    loading: "Reading this repository's worktrees…",
    empty: "This repository has no linked worktrees yet.",
    emptyHint: "A worktree is a second checkout of this repository on its own branch, so an agent can work there without touching the folder you are sitting in.",
    main: "main checkout",
    missing: "missing on disk",
    missingHint: "Its directory is gone, so nothing can run in it. Removing it clears the record git still keeps.",
    clean: "clean",
    // Two sentences for one state, because the count is the fact and the noun is a plural rule.
    dirty_one: "{{count}} uncommitted file",
    dirty_other: "{{count}} uncommitted files",
    conflicted: "conflicts",
    inUse: "a chat is running here",
    lastActivity: "Last worked in {{when}}",
    neverUsed: "No chat has run here yet",
    newCta: "New worktree…",
    newAria: "new worktree",
    notRepo: "This folder is not a repository CADRE can isolate, so it has no worktrees.",
    // The dialog.
    createTitle: "New worktree",
    createLead: "A second checkout of {{project}}, on a branch of its own.",
    createRefLabel: "Branch",
    createRefAria: "new worktree branch name",
    createRefPlaceholder: "feat/my-change",
    createRefHint: "An existing branch is checked out as it is; a new one is created.",
    createBaseLabel: "Start from",
    createBaseAria: "new worktree base",
    createBaseHint: "Defaults to {{base}}. Leave it empty unless you want the new {{refKind}} cut from somewhere else.",
    createBaseUnset: "this repository's own HEAD (it reports no default branch)",
    createCta: "Create",
    cancel: "Cancel",
    // Legible failures, keyed by the kind of thing git refused.
    // Why a name was refused, under the field it was typed in. One sentence each, because the
    // fixes differ: characters, an edge character, revision syntax, a leading dash.
    refEmpty: "Enter a branch name.",
    refLeadingDash: "A branch name cannot begin with \"-\"; git would read it as an option.",
    refSlash: "A branch name cannot begin or end with \"/\", or contain \"//\".",
    refSyntax: "A branch name cannot contain \"..\" or \"@{\".",
    refDot: "No part of a branch name, between its slashes, can begin or end with \".\".",
    refChars: "A branch name cannot contain a space or any of ~ ^ : ? * [ \\.",
    invalidRef: "\"{{ref}}\" is not a usable branch name. Names cannot contain spaces or any of ^ ~ : ? * [ \\, cannot contain \"..\", and cannot begin with \"-\".",
    refTaken: "A branch named \"{{ref}}\" already exists in another worktree. Choose another name, or remove that worktree first.",
    refCheckedOut: "\"{{ref}}\" is already checked out in another worktree. Choose another name, or remove that worktree first.",
    createFailed: "The worktree was not created: {{reason}}",
    created: "Created {{ref}} at {{path}}.",
    // The remove confirmation.
    removeTitle: "Remove the worktree {{ref}}?",
    removeLead: "This deletes the folder at {{path}}.",
    removeLoses: "Anything you have not committed in it is gone. There is no undo.",
    removeDirty: "This worktree has uncommitted changes.",
    removeDirty_one: "It has {{count}} uncommitted file, which will be deleted.",
    removeDirty_other: "It has {{count}} uncommitted files, which will be deleted.",
    removeDeleteRef: "Also delete the branch {{ref}}",
    removeDeleteRefHint: "A deleted branch is gone unless it was merged or pushed. To keep the work, open a pull request first — or leave this unchecked.",
    removeCta: "Remove worktree",
    removeDirtyCta: "Delete the files and remove",
    removeFailed: "The worktree was not removed: {{reason}}",
    removed: "Removed {{ref}}.",
    // The row actions.
    openChat: "New chat here",
    openChatAria: "start a chat in {{ref}}",
    review: "Review changes",
    reviewAria: "view the uncommitted changes in {{ref}}",
    reviewNeedsChat: "Start a chat here first — a Review tab belongs to a conversation.",
    remove: "Remove…",
    removeAria: "remove the worktree {{ref}}",
    missingRemoveAria: "remove the worktree record for {{ref}}",
    cannotRemovePrimary: "The main checkout cannot be removed.",
    readOnly: "Only this machine's owner or a collaborator can change its worktrees.",
    // #1385: idle worktrees, and the cleanup.
    idleBadge: "idle — can be discarded",
    idleHint: "Its chats have ended and nothing in it is uncommitted or unpushed, submodules included.",
    cleanUpCta: "Clean up idle ({{count}})…",
    idle: {
      title: "Clean up idle worktrees",
      lead: "These worktrees have no chat running, nothing uncommitted and no commit that is not also on the main branch or a remote — submodules included. Each one is checked again just before it is removed.",
      none: "No idle worktrees right now.",
      measuring: "measuring…",
      sizeUnknown: "an unknown amount of disk space",
      selectAria: "remove the worktree {{ref}}",
      removedAria: "removed",
      refusedAria: "not removed",
      deleteRefs: "Also delete their branches",
      deleteRefsHint: "Safe here: every commit on them is also on the main branch or a remote.",
      reviewCta: "Remove {{count}}…",
      reviewCtaSized: "Remove {{count}} ({{size}})…",
      confirm: "Delete {{count}} worktree folders, freeing {{size}}? A worktree that has changed since it was listed is skipped, not removed.",
      removeCta: "Delete {{count}}",
      done: "Removed {{count}}.",
      close: "Close",
    },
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
    /**
     * The same control when the checkout wants credentials. Its own name, because the button says
     * "Sign in": an accessible name that differs from the visible label is read as another action,
     * and a speech user saying "sign in" would not find it.
     */
    signInAria_one: "sign in to {{project}}",
    signInAria_other: "sign in to {{project}} on {{machine}}",
    // The machine suffix is inside the sentence rather than a fragment concatenated after it, so a
    // translation can put it where it belongs. U+00B7, the separator the button already drew.
    reconnectLabel_one: "Reconnect",
    reconnectLabel_other: "Reconnect · {{machine}}",
    signInLabel_one: "Sign in",
    signInLabel_other: "Sign in · {{machine}}",
  },

  pathPicker: {
    nativeFailed: "Could not open the file picker",
    nativeFailedDescription: "The system file picker is unavailable.",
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
