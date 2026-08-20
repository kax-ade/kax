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
  /**
   * The composer-first chat, which replaced `SpawnFlow`'s modal (design 2026-08-21 §3.6).
   *
   * Every `*Aria` here names a control on the strip above the composer input. They are lower case
   * against their visible twin's title case for the reason {@link spawnFlow} gives: the DOM carries
   * both and the two are free to diverge in translation.
   */
  draft: {
    /** The editor tab. `{{machine}}` is a machine's own name and is never translated. */
    tabTitle: "New chat · {{machine}}",
    /** The strip's accessible name, so its four controls are announced as one group. */
    stripAria: "new chat settings",
    emptyTitle: "New chat",
    /**
     * The one sentence in the empty body. It names the three things the strip needs and stops there:
     * a fourth clause about worktrees would be wrong for most folders, and this is read once.
     */
    emptyBody: "Choose a folder, a provider and a model on {{machine}}, then say what you want done.",
    folderAria: "folder",
    folderPlaceholder: "Folder",
    /** U+2026. Registers a folder on this machine; see `DraftPanel` for where it leads today. */
    addFolder: "Add folder…",
    providerAria: "provider",
    providerPlaceholder: "Provider",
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
    discardAria: "discard this draft",
    /**
     * The one line that explains a disabled Send, in the shape `composerReason` established (D7).
     * Phrased as an instruction rather than a complaint: nothing has gone wrong, there is just a
     * control left to set.
     */
    reasonFolder: "Choose a folder to work in.",
    reasonProvider: "Choose a provider.",
    reasonModel: "Choose a model.",
    reasonText: "Write a message to start the chat.",
    /** The chat list row, when nothing has been typed into the draft yet. */
    rowUntitled: "New chat",
    /**
     * `{{title}}` is the draft's first line, or {@link rowUntitled}. Both are placed, not translated.
     */
    rowAria: "open the new chat on {{machine}}, {{title}}",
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
     * The product-wide gate (D9). Exported from `SpawnModeChoice.tsx` as `TERMINAL_GATED_NOTE`,
     * which reads *this* value so the session pane and the terminal placeholder cannot drift from
     * the copy the spawn dialog shows.
     */
    terminalGated:
      "Terminal (pty) bindings are gated off for the CADRE Preview, so this conversation can only run as "
      + "a chat binding. The terminal adapter is retained rather than removed - it is held back because "
      + "its approval gate can fail open - so this is a product decision rather than a fault of this "
      + "session, and no other machine running this build will differ.",
    costsAria: "terminal mode costs",
    costBothViews:
      "Chat and Terminal are both available from the start, and switching between them costs nothing - one agent process feeds both.",
    costChatLag:
      "Chat updates only when a whole block finishes - a message or a tool call, never part of one - so it can trail the terminal by however long that takes. The terminal streams as it types.",
    costApprovalDeadline:
      "Tool calls that write, run commands or reach the network wait for an Allow / Deny here, for up to ten minutes. Nobody answering means the call is refused, so a session left alone stops rather than carrying on.",
    /** The JSX writes the apostrophe as `&apos;`; a plain `'` here renders the same character. */
    costApprovalSettings: "Approval settings come from the CLI's own configuration, not from CADRE.",
    chatOnly:
      "Token-by-token chat with Allow / Deny prompts here, and no terminal. Adding one later restarts the agent.",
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
    dismiss: "Dismiss",
  },

  sendFailureNotice: {
    ariaLabel: "not sent",
    /**
     * `{{what}}` is the action that failed, phrased by whoever recorded the failure; `{{reason}}` is
     * the daemon's. Both arrive as text and are placed, not translated, here.
     */
    withReason: "{{what}}: {{reason}}",
    noConnection: "{{what}} - there is no connection to the daemon. Reconnect and send it again.",
    dismiss: "Dismiss",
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
