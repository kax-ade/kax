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
