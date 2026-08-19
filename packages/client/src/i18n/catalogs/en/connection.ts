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

  connectionBar: {
    stateAria: "connection state",
    connected: "Connected",
    connecting: "Connecting",
    reconnecting: "Reconnecting",
    error: "Connection failed",
    disconnected: "Disconnected",
    notJoined: "not joined",
    notJoinedTitle: "You are not on a server for this endpoint. Join one from the corner of the rail.",
    transportAria: "transport",
    transportP2p: "P2P",
    transportRelay: "Relay",
    transportDirect: "Direct",
    transportRelayOnly: "relay-only",
    disconnect: "Disconnect",
    connect: "Connect",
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
     */
    noDaemonBody: "CADRE drives agents through a <mono>cadred</mono> daemon on this machine. Nothing answered at:",
    failedLead: "Tried to connect to:",
    manageHint: "This app can run one for you. Start it below, or manage it in Settings under Connection.",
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
   * The consent dialog. `shellsLost` and `draftsLost` are whole sentences with `{{count}}` inside
   * them, not a counted noun glued to surrounding prose: the English verb inflects too ("closes"
   * vs "close", "is" vs "are"), and a bare copula is the one thing that cannot survive
   * translation at all.
   */
  reconnectForPrivacyDialog: {
    title: "Reconnect now to hide your address?",
    lead: "Whether peers see your address is decided when a connection is made, so this one has to be replaced. Until it is, the peers you are connected to can still see your address.",
    whatGoes: "Your sessions keep running on their machines and this window re-attaches to them. What goes is here:",
    shellsLost_one: "1 terminal panel closes in this window. The terminals themselves keep running on the machine.",
    shellsLost_other: "{{count}} terminal panels close in this window. The terminals themselves keep running on the machine.",
    draftsLost_one: "1 message CADRE is holding after a refusal is dropped - copy the text out first if you want to keep it.",
    draftsLost_other: "{{count}} messages CADRE is holding after a refusal are dropped - copy the text out first if you want to keep it.",
    pendingCommand: "A command still waiting for the daemon's answer stops being tracked here.",
    cancel: "Not now",
    confirm: "Reconnect and hide my address",
  },

  relayControls: {
    trigger: "Relay",
    connect: "Connect",
    onlineAria: "online",
    offlineAria: "offline",
    shareTitle: "share {{name}}",
    share: "share",
    noMachines: "no machines paired",
    noServerForWorkspaceTitle: "No server for this workspace",
    notOnServerTitle: "Not on a server",
    noServerForWorkspaceBody: "Machines, sharing and relay-only mode belong to a server workspace. Pick or add one in the sidebar.",
    notOnServerBody: "Join a server from the corner of the rail to connect this desktop to one.",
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
};
