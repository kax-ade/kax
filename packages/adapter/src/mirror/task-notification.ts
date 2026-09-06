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

/** Each field present when its tag is; `undefined` when no tag is. */
export function taskNotificationFields(detail: string): TaskNotificationFields | undefined {
  const out: TaskNotificationFields = {};
  let any = false;
  for (const [tag, key] of TAGS) {
    const body = tagBody(detail, tag);
    if (body === undefined) continue;
    out[key] = body;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * The trimmed text between the first `<tag>` and the `</tag>` after it. First occurrence wins,
 * which is the notification's own: Claude writes its tags before any quoted `<result>`.
 */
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
