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
  inbox: "Notifications",
  inboxAria: "Notifications ({{count}} need attention)",
  inboxDescription: "Requests waiting for you and activity from sessions received in this workspace.",
  empty: "No notifications yet.",
  markRead: "Mark all read",
  clearRead: "Clear read activity",
  waiting: "Waiting for you",
  unread: "Unread",
  unavailable: "Session unavailable",
  openFailed: "Could not open this session.",
  planTitle: "Plan: {{session}}",
  taskTitle: "Background task: {{session}}",
  doneTitle: "Finished: {{session}}",
  doneBody: "The agent has finished and is waiting for you.",
  errorTitle: "Stopped: {{session}}",
  errorBody: "The agent stopped before finishing. Open the session to see why.",
  approvalTitle: "Approval needed: {{session}}",
  approvalBody: "The agent wants to use {{tool}}.",
  aTool: "a tool",
  aTask: "A task",
  questionTitle: "Question: {{session}}",
  questionBody: "The agent is asking you something.",
  mentionTitle: "{{name}} mentioned you in {{session}}",
  mentionBody: "Open the session to read it.",
  someone: "Someone",
  untitled: "a session",
  /** A running turn with no progress for the threshold set in Settings (#1396). */
  stalledTitle: "No progress: {{session}}",
  stalledBody: "Nothing has happened for {{minutes}} min. Open the session to interrupt and continue.",
  /**
   * A background task of a session - a plugin job such as an image generation (#1387). `task` is
   * the job's own label (its prompt, usually): plugin output, untranslated.
   */
  taskDoneTitle: "Background task done: {{session}}",
  taskFailedTitle: "Background task failed: {{session}}",
  taskStuckTitle: "Background task stuck: {{session}}",
  taskStuckBody: "Nothing has been heard of {{task}} for {{minutes}} min.",
  taskUnresponsiveBody: "{{task}} has stopped responding.",
};
