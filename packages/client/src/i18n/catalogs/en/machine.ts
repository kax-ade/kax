/**
 * Per-machine settings: the gear on a machine row in the chat list.
 *
 * Its own namespace rather than a group under `session` or `project`, because it is scoped to a
 * *machine* and neither of those is -- and because the modal grows a second section (Models, design
 * 2026-08-21 §3.4) whose strings have no home in either.
 */
export const machine = {
  settings: {
    title: "Machine settings",
    navAria: "machine settings sections",
    closeAria: "close machine settings",
    folders: "Local folders",
    models: "Models",
    permissions: "Permissions",
    /**
     * Said once at the top of a page whose controls are all disabled, because a greyed-out row with
     * no sentence beside it reads as a bug rather than as a permission.
     *
     * It names the *access*, not the person to ask: the relay answers "you may read here" and does
     * not say who could change that, so naming an owner or an admin would be this page guessing. The
     * Permissions page is where that question is answered, and it is one click away in the rail.
     */
    readOnly: "Your access to this machine is read-only, so its settings cannot be changed here.",
    /**
     * And the other refusal, said as itself.
     *
     * Telling somebody with *no* access that their access is "read-only" describes a permission the
     * relay did not grant, and contradicts the badge on the machine's own row. Two keys rather than
     * one with a placeholder, because they are two sentences rather than one with a word swapped.
     */
    noAccess: "You have no access to this machine, so nothing here can be changed.",
  },

  /**
   * The badge under every machine name: what *you* may do on that box.
   *
   * Its own group rather than keys under `permissions`, which is the owner's editor -- these are
   * read by everybody, on three surfaces, and none of them is that modal. Whole sentences rather
   * than the editor's one-word labels (`Read`, `Write`) because there is no visible text beside the
   * glyph: this string *is* the explanation, for a screen reader and for a hover alike.
   */
  access: {
    write: "You can run and type here",
    read: "You can watch here, but not type",
    none: "You have no access to this machine",
    /**
     * The two-word form, for the badge beside the machine's name.
     *
     * Short because it sits on a row that already carries a name, a dot, a count and two buttons --
     * badges are small in all places -- and lower case because the badge itself is `uppercase`.
     * Deliberately not a fragment of {@link none}: this is a label and that is an explanation, and a
     * language may not build one out of the other.
     */
    noneBadge: "no access",
  },

  permissions: {
    lead: "Who may use {{machine}}, and what they may do.",
    loading: "Reading this machine's permissions…",
    loadFailed: "The permissions could not be read: {{message}}",
    retry: "Try again",
    // The relay answers "not the owner", "no such machine" and "your token expired" with one
    // uniform 401 so machine ids cannot be enumerated, so this names the rule rather than the
    // cause -- claiming the machine does not exist would be a guess.
    notOwner: "Only this machine's owner can see or change its permissions.",
    // No relay, no permissions: a machine reached over the local socket has one user.
    localOnly: "This machine is not on a server, so there is nobody to share it with.",

    rolesHeading: "Workspace roles",
    rolesLead: "What each role in this machine's workspace may do here.",
    // The grid is rendered rather than hidden, so a machine in no workspace explains itself
    // instead of looking like a section that failed to load.
    rolesNoWorkspace: "This machine is not in a workspace, so roles grant nothing here. Give people access by name below.",
    roleAria: "permission for the {{role}} role",
    // The four `WorkspaceRole` values as people read them. The wire keeps its own spelling; only
    // this is translated, which is why a Chinese locale cannot change what gets stored.
    roleOwner: "Owner",
    roleAdmin: "Admin",
    roleMember: "Member",
    roleViewer: "Viewer",

    peopleHeading: "People",
    // Says how the two sections combine, which is the one thing a grid and a list side by side do
    // not say for themselves.
    peopleLead: "Anyone here gets whichever is greater, their role's permission or their own — except No access, which wins.",
    peopleEmpty: "There is nobody else here to give access to.",
    personAria: "permission for {{name}}",
    notAMember: "not in this workspace",
    effective: "→ {{permission}}",
    ownerNote: "This machine's owner always has full access, and is not listed.",

    none: "No access",
    read: "Read",
    write: "Write",
    // The per-person value that stores no row at all and lets the role decide.
    inherit: "Use role",

    saveFailed: "That change was not saved: {{message}}",
  },

  folders: {
    /** What the whole section is for, above the first list. */
    lead: "The folders you work in on {{machine}}.",

    registeredHeading: "Registered",
    registeredEmpty: "Nothing is registered on this machine yet.",
    remove: "Remove",
    removeAria: "stop tracking {{path}}",

    discoveredHeading: "Discovered",
    // Says why the folder is in the list, which is the whole reason the list exists: these are not
    // suggestions, they are places work is already happening.
    discoveredLead: "Sessions are running in these folders and nothing has claimed them.",
    discoveredEmpty: "Every folder with a session in it is already registered.",
    add: "Add",
    addAria: "register {{path}}",
    sessionCount_one: "{{count}} session",
    sessionCount_other: "{{count}} sessions",

    browse: "Browse…",
    browseHint: "Register any folder on this machine, whether or not anything is running in it.",
    // A path that is already in the list above. Not an error: browsing to a folder you already
    // registered is an ordinary way to arrive at it, and the honest answer is to say so.
    alreadyRegistered: "{{path}} is already registered here.",
    addFailed: "{{path}} was not registered: {{message}}",
    // The daemon registers a folder's *repository root*, not the folder handed to it, so picking a
    // subfolder of a repo that is already registered changes nothing at all. Saying which project
    // swallowed it is the difference between an answer and the silence this replaced.
    belongsToRegistered: "{{path}} belongs to {{name}} ({{root}}), which is already registered.",
    // The same collapse, but onto a root nothing held yet: something *was* registered, just not the
    // folder that was picked, so naming both is the only honest report.
    registeredRoot: "Registered {{name}} ({{root}}), the repository that contains {{path}}.",
  },

  models: {
    /** What the section is for, and where the two kinds of entry below come from. */
    lead: "The models {{machine}} can start each agent with.",

    loading: "Reading this machine's model list…",
    /** A read that never answered, with the daemon's or the timeout's own sentence. */
    readFailed: "This machine's model list could not be read: {{message}}",
    /**
     * The command is additive, so a daemon that predates it drops it and answers nothing -- which is
     * indistinguishable from a slow one until the timeout, and is by far the likelier cause.
     */
    readFailedHint: "A daemon older than this feature does not answer, so upgrading it may be the fix.",
    retry: "Try again",
    /** Offline: nothing to ask, and nothing to write to. Said before a read is even attempted. */
    offline: "{{machine}} is offline, so its model list cannot be read or changed.",

    vendorHeading: "From {{vendor}}",
    /**
     * **Absent is not empty.** A vendor list is harvested from a real session's `initialize` reply
     * rather than probed for, so a daemon that has not started this agent yet has nothing to say --
     * and saying "no models" instead would be a claim this machine never made.
     */
    vendorUnknown: "Nothing harvested yet. {{vendor}} reports its models when a session starts, so this fills in after the first one.",
    /** Gemini, and only Gemini: this is a permanent property, not a machine that has not run one. */
    vendorNever: "CADRE cannot read Gemini's model list: the agent sends one, and the protocol library drops it before CADRE sees it. Add the ids you use below.",
    /** On each vendor-supplied row, so a read-only row says why it is read-only. */
    vendorBadge: "from {{vendor}}",

    customHeading: "Added by you",
    customEmpty: "No ids of your own for {{vendor}}.",
    /** Says where an added id lives, because the file is hand-editable and the daemon is the writer. */
    customLead: "Ids you add are kept in this machine's config and written by its daemon, so a restart keeps them.",
    addPlaceholder: "Model id",
    add: "Add",
    /** On the field. */
    addAria: "add a {{vendor}} model id",
    /**
     * On the button, and distinct from the field's own name: the visible word is "Add" on all three
     * forms, so without this a screen reader announces three identical buttons.
     */
    addSubmitAria: "add the {{vendor}} model id",
    remove: "Remove",
    removeAria: "remove {{id}} from {{vendor}}",
    /** An id already in one of the two lists above. Not an error; the honest answer is to say so. */
    duplicate: "{{id}} is already listed for {{vendor}}.",
    writeFailed: "The change was not saved: {{message}}",
  },
};
