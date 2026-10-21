/**
 * notifications strings: the desktop notifications themselves (`notifications/notifier.ts`). Key
 * scheme: `notifications.<slug>` -- see docs/superpowers/specs/2026-08-19-i18n-design.md §5.
 *
 * No `as const`: values must widen to `string`, or the `zh-CN` mirror could never be assigned
 * `typeof` this object (see catalogs/zh-CN/index.ts).
 *
 * `session` is the conversation's display name, `name` a person's and `tool` the vendor's tool name;
 * none of them is translated.
 */
export const notifications = {
  doneTitle: "Finished: {{session}}",
  doneBody: "The agent has finished and is waiting for you.",
  errorTitle: "Stopped: {{session}}",
  errorBody: "The agent stopped before finishing. Open the session to see why.",
  approvalTitle: "Approval needed: {{session}}",
  approvalBody: "The agent wants to use {{tool}}.",
  aTool: "a tool",
  questionTitle: "Question: {{session}}",
  questionBody: "The agent is asking you something.",
  mentionTitle: "{{name}} mentioned you in {{session}}",
  mentionBody: "Open the session to read it.",
  someone: "Someone",
  untitled: "a session",
  /** A running turn with no progress for the threshold set in Settings (#1396). */
  stalledTitle: "No progress: {{session}}",
  stalledBody: "Nothing has happened for {{minutes}} min. Open the session to interrupt and continue.",
};
