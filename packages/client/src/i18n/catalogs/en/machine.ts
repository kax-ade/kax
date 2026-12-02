/**
 * Per-machine settings: the page a machine's name in the chat list opens.
 *
 * Its own namespace rather than a group under `session` or `project`, because it is scoped to a
 * *machine* and neither of those is -- and because the page grows sections (Providers, design
 * 2026-08-21 §3.4; View, design 2026-08-30) whose strings have no home in either.
 */
export const machine = {
  settings: {
    groupBasics: "Basics",
    groupAgents: "Agents",
    groupSystem: "System",
    /**
     * The dialog's title, kept for the app-level surfaces that still name the *kind* of thing
     * without naming one -- see {@link pageTitle} for the page's own heading.
     */
    title: "Machine settings",
    /**
     * The page header, which names the box. The dialog could get away with {@link title} because
     * its rail carried the machine's name; the page header replaced that heading, and a settings
     * page that never says which of six machines you are changing is the defect that motivated the
     * rail's version in the first place.
     */
    pageTitle: "Machine settings — {{machine}}",
    navAria: "machine settings sections",
    closeAria: "close machine settings",
    daemon: "Daemon",
    sandbox: "Sandbox",
    sandboxUnsupported: "Agent process sandbox controls are available in the desktop app on Windows.",
    /**
     * The machine's identity: what this workspace calls it, over what its daemon advertises.
     *
     * "General" rather than "Name", because the section is the natural home for the next fact about
     * the machine itself as opposed to a subsystem of it, and a rail entry renamed later is worse
     * than one named for the shape it will keep.
     */
    general: "General",
    nameLabel: "Name in this workspace",
    nameAria: "machine name",
    rename: "Rename",
    renameAria: "rename machine",
    renameSaved: "Renamed.",
    renameErrorAria: "rename error",
    /**
     * Says who *may*, not merely that you may not: a disabled control with no addressee leaves the
     * reader wondering whether it is broken. Matches the relay's actual gate, which is `CanManage`
     * over the machine -- its owner and the workspace's managers -- and not `CanWrite`.
     */
    renameDenied: "Only the machine's owner and this workspace's admins can rename it.",
    /**
     * The three sentences a disabled Rename can carry beyond {@link renameDenied}, and each exists
     * because that one was being said where nothing had refused anything.
     *
     * `renameUnsupported` is the one the bug report was about: an owner, against a relay that
     * predates `PATCH /machines/{id}`, was told they lacked a permission. It names the relay because
     * that is the thing to update, and the reader may well be the person who can.
     */
    renameUnsupported: "This relay is too old to rename machines. Update the relay to turn this on.",
    renameLocal: "A machine's name lives on the relay it is enrolled with, and this window is connected straight to the daemon.",
    /**
     * The machine's own name -- the default its daemon advertises -- as a field, edited here for
     * whichever machine the page is about (design 2026-09-07 §D3).
     *
     * Half the model is that a workspace which has not renamed a machine *follows* this, so the field
     * sits above the workspace's own name and Reset below returns to it. The aria labels keep the
     * words the field had in the app dialog, where it used to live for this box alone.
     */
    defaultNameLabel: "Machine's own name",
    defaultNameAria: "default machine name",
    defaultNameSave: "Save",
    defaultNameSaveAria: "save default machine name",
    defaultNameSaved: "Saved.",
    defaultNameErrorAria: "machine name error",
    /**
     * Both halves of the rule, because each is surprising on its own.
     *
     * The first sentence is what makes the setting worth having -- one value, every workspace -- and
     * the second is the one a reader would otherwise get wrong: clearing this stops the machine
     * steering its name rather than putting every workspace back to the hostname. A Clear that
     * quietly means "stop" is indistinguishable from one that means "undo" unless the page says.
     */
    defaultNameHint:
      "Used in every workspace that has not renamed this machine. Clearing it leaves those names as they are.",
    /**
     * Who may, matching the daemon's gate: `machine.name.write` is answered for the person at the
     * machine's own keyboard and, over a relay, for its owner alone.
     */
    defaultNameDenied: "Only the machine's owner can change what it calls itself.",
    resetName: "Reset to default",
    resetNameAria: "reset machine name to its default",
    /**
     * The three helper lines under the field, and the reason there are three.
     *
     * The inherit-versus-override rule is a promise about the *future* -- an un-renamed workspace
     * moves when the machine's default moves -- and a reader can only be held to a promise the page
     * states. So the line always names the default, and says which side of the rule you are on.
     *
     * The third is for a relay too old to send `defaultName`, which is also one with no rename
     * route: it states the rule without inventing a value this build cannot know.
     */
    nameHintFollowing: "Following this machine's own name ({{default}}). Renaming here overrides it for this workspace only.",
    nameHintOverridden: "This workspace's own name. The machine calls itself {{default}}; reset to follow it again.",
    nameHintUnknown: "Renaming here changes what this workspace calls the machine, and nothing else.",
    /**
     * The machine's own session-list order and horizon, which the row's `...` used to carry.
     * Named for what it changes -- what you see of this machine -- rather than "Chat list", which
     * would be naming another surface from inside this one.
     */
    view: "View",
    /**
     * Renamed from "Models", because the page is no longer only a model list: a provider is *how a
     * vendor is authenticated* plus *which models that gets you*, and the second half is a property
     * of the first. A page called Models could not say that.
     */
    providers: "Providers",
    /**
     * The heading over one agent's page, because "Claude" on its own would not say which of the
     * three settings scopes this dialog is. The rail says *which* machine; this says which agent on
     * it, and the group it belongs to.
     */
    providerCrumb: "Providers",
    permissions: "Permissions",
    /**
     * Which Node.js the machine's daemon runs plugin services with -- a page for every machine, this
     * box included (design 2026-09-07 §D2). The product name, spelled as the App Settings rail
     * spelled it when the page lived there alone.
     */
    node: "Node runtime",
    /** The rail entry for prompt enhancement's per-machine settings (#1001), beside Providers. */
    promptEnhancement: "Prompt enhancement",
    /** The rail entry for computer use: agents seeing and operating this machine's screen. */
    computerUse: "Computer use",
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
    /**
     * And the third answer, which is neither of the first two: the relay was never heard from.
     *
     * Worded as the client's own ignorance rather than as a refusal, because it is not one -- the
     * `GET /machines/access` behind it failed, or answered without mentioning this machine, and
     * calling that "you may only read here" would put words in the relay's mouth. "Until it does"
     * is doing work: it says the state is expected to end, which is what
     * {@link accessRetry} is for.
     */
    accessUnknown: "CADRE does not know what you may do on this machine, so its settings are read-only until it does.",
    /**
     * The way out of {@link accessUnknown}. The access fetch has no automatic retry -- deliberately,
     * see `refreshMachineAccess` -- so without this the lock would be a dead end.
     */
    accessRetry: "Check again",
    /**
     * And the state that is *not* a lock: the first fetch is in flight and the page is still
     * editable, because an owner must not be told they lack access for the length of one request.
     *
     * Said out loud anyway. This line is the only thing that distinguishes a page open because the
     * relay said you may write from one open because nobody has said otherwise yet, and a reader
     * whose click is about to be refused deserves to have seen it coming.
     */
    accessChecking: "Checking what you may do on this machine…",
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

  /**
   * The sharing switch: whether a machine is on offer to anybody but its owner.
   *
   * Its own group rather than keys under `permissions` or {@link access}, and the reason is the thing
   * these strings have to convey: **sharing is not a permission.** It sits above the grid -- while it
   * is off, nobody but the owner resolves to anything at all, whatever the grid says -- so wording it
   * as a fourth level of access would teach exactly the wrong model.
   *
   * The two `Aria` strings are for a glyph with no text beside it, so each names **what a click
   * does** as well as what is true now: two glyphs are not self-evidently a switch,
   * and `aria-pressed` is already carrying the state half. Whole sentences for the reason
   * {@link access} gives -- the string *is* the explanation, for a screen reader and a hover alike.
   */
  sharing: {
    /*
      **Four strings for one control, because `aria-label` and `title` are not the same job.**

      The toggle is icon-only, so it has two audiences with different information already in hand:

        - a **screen reader** is told the state by `aria-pressed`, which is the ARIA-idiomatic way to
          expose a toggle. Its accessible name should therefore be the *action*, and must not name an
          input device -- a keyboard user told to "click" is being described someone else's hardware.
          Hence {@link startAria} / {@link stopAria}: imperative, device-neutral, no state.
        - a **sighted reader hovering** gets none of that: `aria-pressed` is invisible, so the tooltip
          is the only statement of state there is. Hence {@link startTitle} / {@link stopTitle}:
          status first, because it is the thing being reported, then the offer.

      The first version used one string for both, saying only the action. That left a hover with an
      instruction and no statement of which state it applied to -- "Share this machine" on an
      already-shared machine reads as though it were not shared yet. Fixing that by putting the
      status into the *accessible name* would have traded one defect for another: a screen reader
      would hear the state twice and be told to click something. Two vehicles, two strings.

      # What the shared state may and may not promise

      Sharing is **visibility, not access**. It lifts the gate; the role grid then decides what each
      workspace role may do, and a person named in the people list can be denied outright. So the
      wording is "Shared with your workspace" and never "shared with everyone" -- the second promises
      access the relay may refuse, and would contradict {@link on}, which is one click away in
      settings and already says the roles decide. This is the mistake `machine.access` was written to
      avoid in the other direction: a confident sentence about a permission nobody granted.
      (Caught by an independent review.)

      "Private" rather than "unshared" for the off state, because it is the word a reader already has
      for it; "unshared" only makes sense to somebody who has already found the switch.
    */
    // The accessible name on a machine that is **not** shared. Action only; `aria-pressed` has the state.
    startAria: "Share this machine with your workspace",
    // ...and on one that **is**.
    stopAria: "Stop sharing this machine with your workspace",
    // The hover, where the state has to be said out loud. Status, then the offer.
    startTitle: "Private — only you can see this machine. Click to share it with your workspace.",
    stopTitle: "Shared with your workspace. Click to make it private.",
    // The state alone, for the mark drawn inside another control (the machine switcher), where a
    // click does something else and "Click to…" would be a false promise.
    stateShared: "Shared with your workspace",
    statePrivate: "Private — only you can see this machine",
    // A refused write, reported through the workbench problems strip: a sidebar row has no room to
    // say it, and the mark snapping back on its own reads as a click that did not register.
    changeFailed: "Could not change sharing for this machine",

    heading: "Sharing",
    // Says what "off" means in terms of *people* rather than of permissions, because that is the
    // question an owner is actually asking. "Nobody but you" is the point and is stated first.
    lead: "While this is off, nobody but you can see or use {{machine}} — whatever the roles below say.",
    // The switch's own label. Present tense, matching the state rather than the action, because
    // unlike the row toggle this control has visible text and a checkbox role beside it.
    label: "Share this machine",
    off: "Not shared. Only you can see this machine.",
    on: "Shared. The roles below decide what each person may do.",
    saveFailed: "The sharing setting could not be saved: {{message}}",
  },

  permissions: {
    localOwnerLead: "In a local workspace, you are the only user and the owner of this machine.",
    fullAccess: "Full access",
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

  /**
   * The folders block of the General section (design 2026-09-02). It was a rail entry of its own,
   * "Local folders", beside a General that held one field; the two are one section now, and this
   * heading is what still says "folders" on the page.
   */
  folders: {
    heading: "Local folders",
    /** What the block is for, under its heading. */
    lead: "The folders you work in on {{machine}}.",

    registeredEmpty: "Nothing is registered on this machine yet.",
    remove: "Remove",
    removeAria: "stop tracking {{path}}",
    /**
     * The folder is gone from the machine and the workspace's record of it is not.
     *
     * Stated rather than swallowed, because the visible consequence is puzzling on its own: the row
     * leaves this list immediately (the daemon answered) while the sidebar keeps a host row for the
     * machine, with no sessions under it. Naming the leftover is what connects the two.
     */
    checkoutNotRetracted: "The folder was removed from this machine, but the workspace still lists it. It will be cleared next time you remove it.",

    /**
     * The two ways to add a folder, side by side: the browser for a folder you can point at, and
     * the dialog for one CADRE has already seen work happening in. The second used to be a list on
     * the page itself, capped at six with a "Show all"; on a machine with any history it buried
     * Browse under a wall of one-offs, which is why it is behind a button now.
     */
    browse: "Browse…",
    detected: "Select from detected…",
    // The button's `title` while it is disabled for want of anything to show. It names the reason
    // rather than leaving a grey button beside a live one.
    detectedNone: "Every folder with a session in it is already registered.",
    addHint: "Register a folder by browsing to it, or pick one sessions have already run in.",

    detectedTitle: "Detected folders on {{machine}}",
    // Says why a folder is in the list, which is the whole reason the list exists: these are not
    // suggestions, they are places work is already happening.
    detectedLead: "Sessions have run in these folders and nothing has claimed them.",
    detectedNoMatch: "Nothing detected matches “{{query}}”.",
    filterAria: "filter detected folders",
    filterPlaceholder: "Filter by name or path",
    sortAria: "sort detected folders",
    sortSessions: "Sessions",
    sortRecent: "Last used",
    sortName: "Name",
    groupAria: "group detected folders",
    groupNone: "No grouping",
    /**
     * "Location" rather than "Drive", because the same control has to be right on a Mac, where it
     * groups by `/Volumes/<disk>` or the top-level folder. See `locationOf`.
     */
    groupLocation: "Location",
    groupParent: "Parent folder",
    folderCount_one: "{{count}} folder",
    folderCount_other: "{{count}} folders",
    done: "Done",
    add: "Add",
    addAria: "register {{path}}",
    sessionCount_one: "{{count}} session",
    sessionCount_other: "{{count}} sessions",
    /** When the folder was last worked in, beside the count. `{{when}}` is `relativeTime`'s own text. */
    lastUsed: "last used {{when}}",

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

  /**
   * The Providers page: one tab per agent, and two groups inside each — how it authenticates, and
   * which models that gets you. The old `models` namespace is inside it rather than beside it,
   * because a model list is now a *part* of a provider rather than a page of its own.
   */
  providers: {
    listHeading: "Providers",
    listLead: "Provider logins saved on {{machine}}. Select one to configure its authentication and models.",
    listConfigure: "Set up this provider",
    listDefaultEndpoint: "Vendor default endpoint",
    listBack: "Back to providers",
    pluginOff: "{{vendor}} plugin is turned off.",
    enablePlugin: "Enable",
    accounts: {
      title: "Coding-provider accounts",
      hint: "Separate logins for this coding provider, independent of relay accounts. Selection affects future new CLI-auth chats only. Existing chats, resumes and forks keep their account. CADRE never switches accounts or retries automatically. Managed accounts are unavailable while the engine process sandbox is enabled; use ambient CLI login for sandboxed chats.",
      refresh: "Refresh accounts",
      errorTimeout: "The account request timed out. Refresh accounts before retrying a change.",
      errorDisconnected: "The account request was not sent because this machine is disconnected.",
      ambient: "Use ambient CLI login for future chats",
      ambientSelected: "Future chats use the ambient CLI login",
      selected: "Selected for future chats",
      retired: "Retired",
      interrupted: "Login interrupted — retire and replace this account",
      sealed: "First-use seal: login cannot be replaced",
      login: "Run this command locally on {{machine}}. For a custom daemon state directory, pass the matching --state-dir.",
      measured: "Measured {{time}}",
      stale: "Stale",
      unavailable: "The provider could not report quota.",
      unknown: "Unknown",
      used: "{{percent}}% used",
      resets: "Reset reported for {{time}}",
      unmeasured: "Quota not measured. Refresh requires a running CADRE chat using this account; it never starts a chat.",
      select: "Use for future chats",
      quota: "Refresh quota",
      retire: "Retire",
      name: "Account display name",
      create: "Create account",
      retireHint: "Retiring an account retains its credentials and chat history, and clears it as the future default.",
      ownerOnly: "Only this machine’s owner can read or manage these accounts.",
    },
    /**
     * The in-place update of a vendor's CLI (`claude update`, `codex update`). The confirmation
     * lists every process it will end, CADRE's own and the rest, because ending a terminal's
     * session is not something to discover afterwards.
     */
    cliUpdate: {
      checking: "Checking what is running…",
      title: "Update {{vendor}}",
      lead: "CADRE will close every {{vendor}} process on {{machine}}, then run:",
      sessions_one: "{{count}} CADRE chat using {{vendor}} will be stopped. A reply in progress is cancelled; your next message there resumes it on the new version:",
      sessions_other: "{{count}} CADRE chats using {{vendor}} will be stopped. A reply in progress is cancelled; your next message in each resumes it on the new version:",
      chats: "CADRE chats using {{vendor}} that will be stopped",
      processes: "These {{vendor}} processes will be closed, including ones CADRE did not start, such as a terminal or an editor:",
      none: "No {{vendor}} process is running.",
      processPid: "PID {{pid}}",
      processVersion: "v{{version}}",
      cwdUnknown: "folder unknown",
      output: "Update output",
      waiting: "Waiting for output…",
      close: "Close",
      warning: "Unsaved work in those sessions will be lost. Each one can be resumed after the update.",
      cancel: "Cancel",
      confirm: "Close and update",
      updating: "Updating {{vendor}}…",
      updated: "{{vendor}} updated. Closed {{ended}} process(es).",
      survivors: "Still running, could not be closed: {{list}}",
      unconfirmed: "Started after you confirmed, so left running on the old version: {{list}}. Restart them to use the new {{vendor}}.",
      failed: "Update failed: {{message}}",
    },
    codexDaemon: {
      restart: "Restart Codex app-server daemon",
      restarting: "Restarting Codex daemon…",
      restarted: "Codex app-server daemon restarted.",
      confirmBody: "Restart the shared Codex app-server daemon on this machine? Apps connected to it will disconnect while it restarts. Active turns on that daemon may be interrupted.",
      cancel: "Cancel",
      confirm: "Restart",
    },
    lead: "How {{machine}} signs in to each agent, and which models it can start them with.",
    /** Beside the Experimental chip on Gemini's page (#752): the alpha's agents are Claude and Codex. */
    experimentalVendor: "{{vendor}} support is experimental in this alpha. Claude and Codex are the supported agents; {{vendor}} may not sign in or start reliably.",
    /**
     * The machine refused this vendor (#1366): the headline over the daemon's own sentence, which
     * says why and how to fix it. Shown at the top of the vendor's page.
     */
    unavailableTitle: "{{vendor}} unavailable on {{machine}}",
    unavailableAria: "{{vendor}} unavailable",

    loading: "Reading this machine's providers…",
    /** A read that never answered, with the daemon's or the timeout's own sentence. */
    readFailed: "This machine's providers could not be read: {{message}}",
    /**
     * The command is additive, so a daemon that predates it drops it and answers nothing -- which is
     * indistinguishable from a slow one until the timeout, and is by far the likelier cause.
     */
    readFailedHint: "A daemon older than this feature does not answer, so upgrading it may be the fix.",
    retry: "Try again",
    /** Offline: nothing to ask, and nothing to write to. Said before a read is even attempted. */
    offline: "{{machine}} is offline, so its providers cannot be read or changed.",

    /**
     * **Which program, and which build of it** — the block at the top of each vendor's page.
     *
     * It answers two questions nothing else here can. *Which* `claude`: `CADRE_CLAUDE_PATH` outranks
     * the `PATH` search and a version manager may put a shim in front, so a machine with several
     * installations gives no clue from anywhere else on the page. And *which build*: `claude`
     * updates itself in place, which makes this the question a reader asks immediately after the
     * upgrade that changed their model list.
     */
    progressSummaries: {
      label: "Subagent progress summaries",
      aria: "Subagent progress summaries",
      hint: "Show a short live summary of what each running subagent is doing. Each summary is a small extra model call per running subagent, about every 30 seconds. Applies to sessions started after you change it.",
      saveFailed: "Progress summaries could not be changed: {{message}}",
    },
    executable: {
      update: "Update {{vendor}}",
      recommended: "Recommended CLI: {{version}} or newer",
      updateRecommended: "{{vendor}} {{current}} is older than the recommended {{version}}. Update to {{version}} or newer for compatibility with CADRE.",
      /** Not "Command": the section chooses a *program*, and names the path of the one it found. */
      heading: "Executable / CLI",
      /** No path resolved. The daemon's `detail` beside this names what was looked for. */
      notFound: "CADRE could not find {{vendor}} on this machine.",
      /** Beside the path. Terse because the path is the long half of the row. */
      version: "v{{version}}",
      methodAria: "how CADRE finds the {{vendor}} executable",
      methodHeading: "Find it by",
      methodAuto: "Auto-detect",
      methodAutoHint: "Search this machine's PATH for {{command}}.",
      methodPath: "Path",
      methodPathHint: "Launch one executable you choose.",
      methodEnv: "Environment variable",
      /** `{{name}}` is `CADRE_CLAUDE_PATH` and its siblings. */
      methodEnvHint: "Launch what {{name}} names in the CADRE daemon's environment.",
      methodEnvValue: "{{name}} is {{value}}.",
      methodEnvUnset: "{{name}} is not set for the daemon. Set it and restart the daemon to use this.",
      /**
       * The same fact on the machine this window runs on, where the restart is one click away — so
       * the instruction is dropped from this sentence and made a link in the one below it.
       */
      methodEnvUnsetHere: "{{name}} is not set for the daemon.",
      /**
       * Beside the variable method, **only for this machine's own daemon** — the one the app can
       * restart. `<restart>` is the link; where it falls in the sentence is the translator's call.
       */
      methodEnvRestart: "The daemon reads it when it starts, so <restart>restart the daemon</restart> after setting or changing it. The CADRE app must have it too, since the app is what starts the daemon.",
      restartConfirmAria: "confirm restarting the daemon on this machine",
      /** The confirmation a restart gets, because it ends every session the daemon is running. */
      restartConfirmKnown_one: "Restarting ends the session running on this machine.",
      restartConfirmKnown_other: "Restarting ends the {{count}} sessions running on this machine.",
      restartConfirmNone: "No sessions are running, so nothing will be interrupted.",
      restartConfirmUnknown: "Any session running on this machine will end.",
      restartConfirm: "Restart daemon",
      restartCancel: "Cancel",
      restarting: "Restarting the daemon…",
      /** A method a newer daemon offers that this client does not know. */
      methodUnknown: "{{method}} (set by a newer version of CADRE)",
      pathAria: "path to the {{vendor}} executable",
      pathPlaceholder: "Absolute path to the {{command}} executable",
      browse: "Browse…",
      browseAria: "browse this machine for the {{vendor}} executable",
      save: "Use this path",
      saveAria: "use this path for {{vendor}}",
      saveFailed: "Could not change the {{vendor}} executable: {{message}}",
      /** Beside a found program whose `--version` has not answered yet. */
      checking: "Checking…",
      /** `--version` was not read, but the program was accepted — see `ProviderExecutableState`. */
      unverified: "Found, but its version could not be confirmed. It will still be used.",
      /** The OS will not run it, or it rejected `--version` outright. */
      rejected: "This cannot be launched as {{vendor}}: {{detail}}",
      /** Everything below is hidden until a usable program is found. */
      configureFirst:
        "Authentication and models appear here once CADRE can find {{vendor}}. Choose how to find it above.",
    },

    auth: {
      heading: "Authentication",

      /**
       * **The question this block answers, and it is not the one it used to.**
       *
       * It said "What {{vendor}} is already set up with" and rendered the vendor CLI's own login
       * regardless of the mode selected below it — so somebody on Settings file was shown an OAuth
       * account their sessions would not use. The two questions coincide only under CLI login.
       *
       * The block now follows the mode: the OAuth account under CLI login, the settings file's
       * endpoint and key-presence under Settings file, the selected profile under CADRE config. Where
       * the chosen mode supplies nothing, it says so **and then** shows the login sessions really
       * fall back to, because that fallback is the answer in that state rather than a second topic.
       */
      activeHeading: "What {{vendor}} sessions will use",
      /** The same string as a name for the region, so the block is addressable as one thing. */
      activeAria: "what {{vendor}} sessions will use",
      /**
       * The selected mode injects nothing, so the vendor resolves its own login — an empty settings
       * file, a profile with neither endpoint nor token, a `profile` mode pointing at nothing.
       * Stated rather than hidden: it is the one case where the answer sits under another mode.
       */
      activeSuppliesNothing: "This mode supplies nothing on this machine, so {{vendor}} sessions fall back to the login its own command line has:",
      /** A mode from a newer build. This one really cannot be answered, so it is not guessed at. */
      activeUnknownMode: "This machine is set to a mode this version of CADRE does not know, so it cannot say what {{vendor}} sessions will use. Upgrading this app may be the fix.",
      /** The daemon is older than the settings-file report, so there is nothing to describe. */
      activeSettingsFileUnknown: "This machine's daemon does not report what {{vendor}}'s settings file would supply.",
      /** Which CADRE profile is selected, in the block above. */
      keyProfile: "Profile",
      /** Presence, never a value — there is no field on the wire that could carry one. */
      keyCredential: "Key",
      credentialPresent: "stored on this machine, and handed to the session",
      credentialNone: "none, so nothing is supplied",
      /** No endpoint named, which is not an error: the vendor's own default is then in play. */
      endpointDefault: "not set, so {{vendor}}'s own default is used",

      referencePath: "Read from {{path}} — CADRE never writes it.",
      /** Which file (or, for codex, files) the settings-file mode read to say the above. */
      settingsFilePath_one: "Read from {{paths}} — CADRE never writes it.",
      settingsFilePath_other: "Read from {{paths}} — CADRE never writes them.",
      referenceEmpty: "Nothing found in {{vendor}}'s own configuration on this machine.",
      /** The daemon's own sentence, for a file that exists and could not be read. */
      referenceUnreadable: "{{vendor}}'s own configuration could not be read: {{detail}}",
      /** Gemini: CADRE reads no configuration for it, which is not the same as finding none. */
      /**
       * The probe row. **`testPass` is the only string on this page that may say a vendor works** —
       * everything else here describes configuration, and configuration is not evidence.
       *
       * `route` is the wire word (`cli` / `settings-file` / `profile`), untranslated for the reason
       * the vendor ids are: it names the mode radio above, and a translated copy of it would stop
       * matching the control it refers to.
       */
      test: "Test",
      testRunning: "Sending a test message to {{vendor}}…",
      testUntested: "Not tested yet.",
      testPass: "A test message worked via {{route}} · {{at}}",
      /** `reason` is the vendor's own error, never a sentence composed by CADRE. */
      testFail: "A test message failed via {{route}} — {{reason}}",
      testUnsupported: "This machine's daemon is too old to test a provider.",
      /** The command itself did not get through — a different failure from the turn failing. */
      testFailed: "{{vendor}} could not be tested: {{detail}}",
      referenceNone: "CADRE reads none of Antigravity's own configuration, so there is nothing to show here.",
      /** The field is absent: an older daemon, which is a different silence again. */
      referenceUnknown: "This machine's daemon does not report what {{vendor}} is set up with.",

      /* The keys a daemon reports, as people read them. An unrecognised key is shown verbatim. */
      keyAccountEmail: "Signed in as",
      keyAccountName: "Name",
      keyAccountOrganization: "Organisation",
      keyProviderName: "Provider",
      keyProviderBaseUrl: "Endpoint",
      /** The **name** of the environment variable, never its value. */
      keyProviderEnvKey: "Key read from",

      modeHeading: "How sessions authenticate",
      modeAria: "how {{vendor}} sessions authenticate",
      /**
       * All three on every agent, in the order a person picks between them: file, OAuth, CADRE.
       * Where one cannot work it is disabled with its reason on the row rather than hidden.
       */
      modeSettingsFile: "Settings file",
      /**
       * Worded as *credentials out of* the file rather than "hand the file to the CLI", because the
       * second is something CADRE deliberately prevents: the Claude host passes an empty
       * `settingSources` so an ambient `"defaultMode": "bypassPermissions"` cannot ungate
       * approvals. What this mode does is copy an allowlist of credential variables out of the file
       * -- and the second sentence is there so nobody reads the first as "and obeys the rest of it".
       */
      /**
       * The fallback, for a daemon older than the settings-file report. Kept word for word, because
       * a path invented on the client would be a guess about somebody else's `$HOME` — and this row
       * is on a page whose whole claim is that it tells the truth about files.
       */
      modeSettingsFileHint: "Credentials CADRE reads out of {{vendor}}'s own settings file. Only the endpoint and the key cross over; nothing else in that file reaches the session, and CADRE never writes it.",
      /**
       * The same sentence **naming the file**, which is the only version a person can act on.
       *
       * Reported, not guessed: only the daemon knows where `$HOME` is, and for claude the file is
       * not the one the block above names — the reference is `~/.claude.json` and this mode reads
       * `~/.claude/settings.json`. Plural because codex's credentials span two files, and naming
       * one while silently reading the other is the same defect in a worse place: the unnamed one
       * holds the key.
       */
      modeSettingsFileHintAt_one: "Credentials CADRE reads out of {{vendor}}'s own settings file, {{paths}}. Only the endpoint and the key cross over; nothing else in that file reaches the session, and CADRE never writes it.",
      modeSettingsFileHintAt_other: "Credentials CADRE reads out of {{vendor}}'s own settings files, {{paths}}. Only the endpoint and the key cross over; nothing else in those files reaches the session, and CADRE never writes them.",
      /** Gemini: there is no file to read, so the choice is offered and refused rather than hidden. */
      modeSettingsFileNone: "CADRE reads none of Antigravity's own configuration, so there is no file to take credentials from.",
      modeCli: "OAuth / setup token login",
      modeCliHint: "Use the OAuth or setup-token login already held by {{vendor}}'s own command line.",
      modeProfile: "Base URL + API key",
      modeProfileHint: "Use a base URL and API key saved in CADRE configuration.",
      modeProfileNeedsOne: "Add a profile with an endpoint or token first.",
      /** An open-enum value from a newer build. Named rather than silently shown as CLI login. */
      modeUnknown: "Set by a newer version of CADRE ({{mode}})",

      profilesHeading: "Provider connections",
      profilesEmpty: "No profiles for {{vendor}} yet.",
      /**
       * Says why a profile carries its own model list, which is the one thing about this page that
       * is not obvious: whether an id works is a property of the endpoint, not of the machine.
       */
      profilesLead: "A profile pins an endpoint and a token. Which ids that endpoint serves is a property of the endpoint, so each profile carries its own list.",
      selectAria: "use the {{name}} profile for {{vendor}}",
      tokenSet: "token stored",
      tokenMissing: "no token",
      profileModels: "models: {{models}}",
      profileModelsNone: "no models listed",
      remove: "Remove",
      removeAria: "remove the {{name}} profile from {{vendor}}",

      /**
       * **The button that asks the endpoint** (#450), on the row whose endpoint it would ask.
       *
       * Worded as a question rather than as "Refresh models", because the answer is a *report* and
       * not a validation: `set_model` answers success for an id no vendor serves, and an
       * aggregating proxy may route one it never advertised. "Ask" is the honest verb for a thing
       * whose result is somebody else's claim.
       */
      discover: "Ask the endpoint",
      discoverAria: "ask the {{name}} endpoint which models it serves",
      /** While the request is out. Named because it is the one control here that leaves the machine. */
      discovering: "Asking…",
      /**
       * Why the button is not offered on a profile with no base URL. A profile exists to name
       * somebody else's endpoint; without one there is nothing to ask, and asking the vendor's own
       * API instead would be a request to a host nobody configured here.
       */
      discoverNeedsUrl: "Add a base URL to this profile first — there is no endpoint to ask.",
      /**
       * Said once beside the profile list, because it is the sentence that keeps the feature
       * honest. Three separate facts, none of them obvious: the request leaves *the machine* and
       * not this app, it carries the profile's stored credential, and what comes back is a report
       * rather than a guarantee.
       */
      discoverLead:
        "“Ask the endpoint” makes {{machine}} request this profile's model list from the URL above, using the token stored with it. What comes back is what that endpoint reports — it is not a promise that an id works, and an id it omits may still work.",
      /**
       * What the endpoint said — **and pointedly not "now stored"**.
       *
       * It used to say that, which was a promise this sentence cannot keep: the answer arrives
       * first and the write that keeps it is a second round trip, so a version conflict or an
       * unwritable file would have left a green "stored" beside the page's own red "That change was
       * not saved". Storage has its own evidence one line above — the profile's `models:` list —
       * and its own failure line. This says only what came back. (Raised by an independent review.)
       *
       * The count is the reason to say anything at all: it is how you see the floor was wrong.
       */
      discovered_one: "{{endpoint}} reports 1 model id.",
      discovered_other: "{{endpoint}} reports {{count}} model ids.",
      /**
       * The endpoint named more than a profile may hold. Said rather than silently truncated: a
       * list that looks complete and is not is worse than a short one that says so.
       */
      discoveredTruncated: "{{endpoint}} reports {{reported}} model ids, of which the first {{count}} fit on a profile.",
      /** The daemon's own sentence, which names the failure and never the credential. */
      discoverFailed: "Nothing was stored: {{message}}",

      addHeading: "Add a profile",
      /**
       * On the disclosure button. The form is closed by default because four fields, a button and
       * two hints push the models half of the page below the fold on every tab.
       */
      openFormAria: "show the form for adding a {{vendor}} profile",
      nameLabel: "Name",
      namePlaceholder: "Work proxy",
      baseUrlLabel: "Base URL",
      baseUrlPlaceholder: "https://…/v1",
      tokenLabel: "API key / setup token",
      tokenPlaceholder: "Kept on this machine",
      /** Said beside the only field on this page that takes a secret. */
      tokenHint: "Stored in this machine's own configuration and never sent back to any client, including this one.",
      modelsLabel: "Model ids",
      modelsPlaceholder: "claude-fable-5, claude-sonnet-5",
      modelsHint: "Comma separated — whatever this endpoint serves.",
      add: "Add profile",
      addAria: "add a {{vendor}} profile",
      duplicate: "There is already a {{vendor}} profile called {{name}}.",
      nameRequired: "A profile needs a name.",

      /**
       * **What actually happens with a stored profile, said where somebody has stored one.**
       *
       * This used to be the opposite sentence — "stored, but not yet in use" — because #408 shipped
       * the storage without the injection. It is now live, and the two facts worth stating are the
       * ones a person cannot see from the form: only the *selected* profile is used, and only when
       * the mode above is set to use one; and it is the vendor's own process that receives the
       * credential, not this machine's terminals, which never get it.
       *
       * The third fact — that a change applies to the *next* session — is the one that otherwise
       * reads as the setting not working.
       */
      /**
       * The same statement for `settings-file`, and it names the limit as loudly as the effect: the
       * one misreading worth pre-empting is "CADRE reads my settings file, so it obeys the
       * permissions in it". It does not, and cannot -- see `cadred::providers`.
       */
      settingsFileInUse: "In use: {{vendor}} sessions started from now on take the credentials shown above out of {{vendor}}'s own settings file. Only those cross over — permissions, hooks and everything else in that file are ignored, so nothing there can change what a tool is allowed to do.",
      inUse: "In use: {{vendor}} sessions started from now on authenticate with the selected profile, as shown above. Whatever it stores goes to {{vendor}}'s own process and never to a terminal; sessions already running keep what they started with.",
      saveFailed: "That change was not saved: {{message}}",
    },

    models: {
      heading: "Models",
      /**
       * The control that asks the machine to read its vendor's model list again.
       *
       * Worded as "Refresh" rather than "Re-harvest": the reader is not being asked to know that a
       * list is memoised on a binary's mtime, only that this is how they get a current one after
       * updating the CLI.
       */
      refresh: "Refresh",
      refreshing: "Refreshing...",
      /**
       * Why it exists, on the control's own tooltip, because the cause is invisible: the list went
       * stale when the *vendor* updated itself, which is not something CADRE did or can announce.
       *
       * It says a process starts, since that is the one consequence worth consenting to.
       */
      refreshWhy:
        "Ask this machine to read {{vendor}}'s model list again. Starts {{vendor}} briefly to do "
        + "it — useful after updating it, which retires the list CADRE had.",
      lead: "The ids {{machine}} can start {{vendor}} with.",
      /**
       * Measured, not cautious boilerplate: under a proxy base URL, `claude-fable-5` worked while
       * `claude-opus-4-8` was rejected — and so was `sonnet`, which the vendor's own menu had just
       * offered. `set_model` answers success for an id that does not exist, so the turn is where a
       * wrong pick surfaces. A picker that implied otherwise would be lying.
       */
      notValidated: "Nothing here has been checked against the endpoint above. An id can still be refused when a turn runs.",

      /**
       * One list, one row per **model** — not per advertised string, and not per source.
       *
       * A model can be known several ways at once: the CLI reported it, the profile's endpoint
       * listed it, CADRE ships it in its built-in table, or a person added it. Each is a tag on the
       * one row rather than a second row, and the filter above the list selects by tag.
       */
      /** On the filter, before the tags. */
      sourceFilterLabel: "Show",
      sourceFilterAria: "show models from these sources",
      /** The CLI itself reported this model when CADRE asked it. */
      tagCli: "CLI",
      tagCliTitle: "{{vendor}}'s own command line reported this model.",
      /** The active profile's endpoint listed it ("Ask the endpoint"). */
      tagUpstream: "Upstream",
      tagUpstreamTitle: "{{endpoint}} listed this model when it was asked.",
      tagUpstreamTitleBare: "This profile's endpoint listed this model when it was asked.",
      /** Somebody added it to this machine's config. */
      tagCustom: "User",
      tagCustomTitle: "You added this id to this machine.",
      listEmpty: "No models known for {{vendor}} yet.",
      filterEmpty: "No model comes from the sources selected above.",
      /**
       * **Which vendor an id names** (#1373). An aggregating proxy serves every vendor's models to
       * every engine, and one that translates runs them all, so nothing is hidden by vendor: the
       * menus are sectioned by it instead, and a row here wears a badge when it names another
       * vendor's model. Read off the id's spelling alone; `codex` is OpenAI's family.
       */
      familyClaude: "Claude models",
      familyCodex: "OpenAI models",
      familyGemini: "Gemini models",
      familyOther: "Other models",
      familyBadgeClaude: "Claude",
      familyBadgeCodex: "OpenAI",
      familyBadgeGemini: "Gemini",
      familyBadgeOther: "Other",
      familyBadgeTitle: "This id is not named as a {{vendor}} model. A proxy that translates between vendors can still run it for {{vendor}}.",
      /**
       * **Hiding one model** from this machine's {{vendor}} menus, on this device only. A view
       * preference, like the Show chips: it changes nothing on the machine, so it needs no write
       * role, and a refresh that lists the model again leaves it hidden.
       */
      hide: "Hide",
      hideAria: "hide {{id}} from {{vendor}}'s model menus",
      hideTitle: "Hide this model from {{vendor}}'s model menus for this machine, on this device. You can restore it below.",
      hiddenHeading: "Hidden ({{count}})",
      hiddenLead: "Not offered in {{vendor}}'s model menus for this machine on this device. They stay hidden when the list is refreshed.",
      restore: "Restore",
      restoreAria: "restore {{id}} to {{vendor}}'s model menus",
      /**
       * `[1m]` is a **modifier, not a model**: the CLI offers `sonnet` and `sonnet[1m]` for one
       * model and, tellingly, offers no `haiku[1m]` at all. So the suffix is a property of the row
       * rather than a second row, and it is read off the vendor's answer rather than assumed.
       */
      longContextBadge: "1M",
      longContextTitle: "{{vendor}} also offers this model with a 1M-token context window.",

      /** No harvest has been attempted here — the original, and now the *narrow*, meaning. */
      harvestNever: "Nothing harvested yet. {{vendor}} reports its models when a session starts, so this fills in after the first one.",
      /** And the four ways it can have been attempted and failed, each said as itself. */
      harvestTimedOut: "CADRE asked {{vendor}} for its model list and got no answer in time, so what is below is a fallback rather than {{vendor}}'s own list.",
      harvestEmpty: "{{vendor}} answered without naming a model, so what is below is a fallback rather than its own list.",
      harvestVendorError: "{{vendor}} answered with an error, so what is below is a fallback rather than its own list.",
      harvestOther: "The last attempt to read {{vendor}}'s model list failed ({{outcome}}), so what is below is a fallback rather than its own list.",
      /** Gemini, and permanent: a property of this build rather than of the machine. */
      harvestUnsupported: "CADRE cannot read Antigravity's model list: the agent sends one, and the protocol library drops it before CADRE sees it. Add the ids you use below.",
      /** The daemon does not report harvest state at all, which is a third thing again. */
      harvestUnknown: "This machine's daemon does not say whether it has read {{vendor}}'s list.",
      /** The daemon's own explanation, where it sent one. Decoration on top of an outcome. */
      harvestDetail: "It said: {{detail}}",

      /**
       * **The machine default**, which is what an unpicked model picker resolves to.
       *
       * Worded throughout as a statement about *configuration* rather than about validity: nothing
       * on this page has been checked against an endpoint, and `set_model` answers success for an id
       * no vendor serves. So the machine "is set to start" a model; it is never promised to work.
       */
      defaultHeading: "Default model",
      /** The first row, and what every machine nobody has configured sits on. */
      defaultNone: "Let {{vendor}} decide",
      defaultAria: "the model {{vendor}} starts with on this machine",
      /** A row: the vendor's own name for the model, and the string that will actually be sent. */
      defaultOption: "{{label}} — {{id}}",
      /**
       * A stored id nothing offers any more — a retired vendor id, a custom id since removed, a
       * floor row superseded once the harvest started succeeding. Kept in the list rather than
       * dropped, because a `select` that silently showed some other row would misreport the machine.
       */
      defaultUnknown: "{{id}} (not offered here any more)",
      defaultHintNone: "{{machine}} starts {{vendor}} with whatever {{vendor}} itself is configured for. Pick a model above to choose for it instead.",
      defaultHint: "Every {{vendor}} session started on {{machine}} without a model of its own uses this — including ones started from a terminal, or by someone else sharing the machine. Nothing has checked that this machine can serve it.",

      /** Says where an added id lives, because the file is hand-editable and the daemon is the writer. */
      customLead: "Ids you add are kept in this machine's config and written by its daemon, so a restart keeps them.",
      addPlaceholder: "Model id",
      /**
       * **Optional, and the placeholder says so** — an id is a perfectly good thing to call a
       * model, and a required name would make this form refuse a paste. What it buys is a custom
       * row that reads like a harvested one instead of a bare slug beside "Sonnet 5".
       */
      addNamePlaceholder: "Name (optional)",
      addNameAria: "what to call this {{vendor}} model",
      add: "Add",
      /** On the field. */
      addAria: "add a {{vendor}} model id",
      /**
       * On the button, and distinct from the field's own name: the visible word is "Add" on more
       * than one form on this page, so without this a screen reader announces identical buttons.
       */
      addSubmitAria: "add the {{vendor}} model id",
      remove: "Remove",
      removeAria: "remove {{id}} from {{vendor}}",
      /** An id already in one of the lists above. Not an error; the honest answer is to say so. */
      duplicate: "{{id}} is already listed for {{vendor}}.",
      writeFailed: "The change was not saved: {{message}}",
    },
  },
  /**
   * Machine settings › Computer use: whether this machine's agents may see its screen and use its
   * mouse and keyboard, through trycua's open-source cua-driver (`crates/cadred/src/computer_use.rs`).
   */
  computerUse: {
    /** Says what it does and what asks, because both decide whether a person leaves it on. */
    hint: "Let the agents you run on this machine see its screen and use its mouse and keyboard, through the open-source cua-driver. Looking — screenshots, window and app lists — never asks; clicking, typing and launching apps ask unless the chat is in no-approval mode.",
    checking: "Checking this machine…",
    /** A daemon that predates the feature never answers the read. */
    unsupportedDaemon: "This machine did not answer. Its CADRE may be too old for computer use, or the machine may be unreachable.",
    readFailed: "Could not read this machine's computer use: {{message}}",
    retry: "Retry",
    denied: "Only the machine's owner can change computer use.",
    status: "Status",
    driver: "Driver",
    location: "Location",
    statusReady: "On — new chats can use the screen",
    statusOff: "Off",
    statusNotInstalled: "The driver is not installed",
    statusInstalling: "Downloading the driver…",
    /** macOS: installed and on, but access has never been requested. */
    statusNeedsAccess: "Waiting for access — grant it below",
    statusUnsupported: "Not available on this machine",
    enabled: "Give agents computer use",
    enabledAria: "give agents computer use",
    download: "Download cua-driver {{version}}",
    update: "Update to cua-driver {{version}}",
    downloading: "Downloading…",
    downloadHint: "Installs to {{path}}. Nothing is downloaded until you click.",
    accessibility: "Accessibility",
    screenRecording: "Screen Recording",
    permissionGranted: "Granted",
    permissionDenied: "Not granted",
    /** The driver's own app is not running, so it cannot say. */
    permissionUnknown: "Unknown until the driver runs",
    grant: "Grant access",
    recheck: "Check again",
    grantHint: "Opens CuaDriver, which walks you through System Settings. The grants belong to CuaDriver, not to CADRE.",
  },
  /**
   * Settings › Prompt enhancement (#1001): whether the composer offers **Enhance prompt** for chats
   * on this machine, and which of the machine's own models rewrites the draft.
   */
  promptEnhancement: {
    /** Says where it runs and who pays, because both are this machine's and not the reader's. */
    hint: "Rewrite a draft into a clearer, more complete prompt before you send it. It runs on this machine, with its own provider sign-in, and spends that provider's credits.",
    enabled: "Offer Enhance prompt in the composer",
    enabledAria: "offer enhance prompt",
    provider: "Provider",
    providerAria: "prompt enhancement provider",
    model: "Model",
    modelAria: "prompt enhancement model",
    /** The model option that sends no model id, so the provider's own default applies. */
    modelDefault: "Provider default",
    /** The option that reveals a free-text model id. */
    modelCustom: "Custom model id…",
    customAria: "custom model id",
    customPlaceholder: "e.g. claude-sonnet-5",
    instruction: "Custom instruction (optional)",
    instructionAria: "custom instruction",
    instructionPlaceholder: "Added to the built-in instructions, e.g. “Always write the prompt in English.”",
    save: "Save",
    saveAria: "save prompt enhancement settings",
    saved: "Saved.",
    checking: "Checking this machine…",
    /** A daemon that predates the feature never answers the read. */
    unsupported: "This machine did not answer. Its CADRE may be too old for prompt enhancement, or the machine may be unreachable.",
    readFailed: "Could not read this machine's settings: {{message}}",
    retry: "Retry",
    /** Owner-only, like every other machine setting; names who may. */
    denied: "Only the machine's owner can change these settings.",
    /** Why the composer will not offer the action even though it is switched on. */
    blockedProviderMissing: "{{provider}} is not available on this machine, so the composer will not offer Enhance prompt.",
    blockedNoModel: "Choose a provider to turn this on.",
    ready: "The composer offers Enhance prompt for chats on this machine.",
    writeFailed: "The change was not saved: {{message}}",
  },
};
