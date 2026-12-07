/**
 * session strings. Key scheme: `session.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Two conventions this area leans on repeatedly:
 *
 * - **An `aria-label` is its own key even when it reads like the visible text.** `viewers` names
 *   the presence region and `Viewing: {{names}}` is what that region says; `verified` labels a row
 *   and `relay-verified` is its value. Folding them together would make one editorial decision
 *   govern two surfaces that tests select on separately.
 * - **A whole sentence is one key.** The compact relative times (`{{count}}m ago`) interpolate the
 *   number rather than concatenating it onto a fragment, and the two `tooLarge` variants repeat
 *   their shared tail instead of splitting "is at least" / "reports itself as" out as a clause --
 *   a bare verb phrase cannot be translated on its own.
 */
export const session = {
  /** #1383: suggested once the conversation fills much of the model's context window. */
  /** The context meter on the composer's model line (`ContextMeter.tsx`): exact counts on hover. */
  contextControls: {
    title: "Context and provider limits",
    explanation: "Compaction summarizes the agent’s context. The conversation transcript is kept.",
    compact: "Compact now",
    compacting: "Requesting compaction…",
    compactUnavailable: "This running agent does not support manual compaction.",
    wait: "Wait for the current turn to finish before compacting.",
    requested: "Compaction requested. The agent’s transcript reports its outcome.",
    quota: "Provider limits",
    refresh: "Refresh limits",
    refreshing: "Refreshing…",
    fiveHour: "5-hour limit",
    weekly: "Weekly limit",
    minutes: "{{count}}-minute limit",
    window: "Limit window",
    unknown: "Unknown usage",
    used: "{{percent}}% used",
    resetUnknown: "Reset time unknown",
    resets: "Resets {{at}}",
    stale: "Last reading is stale. Refresh to check current limits.",
    notRead: "Limits have not been read. Refresh to ask this session’s provider.",
    quotaUnavailable: "This provider or sign-in does not report plan limits.",
    measured: "Measured {{at}}",
    retry: "Try again",
    timeout: "Context control timed out; the agent did not confirm the result.",
    notSent: "Context control was not sent: no connection to this machine.",
    invalidResponse: "Context response named another session.",
    refused: "Context control was refused.",
    connectedApps: "Connected apps",
  },
  contextMeter: {
    label: "Context: {{used}} of {{size}} tokens ({{percent}}%)",
  },
  longConversation: {
    title: "This conversation is using {{percent}}% of the model's context",
    body: "Instructions from early on, such as which language to reply in, are followed less reliably in a long conversation. Starting a new chat keeps answers focused.",
    newChat: "New chat",
    dismiss: "Dismiss",
  },
  modelRebind: {
    title: "Switch model and restart agent?",
    description: "Changing the model on {{vendor}} restarts the agent process and resumes this conversation on {{model}}.",
    confirm: "Restart and switch",
    cancel: "Cancel",
  },
  cleanupThreat: {
    titleToday: "Claude may delete this transcript today — keep a copy?",
    title_one: "Claude will delete this transcript in {{days}} day — keep a copy?",
    title_other: "Claude will delete this transcript in {{days}} days — keep a copy?",
    body: "Save a local copy in CADRE's transcript vault so this conversation stays resumable after Claude's retention sweep.",
    keepCopy: "Keep a copy",
    keeping: "Saving copy…",
    dismiss: "Dismiss",
  },
  bulkDone: {
    menuItem: "Mark old chats done…",
    title: "Mark old chats done",
    description: "Select how old a finished, unnamed, unopened chat must be. You will review the exact list before anything is changed.",
    thresholdLabel: "Older than",
    days7: "7 days",
    days30: "30 days",
    choosePrompt: "Choose 7 or 30 days to preview matching chats.",
    noneMatching: "No finished, unnamed, unopened chats are older than {{days}} days.",
    previewCount_one: "{{count}} chat older than {{days}} days will be marked done:",
    previewCount_other: "{{count}} chats older than {{days}} days will be marked done:",
    previewListAria: "Chats to mark done",
    confirm_one: "Mark {{count}} chat done",
    confirm_other: "Mark {{count}} chats done",
    undoBanner_one: "Marked {{count}} chat done.",
    undoBanner_other: "Marked {{count}} chats done.",
    undo: "Undo",
    cancel: "Cancel",
    dismiss: "Dismiss",
  },
  rewind: {
    reconcile: "Check the created chat before deciding whether this input arrived. Preparing another send may repeat it.",
    markDelivered: "Mark input delivered",
    prepareResend: "Prepare another send",
    title: "Rewind from this prompt",
    messageAction: "Rewind and recover this prompt",
    warning: "Stop and suspend the original conversation, preserve it as an audit record, and recover this prompt and later inputs into an unsent draft. The continuation is created only when you press Send.",
    filesUnavailable: "File restore is unavailable. Rewind leaves project files as they are.",
    unavailable: "This prompt cannot be rewound on the current machine.",
    filesOptional: "Project files stay as they are unless you select paths below. Only files with verified checkpoints can be restored. Pause other writers; edits made during an answer cannot be distinguished.",
    restoreFiles: "Restore selected project files (optional)",
    noFiles: "No eligible file changes at this checkpoint.",
    removeFile: "remove added file",
    restoreFile: "restore earlier bytes",
    filesProtected: "{{count}} excluded paths kept. Hidden paths, instruction/key files, ignored files and nested repositories are never restored.",
    filesRestored: "Restored {{count}} selected files. Other project files were kept.",
    filesKept: "Project files were kept. No file restoration was selected.",
    filesUncertain: "The file restoration outcome is not yet known. Selected files may already have changed.",
    saveFailed: "The recovery reference could not be saved. Free some storage and try again.",
    sourceSuspended: "The original is suspended; retry this operation or resume it explicitly.",
    recoveredCount: "{{media}} attachments · {{followUps}} later inputs · {{retained}} queued inputs retained with their original owners",
    mediaOnly: "Media-only input",
    preparing: "Preparing recovery…",
    confirm: "Stop and recover draft",
    inProgress: "This rewind request is already in progress.",
    silent: "The machine did not answer. Retry the same rewind to recover its outcome; it may already have suspended the source.",
    draftTitle: "Recovered rewind draft",
    loading: "Loading the preserved conversation…",
    unsent: "Nothing is sent automatically. Each recovered input needs its own Send.",
    attribution: "Original author: {{name}} · {{media}} attachments",
    followUps: "Recovered later inputs ({{count}})",
    retained: "{{count}} other people’s or plugins’ queued inputs remain with the suspended original.",
    retry: "Retry recovery",
    discard: "Discard recovered draft",
    finish: "Finish and release recovery",
    completed: "All recovered inputs were accepted. Finish to release this saved recovery.",
    suspended: "This conversation is suspended after rewind. Resume it explicitly to continue here.",
    resumeNote: "Resuming unlocks this original conversation. Your recovered draft and its continuation remain available.",
  },
  providerFork: {
    title: "Switch provider",
    warning: "Switching to {{vendor}} will fork this chat. The new session will be created when you send your first message. Until then, its history stays in sync. Sending stops and suspends the original chat with the reason: provider switched.",
    confirm: "Switch provider",
    cancel: "Cancel",
    preparing: "Preparing history...",
    contextChanged: "The workspace changed. Open the source chat and try again.",
    draftTitle: "{{vendor}} fork draft",
    virtual: "Unsent fork. History stays in sync with the original chat until you send. Closing this tab discards it.",
    suspended: "Suspended: provider switched. Click to resume this chat.",
    suspendedLabel: "Suspended",
    resume: "Resume chat",
    resumeNote: "This unlocks the original chat. Its provider restarts when you send your next message. The switched chat keeps its own history and is not affected.",
    created: "The fork was created. Your message is kept here until delivery is confirmed.",
    truncated: "Some history was shortened or omitted to fit the destination context.",
    missing: "This fork draft is no longer available.",
    message: "Message for the new provider",
    send: "Send",
    uncertain: "Delivery was interrupted. Check the created chat before retrying; the message may already have arrived.",
    inspect: "Open created chat",
    upgradeRequired: "This machine's daemon needs an update before provider switching is available.",
  },
  sessionPanel: {
    /**
     * The one conversation that really cannot be continued, phrased as what to do instead.
     *
     * "Cannot be resumed" alone sends a reader hunting for the button they have missed. The
     * alternative is a *new* session in the same folder, which is a different thing from a resume
     * and has to be named as one - a sentence that implied continuity would be the lie this whole
     * change exists to avoid.
     *
     * Says nothing about who started it. CADRE's ACP driver never calls `session/load` for any
     * conversation, so the limitation holds whichever way this one began, and a sentence that named
     * an origin would be wrong for half its readers.
     */
    composerNoAdoption:
      "CADRE cannot restart a {{vendor}} conversation once it has stopped: {{vendor}} is driven "
      + "over the Agent Client Protocol, and CADRE's ACP driver can only begin a new conversation, "
      + "never re-enter one. Start a new {{vendor}} session in this folder instead - it will be "
      + "CADRE's from the first turn.",
    /**
     * No summary for this id yet - a socket still connecting, or a session that has dropped out of
     * the listing. Deliberately not "ended": nothing has been said about this conversation, and
     * declaring it over because nothing arrived would mistake an unknown state for an ended one.
     */
    composerNotLoaded:
      "The daemon has not told this client anything about this session yet, so there is nowhere to "
      + "send. It becomes writable as soon as the session is reported.",
    composerObserver:
      "You are an observer in this session. An owner can make you a collaborator if you need to send.",
    /**
     * The relay is unreachable and this conversation is on a machine only the relay can reach.
     *
     * Says what is being shown as well as what cannot be done, because the two together are what
     * stop a reader treating a stale transcript as the live one — a read-only pane with no date on
     * it looks exactly like a conversation that has gone quiet.
     */
    composerRelayOffline:
      "The relay network is disconnected, so this conversation is read-only. You are seeing it as it "
      + "was when the relay last answered.",
    observerNoTakeover:
      "Your role on this machine is observer, so you cannot take this session over. An owner can make you a collaborator.",
    takeKeyboardTitle: "Take the keyboard from {{name}}?",
    takeKeyboardBody:
      "{{name}} is writing. Taking it now interrupts them mid-message - nothing stops and nothing restarts, but their next keystroke will be refused.",
    sending: "Sending…",
    takeKeyboardConfirm: "Take it",
    takeKeyboardCancel: "Leave it",
    /**
     * An occupied conversation, explained **once**, over the composer, in the order a person asks:
     * what is going on (the one line), then - only after they click - what taking over does and
     * what it will not do (the dialog).
     *
     * These used to be terse ("Something outside CADRE is running this session (pid 4821)") and
     * were drawn twice -- on the view bar and again above the composer -- so the reader met the same
     * clipped sentence in two places and read it as two problems. The block that replaced them said
     * the pid in its sentence and again in its caveat, which was the same fact twice in one place.
     * Now the line says what is happening and the dialog says what will be done about it.
     *
     * `occupiedByPid` is the observer's sentence: it has the full "read-only here" consequence
     * because for that reader there is no click to explain it.
     *
     * Two keys for the pid sentence in the dialog rather than one with an optional clause: " in
     * <cwd>" is a prepositional phrase, and where it goes relative to the pid is the language's
     * business.
     */
    /**
     * **Who** is running it, for every sentence below to splice in: the executable the OS names
     * beside its pid when the daemon could read one — `claude.exe, process 152036` — and the bare
     * pid when it could not. A number alone told a person nothing they could act on; the name says
     * which window to look for. Two keys so the joining comma is the language's.
     */
    occupantNamed: "{{name}}, process {{pid}}",
    occupantPid: "process {{pid}}",
    occupiedByPid:
      "Another program outside CADRE is running this conversation right now ({{who}}), so "
      + "it is read-only here.",
    /** The external process identity; actions are separate controls beside this notice. */
    occupiedLine:
      "This session is running in another program.",
    occupiedContinue: "Close it there to continue here.",
    occupiedRetry: "Retry",
    occupiedFork: "Fork chat",
    occupiedLineUnnamed:
      "This session appears to be running in another program.",
    /**
     * The composer's own reason while occupied. Never drawn - the overlay is what the reader sees -
     * but `composerReason` has to answer something true for the state, and "not loaded" was not it.
     */
    composerOccupied:
      "Another program outside CADRE is running this conversation, so it is read-only here.",
    takeOverDialogTitle: "Take over this conversation?",
    /**
     * `<who>` is emphasised: the name, version and pid are what a reader checks before confirming,
     * and the confirm button is the bare verb, so this sentence is where they have to stand out.
     */
    takeOverDialogProcess: "It is being run by <who>{{who}}</who>.",
    takeOverDialogProcessInCwd: "It is being run by <who>{{who}}</who>, working in {{cwd}}.",
    takeOverCancel: "Cancel",
    /**
     * "Cannot be asked" is there for Windows, where the daemon refuses outright rather than asking
     * (`DefaultProcessProbe::request_stop` returns false: the only stop the platform offers kills
     * a process mid-write). The sentence has to be true on both platforms, and "asks it to exit"
     * alone is not.
     */
    takeOverPidCaveat:
      "Taking over asks the program to finish what it is writing and exit, then continues this "
      + "conversation in CADRE. If it cannot be asked, or will not exit, CADRE leaves it running "
      + "and offers to force stop it.",
    /**
     * The overlay once a graceful stop failed in a way a forced stop can end - on Windows, every
     * time, because there is no request a console process answers there.
     */
    forceStopLine: "{{who}} did not stop when asked - click to force stop it.",
    forceStopDialogTitle: "Force stop this process?",
    /**
     * The warning the user asked for, said before the kill rather than after: what a forced stop
     * does that a graceful one does not, and what it can cost.
     */
    forceStopCaveat:
      "Force stopping ends {{who}} immediately, without letting it finish. Anything it is in the "
      + "middle of - a reply, a tool call, a file it is writing - is cut off, and the last entry of "
      + "this conversation may be lost. CADRE then continues the conversation here.",
    forceStopCta: "Force stop",
    forceStopping: "Force stopping that process…",
    /**
     * Found but not identified. "Cannot tell which one" is the honest limit and it stays, but it
     * is no longer the whole sentence: the reader is told what it means for them (read-only) and,
     * in the caveat, what they can do about it (close it there, then take over here).
     *
     * "Appears to be", not "is": what CADRE has is the vendor's own writer lock with no process
     * behind it that CADRE could name - and a lock left behind by a crash looks exactly the same.
     */
    occupiedUnnamed:
      "Another program outside CADRE appears to be running this conversation, but CADRE cannot "
      + "tell which one, so it is read-only here.",
    takeOverCta: "Take over",
    takeOverUnnamedCaveat:
      "Because CADRE cannot tell which process it is, it will not stop anything for you. Close this "
      + "conversation in that program first, then take over here.",
    holderIsYou: "You hold the keyboard",
    holderIsOther: "{{name}} holds the keyboard",
    /** The unnamed vendor, in the sentence about what this machine cannot do with it. */
    vendorFallback: "This agent",
    /** The unnamed vendor, in the sentence about what it is doing right now. */
    agentFallback: "The agent",
    cliMissing: "This machine cannot run {{vendor}} at all, so there is nothing to attach a terminal to.",
    cliMissingDetail:
      "CADRE found no usable {{vendor}} CLI on it - install it there, or point CADRE at the executable.",
    noPtyAdapter:
      "This machine can run {{vendor}}, but not in a terminal: its daemon advertises no {{vendor}} terminal adapter - usually because node-pty failed to load there. Another machine may still offer one.",
    terminalObserverOnly: "Only a collaborator can run this in a terminal.",
    terminalUnknownMode:
      "This daemon does not report how the session runs, so it cannot be moved to a terminal.",
    unavailableAria: "session unavailable",
    unavailableTitle: "This session is no longer available.",
    unavailableBody:
      "The daemon no longer lists it. A session discovered on disk drops out once it falls outside the freshness window, and a session that ended is not kept forever. Close this tab to dismiss it.",
    terminalUnavailableAria: "terminal unavailable",
    /**
     * The badge beside the session title, and the three strings it needs that no other surface has.
     *
     * `{{mode}}` is the interface's own name (`spawn.spawnModeChoice.optionChat` /
     * `optionTerminal`), placed rather than re-spelled: the radio group in the spawn dialog names
     * the same two things, and a second wording for "Chat" is a second thing to translate and a
     * second thing to get wrong.
     *
     * The label **contains** the visible text on purpose. The badge shows the bare mode name, and
     * an accessible name that replaced it rather than extending it would leave a speech-input user
     * unable to say what they can see (WCAG 2.5.3).
     */
    modeBadgeAria: "interface mode: {{mode}}",
    /**
     * The disclosure's own name, so a reader who lands inside it by keyboard is told what they are
     * inside of rather than hearing a paragraph with no subject.
     */
    modeBadgePanelAria: "about the {{mode}} interface",
    /**
     * The heading over the *reason*, drawn only when there is one.
     *
     * Without it the gate paragraph reads as a fourth sentence of the description - "here is what
     * chat is" running straight into "here is why you did not get a terminal" - which is how the
     * banner this replaced came to read as an apology for the product rather than an answer to a
     * question.
     */
    modeWhyHeading: "Why this one",
    takingOver: "Taking over…",
    terminalModeAria: "terminal mode",
    terminalModeNote:
      "{{vendor}} is running here in a terminal. Switching to it restarted the agent process and resumed this same conversation natively, so nothing said in it was lost - and the transcript updates only when a whole block finishes, a message or a tool call, never part of one, so this screen can be well ahead of it.",
    diffUnavailableAria: "diff unavailable",
    diffUnavailableTitle: "No diff for this session.",
    diffUnavailableBody:
      "A diff needs a worktree and a version control system that reports file status. Open the transcript instead.",
    granularityAria: "transcript granularity",
    activityAria: "terminal activity",
    activityBusy: "Working now",
    activityIdle: "Idle",
    granularityNote:
      "Running in a terminal - this transcript updates only when a whole block finishes, so the terminal can be well ahead of it.",
    openTerminal: "Open the terminal",
    viewersAria: "viewers",
    /*
      What a screen reader is told when somebody joins or leaves, and the reason the avatars are a
      status region at all. The faces themselves are `aria-hidden` and each is wrapped in a trigger
      labelled "about <name>" -- fine to reach, useless to be *notified* with, since a change would
      announce a button rather than a sentence. So the names are also carried in text.
    */
    viewersAnnounce: "Viewing: {{names}}",
    /*
      The overflow trigger, which is a control rather than a decorative "+2".

      Past three faces the header has no room, and for one release the remainder was an inert span --
      which quietly removed the only way to reach those people's cards, and with it the only role
      control in the app. A session owner with five viewers could not change the fifth one's role at
      all. So the count opens a list of the rest.
    */
    viewersMoreAria_one: "1 more viewer",
    viewersMoreAria_other: "{{count}} more viewers",
    verifiedAria: "verified",
    verifiedTitle: "relay-verified",
    roleSelectAria: "role for {{name}}",
    keyboardAria: "keyboard",
    keyboardFree: "Keyboard free",
    keyboardTakenFromYou: "{{name}} took the keyboard from you.",
    someone: "Someone",
    release: "Release",
    observerNoKeyboard: "Observer - only a collaborator can hold the keyboard.",
    takeKeyboardFrom: "Take the keyboard from {{name}}",
    asking: "Asking…",
    takeKeyboard: "Take the keyboard",
    decisionSessionEnded: "Session ended - decision no longer applicable.",
    decisionOccupied: "Something outside CADRE is running this session - it answers its own prompts.",
    decisionObserver: "Observer role - approvals are made by collaborators or the owner.",
    stoppingProcess: "Stopping that process…",
    takeoverUnavailableAria: "takeover unavailable",
  },

  chatList: {
    sectionAria: "chats",
    /**
     * The sidebar section's title: the VS Code pane title in the workbench, and the `<h2>` where
     * `ChatList` draws its own header. `Projects`, after the Codex app, because the headings under it
     * are projects and the `+` beside it adds one.
     */
    heading: "Projects",
    projectsMenu: "Projects menu",
    openProjects: "Open projects list",
    hideProjectsWithoutLocalFolder: "Hide projects with no local folder",
    /** The `+` beside that title: its tooltip, and the toolbar action's title in the workbench. */
    addProject: "Add project",
    addProjectAria: "add project",
    /** Its tooltip while a relay workspace's tree is loading, which is when it cannot be pressed. */
    addProjectPending: "Loading workspaces…",
    /**
     * The two pinned bands, plugins over sessions.
     *
     * `Sessions` rather than `Pinned`, which is what the reader asked for and is the better word
     * anyway: the band holds sessions, and the pin glyph beside the heading is what says they are
     * the curated ones. Two headings rather than one because the rows are structurally different --
     * a session carries a clock and a status dot, a plugin carries neither -- and interleaving them
     * would need an ordering rule between two things that have no natural one.
     */
    pinnedPluginsHeading: "Plugins",
    pinnedPluginsAria: "pinned plugins",
    pinnedSessionsHeading: "Sessions",
    pinnedSessionsAria: "pinned sessions",
    /** The pin glyph beside both headings, which is what marks the bands as curated. */
    pinnedBandTitle: "Pinned",
    pinPlugin: "Pin plugin",
    unpinPlugin: "Unpin plugin",
    pinProject: "Pin project",
    unpinProject: "Unpin project",
    /** The project heading's own controls. */
    projectMenuAria: "actions for {{name}}",
    /** The tooltip on that `...`. Shorter than its accessible name, which names the project. */
    /**
     * The card on a session row: what it is about, where it runs, and when it last moved.
     *
     * The row itself is one line and carries no path, for the reason the project card exists -- a
     * path on every row is a column of identical text. This is where the row's own folder is said,
     * once, on demand, beside the machine it is on.
     */
    sessionCardAria: "details for {{title}}",
    sessionCardProvider: "Session provider and model",
    /**
     * The rest of a project's conversations, and **how many** of them there are.
     *
     * The number carries the decision: "Load more" alone leaves a reader unable to tell two more
     * from two hundred, which is exactly what they are choosing about. Pluralised as a whole
     * sentence, the convention this file's `queue` block explains.
     */
    loadMore_one: "1 more chat",
    loadMore_other: "{{count}} more chats",
    loadMoreAria_one: "show 1 more chat in {{name}}",
    loadMoreAria_other: "show {{count}} more chats in {{name}}",
    projectCardLabel: "{{name}} project details",
    /** Local workspace only: file another folder under this project (#914). */
    addFolderToProject: "Add folder…",
    editProject: "Edit project",
    /**
     * The mark on a heading whose checkout cannot be driven.
     *
     * Two words rather than one, because the two states need different fixes: `unreachable` wants a
     * reconnect, `unauthenticated` wants a sign-in, and a single "broken" would send half of the
     * readers who saw it to the wrong button.
     */
    healthOffline: "offline",
    healthSignIn: "sign in",
    newChatIn: "New chat in {{name}}",
    noLocalFolder: "No local folder",
    openProjectFolders: "Folder settings for {{name}}",
    /**
     * Pluralised as a whole sentence, the convention this file's `queue` block explains: a bare
     * count plus a fragment cannot be translated into a language whose plural rules differ.
     */
    sessionCount_one: "1 session",
    sessionCount_other: "{{count}} sessions",
    /** Said on a folder heading, where the project is not the heading's own name. */
    inProject: "in {{name}}",
    /**
     * The two headings the machine roster is stacked under, and the groups they name.
     *
     * Liveness is carried by *position* now rather than by a dot on the row -- see `categorizeHosts`
     * for why. Which makes these headings the only place the fact is stated, so they are words rather
     * than a colour: a reader who cannot tell the two greys apart still reads the group they are in.
     *
     * Sentence case here and uppercased by CSS, like `heading` above it. The `*Aria` pair is what the
     * `role="group"` wrapper carries; the visible label is `aria-hidden` beside it, so the group is
     * announced once and named as a set of machines rather than as the bare adjective a sighted
     * reader can take from context.
     */
    categoryOnline: "Online",
    categoryOnlineAria: "online machines",
    categoryOffline: "Offline",
    categoryOfflineAria: "offline machines",
    unavailableAria: "chats unavailable",
    loadingWorkspace: "Loading workspace…",
    connecting: "Connecting to the daemon - your projects and conversations will appear here.",
    disconnected:
      "Not connected to the daemon, so this list is empty for that reason rather than because there is nothing to show.",
    noProjects: "No projects yet. Press + beside Projects above to add one.",
    noSessions: "No sessions in this project",
    /**
     * Shown in place of a machine's rows while the daemon is still working out what its
     * conversations are about.
     *
     * A discovered row is listed before its title is derived, and a client holds it back rather than
     * draw it named after its folder and rename it a second later. This is what stands in — and it
     * exists because the alternative was the *horizon's* empty state ("No sessions in the last
     * 7 days") explaining an absence it had nothing to do with, beside a button that would not have
     * helped.
     */
    naming: "Reading conversations...",
    machineOnline: "machine online",
    machineOffline: "machine offline",
    /**
     * The third dot state, and deliberately not a shade of the second.
     *
     * A machine you may not use is usually *running* -- somebody else is working on it -- so
     * "offline" would be a false statement about the box and a useless one about the reader. This
     * says what is actually true: it is there, and it is not yours to drive.
     */
    machineNoAccess: "no access to this machine",
    /**
     * Both facts, because one dot cannot carry them: red is spent on the refusal, so a machine that
     * is *also* down would otherwise be indistinguishable from one that is running fine and simply
     * not yours. A whole sentence rather than a fragment glued on, so a translation can order it.
     */
    machineNoAccessOffline: "no access to this machine, and it is offline",
    /**
     * Nobody has said, as opposed to somebody having said no.
     *
     * The row for a checkout on a machine the roster never supplied has no liveness to report -- and
     * "offline" is a claim about a machine the relay knows, which this is not.
     */
    machineLivenessUnknown: "liveness unknown",
    collapseAria: "collapse {{machine}}",
    expandAria: "expand {{machine}}",
    sessionCountTitle: "{{count}} sessions",
    /**
     * The spinner that stands where the count goes until the machine has answered.
     *
     * A sentence rather than "Loading", because it is the *accessible name of the number's slot* and
     * a screen reader gets no other clue about what is loading. There is no visible text beside it -
     * the glyph is the whole affordance - which is the same argument `MachinePermissionIcon` makes
     * for labelling its own icon.
     */
    sessionCountLoading: "Counting sessions on this machine…",
    /**
     * The machine row's context menu, worded exactly like the chat row's `...`.
     *
     * The two are the same affordance one level apart, and a reader who has learned "more actions
     * for X" on a chat should not have to learn a second phrasing for a machine -- so the wording
     * survived the menu losing its button (design 2026-08-28). It names the **menu itself** now: a
     * right-click menu has no trigger to label, and its 0x0 anchor is `aria-hidden`, so this is the
     * only thing that says which machine the answers inside it are about.
     *
     * `machineMenuTitle` ("More actions") has gone again with the trigger it came back for: the
     * `...` is off the row for good (design 2026-08-30) and the machine's *name* opens its settings
     * page instead. A tooltip is a property of a hovered control, and there is no longer a control
     * to hover -- this one label, on the menu, is what is left.
     */
    machineMenuAria: "more actions for {{machine}}",
    /**
     * The two submenus inside it, and the sentence when the horizon empties the list.
     *
     * These labels used to sit on a second line under the machine name, where the *chosen value*
     * was on screen at all times -- the argument then was that a reader scanning the sidebar needs
     * to know the list is cut to a week, and that a funnel glyph says only that some cut exists.
     * That was true and it is what moving them into a menu costs. It is accepted because the cut is
     * on by default, so the label was showing on every machine and telling the reader something on
     * almost none of them; and because the case it genuinely rescued -- the horizon hiding
     * *everything* -- is answered nearer the confusion by `windowEmpty*` and `windowShowAll` in the
     * list itself. The submenu trigger still carries its current value, so the answer is a hover
     * away rather than gone.
     *
     * `sortByAria` and `displayAria` keep their wording: they were already the accessible names for
     * these two controls, and renaming them would break the e2e that reads them for no gain.
     */
    sortByLabel: "Sort by",
    showLabel: "Show",
    sortByAria: "sort {{machine}}'s sessions",
    sortActivity: "Last response",
    sortCreated: "Date created",
    displayAria: "how far back {{machine}}'s sessions go",
    window7d: "Last 7 days",
    window1m: "Last month",
    windowAll: "All time",
    /**
     * Stated as a fact about the window rather than about the machine: "no sessions here" would be
     * a lie the moment somebody widens it, and the widening is the next thing on the line.
     */
    windowEmpty7d: "No sessions in the last 7 days",
    windowEmpty1m: "No sessions in the last month",
    windowShowAll: "Show all",
    /**
     * `machineSettingsAria` names two things now: the menu item, and **the machine's name on the
     * row**, which is the button that opens the settings page (design 2026-08-30). Kept verbatim
     * through both moves -- it was the gear's name, then the item's, and "settings for Studio" is a
     * true description of all three.
     *
     * Sharing it between the row and the item is deliberate for the reason the `...` shared its own
     * label: they are one action offered twice, and two phrasings would read as two actions. The
     * row's *visible* text is the machine's name, so the accessible name is the only place the row
     * says what pressing it does.
     */
    machineSettingsAria: "settings for {{machine}}",
    machineSettingsTitle: "Machine settings",
    sessionNameAria: "session name",
    openSessionAria: "open session {{title}}, {{status}}, active {{when}}",
    /**
     * The same row, for a conversation somebody has declared finished. Its own sentence rather than
     * a "done" fragment interpolated into the one above: gray-and-struck-through is visual only, so
     * this is the *only* way a screen reader learns the row is filed, and where the word goes in the
     * sentence is the language's business.
     */
    openDoneSessionAria: "open done session {{title}}, {{status}}, active {{when}}",
    statusTitle: "{{status}} session",
    /**
     * The @-mention badge, and the sentence a screen reader hears instead of it.
     *
     * Two keys rather than one, because the badge is drawn as a bare numeral and a bare numeral in
     * a row already carrying a timestamp is ambiguous. The row's own label is *replaced* by
     * `openSessionMentionsAria` when a badge is present, for the same reason the "done" row has its
     * own sentence: where the count goes in a sentence is the language's business, and a fragment
     * spliced in would not survive translation.
     */
    mentionBadgeTitle_one: "{{count}} unanswered mention",
    mentionBadgeTitle_other: "{{count}} unanswered mentions",
    openSessionMentionsAria_one:
      "open session {{title}}, {{count}} unanswered mention, {{status}}, active {{when}}",
    openSessionMentionsAria_other:
      "open session {{title}}, {{count}} unanswered mentions, {{status}}, active {{when}}",
    renameSessionAria: "rename session {{title}}",
    pin: "Pin",
    unpin: "Unpin",
    pinned: "Pinned",
    pinSessionAria: "pin session {{title}}",
    unpinSessionAria: "unpin session {{title}}",
    renameTitle: "Rename",
    /**
     * The row's `...` trigger. "More actions" rather than naming any one of them: the list behind it
     * grows, and a label that promised "rename" would be wrong the moment it did.
     */
    sessionMenuAria: "more actions for {{title}}",
    sessionMenuTitle: "More actions",
    /**
     * Filing a conversation away, and taking that back.
     *
     * The command underneath is `session.setDone`, which `sessionHeader` calls `Done`. Two words for
     * one flag is a real cost, paid deliberately: the header's button is a *state* the reader toggles
     * while looking at the conversation, and this is a verb in a list of verbs, where `Done` reads as
     * a status rather than as something a click will do.
     *
     * Still not the encrypted transcript backup (`/archives/*`), which is a different feature.
     */
    archive: "Archive",
    unarchive: "Unarchive",
    /**
     * The archive is a **place**, not a sink, so the row leaves the list when it is filed there.
     *
     * That is what the gesture had been missing: `done` used to grey the row and strike it through
     * where it stood, which files nothing -- the list was exactly as long afterwards. The count is
     * the only thing on screen saying the archive is not empty, and the only way a reader learns
     * where the conversation they just filed went.
     */
    archivedCount_one: "1 archived",
    archivedCount_other: "{{count}} archived",
    /**
     * The foot of the list when sessions scripts and agents started are hidden (#977) — the only
     * thing on screen saying they exist. A button: clicking it lists them (the Settings switch).
     */
    automatedHidden_one: "1 from scripts and agents hidden",
    automatedHidden_other: "{{count}} from scripts and agents hidden",
    /** The same line once they are shown, offering to put them away again. */
    automatedShown_one: "Hide 1 from scripts and agents",
    automatedShown_other: "Hide {{count}} from scripts and agents",
    /**
     * The session card's provenance lines (#977): what started the conversation, when it began, and
     * when it last moved. `relative` is "3 hours ago"; `absolute` the local date and time.
     */
    cardStartedFrom: "Started from: {{source}}",
    cardStartedInCadre: "Started in CADRE",
    cardStartedInCadreBy: "Started in CADRE by {{name}}",
    cardBranchedInCadre: "Branched in CADRE from {{title}}",
    cardStarted: "Started {{relative}} · {{absolute}}",
    cardLastActive: "Last active {{relative}} · {{absolute}}",
    /** What started a session, by `SessionSummary.spawnSource`. */
    spawnSourceClaudeCli: "Claude Code CLI",
    spawnSourceClaudeDesktop: "Claude app or IDE",
    spawnSourceClaudeSdk: "Claude Code (claude -p / SDK)",
    spawnSourceCodexCli: "Codex CLI",
    spawnSourceCodexDesktop: "Codex app or IDE",
    spawnSourceCodexExec: "Codex CLI (exec)",
    spawnSourceGeminiCli: "Antigravity CLI",
    spawnSourceGeminiDesktop: "Antigravity IDE",
    spawnSourceGeminiHeadless: "Antigravity CLI (headless / print)",
    /** A program the daemon saw but does not recognise; `detail` is the vendor's own word for it. */
    spawnSourceOther: "another program ({{detail}})",
    spawnSourceOtherBare: "another program",
    archiveSessionAria: "archive session {{title}}",
    unarchiveSessionAria: "unarchive session {{title}}",
    /**
     * The mark for the box the reader is on, in every list that names machines. Short because it
     * sits inside a row beside a name that may already be long.
     *
     * Now worn by **two** renderings of one fact, which is why the key is not renamed to match
     * either: `ThisMachineBadge` says it in words where there is room (the draft folder menu, the
     * workspace machines list) and `ThisMachineIcon` says it as a house where there is not (the
     * sidebar row, 287px wide). The icon is icon-only, so this is both its `aria-label` and its
     * `title` -- a second key would be one string to translate twice and one chance for the two to
     * disagree about what the same glyph means.
     */
    thisMachineBadge: "this machine",
    thisMachine: "This machine",
    thisMachineNotAdded: "not on this server yet",
    addThisMachineAria: "add this machine to the workspace",
    addThisMachineTitle: "Add this machine and start a session on it",
    addThisMachinePrompt: "Work from this machine",
    addThisMachineDetail: "Add this machine to the workspace to start chats here.",
    addThisMachineCta: "Add this machine",
    addingThisMachine: "Adding this machine…",
  },

  /**
   * The composer's `/` menu.
   *
   * **CADRE's own commands are named here rather than on the wire, and that is the wire's shape
   * decision rather than an accident of where the strings ended up.** The daemon has no locale, so
   * a label it wrote would arrive in one language and stay in it; a vendor's description, by
   * contrast, is already localised by the vendor and is rendered exactly as it came.
   *
   * `label` and `hint` are keyed on the command name, so a name the daemon advertises and this
   * build does not know has no entry — which is the same absence `parseSlashInput` answers with
   * `unsupported`.
   */
  commands: {
    pickerAria: "run a command",
    pickerAvailable_one: "1 command available",
    pickerAvailable_other: "{{count}} commands available",
    /** The heading over the harvested half, so a reader can tell whose command they are running. */
    vendorSection: "{{vendor}} commands",
    label: {
      goal: "Keep going until a condition is met",
      loop: "Repeat a prompt on a schedule",
      model: "Change the model for the next message",
      compact: "Compact the agent's context",
      init: "Create or update this vendor's project instructions file",
      new: "Start a new chat in this folder and vendor",
      status: "Show context and provider quota status",
      "1m": "Turn 1M long-context mode on or off",
      share: "Open machine sharing settings",
      diff: "Show what has changed",
      review: "Open the review",
      mcp: "Show the MCP servers",
    },
    /**
     * The argument grammar, shown beside the name the way a vendor's `argumentHint` is.
     *
     * **Only the commands that take an argument are here.** An empty string would fail the
     * catalogue's own parity check — every English leaf must be a non-empty string with a Chinese
     * counterpart — and rightly: a blank entry is indistinguishable from a translation somebody
     * forgot. `COMMANDS_WITH_ARGUMENTS` is the list, and it is what the menu consults before asking
     * for a key.
     */
    hint: {
      goal: "<condition> | clear | pause | resume",
      // The interval is required (#752): a loop that paces itself is not in the alpha.
      loop: "<interval> <prompt> | clear | pause | resume",
      model: "[model id]",
      "1m": "on | off",
      init: "[optional focus]",
    },
    longContextUnavailable: "The current model does not offer a 1M context variant.",
    initPrompt:
      "Analyze this codebase and create or update {{file}} with concise, accurate repository architecture, build/test commands, and development conventions.",
    initPromptFocus: "Additional focus",
    /**
     * Why a command CADRE implements cannot run here.
     *
     * One sentence per {@link SlashCommandRefusal} member. An unknown reason falls back to
     * {@link unavailable}, which says the true thing a client that cannot name the reason still
     * knows — the reason open enums exist.
     */
    refusal: {
      vendorLacksCapability: "{{vendor}} cannot do this in place.",
    },
    unavailable: "Not available in this session.",
    /** Said at the send seam, where the reader insisted on a command the menu had greyed out. */
    refusedOnSend: "/{{name}} is not available here.",
    /** A command CADRE advertises and this build is too old to run. */
    unsupported: "This app does not know /{{name}}. Update it, or run the command in the terminal.",
    needsArgument: "/{{name}} needs something after it.",
    /** `/loop <prompt>` with no period: said with an example, because the fix is one word. */
    needsInterval: "/{{name}} needs an interval before the prompt, such as /{{name}} 10m check the build.",
    tooLong: "That is longer than {{limit}} characters.",
  },

  /**
   * @-mentions: the three link states, the held-turn notice, and the profile pane behind a name.
   *
   * Top-level rather than under `chatList`, because these are read by the transcript, the composer
   * and an editor pane — none of which is the sidebar.
   */
  mentions: {
    linkedTitle: "{{name}} - open profile",
    departedTitle: "{{name}} is no longer in this relay - open profile",
    /*
      The sentence a `foreign` mention exists to make sayable. A userId belongs to the relay that
      minted it and one machine can be bound to several at once, so this state is expected rather
      than broken - and a grey name with no explanation reads as a bug.
    */
    foreignTitle: "{{name}} is not in this relay - open profile",
    heldNotice: "Waiting for a reply - the agent has not been sent this.",
    composerNotice: "This goes to the people you named, not to the agent.",
    pickerAria: "mention somebody",
    /*
      Spoken, never seen. The composer keeps its own `textbox` role — `<textarea>` is allowed no
      other — and `aria-expanded` is not a thing a `textbox` may carry, so this is what tells a
      screen-reader user that a list just appeared under what they are typing. Short on purpose: it
      is re-announced every time the filter changes the count.
    */
    pickerAvailable_one: "1 name available",
    pickerAvailable_other: "{{count}} names available",
    pickerOnline: "online",
    pickerOffline: "offline",
    /**
     * The reader's own row, where everybody else's says online or offline.
     *
     * Neither of those would be worth saying about yourself — you are trivially online — and what a
     * reader needs to know on seeing their own name in a list of people to notify is that it is
     * them. Parenthesised because it labels the name rather than replacing it.
     */
    pickerYou: "(You)",
    draftUnavailable: "You can mention people once the chat has started.",
  },
  profile: {
    /* The trigger label on every surface that names a person: an @mention, a speaker heading,
       a presence avatar, a permissions row. Stated rather than derived from the trigger text,
       because half of them are two initials in a circle -- "BE" says nothing about opening a
       profile, and only the caller knows whose name it is wrapping. */
    openCardAria: "about {{name}}",
    openCardUnverifiedAria: "about {{name}} (not verified by the relay)",
    status: "Status",
    online: "Online",
    offline: "Offline",
    access: "Access",
    owed: "Waiting on them",
    owedCount_one: "{{count}} chat",
    owedCount_other: "{{count}} chats",
    isYou: "This is you.",
    unknown: "This person is not in this relay, so only the name they were mentioned under is known.",
    role: {
      owner: "Owner",
      collaborator: "Collaborator",
      observer: "Observer",
      admin: "Admin",
      member: "Member",
      read: "Read",
      write: "Write",
    },
  },
  sessionHeader: {
    files: "Files",
    filesUnavailable: "File Manager is unavailable on this machine.",
    filesRetry: "Retry",
    filesOpenFailed: "Could not open this file.",
    nameAria: "session name",
    /**
     * Closes the view, never the conversation: the agent keeps running and the chat stays in the
     * sidebar. (It had a tooltip saying so; close buttons carry none since 2026-10-28.)
     */
    close: "Close",
    /** The same verb as a "…" menu item, where buddy mode puts it beside the window's own close. */
    closeInMenu: "Close chat",
    merge: "Merge",
    discard: "Discard",
    /** What a refused Discard says, above the notice that carries the daemon's own reason. */
    discardFailed: "The worktree was not removed",
    openReview: "Open Review",
    /** Why the button is dead for a reader whose role is read-only. Names the way out of it. */
    doneObserver: "Only a collaborator can file a session. Ask an owner for write access on this machine.",
    /**
     * Why marking is refused while the agent is working. Says what to do rather than only what
     * failed, and does not appear in the other direction: clearing `done` on a running session is
     * allowed, because that is the recovery path when a filed conversation gets awakened.
     */
    doneRunning: "This session is still running. Let the turn finish, or stop it, and then file it.",
    /** The plugins menu's icon button, and its title. */
    plugins: "Plugins",
    /** The menu with nothing to open: the bundled plugins are all off for this machine. */
    pluginsNone: "No plugins are enabled on this machine.",
    /** The menu's last item: the Plugins section of this machine's settings page. */
    managePlugins: "Manage plugins…",
  },

  /**
   * The Desktop Pet's speech bubble, one line per mood the host reports
   * (`plugins/desktopPetBridge.ts`). `working` reuses the `agent` verbs; `idle` says nothing.
   */
  pet: {
    waiting: "Waiting for your approval",
    error: "Something went wrong",
    sleeping: "Zzz…",
    done: "Done!",
    /** The hide button inside the pet's frame; hiding is undone from the plugins menu. */
    hide: "Hide the pet",
  },

  threeDPreviewer: {
    title: "PBR models",
    empty: "No .glb, .gltf or .fbx files in this workspace.",
    refresh: "Refresh",
    loading: "Loading…",
    truncated: "The scan stopped early; some files may be missing.",
    tooLarge: "This model is larger than the viewer will load (32 MiB per file).",
    unsupported: "This model needs a decoder the viewer does not ship",
    noWorkspace: "This session has no live workspace to read models from.",
    unreadable: "The workspace could not be listed.",
  },

  archivedSessionView: {
    failureNoServer:
      "This archive lives on a server you are not on. Join it from the corner of the rail, then open this again.",
    failureNoKey: "None of the keys this archive was sealed to are yours - it has not been shared with you.",
    failureNoUnwrapSecret:
      "You hold no secret that can unwrap the archive's key. If your organisation configured recovery, the ceremony below can supply it.",
    failureDecryptFailed:
      "The archive's contents did not decrypt. A chunk is corrupt, or it was written by a build this one cannot read.",
    failureFetchFailed: "The archive's encrypted chunks could not be downloaded from the relay.",
    failureMachineKeyMismatch:
      "The archive's signing key does not match the pinned key for this machine. Refusing to open.",
    failureDigestMismatch:
      "An archive chunk failed its SHA-256 integrity check. The object may have been modified or corrupted.",
    modeRawBanner:
      "Plaintext archive — stored unencrypted on the relay. The server operator and workspace owner can read this transcript.",
    modeMixedBanner:
      "Mixed archive — earlier chunks were stored unencrypted before encryption was enabled. The server operator and workspace owner can read those earlier chunks.",
    modeEncryptedBadge: "End-to-end encrypted archive",
    statusPartialBanner:
      "Partial archive — this session stopped archiving before completion (for example, its originating machine was decommissioned or removed).",
    deleteArchive: "Delete archive",
    deleteArchiveConfirmTitle: "Delete this archived session?",
    deleteArchiveConfirmBody:
      "This permanently deletes the archive record and all stored transcript chunks from the relay. This cannot be undone.",
    deleteArchiveConfirmCta: "Delete permanently",
    deleteArchiveCancel: "Cancel",
    deletingArchive: "Deleting…",
    forkArchive: "Fork session",
    failureNoReader:
      "This archive is intact and retained, but CADRE has no reader for {{vendor}} transcripts here "
      + "- and it carries no portable CADRE transcript to render instead. It is never opened through "
      + "another vendor's parser; install a reader for {{vendor}} and open it again.",
    failureProjectionPartial:
      "The archive's own portable transcript was rebuilt from part of the session: the oldest "
      + "{{omitted}} events are not in it.",
    exportAtif: "Export as ATIF",
    exportAtifNote: "Saves a decrypted copy of this history and its images, readable by ATIF tools.",
    exportAtifFailed: "Could not export this archive as ATIF.",
    mediaMissing_one:
      "{{count}} image or file from this session is not in the archive. Its place in the conversation is marked.",
    mediaMissing_other:
      "{{count}} images or files from this session are not in the archive. Their places in the conversation are marked.",
    seamNote:
      "Earlier history is above this line and is not loaded: this page holds the last {{size}} of {{total}}.",
    seamRewindCaveat:
      "A prompt that was edited and re-sent before this point can appear here in more than one version.",
    seamAtCapacity: "This page will not hold any more of this archive.",
    loadEarlier: "Load earlier history",
    loadingEarlier: "Loading earlier history...",
    unitBytes: "bytes",
    unitKb: "KB",
    unitMb: "MB",
    loading: "Loading archive...",
    cannotOpen: "Cannot open this archive",
    recoverWithOrgKey: "Recover with org key",
  },

  sessionViewSwitch: {
    groupAria: "session views",
    chat: "Chat",
    terminal: "Terminal",
    diff: "Diff",
  },

  leaseCountdown: {
    aria: "turn lease",
  },

  forkSessionDialog: {
    title: "Fork archived session",
    closeAria: "close fork session",
    targetMachineLabel: "Target machine",
    targetMachineAria: "target machine",
    noMachines: "No machines",
    machineOffline: "{{name}} (offline)",
    cwdLabel: "Working directory",
    cwdAria: "fork cwd",
    forking: "Forking",
    fork: "Fork",
    forkRequested: "Fork requested: {{sessionId}}",
  },

  sessionList: {
    untitled: "Untitled session",
    noProject: "Not in project",
    justNow: "just now",
    minutesAgo: "{{count}}m ago",
    hoursAgo: "{{count}}h ago",
    daysAgo: "{{count}}d ago",
  },

  turn: {
    expired: "expired",
    secondsLeft: "{{count}}s left",
    minutesLeft: "{{count}}m left",
  },

  /**
   * The pinned strip above the composer: what the agent is doing, and the plan / sub-agent board.
   *
   * Deliberately **not** reusing `sessionPanel.activityAria` / `activityBusy` / `activityIdle`,
   * which look like they would fit and do not: those three describe the *terminal* activity dot in
   * PTY mode, they are selected on by the PTY tests, and one editorial change would then govern two
   * unrelated surfaces.
   *
   * Each verb is its own key rather than a `{{verb}}` interpolation. A verb phrase cannot be
   * translated on its own -- "Reading" and "Running" inflect differently in most languages, and
   * several need the object before the verb -- so the whole sentence is the unit, per the module
   * note above.
   */
  /**
   * The question card. Kept apart from `permissionPrompt` because the two surfaces mean different
   * things and a translator handed one set of strings should not have to infer which.
   */
  question: {
    /** `{{tool}}` is the vendor's own tool name (`AskUserQuestion`), which is never translated. */
    title: "{{tool}} is asking you",
    /** The label above a question's free-text alternative to the offered options. */
    other: "Other (type your own answer)",
    /** The card's single free-text box, for anything that qualifies the choices. */
    notes: "Notes for the agent (optional)",
    /**
     * A question kind this build cannot render — the wire's `kind` is an open enum, so a newer
     * agent can ask in a shape this client has never seen. Never a dropped event.
     */
    unknownKind: "CADRE cannot show this kind of question. Answer in the notes, or skip it.",
    send: "Send answer",
    sending: "Sending…",
    /** Deliberately not "Ignore": it tells the agent to go on without you, which is an act. */
    skip: "Skip",
    /** As with an approval, the outcome and the person are one sentence. */
    answeredBy: "Answered by {{name}}",
    skippedBy: "Skipped by {{name}}",
    /** Never phrased as an answer - nobody gave one. `{{reason}}` travels verbatim. */
    withdrawn: "Withdrawn - {{reason}}",
    /** Above the composer, which is inert until the question is dealt with. */
    composerBlocked: "Answer or skip the question above before typing.",
  },
  agent: {
    activityAria: "agent activity",
    reading: "Reading {{target}}…",
    editing: "Editing {{target}}…",
    writing: "Writing {{target}}…",
    running: "Running {{target}}…",
    searching: "Searching {{target}}…",
    fetching: "Fetching {{target}}…",
    delegating: "Delegating {{target}}…",
    planning: "Planning…",
    thinking: "Thinking…",
    working: "Working…",
    /** The same ten again with nothing to name -- an in-flight call whose input carried no target. */
    readingBare: "Reading…",
    editingBare: "Editing…",
    writingBare: "Writing…",
    runningBare: "Running…",
    searchingBare: "Searching…",
    fetchingBare: "Fetching…",
    delegatingBare: "Delegating…",
    waiting: "Waiting for you",
    /*
     * The interrupt's accessible name, and it *has* to start with the visible text. The control
     * reads `esc to interrupt`, so a name of "Stop the agent" alone would break WCAG 2.5.3 (Label
     * in Name): a speech-input user saying what they can see would miss it. Hence the hint first
     * and the action after it, interpolated rather than concatenated in the component, because the
     * comma between them is punctuation and punctuation is per-locale.
     */
    stopAria: "{{hint}}, stop the agent",
    stopHint: "esc to interrupt",
    /*
     * The stalled-step notice (#1396). `{{minutes}}` is a whole number of minutes, `{{step}}` the
     * activity line's own phrase (`Running sleep…`), and `{{tool}}` the vendor's tool name, untranslated.
     */
    noProgress: "no progress for {{minutes}} min",
    stalledAria: "stalled step",
    stalled: "{{step}} has made no progress for {{minutes}} min.",
    stalledAfter: "Nothing has happened for {{minutes}} min since the {{tool}} call finished.",
    stalledIdle: "Nothing has happened for {{minutes}} min.",
    stalledHint: "The agent may be stuck. Interrupt and continue stops this step and asks it to carry on.",
    stalledHintPty: "The agent may be stuck. Interrupt stops this step; then tell it what to do next.",
    interruptAndContinue: "Interrupt and continue",
    interruptOnly: "Interrupt",
    interrupting: "Interrupting…",
    keepWaiting: "Keep waiting",
    /** Sent to the agent as the person's own message, so it is in their language. */
    continuePrompt:
      "The previous step made no progress for {{minutes}} minutes, so I interrupted it. Please continue "
      + "the task from where you left off. If you still need that step's result, first check whether it "
      + "actually finished before running it again.",
    boardAria: "plan and sub-agents",
    boardExpand: "Show the plan and sub-agents",
    boardCollapse: "Hide the plan and sub-agents",
    boardPlan: "Plan {{done}}/{{total}}",
    boardPlanCleared: "Plan cleared",
    // A plan task's state, said to a screen reader beside the drawn [x] / [~] / [ ] mark.
    planTaskDone: "done:",
    planTaskRunning: "in progress:",
    planTaskPending: "to do:",
    planTaskUnknown: "status unknown:",
    boardNoPlan: "No plan",
    boardAgentsRunning_one: "{{count}} agent running",
    boardAgentsRunning_other: "{{count}} agents running",
    boardAgentsDone_one: "{{count}} agent finished",
    boardAgentsDone_other: "{{count}} agents finished",
    agentRunning: "running",
    agentDone: "done",
    agentFailed: "failed",
  },

  /**
   * The agent's own subagents, as sessions of their own (`SubagentStrip`, the previewer's empty
   * page, the child pane). `agent.board*` describes the same delegations as the parent's tool
   * calls; these describe them as things you can open. Vendor names are product names, untranslated.
   */
  /** The row under the chat while the agent is using this machine's screen (`ScreenControl.tsx`). */
  screenControl: {
    /** `{{tool}}` is the computer-use tool running, e.g. `click`. */
    active: "Using this machine's screen — {{tool}}",
  },
  /**
   * The background-tasks row under the chat (#1387, `BackgroundTasks.tsx`): background shells and
   * plugin jobs such as an image generation. `{{summary}}` is the joined counts, `{{status}}` one of
   * the status words below.
   */
  backgroundTasks: {
    heading: "Background tasks: {{summary}}",
    count: "{{count}} {{status}}",
    queued: "queued",
    running: "running",
    stuck: "stuck",
    failed: "failed",
    done: "done",
    cancelled: "cancelled",
    kindShell: "shell",
    kindJob: "job",
    /** After a stuck job: how long since anything was heard of it. */
    quietFor: "no update for {{minutes}} min",
  },
  subagents: {
    aria: "subagents of this chat",
    running_one: "{{count}} subagent running",
    running_other: "{{count}} subagents running",
    open: "Open {{title}}",
    statusRunning: "running",
    statusEnded: "ended",
    statusError: "failed",
    /** The previewer's list: every subagent of the active chat, running or not. */
    allTitle: "Subagents of “{{title}}”",
    /**
     * What a child's pane ends in, in place of the composer. It states what the pane is, why it is
     * read-only, and - as a link - where to go instead; the vendor is a product name.
     */
    readOnlyAria: "subagent, read-only",
    readOnly:
      "A subagent that {{vendor}} started for itself, read-only here: nothing outside "
      + "{{vendor}} can send to a running subagent. Steer it from the parent chat:",
    openParent: "open “{{title}}”",
    /** The per-turn list after a turn that delegated, and its rows. */
    turnAria: "subagents this turn ran",
    turnHeading_one: "Subagent ({{count}})",
    turnHeading_other: "Subagents ({{count}})",
    turnCollapse: "Collapse",
    turnExpand_one: "Show {{count}} subagent",
    turnExpand_other: "Show {{count}} subagents",
    stop: "Stop",
    stopAria: "Stop this subagent",
    background: "Send to background",
    backgroundAria: "Move this subagent to the background, so the parent's turn carries on without waiting",
    waiting_one: "Waiting for {{count}} background agent to finish",
    waiting_other: "Waiting for {{count}} background agents to finish",
    statusCompleted: "completed",
    statusCancelled: "cancelled",
    /** The action on a subagent's row, on its tool row, and in the list: opens its tab beside the chat. */
    openInPanel: "Open",
    openInPanelAria: "Open subagent “{{title}}” in a panel",
    notFound: "Its transcript has not been found yet, so there is nothing to open",
    /** A subagent tab's header: which chat started it, then its type and what it was asked. */
    headerOf: "Subagent of",
    headerAria: "subagent details",
    refresh: "Refresh",
    refreshAria: "Reload this subagent's transcript",
    /**
     * #999: the header's way to steer a subagent - nothing outside the agent can send to it, so this
     * drafts a message in the parent chat's composer, addressed to it, for the reader to edit and
     * send. It never sends by itself. The reasons say why it is off, in `readOnly`'s terms.
     */
    askParent: "Ask the parent",
    askParentAria: "Ask the parent chat to message this subagent: drafts a message in the parent's composer, not sent until you send it",
    askParentEnded: "The parent chat has ended, so there is no agent left that can message this subagent.",
    askParentOccupied: "Another program outside CADRE is running the parent chat, so it is read-only here.",
    askParentObserver: "You are an observer in the parent chat, so you cannot write to it. An owner can make you a collaborator.",
    /**
     * The draft itself, one whole sentence per case so each language orders its own words.
     * `{{name}}` and `{{id}}` are the subagent's as the parent's agent knows it; `{{tool}}` is the
     * vendor's tool for it (Claude's `SendMessage`, Codex's `send_input`) and is not translated.
     */
    askParentDraft: "Please use {{tool}} to send your subagent {{name}} (id: {{id}}) this message:",
    askParentDraftNoTool: "Please send your subagent {{name}} (id: {{id}}) this message:",
    /** Direct input to a subagent that advertises `canInput: true` (#999). */
    inputPlaceholder: "Message this subagent…",
    inputAria: "Message this subagent directly",
    inputSend: "Send",
  },

  /**
   * The agent's background shells — `Bash` calls Claude ran on without waiting — as rows on the
   * board and the running strip, and as a pane of their own beside the chat (`ShellPanel`). See
   * `docs/superpowers/specs/2026-09-07-claude-shells-design.md`.
   */
  shells: {
    /*
     * No `boardRunning` counterpart: a running shell belongs to the strip, and the board draws only
     * what the strip does not (`stripOwnsShellRow`), so every shell the board still lists has ended.
     */
    boardDone_one: "{{count}} shell finished",
    boardDone_other: "{{count}} shells finished",
    running_one: "{{count}} shell running",
    running_other: "{{count}} shells running",
    open: "Open shell “{{title}}”",
    statusRunning: "running",
    statusDone: "done",
    statusFailed: "failed",
    exitCode: "exit code {{code}}",
    /** The pane's header line under the label: the command, then how long it has run or how it ended. */
    startedAgo: "started {{when}}",
    /** What the pane says when nothing has been printed yet. */
    empty: "Nothing printed yet.",
    /** The daemon's reply carried an error: the file is not where Claude writes it on that machine. */
    unavailable: "The output is not available on this machine: {{reason}}",
    /** A pane opened for a task the parent's transcript no longer describes (e.g. an older page). */
    unknown: "This shell is not in the chat's transcript any more.",
    readOnlyAria: "background shell, read-only",
    readOnly:
      "A command {{vendor}} ran in the background, read-only here: it is driven by the agent that "
      + "started it. Steer it from the chat:",
    paneTitle: "Shell: {{title}}",
  },

  /**
   * Standing automation — a loop, and later a goal. Its own section rather than a member of `agent`
   * above, because it is not the agent's: `agent.board*` describes what the model decided to do, and
   * this describes a standing instruction somebody gave the session.
   */
  automation: {
    durationMinutesOnly: "{{minutes}}m",
    durationHoursOnly: "{{hours}}h",
    loopAria: "the session's loop",
    every: "every {{duration}}",
    /** Dynamic mode before the agent has chosen a delay: it fires as soon as the session is idle. */
    selfPaced: "self-paced",
    selfPacedEvery: "self-paced, next in {{duration}}",
    fired_one: "fired {{count}}×",
    fired_other: "fired {{count}}×",
    firedOf: "fired {{count}}/{{max}}×",
    /**
     * No leading `·`: the caller joins this into a `·`-separated line (`AutomationSection`). The
     * strip used to lay these out as separate flex items, so the separator had to be part of the
     * string; folding them into one line made it a doubled `· ·`, which is what the first cut of
     * that line printed.
     */
    setBy: "set by {{who}}",
    pause: "Pause the loop",
    resume: "Resume the loop",
    stop: "Stop the loop",
  },

  /**
   * The session's MCP servers: the one-line strip above the composer and the column it opens.
   * Read-only in this cut — every string describes what a vendor reported, none offers to change it.
   */
  mcp: {
    /** The strip's whole sentence when nothing is wrong. */
    connected_one: "{{count}} MCP server connected",
    connected_other: "{{count}} MCP servers connected",
    /** Appended when some are not: `2 MCP servers connected · 1 failed`. */
    broken_one: "{{count}} failed",
    broken_other: "{{count}} failed",
    pending_one: "{{count}} starting",
    pending_other: "{{count}} starting",
    /** Nothing connected yet and nothing broken — everything still starting. */
    noneYet: "No MCP servers connected",
    open: "Show the MCP servers",
    paneTitle: "MCP servers",
    /** No session in front of the column. */
    noSession: "Open a session to see its MCP servers.",
    /** A session the vendor has said nothing about — PTY mode, an older daemon, a mirror. */
    unknown: "This session has not reported its MCP servers.",
    unknownHint: "Claude reports them on start in SDK mode; a terminal-mode or mirrored session does not.",
    /** The vendor said: none. */
    none: "This session has no MCP servers.",
    statusConnected: "connected",
    statusPending: "starting",
    statusFailed: "failed",
    statusNeedsAuth: "needs sign-in",
    statusDisabled: "disabled",
    originSession: "this session",
    originVendor: "machine config",
    tools_one: "{{count}} tool",
    tools_other: "{{count}} tools",
    readOnly: "Servers are configured where the session was started.",
    /**
     * The per-row control, which is two different acts wearing one place on the card.
     *
     * `refresh` re-asks the vendor and changes nothing about a server that is down; `reconnect`
     * restarts the agent, which is the only thing that brings one back. Which one a row offers is
     * decided by the vendor (`vendorCanRequeryMcp`), so the two are never both on screen for the
     * same session — and they are separate strings because promising a reconnect and performing a
     * re-query is the exact confusion this control has to avoid.
     */
    refreshAria: "Refresh {{name}}",
    /** Says out loud that the vendor call is roster-wide, so the row spinner is not a lie. */
    refreshHint: "Ask the agent for its MCP servers again. Re-checks the whole list.",
    reconnectAria: "Reconnect {{name}}",
    reconnectHint: "Restart the agent to reconnect its MCP servers.",
    /** The confirmation in front of a restart. §4.2: a restart is never silent. */
    restartTitle: "Restart the agent?",
    restartBody:
      "{{name}} can only be reconnected by starting the agent again. The conversation is kept — the transcript, the goal and the queue all survive.",
    restartConfirm: "Restart",
    restartCancel: "Cancel",
    /** Shown on the row while a refresh is in flight and no new roster has arrived yet. */
    refreshing: "checking…",
  },

  /**
   * The approval-gate picker, on **both** composers — shared deliberately, unlike the model copy
   * beside it.
   *
   * The model pill's strings are duplicated between the new-chat card and a live session because
   * the two surfaces answer different questions there (one picks a model, the other changes one).
   * This control asks the same question in both places, in the same words, about the same three
   * states — and a session's safety posture reading differently depending on which composer you
   * happen to be looking at is exactly the confusion the field exists to prevent.
   */
  permissions: {
    aria: "Approvals for this conversation",
    /** The pill's own text: short, because it sits in a toolbar beside three other pills. */
    /* Codex desktop's names for the same three postures (owner, 2026-10-24), for both vendors. */
    ask: "Ask for approval",
    auto: "Approve for me",
    bypass: "Full access",
    plan: "Plan only",
    /**
     * The menu row's second line — what the mode actually does, in the terms a person is deciding
     * in. `SelectItem`'s `description` prop puts these under the label without repeating them on
     * the closed pill.
     *
     * `bypassDetail` names the cost rather than the benefit, and names it in the second person.
     * "Runs every tool without asking" is what the setting *is*; "you will not be asked again" is
     * what it will feel like at 2am, and that is the sentence worth reading before clicking.
     */
    askDetail: "Every tool call waits for a person to allow it. The default.",
    autoDetail: "The agent's own reviewer approves what it judges safe. Only the rest comes to you.",
    bypassDetail: "Every tool call runs immediately. Nobody is asked, including you.",
    planDetail: "The agent writes a plan instead of acting on it.",
    /** Why a row is dead, said on the row rather than after the click. */
    planUnsupported: "{{vendor}} has no plan mode.",
    autoUnsupported: "{{vendor}} has no reviewer that can approve for you.",
    ownerOnly: "Only this conversation's owner can switch approvals off.",
    /** The pill's tooltip while the gate is off, so the state has a sentence and not just a colour. */
    bypassWhy: "Approvals are off for this conversation. Every tool call runs without asking.",
    /** The pill's tooltip under "Approve for me": some requests are approved without a person. */
    autoWhy: "A reviewer approves the requests it judges safe. Only the rest come to you.",
    /** A mode a newer daemon reported that this build cannot name. Preserved rather than guessed. */
    unknown: "Unknown ({{mode}})",
    unknownDetail: "This session is in a mode this version of CADRE does not know about.",
  },
  transcript: {
    composedByPlugin: "Reported by the plugin {{plugin}}",
    composedByPluginUnnamed: "Reported by a plugin (it did not give an id)",
    composedByGoal: "Composed automatically to continue a goal",
    composedByLoop: "Composed automatically by a loop",
    composedAutomatically: "Composed automatically",
    /**
     * The header on a run of the model's reasoning. Deliberately *not* `agent.thinking`, which is
     * the live strip's present-tense `Thinking…` above the composer: this labels a run that has
     * already happened, it takes no ellipsis, and one editorial change should not move both.
     */
    thinking: "Thinking",
    /**
     * A tool call's status, said in words beside the dot that paints it.
     *
     * The dot is the visible signal and it is `aria-hidden`; these are what a reader who cannot see
     * colour gets instead, in an `sr-only` span. The block they replaced said `[ok]` and `[error]`
     * in the transcript itself, so dropping the words entirely would have made colour the only
     * honest signal — which is the one cue that reader does not get.
     */
    /**
     * The transcript has not arrived yet, shown *instead of an empty scroll box* — which is what
     * this state used to be, and what was reported as "opening a session shows a white screen".
     *
     * A sentence about the conversation rather than about a request: three things deliver a
     * transcript (the replay ring, `session.history` pages, live events) and the reader does not
     * care which of them is late.
     */
    loading: "Loading this conversation...",
    openDelayed: "Conversation history is taking longer than expected.",
    retryOpen: "Retry",
    toolOk: "succeeded",
    toolFailed: "failed",
    toolRunning: "running",
    /**
     * The four things a file link can say, and each is a different fact.
     *
     * `fileOutside` is the one that carries weight: opening files from a chat is not scoped to the
     * project (see the spec's deferred permission decision), so a file that is somewhere else has to
     * *say* it is somewhere else. Naming the folder and the machine is the whole point - "outside
     * this project" alone would leave the reader knowing less than the path already told them.
     */
    fileOpen: "Open {{path}}",
    fileOutside: "Outside this project - {{folder}} on {{machine}}",
    fileMissing: "Not found on {{machine}}",
    fileOpenFailed: "Could not open this file: {{reason}}",
    /**
     * The floating toolbar on a file link or a file tile (#1378, #1379, #1386). "Show in folder"
     * rather than "Explorer" or "Finder", because one string serves every desktop.
     */
    fileActions: "Actions for {{name}}",
    fileActionOpenInCadre: "Open in Cadre",
    fileActionReveal: "Show in folder",
    fileActionOpenDefault: "Open with default app",
    fileActionCopyPath: "Copy path",
    fileActionCopied: "Path copied",
    fileActionCopyFailed: "Could not copy the path",
    /** Why the two native actions are greyed out: the file is on a machine this window is not on. */
    fileActionNotLocal: "{{machine}} is not this computer, so its files open there, not here",
    /** The same pair while the window is connected through a server: even this computer's daemon refuses a relay caller. */
    fileActionViaServer: "Only in local mode: through a server, files cannot be opened in other apps",
    fileRunTitle: "Run {{name}}?",
    fileRunBody:
      "Opening {{name}} with its default program will run it as you, with everything you can reach. Only continue if you trust this file.",
    fileRunConfirm: "Run it",
    fileRunReveal: "Show in folder instead",
    fileRunCancel: "Cancel",
    agentSpeaker: "Agent",
    /**
     * A person's turn when nobody could establish who wrote it. Never the role noun "Human": a turn
     * is headed by who wrote it ("You" in local mode, a user name over a relay), and where that is
     * unknown this says so. See `humanSpeaker`.
     */
    unnamedSpeaker: "Unknown user",
    you: "You",
    viewportAria: "transcript",
    /**
     * The seam at the top of a live transcript. Deliberately **not**
     * `archivedSessionView.seamNote`: that one names how many bytes of how many the page holds, which
     * a live read has no total for, and it addresses a reader who has to press a button. Here the
     * scroll *is* the request, so this says what is above the line and stops.
     */
    seamNote: "Earlier history is above this line. Keep scrolling up to load more of it.",
    /**
     * The one thing a marker cannot fix, on the one vendor it applies to. Same residual as
     * `archivedSessionView.seamRewindCaveat` and worded for the same reason, but its own key: these
     * are two surfaces, and one editorial change to the archive bar should not silently move this.
     */
    seamRewindCaveat:
      "A prompt that was edited and re-sent above this line can appear here in more than one version.",
    announcement: "{{speaker}}: {{words}}",
    composerReadOnly: "This session cannot be written to from here.",
    messageAria: "Message",
    showMore: "Show more",
    showLess: "Show less",
    placeholder: "Type a message...",
    sendAria: "Send message",
    attachAria: "Attach a file",
    videoPreview: "Preview {{name}}",
    videoPreviewUnavailable: "This video cannot be previewed in this browser. You can still send the file.",
    videoSource: "Source: {{name}} · {{bytes}} bytes · user-supplied file",
    videoPathOnly: "Sent as a file path. No native video input or frames are sent; the agent needs tools to analyze it.",
    /**
     * The model picker on the composer's footer row. `spawn.draft.model*` says the same words for
     * the new-chat card and is deliberately *not* reused: these belong to a live session, the
     * disabled states below have no counterpart there, and a shared key would tie the two surfaces'
     * copy together for no reason beyond their both containing the word "model".
     */
    modelAria: "Model for the next message",
    modelPlaceholder: "Model",
    /**
     * The dead provider pill beside the model picker.
     *
     * Names what it shows rather than what it would do, because it does nothing: the provider is
     * fixed when the session is spawned. `providerWhy` is the tooltip that says so — a disabled
     * control with no explanation is how a reader concludes the app is broken.
     *
     * The vendor ids themselves (`claude`, `codex`) are not translated: they are proper nouns, the
     * same ones the new-chat card shows, and the same ones on the wire.
     */
    providerAria: "Provider running this session",
    providerPlaceholder: "Provider",
    providerWhy: "The provider is chosen when a session starts and cannot be changed here.",
    /**
     * Why the picker is dead, as the trigger's own description - one sentence per cause the daemon
     * would refuse for, said *before* the click rather than as a refusal in the scrollback
     * afterwards.
     *
     * `{{vendor}}` is the vendor as a person writes it (`Claude`, `Codex`), never the wire enum.
     */
    modelBusyWhy: "Wait for the current turn to finish before changing the model.",
    /**
     * Beside the model picker while a model chosen mid-turn waits for the running turn to end
     * (#1418). The daemon's word (`SessionSummary.pendingModel`), not the click's.
     */
    modelNextTurn: "Takes effect next turn",
    modelNextTurnWhy: "{{model}} is used from the next turn. The reply in progress keeps its current model.",
    modelVendorWhy: "{{vendor}} cannot change model without restarting the agent.",
    modelUnavailableWhy: "This session cannot be written to from here.",
    /**
     * The id under a model's name in the menu, on **both** composers — shared for the same reason
     * the 1M switch's keys below are: one component draws the line, and two copies of these three
     * sentences would be two places to keep one product decision.
     *
     * They are worded as facts about a **list**, never as predictions about a turn. `/v1/models`
     * names complete ids, so an alias like `opus` is missing from it by construction and is not
     * thereby broken; and `set_model` answers success for ids no vendor serves, so no copy here may
     * imply an id has been validated. Compare `machine.providers.models.notValidated`.
     *
     * `{{endpoint}}` is the base URL the machine's active profile names, already redacted by the
     * daemon. `{{sent}}` is the advertised string a spawn carries, which differs from the listed id
     * whenever the vendor offered a pointer (`sonnet`) for a snapshot (`claude-sonnet-5`).
     */
    modelIdListed: "listed by {{endpoint}}",
    modelIdListedAs: "listed by {{endpoint}}, sent as {{sent}}",
    modelIdUnlisted: "{{endpoint}} did not list this id",
    /** Stands in for a profile that stores discovered ids without naming the endpoint they came from. */
    modelIdEndpoint: "the endpoint",
    /** The 1M switch on a model row. `{{model}}` is the model's own name. */
    longContextFor: "{{model}} with 1M context",
    /** The fixed 1M mark on a model the CLI offers only with 1M context. */
    longContextOnly: "This model is offered only with 1M context",
    /** After the model's name on the closed pill, when it runs with 1M context. */
    longContextPill: "{{model}} · 1M",
    /** Read out on a model row with a 1M switch, for keyboard users. */
    longContextOffHint: "1M context available: press Right arrow to use it",
    longContextOnHint: "with 1M context: press Left arrow to turn it off",
    /**
     * The 1M-context switch beside the picker, on **both** composers - the new-chat card reads these
     * keys too, unlike the `model*` ones above, because the control is one component and a second
     * copy of its three sentences would be two places to keep one product decision.
     *
     * `{{model}}` is the model's own label as the machine advertised it, never translated.
     */
    longContextLabel: "1M context",
    longContextDefaultWhy: "Default lets the agent pick its own model, which sets its own context window.",
    longContextUnsupportedWhy: "{{model}} has no 1M-context option.",
    longContextLockedWhy: "{{model}} is a 1M-context model, so this cannot be turned off.",
    /**
     * A rebind, as the one grey line `BindingChangedPart` centres between the turns.
     *
     * Three sentences rather than one with a branch inside it, because the three say genuinely
     * different things: a model changed in place, the session moved to another mode (`pty`), or the
     * agent process was tossed and started again. `{{target}}` is the machine's own name for what
     * it runs now - a model id, or a mode - and is never translated.
     */
    bindingSwitchedModel: "Switched model to {{target}}",
    bindingSwitched: "Switched to {{target}}",
    bindingRestarted: "Restarted on {{target}}",
    /**
     * The same three, with the person who did it — and whole sentences rather than an actor glued
     * onto the front of the ones above, because a translator needs the sentence: Chinese puts the
     * subject and the verb together in a way no interpolated prefix can express.
     *
     * **A name, never "You".** A shared machine's scrollback is one set of bytes read by several
     * people, so "You switched the model" would render differently for each of them and two readers
     * discussing the same line would be discussing two different sentences. It is also what the
     * approval line one row away already does.
     *
     * `{{who}}` is a display name the daemon resolved, never an id — see `CadreBindingChangedData`,
     * which drops the actor rather than putting `u-1` into prose.
     */
    bindingSwitchedModelBy: "{{who}} switched the model to {{target}}",
    bindingSwitchedBy: "{{who}} switched to {{target}}",
    bindingRestartedBy: "{{who}} restarted it on {{target}}",
    /** The stand-in for a `binding_changed` that named neither a model nor a mode. */
    bindingUnnamed: "a new binding",
    /**
     * What the move gave up, appended to whichever line above it applies. Only ever present when
     * the transition actually dropped something: a reader who is told nothing was lost every time
     * stops reading the clause that matters.
     */
    bindingLost: "- lost {{lost}}",
    /**
     * The one day word a time separator uses: the turn that is one day old. Every other day is named
     * by `Intl` — a weekday inside the past week, a date beyond it, and nothing at all for today —
     * because a clock time, a weekday name and a date are not translatable strings and no catalog
     * can hold "4:12 PM" against "16:12". This is the one that genuinely is a word.
     */
    timeYesterday: "Yesterday",
    /**
     * Activity labels and severity names for the transcript's tool-style rows.
     *
     * # Why these are prose and not the vendor's own phase
     *
     * The row this whole group replaced was `[status] interrupted [Request interrupted by user]`: a
     * wire enum, followed by the same fact again in the vendor's punctuation, neither of them
     * written for a reader. A label fixes the first half and lets the payload move behind a
     * disclosure, because once the row says "Turn interrupted" nothing on the line needs the payload
     * to explain it. It is also the only way these rows can be translated at all — the same trade
     * `bindingSwitchedModel` above already makes.
     *
     * # What is deliberately *not* here
     *
     * A key per phase would be a catalog that grows on every vendor release, always one release
     * behind. These are the phases measured in the corpus; anything else is drawn as the vendor's own
     * word, and that is the honest rendering — the wire name is the string a reader can
     * search the vendor's source for, and an invented English sentence would be worse than useless.
     * See `levels.ts`'s `phaseLabelKey`.
     *
     * Severity names are translated for accessible labels and visible warning/error labels.
     */
    log: {
      level: { error: "Error", warn: "Warning", info: "Info", debug: "Debug", trace: "Trace" },
      /**
       * A person pressed escape. Its payload is the marker again (`[Request interrupted by user]`),
       * which is why `LABEL_SAYS_IT_ALL` drops the disclosure for this one row: a `▸` that opens onto
       * a paraphrase costs a click and teaches the reader to stop clicking.
       */
      interrupted: "Turn interrupted",
      /** #1443: a message read mid-turn, at the agent's next tool call; the text follows. */
      steer: "Steer from {{name}}:",
      /** Codex's own compaction, whose payload is the whole handoff summary. */
      compacted: "Context compacted",
      /** Claude's, where the payload is the model-written summary that replaced the history. */
      compactSummary: "Context compacted, with a summary",
      compactBoundary: "Conversation compacted",
      awaySummary: "Session summary",
      scheduledTask: "Scheduled task fired",
      localCommand: "Slash command",
      localCommandOutput: "Command output",
      taskNotification: "Background task reported in",
      systemReminder: "Injected reminder",
      /**
       * The vendor's reply shape stopped matching what this build was written against. A warning
       * rather than an error because the driver continues by design — `version.rs` records why: we
       * cannot tell a breaking release from a patch release by its number.
       */
      wireDrift: "Vendor reply shape changed",
      mcpSkipped: "Some MCP servers were not loaded",
      /**
       * The daemon will not write files for this session, because its working directory is too
       * broad to be a write root (#893). The daemon's own reason follows on the line.
       */
      fsWritesDisabled: "File writes are disabled for this working directory.",
      cwdRelocated: "This conversation now runs in a different folder.",
      /**
       * Records the reader has *already been shown* are no longer part of the conversation. Nothing
       * else on screen retracts them, which is why this is a warning and not a note.
       */
      rewound: "Conversation rewound",
      exited: "Agent exited",
      vendorVersion: "Vendor version",
      vendorCommands: "Vendor commands learned",
      apiError: "API error",
      init: "Session initialized",
      thinkingTokens: "Thinking",
      portableUnknownEvent: "An event this version of CADRE cannot display",
      /**
       * **Why this chat view has no conversation in it** — and its retraction.
       *
       * `pty` mode has two channels: the terminal's bytes, and the vendor's own transcript, which is
       * the only source of structured events. When the second is missing or dead, chat is empty for
       * the life of the session while the terminal beside it looks perfectly healthy — which reads
       * as a broken app, and is the single hardest thing about this mode to diagnose from outside.
       *
       * The reason is interpolated rather than hidden behind the row's disclosure, because for this
       * row the payload *is* the message: dropping it is what defect #93 was. The `Bare` variants
       * exist because i18next leaves `{{reason}}` on screen when nothing is supplied, and a sentence
       * with braces in the middle reads as a typo.
       */
      structureLost:
        "This session's chat has no transcript to show. {{reason}} The terminal view still shows everything the agent does.",
      structureLostBare:
        "This session's chat has no transcript to show. The terminal view still shows everything the agent does.",
      structureBack: "Chat is receiving this session's transcript again. {{reason}}",
      structureBackBare: "Chat is receiving this session's transcript again.",
      /** The `raw_unknown_lines` debug hatch: the row is a raw payload end to end. */
      rawLine: "Raw transcript line",
      /**
       * The one row whose content is on the line rather than behind the disclosure. An error has
       * nothing to unfold, and making a reader click to find out what failed would be the worst
       * possible application of the rule that hides payloads.
       */
      error: "{{message}}",
      permissionRequest: "Permission requested for {{tool}}",
      /**
       * **A name, never "You".** A shared machine's scrollback is one set of bytes read by several
       * people, so "You approved" would render differently in each of their windows and two readers
       * discussing the same line would be discussing two different sentences. The same rule the
       * rebind lines above follow.
       */
      approvalAllowed: "{{who}} approved {{request}}",
      approvalDenied: "{{who}} denied {{request}}",
      /** The scrollback record of a question, left after the card is gone. */
      questionAnswered: "{{who}} answered {{request}}",
      questionSkipped: "{{who}} skipped {{request}}",
      /**
       * A question that stopped being one without anybody answering it. Worded as a fact about the
       * *request* rather than about a person: the approval lines above name whoever decided, and
       * this must never look like it does.
       */
      withdrawn: "Request {{request}} withdrawn: {{reason}}",
      /** An event kind newer than this build, or a payload that failed its own shape check. */
      unknownKind: "Unrecognized event: {{kind}}",
      usage: "Context {{used}}/{{size}} tokens",
    },
  },
  /**
   * A **round** — a prompt, plus everything the agent did answering it.
   *
   * The three `duration*` keys are separate from the two sentences that use them because a locale
   * needs to be able to change how a span is written without touching how it is introduced, and
   * because the unit boundaries are pinned by `elapsed.test.ts` against the numbers rather than
   * against the phrasing. `durationSeconds` takes `count` so a locale that inflects on it can;
   * the other two take named numbers, since neither has one number to pluralise on.
   */
  /**
   * A tool call's row and a run's group header (#1029). Codex's desktop wording: a past-tense verb
   * and the thing acted on ("Ran cargo test"), present tense while the call is in flight.
   *
   * The verb is a whole key per tool kind rather than one "{{verb}}" slot, because zh-CN orders
   * and inflects these differently. The target (a command, a path, a query) is untranslated model
   * output and is drawn beside the verb, never interpolated into it.
   */
  tool: {
    verb: {
      ran: "Ran",
      read: "Read",
      viewed: "Viewed",
      edited: "Edited",
      created: "Created",
      deleted: "Deleted",
      wrote: "Wrote",
      searched: "Searched",
      searchedWeb: "Searched the web",
      fetched: "Fetched",
      called: "Called",
      delegated: "Created an agent",
      used: "Used",
    },
    verbAttempted: {
      edited: "Edit",
      created: "Create",
      deleted: "Delete",
    },
    verbRunning: {
      ran: "Running",
      read: "Reading",
      viewed: "Viewing",
      edited: "Editing",
      created: "Creating",
      deleted: "Deleting",
      wrote: "Writing",
      searched: "Searching",
      searchedWeb: "Searching the web",
      fetched: "Fetching",
      called: "Calling",
      delegated: "Creating an agent",
      used: "Using",
    },
    /** The card's title for a shell call. Every other card is titled with the vendor's tool name. */
    shell: "Shell",
    agentInput: "Agent input",
    arguments: "Arguments",
    cliOutput: "CLI output",
    openCommandPreview: "Open command in the right panel",
    runningCommand: "Running command",
    ranCommand: "Ran command",
    ranCommandIn: "Ran command in {{duration}}",
    finished: "Finished",
    combinedOutput: "Combined output for this batch",
    sharedOutput: "This batch's combined output is shown in the first operation.",
    exitCode: "Exit code {{code}}",
    failed: "Failed",
    running: "Running…",
    noOutput: "No output",
    /** Labels the scrollable output region for a screen reader. */
    output: "Output",
    input: "Input",
    showFullOutput: "Show full output",
    showLessOutput: "Show less",
    /**
     * The group header's fallback, when no reasoning is attached to the run. "commands" only when
     * every call in it ran a command; a mixed run is "tools".
     */
    ranCommands_one: "Ran {{count}} command",
    ranCommandGroup: "Ran commands",
    ranCommands_other: "Ran {{count}} commands",
    runningCommands_one: "Running {{count}} command",
    runningCommands_other: "Running {{count}} commands",
    usedTools_one: "Used {{count}} tool",
    usedTools_other: "Used {{count}} tools",
    usingTools_one: "Using {{count}} tool",
    usingTools_other: "Using {{count}} tools",
    /**
     * **A run's group header, summarised by what it did (#1094).** "Ran 3 commands" when the burst
     * was all shell, "Edited 2 files" when it was all edits, and a joined list when it mixed: "Ran 3
     * commands, edited 2 files", largest first.
     *
     * Keyed on the same verb each call's own row shows (`verb` above), so a header never names the work
     * differently from the rows under it. A verb that acts on files counts **files**, not calls: two
     * edits to one file are "Edited 1 file". The four blocks are the two tenses, each with a **clause**
     * twin:
     *
     * - `summary` — every call finished; `summaryRunning` — at least one still in flight.
     * - `…Clause` — the same phrase for every position but the first, lower-cased. Not cosmetic in
     *   English: "Ran 3 commands, edited 2 files" is a sentence, "Ran 3 commands, Edited 2 files" is
     *   not. A locale with no case (zh-CN) repeats its own text rather than leaving a key missing.
     *
     * The count goes through i18next rather than being concatenated, so `_one`/`_other` are picked by
     * the locale's own plural rule.
     */
    summary: {
      ran_one: "Ran {{count}} command",
      ran_other: "Ran {{count}} commands",
      read_one: "Read {{count}} file",
      read_other: "Read {{count}} files",
      viewed_one: "Viewed {{count}} image",
      viewed_other: "Viewed {{count}} images",
      edited_one: "Edited {{count}} file",
      created_one: "Created {{count}} file",
      deleted_one: "Deleted {{count}} file",
      edited_other: "Edited {{count}} files",
      created_other: "Created {{count}} files",
      deleted_other: "Deleted {{count}} files",
      wrote_one: "Wrote {{count}} file",
      wrote_other: "Wrote {{count}} files",
      searched_one: "Ran {{count}} search",
      searched_other: "Ran {{count}} searches",
      searchedWeb_one: "Ran {{count}} web search",
      searchedWeb_other: "Ran {{count}} web searches",
      fetched_one: "Fetched {{count}} page",
      fetched_other: "Fetched {{count}} pages",
      called_one: "Called {{count}} tool",
      called_other: "Called {{count}} tools",
      delegated_one: "Created {{count}} agent",
      delegated_other: "Created {{count}} agents",
      used_one: "Used {{count}} tool",
      used_other: "Used {{count}} tools",
    },
    summaryClause: {
      ran_one: "ran {{count}} command",
      ran_other: "ran {{count}} commands",
      read_one: "read {{count}} file",
      read_other: "read {{count}} files",
      viewed_one: "viewed {{count}} image",
      viewed_other: "viewed {{count}} images",
      edited_one: "edited {{count}} file",
      created_one: "created {{count}} file",
      deleted_one: "deleted {{count}} file",
      edited_other: "edited {{count}} files",
      created_other: "created {{count}} files",
      deleted_other: "deleted {{count}} files",
      wrote_one: "wrote {{count}} file",
      wrote_other: "wrote {{count}} files",
      searched_one: "ran {{count}} search",
      searched_other: "ran {{count}} searches",
      searchedWeb_one: "ran {{count}} web search",
      searchedWeb_other: "ran {{count}} web searches",
      fetched_one: "fetched {{count}} page",
      fetched_other: "fetched {{count}} pages",
      called_one: "called {{count}} tool",
      called_other: "called {{count}} tools",
      delegated_one: "created {{count}} agent",
      delegated_other: "created {{count}} agents",
      used_one: "used {{count}} tool",
      used_other: "used {{count}} tools",
    },
    summaryRunning: {
      ran_one: "Running {{count}} command",
      ran_other: "Running {{count}} commands",
      read_one: "Reading {{count}} file",
      read_other: "Reading {{count}} files",
      viewed_one: "Viewing {{count}} image",
      viewed_other: "Viewing {{count}} images",
      edited_one: "Editing {{count}} file",
      created_one: "Creating {{count}} file",
      deleted_one: "Deleting {{count}} file",
      edited_other: "Editing {{count}} files",
      created_other: "Creating {{count}} files",
      deleted_other: "Deleting {{count}} files",
      wrote_one: "Writing {{count}} file",
      wrote_other: "Writing {{count}} files",
      searched_one: "Running {{count}} search",
      searched_other: "Running {{count}} searches",
      searchedWeb_one: "Running {{count}} web search",
      searchedWeb_other: "Running {{count}} web searches",
      fetched_one: "Fetching {{count}} page",
      fetched_other: "Fetching {{count}} pages",
      called_one: "Calling {{count}} tool",
      called_other: "Calling {{count}} tools",
      delegated_one: "Creating {{count}} agent",
      delegated_other: "Creating {{count}} agents",
      used_one: "Using {{count}} tool",
      used_other: "Using {{count}} tools",
    },
    summaryRunningClause: {
      ran_one: "running {{count}} command",
      ran_other: "running {{count}} commands",
      read_one: "reading {{count}} file",
      read_other: "reading {{count}} files",
      viewed_one: "viewing {{count}} image",
      viewed_other: "viewing {{count}} images",
      edited_one: "editing {{count}} file",
      created_one: "creating {{count}} file",
      deleted_one: "deleting {{count}} file",
      edited_other: "editing {{count}} files",
      created_other: "creating {{count}} files",
      deleted_other: "deleting {{count}} files",
      wrote_one: "writing {{count}} file",
      wrote_other: "writing {{count}} files",
      searched_one: "running {{count}} search",
      searched_other: "running {{count}} searches",
      searchedWeb_one: "running {{count}} web search",
      searchedWeb_other: "running {{count}} web searches",
      fetched_one: "fetching {{count}} page",
      fetched_other: "fetching {{count}} pages",
      called_one: "calling {{count}} tool",
      called_other: "calling {{count}} tools",
      delegated_one: "creating {{count}} agent",
      delegated_other: "creating {{count}} agents",
      used_one: "using {{count}} tool",
      used_other: "using {{count}} tools",
    },
    /** Between two named kinds in a mixed run: "Edited 2 files**,** ran 3 commands". */
    summarySeparator: ", ",
    /**
     * The tail when a run mixes more kinds than the header names, referring to the groups it left out
     * rather than to calls: "Ran 3 commands, edited 2 files**, and 1 more**". Leading comma included,
     * because whether one belongs there is the locale's business.
     */
    summaryMore: ", and {{count}} more",
  },
  /**
   * The Review tab and the diffs in the chat: a turn's, a tool call's, or the session's file edits.
   * "Turn" is the word the owner's request uses for one prompt and everything it caused.
   */
  review: {
    linkPreview: { loading: "Loading preview…", unavailable: "Preview unavailable", open: "Open", closed: "Closed", merged: "Merged", draft: "Draft" },
    tabTitle: "Changes",
    scopeAria: "Which edits to review",
    lastTurn: "Last turn",
    turn: "Turn {{number}}",
    wholeSession: "Whole session",
    toolCall: "One tool call",
    turns: "Turns",
    staged: "Staged",
    unstaged: "Unstaged",
    committed: "Committed",
    branch: "Branch",
    uncommittedScope: "Uncommitted",
    baseBranch: "Base branch",
    headBranch: "Compare branch",
    searchBranches: "Search branches",
    noBranches: "No matching branches",
    noCommits: "No commits to show",
    noGitChanges: "No changes in this scope.",
    partialDiff: "Only part of this diff is shown.",
    /** A git scope (#1063): the file's uncommitted changes, or one commit. */
    uncommitted: "Uncommitted changes",
    commit: "Commit",
    fileCount_one: "{{count}} file",
    fileCount_other: "{{count}} files",
    countsAria: "{{added}} lines added, {{removed}} removed",
    empty: "No file edits here yet. Files the agent edits appear here, turn by turn.",
    added: "new file",
    deleted: "deleted",
    renamedFrom: "renamed from {{path}}",
    binary: "Binary file, not shown.",
    noLines: "No line changes.",
    unmodified_one: "{{count}} unmodified line",
    unmodified_other: "{{count}} unmodified lines",
    showMore_one: "Show {{count}} more line",
    showMore_other: "Show {{count}} more lines",
    rewritten: "rewritten; earlier contents not reported",
    toolFailed: "This call failed or was refused, so none of these edits were applied.",
    toolPending: "This call has not finished, so these edits may not have been applied yet.",
    addedLine: "Added:",
    removedLine: "Removed:",
    openDiff: "Open diff in the right panel",
    /** The card at the end of a turn that edited files. */
    card: {
      aria_one: "{{count}} file edited in this turn",
      aria_other: "{{count}} files edited in this turn",
      title_one: "Edited {{count}} file",
      title_other: "Edited {{count}} files",
      review: "View changes",
      collapse: "Show fewer files",
      expand_one: "Show {{count}} more file",
      expand_other: "Show {{count}} more files",
      binary: "binary",
      /** After the title when every file lies in one worktree that is not the session's own. */
      location: { folder: "Folder: {{name}}", branch: "Branch: {{name}}", worktree: "Worktree: {{name}}" },
      /** The folded row holding files outside the session's folder and its project's worktrees. */
      outside_one: "{{count}} other file",
      outside_other: "{{count}} other files",
      /** Beside a file under the system's temp directory. */
      temp: "temp",
      /** Beside a file its checkout's VCS ignores (a `.gitignore` rule), in the Other files group. */
      ignored: "ignored",
    },
  },
  /** Images drawn in the chat, the per-turn strip, the lightbox and image tabs. */
  images: {
    loading: "Loading image",
    denied: "No permission to read this image on {{machine}}",
    missing: "Image not found on {{machine}}",
    tooLarge: "Too large to show in the chat",
    unavailable: "This machine is not reachable, so the image cannot be read",
    /** The read timed out: the engine is usually busy or stuck (#1376). */
    timedOut: "The engine on {{machine}} did not answer in time. It may be busy or stuck",
    /** A video the webview cannot decode (#1377). */
    unplayable: "This video cannot be played here: its format is not supported",
    failed: "Could not load this image",
    /** Videos in the chat (#1377). */
    loadingVideo: "Loading video",
    /** The image failures above, for a video: a missing MP4 must not say "image". */
    videoDenied: "No permission to read this video on {{machine}}",
    videoMissing: "Video not found on {{machine}}",
    videoUnavailable: "This machine is not reachable, so the video cannot be read",
    videoFailed: "Could not load this video",
    video: "Video: {{name}}",
    loop: "Loop",
    /** Videos an answer named past the per-message cap (follow-up to #1377). */
    moreVideos_one: "{{count}} more video",
    moreVideos_other: "{{count}} more videos",
    /** An animated GIF's controls, which match a video's (follow-up to #1377). */
    play: "Play",
    pause: "Pause",
    seek: "Seek",
    /** The seek bar's position, read out by a screen reader. */
    gifPosition: "Frame {{frame}} of {{count}}",
    openLarger: "Open larger",
    retry: "Retry",
    open: "Open {{name}} larger",
    openInPanelFailed: "Could not open the image in a new tab",
    toolImages: "Images from this tool call",
    /** Consecutive images in one answer, laid out side by side (#1381). */
    rowLabel: "Images in this answer",
    stripLabel: "Images from this turn",
    stripHeading_one: "{{count}} image",
    stripHeading_other: "{{count}} images",
    attachments: "Attached images",
    files: "Attached files",
    fileFallback: "attachment",
    imageFallback: "image",
    saveFile: "Save {{name}}",
    notKept: {
      tooLarge: "too large to keep in the archive",
      overBudget: "not kept: the archive's space for images was full",
      unreadable: "not kept: the file could not be read",
      remote: "not kept: stored outside this session",
      malformed: "not kept: the data was not readable",
      other: "not kept in the archive",
    },
    lightboxPosition: "{{index}} of {{count}}",
    previous: "Previous image",
    next: "Next image",
    actualSize: "Actual size",
    fitToWindow: "Fit to window",
    download: "Save image",
    close: "Close",
    panelEmpty: "This image was shown in a chat and is no longer available.",
  },
  round: {
    loadingDetails: "Loading round details...",
    loadingLaterRounds: "Loading later conversations…",
    retryDetails: "Retry",
    laterRounds: "Later conversations",
    previewShortened: "Response preview",
    durationSeconds: "{{count}}s",
    durationMinutes: "{{minutes}}m {{seconds}}s",
    durationHours: "{{hours}}h {{minutes}}m",
    /**
     * The header of a finished round, and of one still going.
     *
     * Past and present tense rather than one neutral phrasing, because the difference is the single
     * most useful thing the row says: a reader scanning a long transcript is looking for the round
     * that has not finished.
     */
    /*
      **Claude Code's own wording, asked for by name.** "cooked for 5m 34s, 16 tool uses, done 14:32"
      — the verb is the agent's, the unit is "tool use" rather than "tool call" (a reader is watching
      a thing being used, not an API being called), and the outcome carries the clock time the round
      landed at, which is what turns the row from a duration into a place in the session.

      Present tense while it is still going, past once it is not, which is the distinction this pair
      has always drawn: a reader scanning a long transcript is looking for the round that has not
      finished.
    */
    ranFor: "cooked for {{duration}}",
    runningFor: "cooking for {{duration}}",
    toolCalls_one: "{{count}} tool use",
    toolCalls_other: "{{count}} tool uses",
    /**
     * That something in the round, or in the run, came back as a failure.
     *
     * **In words, not only in the red.** A folded round showed a red dot and "ran for 7m 34s · 5 tool
     * calls", which is indistinguishable from a round that succeeded unless you can see the colour —
     * and folded is exactly the state where the error itself is off screen. Deliberately vague about
     * *what* failed: the error is one click away and naming it here would put untranslated tool output
     * on the row.
     */
    someFailed: "something failed",
    /**
     * How the **round** ended, which is a different claim from {@link someFailed} above it.
     *
     * `someFailed` is still what a *tool run* says, and it is right there: some call in that burst
     * errored. The round header used to borrow it on every round, and that was the bug — an agent
     * that greps a missing path, notices and finishes the job made a round that said "something
     * failed" and had not. These three come off the wire (`state_update { state: "idle", stopReason
     * }`) and describe the round itself.
     *
     * The header no longer falls back to `someFailed` for a transcript carrying **no** lifecycle
     * edge (a mirror, an older archive). It did, and on a live mirrored session — where *every* round
     * is edgeless — that put "something failed" in red on the round line for any step that errored,
     * directly above the tool-run row saying the same words about the step that actually did. The
     * round line now says how long, and how it ended when the session said; the step's verdict is
     * the step's row's to give.
     *
     * Three words out of nine wire reasons, because a header row is not where a reader learns the
     * difference between `max_tokens` and `end_turn` — see `roundOutcomeOf`. Lower case, because
     * they are the tail of a sentence the row has already started: "ran for 5m 34s · 16 tool calls ·
     * done".
     */
    outcomeDone: "done",
    outcomeCancelled: "cancelled",
    outcomeFailed: "failed",
    /**
     * The same three words with the clock time the round ended at — "done 14:32".
     *
     * A pair of keys rather than one with an optional interpolation, because a transcript can carry
     * no usable end stamp (an archive from a client that wrote none, a span this build refused as
     * half-written) and `done {{time}}` with nothing to put in it renders a dangling word and a
     * space. The time itself is **not** in the catalog: a clock reading is `Intl`'s to format from
     * the UI's locale, and no translation can hold "2:31 PM" against "14:31".
     */
    outcomeDoneAt: "done {{time}}",
    outcomeCancelledAt: "cancelled {{time}}",
    outcomeFailedAt: "failed {{time}}",
    /**
     * The control on the header. It names *the work*, not the row: "expand" would describe the
     * widget, and what the reader wants to know is what appears if they press it.
     */
    showWork: "Show the work",
    hideWork: "Hide the work",
    /** The dot rail down the left. One dot per prompt; see `RoundNav.tsx`. */
    navAria: "prompts in this conversation",
    jumpTo: "Jump to: {{prompt}}",
    /** A prompt whose text is empty — an attachment-only turn, or a mirrored transcript's. */
    jumpToUntitled: "Jump to this prompt",
    /** The panel a hovered dot opens: the round's question, its final answer, and when it ran. */
    summaryQuestion: "Question",
    summaryAnswer: "Final answer",
    /** A dot for a reply loaded without its prompt. */
    summaryUntitled: "No prompt loaded",
    summaryRunning: "Still working…",
    /** The round ended on work, or was stopped, before saying anything. */
    summaryNoAnswer: "No final answer",
  },
  /**
   * The send queue above the composer.
   *
   * Two conventions worth naming here. The heading is **pluralised as a whole sentence** rather
   * than "N" plus a fragment, for the reason the file header gives. And `sendNow` and `sendNowIdle`
   * are separate keys rather than one with a conditional clause, because they describe different
   * actions: one stops a turn that is running, the other releases a queue on a session that has
   * already stopped, and a label that promised to interrupt when there was nothing to interrupt
   * would be a false statement about what the button does.
   */
  queue: {
    listAria: "queued messages",
    heading_one: "1 message waiting for the agent",
    heading_other: "{{count}} messages waiting for the agent",
    aria_one: "1 message queued",
    aria_other: "{{count}} messages queued",
    /** A turn is running, so this stops it first. The gesture Claude and Codex both offer. */
    sendNow: "Stop and send",
    /** Nothing is running, so there is nothing to stop. */
    sendNowIdle: "Send now",
    clear: "Discard mine",
    removeAria: "Remove this queued message",
    /**
     * The one thing a reader cannot infer from the list: *when* it goes. Said plainly, because the
     * alternative is a person watching a message sit there and wondering whether it is stuck.
     */
    explain: "These are sent together when the agent finishes its turn.",
    /** #1443: a steer is handed to the running turn and read at the agent's next tool call. */
    steerNow: "Steer now",
    defer: "Send after this turn",
    /** On an entry the agent holds but has not read yet. */
    steering: "Steering",
    explainSteer: "Steering messages reach the agent at its next tool call, without stopping the turn.",
    showMore: "Show full",
    showLess: "Show less",
  },
  terminal: {
    nativeZoom: "1:1",
    fitPane: "Fit to pane",
    nativeZoomActive: "Viewing at 1:1 — scroll to pan",
    letterboxedHint: "Scaled to {{percent}}% to fit",
  },
  /**
   * The composer's **Enhance prompt** action (#1001). It rewrites the draft on the chat's machine and
   * puts the result in the composer for review: never sent, and undoable in one step.
   */
  enhance: {
    /** The button's name and tooltip; `{{shortcut}}` is the platform's chord. */
    action: "Enhance prompt ({{shortcut}})",
    actionAria: "enhance prompt",
    cancel: "Cancel enhancement",
    cancelAria: "cancel enhancement",
    running: "Enhancing…",
    undo: "Restore the original draft",
    undoAria: "restore the original draft",
    /** Said once the rewrite is in the composer, so nobody mistakes it for sent. */
    done: "Enhanced — review it, then send.",
    truncated: "Only the first {{count}} characters were enhanced; restore the original to keep the rest.",
    refused: "You can look at this machine but not run its models, so you cannot enhance prompts here.",
    disabled: "Prompt enhancement is switched off on this machine.",
    noModel: "No model is chosen for prompt enhancement on this machine.",
    providerMissing: "The provider chosen for prompt enhancement is not available on this machine.",
    notSignedIn: "{{provider}} is not signed in on this machine: {{message}}",
    modelUnavailable: "{{provider}} does not offer that model here: {{message}}",
    timeout: "The enhancement took too long and was stopped.",
    busy: "Too many enhancements are running on this machine. Try again in a moment.",
    empty: "The model answered without a rewritten prompt. Your draft is unchanged.",
    /** The draft moved on while the rewrite ran, so it was not written over the newer text. */
    changed: "Your draft changed while it was being enhanced, so the rewrite was not applied.",
    failed: "The enhancement failed: {{message}}",
    /** The request never reached the machine, or nothing answered. */
    unreachable: "The enhancement could not reach this machine: {{message}}",
  },
  /** "Branch in new chat" (#1027): the message action, the header menu, the dialog and provenance. */
  branch: {
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Could not copy",
    /** The icon under a message. */
    messageAction: "Branch in new chat",
    /** The same icon under one of your prompts: branching there means "edit and resend". */
    messageActionUser: "Branch in new chat from before this message, with it ready to edit and resend",
    headerMenuAria: "More actions",
    headerFromHere: "Branch from here",
    dialogTitle: "Branch in new chat",
    dialogFromMessage: "The new chat starts with this conversation up to the message you chose. This chat is not changed.",
    dialogFromLatest: "The new chat starts with this whole conversation. This chat is not changed.",
    dialogFromPrompt: "The new chat starts with the conversation before this prompt, and the prompt ready to edit and send. This chat is not changed.",
    machineLabel: "Machine",
    machineAria: "Machine the new chat runs on",
    folderAria: "Folder the new chat runs in",
    folderSame: "Same folder",
    folderPlaceholder: "Folder path on that machine",
    followUpLabel: "Follow-up (optional)",
    followUpPlaceholder: "What should the new chat do next?",
    /** Which method the daemon will use, stated before the reader commits. */
    methodFork: "Continues natively in {{vendor}} where it can, with this chat's history as the new chat's own. If it cannot (a turn still running, say), the conversation is carried as a transcript instead.",
    methodSeeded: "Carried to {{vendor}} as a transcript in the new chat's first message. Long conversations are shortened, oldest turns first.",
    methodSeededMachine: "Carried to the other machine as a transcript in the new chat's first message. Long conversations are shortened, oldest turns first.",
    submit: "Branch",
    submitting: "Branching…",
    cancel: "Cancel",
    failed: "Could not branch: {{reason}}",
    /** In the new chat's header. */
    branchedFrom: "Branched from {{title}}",
    branchedFromWith: "Branched from {{title}} ({{from}} to {{to}})",
    branchedFromAria: "Open {{title}}, the chat this one was branched from",
    branchedFromUnknown: "another chat",
    unresolvable: "That message cannot be branched from here. Scroll so it loads, or branch from a nearby message.",
    errorNoReason: "the machine gave no reason",
    errorUnknownSource: "that chat is not known here any more",
    errorSourceSilent: "the machine this chat is on did not answer",
    errorSourceOffline: "there is no connection to the machine this chat is on",
    errorNeedsFolder: "choose a folder on the other machine",
    errorTargetSilent: "the machine did not answer in time",
    errorTargetOffline: "there is no connection to that machine",
    pickTarget: "Choose a machine you can start chats on, and a provider it can run.",
    truncated: "Older messages were shortened to fit this model's context.",
  },
  planReview: {
    cannotSend: "Plan review needs a writable, idle composer.",
    unavailable: "Configure Claude in this machine’s Prompt enhancement settings. Plan review also needs an updated daemon.",
    needsTask: "Enter a written task to plan. Slash commands cannot be reviewed as a plan.",
    noPlan: "No complete plan was returned. Nothing was sent to the working session.",
    changed: "The request, destination, attachments, or access changed. Generate a new plan before approval.",
    toggleHint: "Review a plan before sending this message",
    toggle: "Review next plan",
    armed: "Send will generate a plan for this message. Only Approve starts the work.",
    title: "Review plan",
    scope: "Assistance: {{provider}} · {{model}}. Written request only; no repository or attachment inspection.",
    defaultModel: "default model",
    planning: "Generating plan… Nothing has been sent to the working session.",
    revisionLabel: "What should change?",
    approve: "Approve and start",
    requestRevision: "Generate revised plan",
    revise: "Make changes",
    retry: "Retry",
    cancel: "Cancel plan",
  },
};
