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
    /** A chat that has produced nothing the card lists yet. */
    empty: "The plan, subagents and files this chat produces will appear here.",
    /** The Claude CLI's overflow row under a long list: `↓ 3 more`. */
    more_one: "{{count}} more",
    more_other: "{{count}} more",
    less: "Show fewer",
  },
  plan: {
    title: "Plan",
    /** `3/7` beside the title: completed over total. */
    progress: "{{done}}/{{total}}",
    /** The agent sent an empty plan, which means the plan is now empty. */
    cleared: "The plan was cleared.",
    /** Said to a screen reader after the task the agent is working on now. */
    current: "(current)",
  },
  subagents: {
    title: "Subagents",
    open: "Open {{name}} in the right panel",
    tokens: "{{count}} tokens",
    statusDone: "done",
  },
  shells: {
    title: "Background commands",
  },
  outputs: {
    title: "Outputs",
    /** A file row: its diff, in the session's Review tab. */
    openDiff: "Open the changes to {{name}} in the Review tab",
    open: "Open {{name}} in the right panel",
    image: "image",
  },
  sources: {
    title: "Sources",
    open: "Show {{name}} in the MCP servers panel",
  },
};
