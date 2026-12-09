/**
 * What a tool call's one-line header says, and how much of its output is shown before the reader
 * asks for more — the arithmetic behind `TranscriptToolCall`, kept out of the component so it can
 * be asserted directly.
 *
 * The shape is Claude Code's own: `Bash(cargo test --workspace)` on the header line, the result
 * indented beneath it under a `⎿` corner, three lines of it, then `… +N lines`. A transcript is
 * mostly tool calls, and the previous rendering spent a bordered card and a pretty-printed JSON
 * block on every one — so a session read as a column of boxes with the conversation lost between
 * them.
 *
 * **This is a separate table from `activity.ts`'s, deliberately, and the difference is the point.**
 * The activity strip is a *live* line that has to stay short enough to sit beside a spinner, so it
 * shows `running pnpm`. This is the permanent record of what ran, where the flags are what
 * distinguish one `cargo test` from the next, so it shows the whole command. Sharing one table
 * would force one of those two to be wrong.
 */

/**
 * Ceiling on a header's argument — **for the arguments whose *end* is the part worth keeping.**
 *
 * A `head` argument is not clipped here at all. The header row is `truncate`d while the block is
 * closed, and CSS cuts the same end this would: so clipping in JavaScript as well only throws away
 * letters the pane had room for. A fixed 60 was a hard ceiling on a `Bash(...)` line however wide
 * the pane got, which is what the reader noticed. Now the pane decides, and a wider pane shows more
 * of the command.
 *
 * A `tail` argument still needs this, because CSS can only cut the end and the end of a path is its
 * filename — the one part that must survive. So the head is dropped here, and what is left is short
 * enough that the ellipsis is rarely reached again from the other side.
 *
 * Generous rather than tight for the same reason as above: it exists to protect the filename, not
 * to bound the line, and the line is bounded by the pane.
 */
const HEADLINE_LIMIT = 96;

/** Which end of the argument matters when it does not fit. */
type Keep = "head" | "tail";

/**
 * Where each tool's headline comes from, and which end survives clipping.
 *
 * Keyed on the vendor's name verbatim — the same reason `activity.ts` gives, and the same reason
 * the display name is the vendor's own rather than Claude Code's relabelling of it. CADRE mirrors
 * Codex as well as Claude, and a rename table would have to answer for a second vendor's tool
 * names to stay honest.
 *
 * `tail` for paths: `…/client/src/App.tsx` still names the file, while a path clipped at the head
 * ends in `packages/client/src/comp…` and names nothing. `head` for commands, where the program
 * and its first arguments are what identify the run.
 */
const HEADLINES: Record<string, { keys: readonly string[]; keep: Keep }> = {
  Bash: { keys: ["command"], keep: "head" },
  PowerShell: { keys: ["command"], keep: "head" },
  run_command: { keys: ["CommandLine", "command"], keep: "head" },
  Read: { keys: ["file_path"], keep: "tail" },
  NotebookRead: { keys: ["file_path"], keep: "tail" },
  read_file: { keys: ["Path", "file_path", "path"], keep: "tail" },
  view_file: { keys: ["AbsolutePath", "Path", "file_path", "path"], keep: "tail" },
  list_dir: { keys: ["DirectoryPath", "Path", "path"], keep: "tail" },
  Edit: { keys: ["file_path"], keep: "tail" },
  MultiEdit: { keys: ["file_path"], keep: "tail" },
  edit_file: { keys: ["Path", "file_path", "path"], keep: "tail" },
  replace_file_content: { keys: ["TargetFile", "Path", "file_path", "path"], keep: "tail" },
  multi_replace_file_content: { keys: ["TargetFile", "Path", "file_path", "path"], keep: "tail" },
  Write: { keys: ["file_path"], keep: "tail" },
  write_file: { keys: ["Path", "file_path", "path"], keep: "tail" },
  write_to_file: { keys: ["TargetFile", "Path", "file_path", "path"], keep: "tail" },
  NotebookEdit: { keys: ["notebook_path", "file_path"], keep: "tail" },
  Grep: { keys: ["pattern"], keep: "head" },
  Glob: { keys: ["pattern"], keep: "head" },
  grep_search: { keys: ["Query", "query", "pattern"], keep: "head" },
  find_by_name: { keys: ["Pattern", "pattern"], keep: "head" },
  WebSearch: { keys: ["query"], keep: "head" },
  search_web: { keys: ["query"], keep: "head" },
  WebFetch: { keys: ["url"], keep: "tail" },
  read_url_content: { keys: ["Url", "url"], keep: "tail" },
  Task: { keys: ["description", "subagent_type"], keep: "head" },
  invoke_subagent: { keys: ["Role", "TypeName"], keep: "head" },
};

/**
 * `limit` code points at most, with an ellipsis on whichever end was cut.
 *
 * Code points rather than UTF-16 units for `activity.ts`'s reason: `slice` at a fixed index can
 * land between the halves of a surrogate pair and leave a lone one, which paints as `�`. Model
 * output contains emoji as a matter of routine.
 */
function clip(text: string, limit: number, keep: Keep): string {
  if (text.length <= limit) return text;
  const points = Array.from(text);
  if (points.length <= limit) return text;
  return keep === "head"
    ? `${points.slice(0, limit - 1).join("")}…`
    : `…${points.slice(points.length - (limit - 1)).join("")}`;
}

/**
 * The argument shown in parentheses after the tool's name, or `undefined` when there is nothing
 * worth putting there.
 *
 * `undefined` rather than a guess: an unknown tool's input is an arbitrary object, and picking a
 * key out of it by shape would put whichever one happened to sort first on the line. The header
 * still draws the tool's name, so nothing is lost but the parentheses.
 */
export function toolHeadline(toolName: string, input: unknown): string | undefined {
  const spec = HEADLINES[toolName];
  if (!spec) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of spec.keys) {
    const value = record[key];
    // Numbers are accepted the way `activity.ts` accepts them; anything structured is not, because
    // `String({})` is `[object Object]` and that is worse than no headline at all.
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value).replace(/\s+/gu, " ").trim();
    if (text.length === 0) continue;
    // Whole, for a `head` argument: the row truncates in CSS and cuts the same end, so the pane is
    // a better judge of how much fits than any constant here. See `HEADLINE_LIMIT`.
    return spec.keep === "head" ? text : clip(text, HEADLINE_LIMIT, "tail");
  }
  return undefined;
}

/**
 * The tools whose headline argument **is a file**, and which key it is under.
 *
 * A subset of {@link HEADLINES} rather than a flag on it, because "clipped from the tail" and "is a
 * path" are not the same claim: `WebFetch` is clipped from the tail for the same display reason and
 * is a URL. Only the tools listed here get a link, and each is one whose vendor schema says the
 * value is a path — so nothing here is inferred from the shape of a string.
 */
const FILE_KEYS: Record<string, readonly string[]> = {
  Read: ["file_path"],
  NotebookRead: ["file_path"],
  read_file: ["Path", "file_path", "path"],
  view_file: ["AbsolutePath", "Path", "file_path", "path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  edit_file: ["Path", "file_path", "path"],
  replace_file_content: ["TargetFile", "Path", "file_path", "path"],
  multi_replace_file_content: ["TargetFile", "Path", "file_path", "path"],
  Write: ["file_path"],
  write_file: ["Path", "file_path", "path"],
  write_to_file: ["TargetFile", "Path", "file_path", "path"],
  NotebookEdit: ["notebook_path", "file_path"],
};

/**
 * The file a tool call names, **unclipped**, or `undefined` when it names none.
 *
 * Separate from {@link toolHeadline} because the two want different things from the same value: the
 * headline is cut to fit a row, and a path with its head cut off is not a path any more. The
 * headline stays the label; this is what the label points at.
 */
export function toolFilePath(toolName: string, input: unknown): string | undefined {
  const keys = FILE_KEYS[toolName];
  if (!keys) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

/**
 * A tool result as the text to show under the header.
 *
 * A string passes through; anything else is pretty-printed. Empty means "nothing to draw" — which
 * is *not* the same as "still running", a distinction the component makes from `result === undefined`
 * before it gets here.
 */
export function resultText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output == null) return "";
  if (Array.isArray(output) ? output.length === 0 : Object.keys(output as object).length === 0) {
    return "";
  }
  const json = JSON.stringify(output, null, 2);
  return typeof json === "string" ? json : "";
}

/**
 * A tool result as the rows to draw under the header.
 *
 * **This used to be `previewLines`, taking a limit and reporting how many it held back.** Both halves
 * of that are gone with the three-line preview: a closed call now draws no output at all
 * (requirement 7), so there is no partial view for a `… +N lines` control to complete, and the only
 * caller wants every line. A "preview" that never previews anything is worse than no abstraction —
 * the next reader has to work out that the limit is unreachable.
 *
 * What survives is the part that was always doing real work, and both pieces are load-bearing:
 *
 * - **`\r\n` as well as `\n`.** A Windows tool's output arrives with its carriage returns intact, and
 *   a stray `\r` at the end of every line paints as a stray glyph in a monospace block.
 * - **The trailing newline is dropped.** Nearly every tool writes one, and keeping it would put an
 *   empty row under every single result.
 */
export function outputLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/gu, "\n").replace(/\n+$/u, "").split("\n");
}
