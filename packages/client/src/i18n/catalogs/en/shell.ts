/**
 * shell strings. Key scheme: `shell.<subject>.<slug>` -- see
 * docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * Several `*Aria` keys here look redundant beside their visible twin ("terminals" vs "Terminal").
 * They are not: the DOM carries both, they differ in case and wording, and the terminal suites
 * select on the aria value. Two strings, two keys.
 */
export const shell = {
  panelStrip: {
    toggleAria: "terminals",
    // Two keys rather than one plural, because the count is *absent* below one rather than
    // rendered as zero -- "Terminal", not "Terminal (0)". No plural category expresses that.
    label: "Terminal",
    labelWithCount: "Terminal ({{count}})",
    // The interpolated name is a working directory, which is never translated.
    tabAria: "terminal {{name}}",
    newTerminal: "New terminal",
    newTerminalAria: "new terminal",
    killTerminal: "Kill terminal",
    closeTerminalAria: "close terminal",
    refusedAria: "terminal refused",
    /*
     * The JSX wrote this with entities and across two lines: `&ldquo;`/`&rdquo;` are curly quotes
     * (U+201C/U+201D), `&apos;` is a straight apostrophe, and the line break between "plain" and
     * "shell" collapses to one space. All three are reproduced literally here, because the rule is
     * that the *rendered* string is unchanged, not the source spelling of it.
     */
    emptyState: "No terminals yet. “New terminal” opens a shell in this project's directory - a plain shell, not the agent's.",
  },
  terminalView: {
    truncatedAria: "shell truncated",
    truncated: "Earlier output was dropped - this screen starts from what the daemon still held.",
    readOnlyAria: "shell read only",
    // The source writes the apostrophe as `&apos;` in JSX; a plain `'` here renders the same text.
    readOnly: "Another view holds this terminal's keyboard.",
    takeKeyboard: "Take the keyboard",
    frameAria: "shell terminal",
    failedAria: "shell terminal failed",
    // `{{reason}}` is the underlying error, which comes from the daemon and stays as it arrived.
    failed: "The terminal could not be started: {{reason}}",
  },
};
