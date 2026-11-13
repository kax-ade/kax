/**
 * misc strings. Key scheme: `misc.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * The catch-all: small surfaces that belong to no larger area. Anything that grows past a handful
 * of keys should be promoted to its own area file rather than accreting here.
 */
export const misc = {
  replyCommand: {
    "queuedResult": "Command result",
    "limit": "The command history is full. Restart the daemon and reload the app to clear it.",
    "notSent": "The request was not sent. Reconnect to check the command.",
    "noAck": "The daemon has not acknowledged this command. Check its status before running it again.",

    "result": "Command result sent to agent",
    "run": "Run",
    "again": "Run again",
    "stop": "Stop",
    "terminal": "Open terminal",
    "check": "Check status",
    "pending": "Waiting for daemon…",
    "running": "Running",
    "stopped": "Stopped",
    "exited": "Exited ({{code}})",
    "output": "Command output",
    "runHint": "Run this command in the session folder using the host’s default shell",
    "terminalFailed": "Could not open the terminal. The command output is still available below the reply."
},
  codeBlock: {
    languageCode: "Code",
    copy: "Copy",
    copyAria: "Copy code",
    copying: "Copying…",
    copied: "Copied",
    failed: "Could not copy. Select the code and copy it yourself.",
  },
  previewEmpty: {
    noFileOpen: "No file open",
    filesAppearHere: "Files you open from a chat appear here.",
    chooseFile: "Choose a file...",
    needChat: "Open a chat first, so there is a machine to browse.",
  },
  diffSummary: {
    unknownAria: "file status unknown",
    // One key for a sentence the JSX wrapped across two lines; the break collapses to a space.
    unknown: "No file status for this worktree yet. The daemon reports it when the worktree changes; until it does, this tab cannot say whether there are changes.",
    clean: "No changes - worktree is clean.",
    // `status` is a porcelain status letter and `path` a file path: neither is translated.
    entryAria: "{{status}} {{path}}",
  },
  /**
   * "Copy diagnostics" (#750). The preview is shown before anything is copied; the preface is the
   * sentence that makes that worth doing.
   */
  diagnostics: {
    open: "Copy diagnostics",
    preface:
      "This is what will be copied, and you can edit it. Common token shapes and paths under your home directory are masked, but masking is not perfect: read it, and remove anything you would rather not post. CADRE never sends it anywhere itself.",
    previewAria: "diagnostics bundle",
    copy: "Copy",
    refresh: "Refresh: newer details arrived",
    close: "Close",
    copied: "Copied. Paste it into your bug report.",
    copyFailed: "Could not copy. Select the text above and copy it yourself.",
    engineNotRunning: "not running",
    engineUnavailable: "no local engine on this platform",
    logUnavailable: "not available: run `cadre daemon logs --lines 50` and paste its output",
    logLoading: "loading...",
    logFailed: "could not be read ({{reason}}): run `cadre daemon logs --lines 50` and paste its output",
    engineFromBoundary: "not read here: see Settings → About, or run `cadre --version`",
  },
  errorBoundary: {
    /*
     * `{{label}}` is supplied by the caller as English prose -- "the app" in main.tsx, "this panel"
     * in the scenarios -- so a Chinese reader sees the sentence translated around an English noun
     * phrase. Fixing that properly means turning the `label` prop into a key at every call site,
     * which is a wider change than this sweep, and it is recorded in the spec rather than left as a
     * surprise. The sentence is still worth translating: most of it is the part that carries meaning.
     */
    defaultLabel: "the app",
    failedAria: "{{label}} failed to render",
    failed: "Something in {{label}} failed to render.",
    tryAgain: "Try again",
    reload: "Reload",
  },
  dialog: {
    // Screen-reader-only text on the dialog's close affordance.
    close: "Close",
  },
};
