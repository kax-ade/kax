/**
 * The fields of a `<task-notification>`, parsed once. The browser twin of
 * `crates/cadre-adapter/src/mirror/task_notification.rs`; see there for the measured shape.
 *
 * Claude Code queues one as a user turn when a background task ends — a `Bash` call run with
 * `run_in_background`, or an `Agent` launched asynchronously — and it is the one record that names
 * the call it belongs to (`<tool-use-id>`), so a board can close the right row. `<output-file>` is
 * deliberately not carried: a path read out of a transcript is a path the agent wrote.
 */

export interface TaskNotificationFields {
  taskId?: string;
  toolUseId?: string;
  status?: string;
  summary?: string;
}

const TAGS: readonly [tag: string, key: keyof TaskNotificationFields][] = [
  ["task-id", "taskId"],
  ["tool-use-id", "toolUseId"],
  ["status", "status"],
  ["summary", "summary"],
];

/**
 * Each field present when its tag is; `undefined` when no tag is.
 *
 * Only the notification's own tags are read: Claude writes them before the `<result>` that quotes
 * the child's output, and a `<status>` inside that output is not the task's status. The search
 * stops at the first `<result>`.
 */
export function taskNotificationFields(detail: string): TaskNotificationFields | undefined {
  const cut = resultStart(detail);
  const own = cut === undefined ? detail : detail.slice(0, cut);
  const out: TaskNotificationFields = {};
  let any = false;
  for (const [tag, key] of TAGS) {
    const body = tagBody(own, tag);
    if (body === undefined) continue;
    out[key] = body;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Where the notification's own `<result>` element starts: the first `<result>` that opens a line,
 * which is how Claude writes it. A `<result>` inside a summary's text sits mid-line and is not it.
 */
function resultStart(text: string): number | undefined {
  let at = text.indexOf("<result>");
  while (at >= 0) {
    if (at === 0 || text[at - 1] === "\n") return at;
    at = text.indexOf("<result>", at + 1);
  }
  return undefined;
}

/** The trimmed text between the first `<tag>` and the `</tag>` after it. */
function tagBody(text: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const at = text.indexOf(open);
  if (at < 0) return undefined;
  const start = at + open.length;
  const end = text.indexOf(close, start);
  if (end < 0) return undefined;
  const body = text.slice(start, end).trim();
  return body.length > 0 ? body : undefined;
}
