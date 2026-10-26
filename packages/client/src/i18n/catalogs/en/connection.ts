/**
 * connection strings. Key scheme: `connection.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 */
export const connection = {
  /**
   * The daemon controls. Several `*Aria` values are deliberately lower case where the visible
   * label beside them is capitalised (`startAria` "start daemon" vs `start` "Start daemon"):
   * they are two different strings, both selected on by tests, and collapsing them into one
   * would change an accessible name.
   */
  daemonControls: {
    startAria: "start daemon",
    starting: "Starting...",
    start: "Start daemon",
    stopAria: "stop daemon",
    stopping: "Stopping...",
    stop: "Stop daemon",
    restartAria: "restart daemon",
    restarting: "Restarting...",
    restart: "Restart daemon",
    logTailAria: "daemon log tail",
    failureAria: "daemon failure",
    changePortAria: "change daemon port",
    changePort: "Change port",
    openLogFolderAria: "open daemon log folder",
    openLogFolder: "Open log folder",
    showFullLogAria: "show full daemon log",
    showFullLog: "Show full log",
    probeAria: "daemon probe",
    probing: "Checking for a local daemon...",
    originAria: "daemon origin",
    skewAria: "daemon protocol skew",
    actionErrorAria: "daemon action error",

    // `mirrorStatus`. The on/off halves are whole sentences rather than an interpolated "on"/"off",
    // which is the only shape a language that inflects the rest of the sentence can carry.
    mirrorNextOn: "On. The next daemon will show conversations you start in your own terminal, read-only.",
    mirrorNextOff: "Off. The next daemon will show only sessions CADRE started.",
    mirrorForeignOn: "Saved as on. A daemon started outside this app keeps whatever it was started with until it is restarted.",
    mirrorForeignOff: "Saved as off. A daemon started outside this app keeps whatever it was started with until it is restarted.",
    mirrorPendingOn: "Saved. This daemon is not mirroring - it started before the change. Restart it to apply.",
    mirrorPendingOff: "Saved. This daemon is still mirroring; the rows it adopted go when it stops. Restart it to apply.",
    mirrorLiveOn: "On. Conversations you start in your own terminal appear here, read-only.",
    mirrorLiveOff: "Off. Only sessions CADRE started appear here.",

    mirrorAria: "mirror sessions started outside CADRE",
    mirrorLabel: "Mirror sessions started outside CADRE",
    mirrorStatusAria: "mirror status",

    // The state line. The double spaces are load-bearing column separators, not typos.
    stateChecking: "checking...",
    portLabel: "Listening port",
    stateLabels: { running: "running", starting: "starting", stopped: "stopped", failed: "failed" },
    stateRunning: "running  {{url}}",
    stateRunningInfo: "running  {{url}}  pid {{pid}}, port {{port}}",
    stateStarting: "starting  {{url}}",
    stateStopped: "stopped  {{url}}  (nothing is listening)",
    stateFailed: "failed  {{url}}",

    sectionAria: "local daemon",
    sectionTitle: "Local daemon",
    devEngine: "dev engine",
    stateAria: "daemon state",
    versionsAria: "daemon versions",
  },


  /**
   * #451: the engine on this machine was built from an older commit than the app.
   *
   * The copy names an **action**, not a condition. "Version mismatch" is what the reader already
   * had — a fact with nothing to do about it — and the whole failure this replaces is a person
   * concluding a feature does not exist. `body` therefore ends in the remedy, and the button
   * beside it performs it.
   *
   * Both revisions are in the sentence because the claim has to be checkable: `git log <sha>` says
   * what is actually missing, and a bug report can quote the pair.
   */

  staleEngine: {
    ariaLabel: "engine older than this app",
    title: "This machine's engine is older than the app",
    body: "It was built from commit {{engineCommit}} ({{engineDate}}); this app was built from {{appCommit}}. Anything added in between will look like it does not exist. Restarting the engine loads the build this app ships.",
    restart: "Restart engine",
    restarting: "Restarting...",
    dismiss: "Dismiss",
    /** The same fact in Settings, where a reader is already looking at the engine. */
    settingsAria: "engine build skew",
    settingsNote: "This engine was built from {{engineCommit}} ({{engineDate}}); this app from {{appCommit}}. Restart it to load the build this app ships.",
  },

  /**
   * The daemon half of an app update (2026-08-29 design §4).
   *
   * The copy's job is to make the cost legible *before* the destructive click, which is why the
   * count lives on the confirmation step rather than in the opening sentence: a number in prose is
   * read past, a number on the button you are about to press is not.
   */
  /**
   * `DaemonStoppedNotice` — the engine on this machine is not running. Same voice as `daemonUpdate`
   * above: it is a fact about the engine and one thing to do about it, not an error page. The
   * diagnosis of a failed start lives in Settings, which the second button opens.
   */
  daemonStopped: {
    ariaLabel: "the engine on this machine is not running",
    title: "The engine on this machine isn't running",
    titleFailed: "The engine on this machine failed to start",
    body: "Nothing can start or resume a session here until the cadre engine is running.",
    start: "Start engine",
    starting: "Starting…",
    openSettings: "Open settings",
    dismiss: "Dismiss",
    titleUnresponsive: "The engine on this machine is not responding",
    bodyUnresponsive: "It is still running but has stopped answering, so nothing here can reach it. Restarting it ends the process and starts a fresh one.",
    restart: "Restart engine",
    restarting: "Restarting…",
    confirmRestart: "Restarting interrupts every conversation the engine is running; their history is kept, and you can resume them afterwards. Restart now?",
    confirm: "Restart",
    cancel: "Cancel",
    autoRestartedAria: "the engine restarted automatically",
    autoRestarted: "The engine stopped unexpectedly and was restarted automatically. Conversations it was running were interrupted; open one and send a message to continue it.",
    autoRestartGaveUp: "The engine keeps stopping, so it is no longer restarted automatically. Its log may say why.",
  },

  daemonUpdate: {
    ariaLabel: "engine version does not match this app",
    /*
     * Deliberately direction-neutral. `daemonVersionSkew` reports a daemon *newer* than the app as
     * well — a separately updated CLI — and a title saying "a newer engine is waiting" would be
     * false in exactly that case. The body names both versions, which is true either way, and the
     * remedy is phrased as "the version this app ships" rather than "the new one" for the same
     * reason. Raised by an independent review.
     */
    title: "The engine on this machine doesn't match this app",
    body: "This app ships cadre {{expected}}; the engine running here is {{actual}}. Restarting the engine loads the version this app ships.",
    restart: "Restart engine",
    /**
     * `_one` / `_other` are i18next's plural suffixes, selected by the `count` we pass. Both spell
     * the number out rather than saying "sessions will be stopped", because the whole point of the
     * second step is that the reader sees the size of what they are about to lose.
     */
    confirmSessions_one: "1 running session will be stopped and cannot be resumed where it left off. Its transcript is kept.",
    confirmSessions_other: "{{count}} running sessions will be stopped and cannot be resumed where they left off. Their transcripts are kept.",
    /**
     * Not "0 sessions". An engine old enough to need this update may predate the field that reports
     * the count, so absence is genuinely unknown — and the honest sentence is the one that says so
     * rather than one that guesses in the direction that loses work.
     */
    confirmUnknown: "This engine is too old to say how many sessions it is running. Any that are will be stopped and cannot be resumed where they left off.",
    /**
     * Shown rather than skipped. The confirmation is unconditional because a reported zero is up to
     * one poll interval old, so this sentence is what a user sees when the answer really is none —
     * and it is the one they can accept without thinking.
     */
    confirmNone: "No sessions are running, so nothing will be lost.",
    confirmRestart: "Stop them and restart",
    cancel: "Cancel",
    restarting: "Restarting...",
    dismiss: "Not now",
  },

  /**
   * The app half, which costs nothing: the daemon is detached and survives the app being replaced,
   * so no session is at risk and no confirmation is warranted.
   */
  appUpdate: {
    ariaLabel: "app update ready",
    title: "CADRE {{version}} is ready to install",
    body: "Your running sessions are not affected — the engine keeps running while the app restarts.",
    install: "Install and restart",
    /**
     * The opt-in, offered beside the one-off install rather than in Settings, because this is the
     * moment the reader is thinking about updates and the only moment they reliably see one.
     * "at launch" and not "automatically": an install that happens while you are working would be
     * a different and much worse promise, and is not what this does.
     */
    always: "Always install at launch",
    installing: "Installing...",
    /**
     * The download's progress line (#1477). "Unknown" stands in for whatever the host cannot know -
     * a total when the server sent no size, a speed before a second of data, a time left while the
     * download is stalled - and is never shown as zero.
     */
    downloadingAria: "update download progress",
    downloading: "Downloading the update...",
    progressOf: "{{downloaded}} of {{total}}",
    progressOfUnknown: "{{downloaded}} of unknown size",
    speed: "{{speed}}/s",
    speedUnknown: "speed unknown",
    etaSeconds: "{{seconds}} s left",
    etaMinutes: "about {{minutes}} min left",
    etaHours: "about {{hours}} h {{minutes}} min left",
    etaUnknown: "time left unknown",
    cancel: "Cancel",
    cancelled: "Download cancelled.",
    failed: "The update could not be installed: {{reason}}",
    retry: "Retry",
    /**
     * Opens this version's GitHub Releases page in the browser, for a download that is too slow here
     * to finish in the app.
     */
    manual: "Download manually",
    manualFailed: "Could not open the browser. The installer is at {{url}}",
    dismiss: "Later",
    /**
     * A check that failed (#750). Quiet on purpose - offline is the common cause - but said, because
     * a broken feed that read as "no update" left people on an old build without knowing.
     */
    checkFailedAria: "update check failed",
    checkFailed: "Could not check for updates: {{reason}}. If you are offline this is expected; CADRE tries again in an hour.",
    checkFailedDismiss: "Dismiss",
  },

  /**
   * The engine is coming up, which is what a cold launch shows now that the app starts one by
   * itself (design 2026-09-06 §5.1). Its own block rather than a third `daemonUnavailable` variant,
   * because this is not a failure - see `EngineStarting`.
   */
  engineStarting: {
    sectionAria: "engine starting",
    title: "Starting the engine",
    body: "CADRE runs your agents through an engine on this machine. It watches your folders, and it keeps running after you close this window - so your work carries on when the app is not open.",
  },

  daemonUnavailable: {
    sectionAria: "daemon unavailable",
    titleNoDaemon: "No daemon reachable",
    titleFailed: "Couldn't connect to the daemon",
    /**
     * One key for the whole sentence, with the mono-set daemon name as a `<mono>` element rather
     * than two half-sentences either side of it: where that word falls is a property of the
     * language, and splitting it would hand a translator "CADRE drives agents through a" alone.
     * Rendered through `<Trans>`, which is why this value carries markup and no other does.
     *
     * It says what the engine *does* rather than only naming it. The old text - "CADRE drives
     * agents through a cadred daemon on this machine" - named a process and left the reader to
     * guess why they should want one, on the first screen a new install shows.
     */
    noDaemonBody: "CADRE runs your agents through an engine on this machine - a <mono>cadred</mono> daemon that watches your folders and keeps running after you close this window. Nothing answered at:",
    failedLead: "Tried to connect to:",
    /**
     * Says what the app *does*, never that it just tried and failed.
     *
     * "This time it couldn't" is a claim about one attempt, and this panel is shown in states where
     * no attempt was made: a daemon that was running at launch and died an hour later gets no
     * automatic start at all (that is the supervisor rule, deliberately), and so does any caller
     * with the automatic start switched off. Raised by an independent review.
     */
    manageHint: "The app starts one by itself when it can. Start it below, or change where it looks in Settings, under Connection.",
    terminalHint: "Start one in a terminal:",
    retryAria: "retry daemon connection",
    retry: "Retry",
    openSettingsAria: "open daemon settings",
    openSettings: "Open settings",
  },

  relayOnlySwitch: {
    pendingOn: "Your address will be hidden from peers when you next connect.",
    pendingOff: "Peers may see your address when you next connect.",
    inEffect: "In effect: this connection routes through the relay and hides your address.",
    notInEffect: "Not in effect on this connection - your address is still visible to peers.",
    stillRelayOnly: "This connection is still relay-only. Direct connections are allowed again from your next connection.",
    visible: "Peers can see your address on this connection.",
    toggleAria: "relay-only (hide IP from peers)",
    toggleLabel: "Relay-only (hide IP from peers)",
    statusAria: "relay-only status",
    reconnectCta: "Reconnect to apply it",
  },

  /**
   * The consent dialog. `draftsLost` is a whole sentence with `{{count}}` inside it, not a counted
   * noun glued to surrounding prose: the English verb inflects too ("is" vs "are"), and a bare
   * copula is the one thing that cannot survive translation at all.
   */
  reconnectForPrivacyDialog: {
    title: "Reconnect now to hide your address?",
    lead: "Whether peers see your address is decided when a connection is made, so this one has to be replaced. Until it is, the peers you are connected to can still see your address.",
    whatGoes: "Your sessions keep running on their machines and this window re-attaches to them. What goes is here:",
    draftsLost_one: "1 message CADRE is holding after a refusal is dropped - copy the text out first if you want to keep it.",
    draftsLost_other: "{{count}} messages CADRE is holding after a refusal are dropped - copy the text out first if you want to keep it.",
    pendingCommand: "A command still waiting for the daemon's answer stops being tracked here.",
    cancel: "Not now",
    confirm: "Reconnect and hide my address",
  },


  relayAuthRequired: {
    sectionAria: "relay sign-in required",
    title: "Sign in to continue",
    bodyWithRelay: "This workspace is on {{host}}, and this device isn't signed in to it any more.",
    bodyNoRelay: "This device isn't signed in to a relay.",
    signIn: "Sign in",
  },

  serverMenu: {
    triggerAria: "servers",
    triggerTitleNone: "Servers",
    noServers: "No servers yet",
    serversLabel: "Servers",
    switchAria: "switch to {{host}} (as {{who}})",
    rowWho: "as {{who}}",
    joinAria: "join a server",
    join: "Join a server...",
    dashboardAria: "open web dashboard {{host}}",
    dashboard: "Open web dashboard",
    signOutAria: "sign out of {{host}}",
    signOut: "Sign out",
    openFailed: "Could not open {{url}}",
  },

  /**
   * `relay/errors.ts`. Its header says these land in front of a person verbatim -- both
   * `RecoveryConfigPanel` and `ForkSessionDialog` render `err.message` into the panel -- so the
   * advice is translated. `{{what}}` is the caller's own phrase and is passed through untouched.
   */
  relayErrors: {
    failureHead: "{{what}} failed ({{status}})",
    advice401: "Sign in to the relay again",
    advice403: "Your account does not have permission for this",
    advice404: "The relay has no record of it",
    advice409: "It conflicts with something already on the relay; reload and try again",
    advice429: "Too many requests; wait a moment and retry",
    advice5xx: "The relay is unavailable; try again in a moment",
    requestId: "Request id: {{id}}",
    /** A relay call that got no answer at all -- almost always the network. */
    unreachable: "Could not reach the relay. Check your connection and try again.",
    /** Anything else a relay flow threw. `{{detail}}` is its own message, kept as a diagnostic. */
    unexpected: "Something went wrong: {{detail}}",
    /**
     * The `{{what}}` of `failureHead`, for the calls whose failure is read on a translated screen
     * (#1104). Every other caller's label stays an English diagnostic; see `relay/errors.ts`.
     */
    operation: {
      deleteAccount: "deleting the account",
      exportAccount: "downloading your data",
      getRootWrap: "getting a root wrap",
      storeRootWrap: "storing a root wrap",
      removeRootWrap: "removing a root wrap",
    },
  },

  /**
   * Only the two enrolment failures a person actually reads (the sign-in dialog renders them when
   * the relay sends no `error` field of its own). The invariants beside them in `enrolment.ts` --
   * a missing device id, a device absent from the recovery list -- stay in English: they describe
   * a broken relay response to whoever has to debug it, and are unreachable by design.
   */
  enrolment: {
    deviceRegistrationFailed: "device registration failed ({{status}})",
    fetchDevicesFailed: "getting devices failed ({{status}})",
  },

  /**
   * The relay-outage bar, and the tooltip every control it disables shares.
   *
   * One group, because the bar is the *explanation* for the tooltips: a reader who meets a greyed
   * sharing switch has to be able to look up and find out why, and two separately-worded strings
   * would let those drift.
   *
   * `controlTooltip` is deliberately about the network rather than about the control ("unavailable
   * while..." rather than "you cannot..."), since nothing about the reader's permissions has
   * changed and telling them otherwise would send them looking for access they already have.
   */
  relayOffline: {
    title: "Relay network disconnected",
    asOf: "Showing machines and sessions as of {{when}}",
    noSnapshot: "No cached machines or sessions for this workspace",
    retry: "Retry",
    retryAria: "retry connecting to the relay network",
    controlTooltip: "Unavailable while the relay network is disconnected",
    cachedMark: "cached",
    cachedMarkTitle: "From the last time the relay answered, {{when}}",
    // The one machine that still works, named on the bar so the reader knows there is a way
    // forward rather than only what is broken.
    localStillWorks: "This machine is still reachable directly.",
    localUnreachable: "This machine's daemon is not reachable either.",
  },
  /**
   * A grant this client could open came from a key other than the one it trusts for the machine
   * (issue #876). A machine's key never changes under the same id, so this is a substitution, or a
   * corrupted pin -- never a routine event.
   */
};
