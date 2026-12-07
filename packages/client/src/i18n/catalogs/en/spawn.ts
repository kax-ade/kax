/**
 * spawn strings. Key scheme: `spawn.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Several `*Aria` keys here look like a lower-cased copy of their visible twin ("Vendor" vs
 * "vendor"). They are not redundant: the DOM carries both, the spawn suites select on the aria
 * value (`getByLabelText(/vendor/i)`) and on the visible one, and the two are free to diverge in
 * translation. Two strings, two keys.
 *
 * What is deliberately **absent**: the vendor ids (`claude`, `codex`) and the share roles
 * (`collaborator`, `observer`). Both are enum values echoed back by the relay and the daemon --
 * `SharePanel` renders `share.role` straight from the wire beside its picker -- so translating one
 * end would make the list disagree with the control that writes it.
 */
export const spawn = {
  /** The reasoning-effort pill beside the model, in a chat's composer and on the new-chat card. */
  effort: {
    reset: "Reset to default",
    aria: "Reasoning effort for the next message",
    /** Each level's name. A level the vendor adds later is shown as its own word. */
    levels: {
      default: "Default",
      none: "None",
      minimal: "Minimal",
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "Extra high",
      max: "Max",
      ultra: "Ultra",
    },
    /** One sentence per level, shown under it in the menu. A level with none here gets `unknownDetail`. */
    details: {
      none: "No extended thinking: the fastest answers, for simple requests.",
      minimal: "Barely any thinking, for quick lookups and small edits.",
      low: "A little thinking: fast and cheap, for routine work.",
      medium: "Balanced speed and depth, for most everyday tasks.",
      high: "Thinks carefully before answering, for harder problems.",
      xhigh: "Thinks longer still, for tricky debugging and design work.",
      max: "Thinks at great length, for the hardest problems.",
      ultra: "Codex's level above Max, for very long and difficult tasks.",
    },
    unknownDetail: "A level this agent reports; it is passed to the agent as is.",
    defaultDetail: "Whatever the agent is configured for",
    /** Codex's Default: the model's own level, `{{level}}` its name. */
    modelDefault: "The model's default: {{level}}",
    /** The pill's tooltip when the chosen level is not one this model takes. */
    notOffered: "This model does not take this level, so the agent's own applies",
    /** The pill's tooltip when it cannot be changed here. */
    unavailableWhy: "The reasoning effort can be changed by someone who can write in this chat",
  },
  /**
   * The composer-first chat, which replaced `SpawnFlow`'s modal (design 2026-08-21 §3.6).
   *
   * Every `*Aria` here names a control on the composer card's footer row. They are lower case
   * against their visible twin's title case for the reason {@link spawnFlow} gives: the DOM carries
   * both and the two are free to diverge in translation.
   */
  draft: {
    /** The editor tab. `{{machine}}` is a machine's own name and is never translated. */
    tabTitle: "New chat · {{machine}}",
    /** The draft header's close button in buddy mode, which throws the unsent chat away. */
    discard: "Close and discard this new chat",
    /** The control row's accessible name, so its controls are announced as one group. */
    controlsAria: "new chat settings",
    /**
     * The line above the centred composer, and the only prose the surface carries.
     *
     * It replaced a title plus a sentence naming the three controls to set. That sentence was written
     * for a layout in which the controls were a strip at the far edge of the pane; with them inside
     * the card under the field, pointing at them in prose is telling somebody to look at what they are
     * already looking at -- and the disabled Send still names whichever one is missing (D7).
     */
    greeting: "What are we working on?",
    chooseProject: "Choose project",
    chooseFolder: "Choose folder",
    chooseProjectTooltip: "Choose a project for this chat",
    changeProjectTooltip: "Change the project for this chat",
    clearProject: "Clear project",
    chooseFolderTooltip: "Choose a folder for this chat",
    changeFolderTooltip: "Change the folder for this chat",
    clearFolder: "Clear folder",
    changePermissionsTooltip: "Change permissions",
    folderPlaceholder: "Folder",
    /**
     * A machine heading in the folder menu, when that machine is not reachable. `{{machine}}` is its
     * own name and is never translated -- which is the reason the marker is a whole key rather than a
     * word appended to the name by the component.
     */
    machineOffline: "{{machine}} (offline)",
    /** U+2026. Registers a folder on this machine; see `DraftPanel` for where it leads today. */
    addFolder: "Add folder…",
    providerAria: "provider",
    providerPlaceholder: "Provider",
    /** A verdict is being fetched. Not a fault, and deliberately not worded as one. */
    vendorTesting: "Testing…",
    /**
     * The fallback under a refused vendor when the machine sent no sentence of its own. Rare — both
     * the resolver and a failed turn carry their own words — and deliberately vague, because
     * inventing a specific reason is the thing this whole feature exists to stop.
     */
    vendorUnusable: "Not usable on this machine",
    /**
     * The headline over a vendor the machine cannot launch (#1366), above the daemon's own sentence
     * saying why and how to fix it. `{{vendor}}` is the product name, untranslated.
     */
    vendorUnavailable: "{{vendor}} unavailable",
    configureProviders: "Configure providers…",
    modelAria: "model",
    modelPlaceholder: "Model",
    worktreeAria: "run in",
    /**
     * `{{refKind}}` is the VCS's own word for what a worktree is cut from ("branch", "bookmark"),
     * reported by the daemon; `{{base}}` is a ref name, or {@link defaultRef} when the project has
     * not named one.
     */
    newWorktree: "new {{refKind}} from {{base}}",
    defaultRef: "default",
    /**
     * Two renderings rather than one key with an optional suffix: a non-primary worktree prints its
     * ref and nothing else, so there is no string to translate for that case at all.
     */
    worktreePrimary: "{{ref}} (primary)",
    messageAria: "message",
    placeholder: "Ask anything",
    sendAria: "start chat",
    attachAria: "attach files",
    /**
     * One sentence per reason the paperclip is dead, carried on its `title`.
     *
     * All three are about *where the bytes would go*: an attachment is staged into the session's own
     * working directory (see `attachmentAdapter`), so a chat with no directory yet has nowhere to put
     * one. Phrased as the next step rather than as a refusal, in the shape D7 gives a dead Send.
     */
    attachNoFolder: "Choose a folder first - attached files are saved in it.",
    /**
     * The one that is not obvious: `run in` a *new* worktree means the directory is cut by the spawn
     * and does not exist while the draft is being written. An existing worktree has a path, so this
     * names the way out rather than only the obstacle.
     */
    attachNewWorktree:
      "A new worktree does not exist until the chat starts, so there is nowhere to put a file yet. Pick an existing one under “run in” to attach.",
    /** The pathological case: a working directory this client cannot name in a message. */
    attachUnplaceable: "Files cannot be attached to this folder.",
    /** A CADRE command spawns with no message, so attached files would have nowhere to be named. */
    attachWithCommand: "Attached files travel with a message, not a command. Remove them or write a message.",
    /** The list of chips under the field, so they are announced as one group. */
    attachmentsAria: "attachments",
    /** `{{name}}` is the file's own name, placed rather than translated. */
    attachmentRemoveAria: "remove {{name}}",
    /** The row of quick-start chips below the composer. */
    recentAria: "recent folders",
    /**
     * One chip. Its one placeholder is a proper noun, so the whole label is punctuation around a path
     * that is never translated. It names no machine because a chip cannot offer another one: it is
     * always a folder on the machine the chat is being started under.
     */
    recentChipAria: "use {{path}}",
    /**
     * The one line that explains a disabled Send, in the shape `composerReason` established (D7).
     * Phrased as an instruction rather than a complaint: nothing has gone wrong, there is just a
     * control left to set.
     */
    reasonProject: "Choose a project to work in.",
    reasonFolder: "Choose a folder to work in.",
    reasonProvider: "Choose a provider.",
    reasonModel: "Choose a model.",
    reasonText: "Write a message to start the chat.",
    /**
     * The one truncation left, said out loud (#438).
     *
     * Not a reason and not an error: Send stays live and the message goes in full. What is bounded is
     * the settings document, which is rewritten whole on every write, so a draft left unsent comes
     * back shortened. `{{limit}}` is a character count, placed rather than translated. Drawn only for
     * a draft that has a folder, because a folderless one is not written down at all and promising it
     * a prefix would be the worse lie.
     */
    overflowNote:
      "Longer than {{limit}} characters. The whole message will be sent — but if you close CADRE before sending, only the first {{limit}} come back.",
  },

  spawnModeChoice: {
    /** The radio group's accessible name. */
    interfaceAria: "interface",
    optionChat: "Chat",
    optionTerminal: "Terminal + chat",
    /**
     * One label per refusal reason, because a disabled option is out of the tab order and this note
     * is the only thing that will be read out to explain it. "no usable cli" rather than "not
     * installed": the resolver also refuses a `.cmd` shim it cannot spawn and a path variable that
     * is set but not absolute, and both of those are CLIs that *are* installed.
     */
    unavailableVendorAria: "terminal unavailable, no adapter",
    unavailableCliAria: "terminal unavailable, no usable cli",
    unavailableMachineAria: "terminal unavailable on machine",
    /**
     * The lead-in states the *consequence* and stops there; the cause is either the daemon's own
     * sentence or {@link spawn.vendorCli.fallback}, which is why this is its own key rather than
     * half of a longer one.
     */
    cliMissingLead: "This machine cannot run {{vendor}} at all - not in a terminal, and not in a chat.",
    /**
     * One key through `<Trans>`: `node-pty` is a package name set in `<mono>`, and splitting the
     * sentence around it would hand a translator "usually because" on its own.
     */
    noPtyAdapter:
      "This machine can run {{vendor}}, but not in a terminal: its daemon advertises no {{vendor}} terminal adapter - usually because <mono>node-pty</mono> failed to load there. Another machine may still offer one.",
    /**
     * Why chat is the only way a session runs (#752). Read by `SessionModeBadge` and the terminal
     * placeholder, so the badge, the pane and the spawn dialog cannot drift apart.
     *
     * It used to name the internal Preview gate and the release process behind it, which a reader of
     * a shipped build has no way to act on. What is left is what they *can* act on: this is the
     * product, not a fault in front of them, and no other machine will differ.
     */
    terminalGated:
      "Terminal (pty) bindings are not available in this release, so this conversation runs as a chat "
      + "binding. This is the same on every machine running this build.",
    costsAria: "terminal mode costs",
    costBothViews:
      "Chat and Terminal are both available from the start, and switching between them costs nothing - one agent process feeds both.",
    costChatLag:
      "Chat updates only when a whole block finishes - a message or a tool call, never part of one - so it can trail the terminal by however long that takes. The terminal streams as it types.",
    costApprovalDeadline:
      "Tool calls that write, run commands or reach the network wait for an Allow / Deny here, for up to ten minutes. Nobody answering means the call is refused, so a session left alone stops rather than carrying on.",
    /** The JSX writes the apostrophe as `&apos;`; a plain `'` here renders the same character. */
    costApprovalSettings: "Approval settings come from the CLI's own configuration, not from CADRE.",
    // No "adding one later restarts the agent" (#752): with terminals out of this release there is
    // no later to add one in, and the badge that shows this is on every chat session.
    chatOnly: "Token-by-token chat with Allow / Deny prompts here, and no terminal.",
  },

  /**
   * The fallback for the machines that send no `unavailable` of their own, said identically by the
   * interface note and by the note at the Spawn button - one key, because two copies of one
   * sentence is two chances for a translator to make them disagree inside one dialog.
   */
  vendorCli: {
    /**
     * `<exe>` and `<env>` are `<code>` elements around an executable name and an environment
     * variable, neither of which is translated. One key through `<Trans>` so the sentence stays a
     * single unit rather than three fragments either side of the mono spans.
     */
    fallback:
      "CADRE found no usable <exe>{{exe}}</exe> executable on it: install {{vendor}} there, or point <env>{{env}}</env> at the executable.",
    /** Stands in for the variable's name when the vendor is one this client has no entry for. */
    pathVariable: "the path variable",
  },

  vendorUnavailableNote: {
    ariaLabel: "spawn unavailable, no usable cli",
    /** Used for `{{machine}}` when the caller has no roster row for the target. */
    thisMachine: "This machine",
    lead: "{{machine}} cannot run {{vendor}}, so this spawn would be refused.",
  },

  spawnFailureNotice: {
    ariaLabel: "spawn failed",
    /** `{{reason}}` is the daemon's refusal, verbatim. */
    noSession: "No session was started: {{reason}}",
    /**
     * Stands in as the `{{reason}}` when the spawn never reached a daemon at all, so there is no
     * refusal to quote. Deliberately does not name a cause: the one cause this client can name is
     * a refused key, and {@link sendFailure.keyRefused} is used instead whenever it applies.
     */
    notSent: "it never left this app - there is no connection to the machine",
    dismiss: "Dismiss",
  },

  sendFailureNotice: {
    ariaLabel: "not sent",
    /**
     * `{{what}}` is the action that failed, already resolved to the reader's language by whoever
     * recorded the failure (see {@link sendFailure}); `{{reason}}` is the daemon's own words and is
     * placed verbatim, because no catalog here can hold a string the daemon composed.
     */
    withReason: "{{what}}: {{reason}}",
    noConnection: "{{what}} - there is no connection to the daemon. Reconnect and send it again.",
    dismiss: "Dismiss",
    resend: "Send again",
  },

  /**
   * The `what` half of a {@link sendFailureNotice}: which action of the reader's did not take
   * effect.
   *
   * Here rather than at the call site because `store/controller.ts` is not a component and has no
   * `useT()` - it resolves each of these through `t(...)` at the moment the failure is recorded.
   * Resolving *per call* is the rule (`SessionHeader.setDoneReason` says the same): a module-level
   * `const` would freeze whichever language happened to be loaded when the module was imported.
   */
  sendFailure: {
    /**
     * The `reason` half, for the one non-delivery that is not the connection's fault.
     *
     * A machine whose owner has not granted this user a key admits them to its room and then drops
     * every frame in both directions, so the app is connected, listed and completely mute. The
     * default wording for a command that never left tells the reader to reconnect, which cannot
     * help; this says what would. `{{machine}}` is the roster name, or its id before the roster
     * lands.
     */
    keyRefused: "{{machine}} has not released a key to you, so nothing sent to it arrives. Ask its owner to give you access.",
    /**
     * The `reason` half for `unknown session <id>` (#1371): the daemon no longer has this
     * conversation at all, so sending again cannot help. Says what will.
     */
    unknownSession: "this conversation has ended and the engine no longer has it, so it cannot continue here. Start a new conversation to carry on.",
    message: "Your message was not sent",
    /** The two question outcomes are separate strings: "answer" and "skip" are different acts. */
    questionAnswer: "Your answer was not sent",
    questionSkip: "Your skip was not sent",
    rename: "Your rename was not sent",
    markDone: 'Your "mark done" was not sent',
    notDone: 'Your "not done" was not sent',
    keepCopy: 'Your "keep a copy" request was not sent',
    loopStatus: "Your change to the loop was not sent",
    /**
     * The three the `/` menu produces. Each names the command the reader typed rather than the
     * protocol verb behind it — "your goal" is what they wrote, `session.goal.set` is our word.
     */
    goal: "Your goal was not sent",
    goalStatus: "Your change to the goal was not sent",
    loop: "Your loop was not sent",
    keystrokes: "Your keystrokes were not sent",
    terminalSwitch: "Your switch to the terminal was not sent",
    stop: "Your stop request was not sent",
    /** The MCP column's two. A refresh and a restart fail differently and are worth saying apart. */
    mcpRefresh: "Your MCP refresh was not sent",
    restart: "Your restart was not sent",
    modelSwitch: "Your model change was not sent",
    permissionMode: "Your approval setting was not sent",
    /** `{{decision}}` is the wire enum the user chose (`approve`, `deny`, ...), never translated. */
    decision: 'Your "{{decision}}" decision was not sent',
    takeOver: "Your take-over was not sent",
    /** `{{userId}}` is an id and is never translated. */
    roleChange: "Your role change for {{userId}} was not sent",
    keyboardRequest: "Your request for the keyboard was not sent",
    keyboardRelease: "Your release of the keyboard was not sent",
    /**
     * The catch-all for a refusal that arrives with no idea which command caused it - a terminal
     * session's error, where the daemon names a reason but nothing correlates it back to a
     * keystroke. Deliberately vague: naming the wrong action would be worse than naming none.
     */
    refused: "The daemon refused that",
  },

  shareDialog: {
    /** `{{machineId}}` is an id and is never translated. */
    title: "Share machine {{machineId}}",
    closeAria: "close share",
    userLabel: "Share with user",
    userAria: "share with user",
    roleLabel: "Role",
    roleAria: "share role",
    shareCta: "Share",
    /** `{{status}}` is the relay's HTTP status code. */
    failed: "share failed: {{status}}",
  },

  sharePanel: {
    notOwner: "only this machine's owner can manage shares",
    loadError: "Could not load the shares for this machine: {{error}}",
    retry: "Try again",
    loading: "loading...",
    /** `{{name}}` is a display name and `{{role}}` the relay's own role value. */
    shareRow: "{{name}} - {{role}}",
    noOtherUsers: "no other enrolled users to share with",
    shareWithLabel: "share with",
    /**
     * Two whole options rather than a translated "online"/"offline" glued to a name: the status word
     * and the separator are one phrase, and languages order them differently.
     */
    userOnline: "online - {{name}}",
    userOffline: "offline - {{name}}",
    roleLabel: "role",
    shareCta: "share",
  },

  permissionPrompt: {
    /** The `sr-only` accessible name of the prompt. */
    title: "Permission request",
    /** `{{tool}}` is the tool's own name (`Bash`, `Write`), which is never translated. */
    body: "Permission requested: {{tool}}",
    /**
     * The decision and the decider are one sentence: "Approved" alone would be a fragment, and the
     * word order of "X by Y" is not universal.
     */
    approvedBy: "Approved by {{name}}",
    deniedBy: "Denied by {{name}}",
    /** Never phrased as a decision - nobody made one. `{{reason}}` travels verbatim. */
    withdrawn: "Withdrawn - {{reason}}",
    /** U+2026, as the button has always rendered it. */
    sending: "Sending…",
    allow: "Allow",
    deny: "Deny",
  },
};
