/**
 * The session Summary card (#1031): the pinned card at the top right of a chat, and the header
 * toggle that shows it. Key scheme: `summary.<subject>.<slug>` — see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * Its own area rather than a block in `session.ts`, which several features edit at once. Status
 * words the card shares with the rest of the chat (a subagent's `running`, an MCP server's
 * `connected`) are *not* repeated here: the card reads `session.*` for them, so the two places
 * cannot come to disagree.
 *
 * No `as const`: values must widen to `string` (see catalogs/zh-CN/index.ts).
 */
export const summary = {
  card: {
    /** The region's accessible name, and the toggle's tooltip. */
    aria: "Chat summary",
    show: "Show the chat summary",
    hide: "Hide the chat summary",
    close: "Close the summary",
    /** On the header toggle while the background reader is still paging this chat's history in. */
    readingHistory: "reading history…",
    /** The Claude CLI's overflow row under a long list: `↓ 3 more`. */
    more_one: "{{count}} more",
    more_other: "{{count}} more",
    less: "Show fewer",
  },
  plan: {
    /** The agent's todo list. "Goals" is the owner's word for it (#1063). */
    title: "Goals",
    /** `3/7` beside the title: completed over total. */
    progress: "{{done}}/{{total}}",
    /** Said to a screen reader after the task the agent is working on now. */
    current: "(current)",
  },
  /**
   * The session's loop, in the card rather than in a strip above the composer (#1063).
   *
   * The facts and the controls are `session.automation.*`'s — this area carries only the **section
   * title**, because the card's chrome supplies the row the strip used to supply.
   *
   * There is no `empty` here, and none on `plan` or `subagents` either: all three sections are
   * **hidden when they have nothing** (owner, 2026-10-01: "if goal / loop / subagent are empty, hide
   * this section in the panel"), so there is no empty line for a string to say. `outputs.empty`
   * survives because Outputs is the one section that still states its emptiness.
   */
  loop: {
    title: "Loop",
  },
  subagents: {
    title: "Subagents",
    /** The section's accessible name, for the scroll region that holds an unfolded list. */
    aria: "Subagents in this session",
    open: "Open {{name}} in the right panel",
    tokens: "{{count}} tokens",
    statusDone: "done",
    /** `{{count}}` is how many running agents are *not* listed; presses move to the all-running state. */
    moreRunning_one: "{{count}} more running agent",
    moreRunning_other: "{{count}} more running agents",
    /** Same, for the completed group; presses move to the all-agents state. */
    moreDone_one: "{{count}} more completed agent",
    moreDone_other: "{{count}} more completed agents",
  },
  shells: {
    title: "Background commands",
  },
  outputs: {
    title: "Outputs",
    empty: "No files written yet",
    /** A file row: its diff, in the session's Review tab. */
    openDiff: "Open the changes to {{name}} in the Review tab",
    open: "Open {{name}} in the right panel",
    image: "image",
  },
  git: {
    /** The one title the branch, commits and uncommitted changes are grouped under (#1157). */
    groupTitle: "Git",
    /** The section title: the checkout the session is working in. */
    branchTitle: "Branch",
    /** The session's folder is not a git repository, or the machine could not say. */
    notRepo: "Not a git repository",
    loading: "Reading git…",
    /** The daemon refused or failed; `{{reason}}` is its message. */
    failed: "Git status unavailable: {{reason}}",
    /** `HEAD` points at a commit, not a branch. */
    detached: "detached at {{sha}}",
    /** A linked worktree, and the checkout it belongs to. */
    worktreeOf: "worktree of {{repo}}",
    /**
     * The divergence line, **naming what it is against** (#1157). A bare `↑0 ↓62` on a checkout the
     * reader believes is current reads as a wrong number rather than as a behind-the-remote branch.
     */
    aheadBehindAgainst: "↑{{ahead}} ↓{{behind}} to {{upstream}}",
    aheadBehindAria: "{{ahead}} ahead, {{behind}} behind {{upstream}}",
    noUpstream: "no upstream",
    refresh: "Refresh git status",
    /** The branch's history, when the daemon could not say which commits are the session's. */
    commitsTitle: "Commits",
    noCommits: "No commits yet",
    /** The session-scoped list (#1134): commits this chat's own tool calls created. */
    sessionCommitsTitle: "Commits by this chat",
    /** The whole search ran and the chat made no commit on this branch - an earned claim. */
    noSessionCommits: "This chat has not committed on this branch",
    /** The search was partial, so nothing being listed is not the same as the chat making none. */
    noSessionCommitsFound: "No commits by this chat were found",
    /** Why the list may be short: a partial search, or a cap. Never claims which. */
    sessionCommitsPartial: "The search was not exhaustive, so a commit by this chat may be missing. A merge it ran is not counted either.",
    /** The disclosure for everything on the branch, whoever made it. */
    branchHistory_one: "Branch history ({{count}} commit)",
    branchHistory_other: "Branch history ({{count}} commits)",
    /** `{{count}}` is the cap: there are more commits than the list holds. */
    branchHistoryTruncated: "Branch history (latest {{count}})",
    /** A commit row's tooltip and accessible name. */
    openCommit: "Open commit {{sha}}: {{subject}}",
    changesTitle: "Uncommitted changes",
    clean: "Working tree clean",
    openChange: "Open the uncommitted changes to {{name}}",
    /** A binary file has no line counts. */
    binary: "binary",
    prsTitle: "Pull requests",
    /** A GitLab remote's review requests (contributed by the GitLab plugin). */
    mrsTitle: "Merge requests",
    /** Remotes on both GitHub and GitLab. */
    reviewsTitle: "Pull and merge requests",
    remoteFailed: "Remote git information could not be read, so some references may be missing.",
    rowsOmitted: "{{count}} more entries were omitted from this panel.",
    prSourceBoth: "Opened by this session, open now",
    prSourceSession: "Opened by this session",
    prSourceGh: "Open on this branch",
    prsPartial: "Only this session's recent history was read for pull requests.",
    prsFailed: "This session's own pull requests could not be read, so some may be missing.",
    forgeUnavailable: "The forge could not be asked, so a pull request from this session may be open or closed.",
    /** Issues the forge confirmed, found through `#N` in the branch's recent commit subjects. */
    issuesTitle: "Issues referenced by commits",
    /** The forge could not be asked, so these are numbers from commit subjects and nothing more. */
    referencesTitle: "References in commits",
    referencesUnchecked: "GitHub could not be asked, so these are numbers from commit subjects. Each may be an issue or a pull request, or neither.",
    issueOpen: "open",
    issueClosed: "closed",
    openLink: "Open {{title}} on GitHub",
  },
  /**
   * The `cadre.perforce` plugin's section, drawn by the host from the plugin's panel document. The
   * four not-connected states are separate keys on purpose: each is a different fact (the directory,
   * the machine's ticket, the machine's tools, a failure) and a person fixes each differently.
   */
  perforce: {
    title: "Perforce",
    refresh: "Refresh Perforce status",
    loading: "Reading Perforce…",
    failed: "Could not read this chat's Perforce state",
    /** The server's or the tool's own sentence, shown under `failed`. */
    reason: "{{reason}}",
    noClient: "No Perforce client workspace here",
    noClientHint: "Create one with p4 client, or set the server and client in this plugin's settings.",
    noExecutable: "Perforce is not installed on this machine",
    noExecutableHint: "Install the p4 command line, or set its path in this plugin's settings.",
    notLoggedIn: "This machine is not logged in to the server",
    notLoggedInHint: "Run p4 login for your user, then refresh.",
    /** Beside the workspace line, when the client answered but the ticket has expired. */
    notLoggedInShort: "not logged in",
    noWorkspace: "This chat has no folder",
    noWorkspaceHint: "Open a chat inside a project folder.",
    workspaceTitle: "Workspace",
    user: "as {{user}}",
    /** The changelist this chat is bound to. */
    changeTitle: "Changelist",
    /** No binding: the agent's edits would land in the default changelist. */
    noBinding: "This chat is not bound to a changelist",
    defaultChange: "default",
    emptyChange: "Nothing open in this changelist",
    /** The bound changelist was submitted or deleted, or is not this client's; rebind the chat. */
    staleChange: "This changelist is no longer pending. Bind this chat to another.",
    /** The changelist's files could not be read; `status` counted `{{count}}`. */
    changeReadFailed_one: "Could not read this changelist's {{count}} open file",
    changeReadFailed_other: "Could not read this changelist's {{count}} open files",
    moreFiles_one: "{{count}} more file",
    moreFiles_other: "{{count}} more files",
    description: "Description",
    otherChangesTitle: "Other changelists",
    noDescription: "(no description)",
    bindTooltip: "Bind this chat to changelist {{change}}",
    shelved: "shelved",
    /** A row action the service refused; `{{reason}}` is its message. */
    actionFailed: "That did not work: {{reason}}",
    added: "add",
    deleted: "delete",
    renamed: "move",
    integrated: "integrate",
    edited: "edit",
    /** A `+l` file: opened exclusively, so nobody else can open it. */
    exclusive: "locked",
    fileTooltip: "{{action}} {{path}}",
  },
  /**
   * The `cadre.core` plugin's section, drawn by the host from the plugin's panel document. Its
   * titles and counts reuse `summary.subagents.*` and `summary.plan.*`, so the plugin and the built-in
   * sections say the same words; these are the sentences only a plugin reading the data API needs.
   */
  core: {
    groupTitle: "Core",
    loading: "Reading…",
    refresh: "Refresh",
    noSubagents: "This session has no subagents.",
    subagentsRefused: "The subagents of this session could not be read.",
    noPlan: "This session has no plan.",
    planRefused: "The plan of this session could not be read.",
    /** The history was not read to its start, so "no plan" would be a claim the section cannot make. */
    planPartial: "The session's history was not read to the start, so an older plan may exist.",
    /** The host is still paging the history in, in the background; the section asks again shortly. */
    planReading: "Reading this session's history for its plan…",
    /** The host cut the plan to fit the plugin bridge. */
    planTruncated: "This plan was shortened to fit this section; the full plan is in the chat.",
    planStale: "This plan may have been superseded: the host dropped events from the page it was read from.",
    unreadable: "The host answered with a shape this section cannot read.",
    notBound: "This section is not bound to a session yet.",
    /** Nothing to draw: no subagents, no plan. The built-in sections are hidden in this case. */
    empty: "No subagents or goals in this session yet.",
    /** The section could not start, or a read threw where it should have answered. */
    failed: "This section could not read this session.",
    /** `{{count}}` rows did not fit in the panel. */
    rowsOmitted: "{{count}} more entries were omitted from this panel.",
    toolCalls_one: "{{count}} tool",
    toolCalls_other: "{{count}} tools",
    /** A subagent row's tooltip: its name, and the status its mark shows. */
    subagentRunning: "{{name}}, running",
    subagentDone: "{{name}}, done",
    subagentFailed: "{{name}}, failed",
    /** A subagent row's state, for a screen reader: its mark says it visually. */
    statusRunning: "running",
    statusDone: "done",
    statusFailed: "failed",
  },
  sources: {
    title: "Sources",
    open: "Show {{name}} in the MCP servers panel",
  },
  /** The collapse control a plugin section's host-drawn title row carries. */
  section: {
    collapse: "Collapse this section",
    expand: "Expand this section",
  },
};
