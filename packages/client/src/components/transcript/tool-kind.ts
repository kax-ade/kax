/**
 * What kind of tool a call is, what its one-line header says, and how it ended — for both vendors.
 *
 * Pure, so the arithmetic under `ToolCall.tsx` and `ToolRun.tsx` can be asserted directly.
 *
 * The header follows Codex's desktop design (#1029): a kind icon, a past-tense verb, and the thing the
 * call acted on — `Ran cargo test --workspace`, `Read …/client/src/App.tsx`, `Called github.search`.
 * The verb is what a reader scans for; the tool's vendor name (`Bash`, `exec_command`,
 * `commandExecution`) is an implementation detail, and it stays on screen in the expanded card.
 *
 * **Keyed on the vendor's name verbatim**, as `tool-line.ts` is, and for its reason: CADRE mirrors
 * Claude and Codex, and each spells a shell call differently — `Bash` (Claude), `exec_command` and
 * `shell` (the Codex rollout), `commandExecution` (the Codex app-server). A name this table does not
 * know is `other`, drawn as `Used <name>`, which is honest rather than a guess.
 */
import { resultText, toolFilePath, toolHeadline } from "./tool-line.js";
import { codexExecCalls, codexExecOutput, codexExecResults } from "./codexExec.js";
import { codexExecOperations, shellScript, unwrapPowerShell } from "./codexCommands.js";
import { writeChangeKind } from "../../diff/fileEdits.js";

/** Which icon a call draws. One per row of the brief: shell, file read, edit, search, web, MCP, subagent. */
export type ToolKind = "shell" | "read" | "edit" | "search" | "web" | "mcp" | "agent" | "other";

/**
 * The verb in the header, as a catalogue key under `session.tool.verb` (done) and
 * `session.tool.verbRunning` (in flight). A key rather than the word, so zh-CN can say it its own way.
 */
export type ToolVerb =
  | "ran"
  | "read"
  | "viewed"
  | "edited"
  | "created"
  | "deleted"
  | "wrote"
  | "searched"
  | "searchedWeb"
  | "fetched"
  | "called"
  | "delegated"
  | "used";

export interface ToolDescription {
  /** Operations contained in a Codex exec wrapper, sharing its original call and result. */
  activities?: readonly ToolDescription[];
  kind: ToolKind;
  verb: ToolVerb;
  /** A JavaScript tool's supplied title replaces the verb and target in its row. */
  title?: string;
  script?: true;
  /**
   * What the call acted on, whole: the command, the path, the query. `undefined` when there is
   * nothing worth naming. The header truncates it in CSS while collapsed and shows it in full on
   * hover (`title`) and inside the expanded card.
   */
  target?: string;
  /**
   * Which end to keep when the target does not fit. A path keeps its tail (the filename); a command
   * keeps its head (the program and its first flags).
   */
  keep: "head" | "tail";
  /** The full command line, for a shell call — drawn as `$ command` in the card. */
  command?: string;
  /** The file the call names, unclipped, for a call whose schema says the value is a path. */
  filePath?: string;
  /**
   * Every file the call touches, when there can be more than one — an `apply_patch` names each file
   * it updates. Absent for a single-file call, whose one file is `filePath`. Read by `summarizeRun`,
   * which counts a group's *files* rather than its calls (#1094).
   */
  files?: readonly string[];
  fileChanges?: readonly { path: string; verb: "edited" | "created" | "deleted" }[];
}

/** Tools that run a command. Claude, Codex (rollout & app-server), and Antigravity. */
const SHELL = new Set([
  "Bash",
  "PowerShell",
  "BashOutput",
  "exec_command",
  "shell",
  "shell_command",
  "local_shell",
  "commandExecution",
  "run_command",
]);
const READ = new Set(["Read", "NotebookRead", "LS", "read_file", "view_file", "list_dir"]);
const EDIT = new Set(["Edit", "MultiEdit", "NotebookEdit", "apply_patch", "fileChange", "edit_file", "replace_file_content", "multi_replace_file_content"]);
const WRITE = new Set(["Write", "write_file", "write_to_file"]);
const SEARCH = new Set(["Grep", "Glob", "tool_search", "grep_search", "find_by_name"]);
const WEB_SEARCH = new Set(["WebSearch", "web_search", "search_web"]);
const WEB_FETCH = new Set(["WebFetch", "read_url_content"]);
/** Subagent launches. `Task`/`Agent` are Claude's, `spawn_agent` is Codex's, `invoke_subagent` is Antigravity's. */
const AGENT = new Set(["Task", "Agent", "spawn_agent", "invoke_subagent"]);

function record(input: unknown): Record<string, unknown> | undefined {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  if (typeof value === "number") return String(value);
  return undefined;
}

/**
 * The command a shell call ran, as one string.
 *
 * `command` is a string for Claude and for `commandExecution`, but the Codex `shell` tool takes an
 * **argv array** (`["bash", "-lc", "cargo test"]`); `exec_command` uses `cmd`. For a `bash -lc`
 * wrapper the script is what the reader wants, so the wrapper is peeled off.
 */
function commandOf(input: unknown, native: boolean): string | undefined {
  if (typeof input === "string") return text(input);
  const fields = record(input);
  if (!fields) return undefined;
  const value = fields["command"] ?? fields["cmd"] ?? fields["CommandLine"];
  if (Array.isArray(value)) {
    const argv = value.filter((part): part is string => typeof part === "string");
    return text(shellScript(argv) ?? argv.map(quoteArg).join(" "));
  }
  const command = text(value);
  return command !== undefined && native ? unwrapPowerShell(command) : command;
}

/**
 * One argv element as a POSIX shell would need it written, so the `$ command` line is the invocation
 * that ran and not a different one: `["printf", "%s", "a b"]` is `printf %s 'a b'`, not three words.
 */
function quoteArg(arg: string): string {
  if (arg.length > 0 && /^[\w@%+=:,./-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/gu, `'\\''`)}'`;
}

/**
 * The input keys that *are* the command, left out of the card's parameters block. `commandActions`
 * is Codex's parse of that same command — already said by the header's verb — and `cwd` is where it
 * ran, kept for resolving paths; neither is a parameter a reader set.
 */
const COMMAND_KEYS = new Set(["command", "cmd", "CommandLine", "commandActions", "cwd"]);

/**
 * A shell call's other parameters — `workdir`, `timeout`, `env`, `description` — or `undefined`
 * when the command is all there is. The card draws `$ command` and then these, so nothing the old
 * JSON block showed is lost.
 */
export function shellParameters(input: unknown): Record<string, unknown> | undefined {
  const fields = record(input);
  if (!fields) return undefined;
  const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => !COMMAND_KEYS.has(key)));
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/** The first file an `apply_patch` body touches, plus how many more, e.g. `src/a.ts (+2)`. */
function patchTarget(input: unknown): Partial<ToolDescription> {
  const body = typeof input === "string" ? input : text(record(input)?.["input"] ?? record(input)?.["patch"]);
  if (body === undefined) return {};
  const fileChanges = [...body.matchAll(/^\*\*\* (Update|Add|Delete) File: (.+)$/gmu)].map((match) => ({
    path: match[2]!.trim(), verb: match[1] === "Add" ? "created" as const : match[1] === "Delete" ? "deleted" as const : "edited" as const,
  }));
  const files = fileChanges.map((file) => file.path);
  if (files.length === 0) return {};
  const first = files[0]!;
  return {
    target: files.length > 1 ? `${first} (+${files.length - 1})` : first,
    filePath: first,
    fileChanges,
    ...(files.length > 1 ? { files } : {}),
  };
}

/**
 * Every path a Codex app-server `fileChange` touches — `{ changes: [{ path, … }] }`, one entry per file
 * (see `codex_app_server/normalize.rs`). Only `files`, so a group's header counts them (#1094); the row
 * itself draws what it always has.
 */
function changedFiles(toolName: string, input: unknown, result?: unknown): Partial<ToolDescription> {
  if (toolName !== "fileChange") return {};
  const changes = record(result)?.["changes"] ?? record(input)?.["changes"];
  if (!Array.isArray(changes)) return {};
  const files = changes.map((change) => text(record(change)?.["path"])).filter((path): path is string => path !== undefined);
  if (files.length === 0) return {};
  // Named like an `apply_patch` row, and like a Claude `Edit`: the first file, then how many more.
  const first = files[0]!;
  const fileChanges = changes.flatMap((change) => {
    const value = record(change);
    const path = text(value?.path);
    const kind = record(value?.kind)?.type;
    return path === undefined ? [] : [{ path, verb: kind === "add" ? "created" as const : kind === "delete" ? "deleted" as const : "edited" as const }];
  });
  return { target: files.length > 1 ? `${first} (+${files.length - 1})` : first, filePath: first, fileChanges, ...(files.length > 1 ? { files } : {}) };
}

/** `mcp__server__tool` → `server.tool`. The double underscore is the separator both vendors use. */
function mcpTarget(name: string): string | undefined {
  const rest = name.slice("mcp__".length);
  const cut = rest.indexOf("__");
  if (cut <= 0) return text(rest);
  return `${rest.slice(0, cut)}.${rest.slice(cut + 2)}`;
}

/**
 * A Codex command the vendor itself classified as **one** read, search or listing — drawn the way
 * Claude's `Read`, `Grep` and `LS` are, rather than as `Ran sed -n '1,200p' …`.
 *
 * `commandActions` is Codex's own parse of the command (`codex_app_server/normalize.rs` forwards it,
 * and the rollout's `parsed_cmd` is renamed to it), so this classifies nothing by guessing at a
 * command line. Only a command that is *exactly one* action qualifies: `cat a && rm b` parses as a
 * read and an unknown, and calling that a read would hide the deletion. The `$ command` line is kept
 * in the card either way, so the reader still sees what actually ran.
 */
function commandAction(input: unknown, command: string | undefined): ToolDescription | undefined {
  const actions = record(input)?.["commandActions"];
  if (!Array.isArray(actions) || actions.length !== 1) return undefined;
  const action = record(actions[0]);
  const shell = command === undefined ? {} : { command };
  switch (action?.["type"]) {
    case "read": {
      const path = text(action["path"]);
      if (path === undefined) return undefined;
      // The header says the path as Codex wrote it; the link goes to the file the command read,
      // which for a relative path is under the command's own `cwd` — not necessarily the session's.
      const filePath = underCwd(path, text(record(input)?.["cwd"]));
      return { kind: "read", verb: "read", keep: "tail", target: path, filePath, ...shell };
    }
    case "search": {
      // The query, as a `Grep` row names its pattern; the path searched is in the `$ command` line.
      const target = text(action["query"]) ?? command;
      return { kind: "search", verb: "searched", keep: "head", ...(target ? { target } : {}), ...shell };
    }
    case "listFiles": {
      const target = text(action["path"]) ?? command;
      return { kind: "search", verb: "searched", keep: "tail", ...(target ? { target } : {}), ...shell };
    }
    default:
      return undefined;
  }
}

/**
 * `path` resolved against `cwd` when it is relative and a `cwd` is known; otherwise as it is. Absolute
 * means a POSIX root, a Windows drive or UNC root, or `~` — the spellings a link can already follow.
 */
function underCwd(path: string, cwd: string | undefined): string {
  if (cwd === undefined || /^(?:[/\\~]|[A-Za-z]:[/\\])/u.test(path)) return path;
  const base = cwd.replace(/[/\\]+$/u, "");
  const rest = path.replace(/^\.[/\\]/u, "");
  return `${base}${base.includes("\\") && !base.includes("/") ? "\\" : "/"}${rest}`;
}

/** What a web search was for: Claude's `query`, or a Codex action's `query`, `queries` or `url`. */
function webTarget(fields: Record<string, unknown> | undefined): string | undefined {
  const queries = fields?.["queries"];
  const first = Array.isArray(queries) ? text(queries[0]) : undefined;
  return text(fields?.["query"]) ?? first ?? text(fields?.["url"]);
}

/** Classify one call. `input` is the parsed `argsText` — an object, a string, or `undefined`. */
export function describeTool(toolName: string, input: unknown, providerMetadata?: unknown, result?: unknown): ToolDescription {
  const name = toolName.startsWith("functions.") ? toolName.slice("functions.".length) : toolName;
  if (name === "exec") {
    // `write_stdin` only polls the process started by the preceding command. ChatGPT's command
    // activity keeps that polling output in the command's one result instead of showing a second
    // "Checked command output" row, so keep it in the wrapper card's combined output only.
    const activities = codexExecOperations(input, providerMetadata)
      .filter((call) => call.name.replace(/^functions\./u, "") !== "write_stdin")
      .map((call) => describeDirectTool(
        call.name.startsWith("functions.") ? call.name.slice("functions.".length) : call.name, call.input,
      ));
    if (activities.length > 0) {
      // The card retains the entire wrapper rather than presenting a nested command as its input.
      return { ...activities[0]!, command: undefined, activities };
    }
  }
  const acpKind = text(record(record(providerMetadata)?.["cadre"])?.["acpKind"]);
  return describeDirectTool(name, input, result, acpKind);
}

function describeDirectTool(toolName: string, input: unknown, result?: unknown, acpKind?: string): ToolDescription {
  const fields = record(input);
  if (toolName === "js" || /^mcp__.+__js$/u.test(toolName)) {
    const title = text(fields?.title);
    return { kind: "shell", verb: "ran", keep: "head", script: true,
      ...(title === undefined ? { target: "JavaScript" } : { title }) };
  }
  if (SHELL.has(toolName)) {
    const command = commandOf(input, toolName === "commandExecution");
    const classified = commandAction(input, command);
    if (classified) return classified;
    return { kind: "shell", verb: "ran", keep: "head", ...(command ? { target: command, command } : {}) };
  }
  if (toolName === "view_image") {
    const path = text(fields?.["path"]);
    return { kind: "read", verb: "viewed", keep: "tail", ...(path ? { target: path, filePath: path } : {}) };
  }
  if (toolName === "apply_patch") return { kind: "edit", verb: "edited", keep: "tail", ...patchTarget(input) };
  if (toolName.startsWith("mcp__")) {
    const target = mcpTarget(toolName);
    return { kind: "mcp", verb: "called", keep: "head", ...(target ? { target } : {}) };
  }
  if (toolName === "call_mcp_tool") {
    const server = text(fields?.["ServerName"]);
    const tool = text(fields?.["ToolName"]);
    const target = server && tool ? `${server}.${tool}` : tool ?? server;
    return { kind: "mcp", verb: "called", keep: "head", ...(target ? { target } : {}) };
  }
  if (toolName === "list_resources" || toolName === "read_resource") {
    const server = text(fields?.["ServerName"]);
    const target = server ? `${server}.${toolName}` : toolName;
    return { kind: "mcp", verb: "called", keep: "head", target };
  }
  const filePath = toolFilePath(toolName, input);
  const headline = toolHeadline(toolName, input);
  const target = filePath ?? headline ?? text(fields?.["path"]);
  const base = { ...(target ? { target } : {}), ...(filePath ? { filePath } : {}) };
  if (READ.has(toolName)) return { kind: "read", verb: "read", keep: "tail", ...base };
  if (WRITE.has(toolName)) {
    const verb = writeChangeKind(input, record(result) ?? { output: resultText(result) }) === "added" ? "created" : "edited";
    return { kind: "edit", verb, keep: "tail", ...base };
  }
  if (EDIT.has(toolName)) return { kind: "edit", verb: "edited", keep: "tail", ...base, ...changedFiles(toolName, input, result) };
  if (SEARCH.has(toolName)) return { kind: "search", verb: "searched", keep: "head", ...base };
  if (WEB_SEARCH.has(toolName)) {
    const query = target ?? webTarget(fields);
    return { kind: "web", verb: "searchedWeb", keep: "head", ...(query ? { target: query } : {}) };
  }
  if (WEB_FETCH.has(toolName)) return { kind: "web", verb: "fetched", keep: "tail", ...base };
  if (AGENT.has(toolName)) {
    const task = target ?? text(fields?.["Role"]) ?? text(fields?.["description"]) ?? text(fields?.["message"]) ?? text(fields?.["agent_type"]) ?? text(fields?.["TypeName"]);
    return { kind: "agent", verb: "delegated", keep: "head", ...(task ? { target: task } : {}) };
  }
  const fromAcp = describeAcpKind(acpKind, toolName, input, fields);
  if (fromAcp) return fromAcp;
  // An unknown tool is named by its vendor name, so the header still says *which* tool ran.
  return { kind: "other", verb: "used", keep: "head", target: toolName };
}

function describeAcpKind(
  acpKind: string | undefined,
  toolName: string,
  input: unknown,
  fields: Record<string, unknown> | undefined,
): ToolDescription | undefined {
  if (!acpKind) return undefined;
  const path = text(fields?.["Path"] ?? fields?.["file_path"] ?? fields?.["path"]);
  switch (acpKind) {
    case "execute": {
      const command = commandOf(input, false);
      return { kind: "shell", verb: "ran", keep: "head", ...(command ? { target: command, command } : { target: toolName }) };
    }
    case "read":
      return { kind: "read", verb: "read", keep: "tail", target: path ?? toolName, ...(path ? { filePath: path } : {}) };
    case "edit":
    case "move":
      return { kind: "edit", verb: "edited", keep: "tail", target: path ?? toolName, ...(path ? { filePath: path } : {}) };
    case "delete":
      return { kind: "edit", verb: "deleted", keep: "tail", target: path ?? toolName, ...(path ? { filePath: path } : {}) };
    case "search": {
      const query = text(fields?.["query"] ?? fields?.["pattern"]);
      return { kind: "search", verb: "searched", keep: "head", target: query ?? toolName };
    }
    case "fetch": {
      const url = text(fields?.["url"]);
      return { kind: "web", verb: "fetched", keep: "tail", target: url ?? toolName };
    }
    default:
      return undefined;
  }
}

/** How a call ended, as far as the transcript can tell. */
export interface ToolOutcome {
  /** No result yet: the call is in flight (`result === undefined` is the library's spelling). */
  running: boolean;
  /** The vendor said it failed, or it reported a non-zero exit code. */
  failed: boolean;
  /** The process's exit code, when the wire or the output carried one. */
  exitCode?: number;
  /** Wall-clock time the call took, when known. */
  durationMs?: number;
  /**
   * The output to draw, with any vendor bookkeeping header taken off. See {@link parseShellOutput}.
   */
  output: string;
}

/**
 * Strip the bookkeeping a vendor puts in front of a shell result, and keep what it said.
 *
 * Two shapes, both read off real transcripts on 2026-09-28:
 *
 * - **Claude Code**, on a failing `Bash`: `Exit code 1\n<stderr>`. The result carries no structured
 *   exit code, so this first line is the only place it appears.
 * - **Codex `exec_command`**, on every call: a block of `Key: value` lines — `Chunk ID`, `Wall time:
 *   0.0000 seconds`, `Process exited with code 0`, `Original token count` — then `Output:` and the
 *   real output. Without this, the first five lines of every Codex result were the same machinery.
 *
 * Only a header that matches exactly is stripped; anything else passes through unchanged.
 */
export function parseShellOutput(
  output: string,
  isError: boolean,
): { output: string; exitCode?: number; durationMs?: number; failed?: boolean; processSessionId?: string } {
  // Only on a result the vendor marked as failed: a successful command may print these words itself.
  const claude = isError ? /^Exit code (-?\d+)(?:\r?\n|$)/u.exec(output) : null;
  if (claude) return { output: output.slice(claude[0].length), exitCode: Number(claude[1]) };
  const marker = /(^|\n)(?:Final output|Output):(?:\r?\n|$)/u.exec(output);
  if (marker && marker.index < 400) {
    const head = output.slice(0, marker.index);
    const lines = head.split(/\r?\n/u).filter((line) => line.length > 0);
    // Every line before `Output:` has to be one of the fields Codex writes, whole, or this is
    // somebody's real output that happens to contain the word — `Error: failed\nOutput:\n…` from a
    // build tool must survive intact.
    if (lines.length > 0 && lines.every((line) => CODEX_HEADER.some((pattern) => pattern.test(line)))) {
      const exit = /^(?:Process exited with code|Exit code:) (-?\d+)$/mu.exec(head);
      const process = /^Process running with session ID (\d+)$/mu.exec(head);
      // A cell that failed reports no exit code, only that it failed — so it is said as that, not
      // as an invented number.
      const scriptFailed = /^Script failed$/mu.test(head);
      const wall = /^Wall time:? ([\d.]+) seconds$/mu.exec(head);
      return {
        output: output.slice(marker.index + marker[0].length),
        ...(exit ? { exitCode: Number(exit[1]) } : scriptFailed ? { failed: true } : {}),
        ...(process && !exit ? { processSessionId: process[1]! } : {}),
        ...(wall ? { durationMs: Math.round(Number(wall[1]) * 1000) } : {}),
      };
    }
  }
  const agy = parseAntigravityOutput(output);
  if (agy) return agy;
  return { output };
}

/**
 * Strip Antigravity's leading `Created At:` / `Completed At:` / `Duration:` bookkeeping lines.
 */
function stripAntigravityHeader(raw: string): { rest: string; durationMs?: number; stripped: boolean } {
  let rest = raw;
  let createdMs: number | undefined;
  let completedMs: number | undefined;
  let stripped = false;
  while (true) {
    const nl = rest.indexOf("\n");
    const line = (nl === -1 ? rest : rest.slice(0, nl)).replace(/\r$/u, "");
    const after = nl === -1 ? "" : rest.slice(nl + 1);
    if (line.startsWith("Created At: ")) {
      const ms = Date.parse(line.slice("Created At: ".length).trim());
      if (Number.isFinite(ms)) {
        createdMs ??= ms;
        stripped = true;
        rest = after;
        continue;
      }
    } else if (line.startsWith("Completed At: ")) {
      const ms = Date.parse(line.slice("Completed At: ".length).trim());
      if (Number.isFinite(ms)) {
        completedMs = ms;
        stripped = true;
        rest = after;
        continue;
      }
    } else if (stripped && line.startsWith("Duration: ")) {
      rest = after;
      continue;
    }
    break;
  }
  const durationMs =
    createdMs !== undefined && completedMs !== undefined && completedMs >= createdMs
      ? completedMs - createdMs
      : undefined;
  return { rest, ...(durationMs !== undefined ? { durationMs } : {}), stripped };
}

/**
 * Extract the task id from an Antigravity backgrounded-tool result:
 * `Tool is running as a background task with task id: <id>`.
 */
export function extractAntigravityBackgroundTaskId(raw: string): string | undefined {
  const { rest } = stripAntigravityHeader(raw);
  const nl = rest.indexOf("\n");
  const first = (nl === -1 ? rest : rest.slice(0, nl)).replace(/\r$/u, "");
  const match = /^Tool is running as a background task with task id:\s*(\S+)$/u.exec(first);
  return match?.[1];
}

/**
 * Strip Antigravity's `Created At:` / `Completed At:` bookkeeping prefix and `run_command`'s
 * `Command exited with code N.` envelope when reading un-normalized or archived tool output.
 */
function parseAntigravityOutput(
  raw: string,
): { output: string; exitCode?: number; durationMs?: number } | undefined {
  const { rest, durationMs, stripped } = stripAntigravityHeader(raw);
  const direct = parseAntigravityCommandExit(rest);
  if (direct) {
    return {
      output: direct.output,
      exitCode: direct.exitCode,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }
  if (rest.startsWith("The tool's output was truncated due to being too long.")) {
    const marker = "Here is a preview with the middle of the output truncated:";
    const idx = rest.indexOf(marker);
    if (idx !== -1) {
      const afterMarker = rest.slice(idx + marker.length).replace(/^\r?\n/u, "");
      const nested = parseAntigravityCommandExit(afterMarker);
      if (nested) {
        const prefix = rest.slice(0, idx + marker.length);
        return {
          output: nested.output.length > 0 ? `${prefix}\n${nested.output}` : prefix,
          exitCode: nested.exitCode,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
    }
  }
  if (!stripped) return undefined;
  return { output: rest, ...(durationMs !== undefined ? { durationMs } : {}) };
}

export function parseAntigravityCommandExit(raw: string): { exitCode: number; output: string } | undefined {
  const nl = raw.indexOf("\n");
  const first = (nl === -1 ? raw : raw.slice(0, nl)).replace(/\r$/u, "");
  const match = /^Command exited with code (-?\d+)\.$/u.exec(first);
  if (!match) return undefined;
  const exitCode = Number(match[1]);
  const afterFirst = nl === -1 ? "" : raw.slice(nl + 1);
  const afterBlank = afterFirst.replace(/^\r?\n/u, "");
  if (afterBlank.trim() === "" || afterBlank.trim() === "No output from the command.") {
    return { exitCode, output: "" };
  }
  const outHeader = /^Command output:(?:\r?\n|$)/u.exec(afterBlank);
  if (outHeader) return { exitCode, output: afterBlank.slice(outHeader[0].length) };
  return undefined;
}

/**
 * The bookkeeping lines Codex writes above a result's `Output:`, each matched whole. Two generations
 * of the format: `exec_command`'s (`Chunk ID`, `Process exited with code N`) and the older
 * `shell`/`shell_command` one (`Exit code: N`), both read off real rollouts and the adapter's fixtures.
 */
const CODEX_HEADER: readonly RegExp[] = [
  /^Chunk ID: \S+$/u,
  /^Wall time:? [\d.]+ seconds$/u,
  /^Process exited with code -?\d+$/u,
  /^Process running with session ID \S+$/u,
  /^Original token count: \d+$/u,
  /^Total output lines: \d+$/u,
  /^Exit code: -?\d+$/u,
  // Code mode's own cell (`exec`): every result opens with one of these, then `Wall time`. Measured
  // over 5,642 cell results on 2026-10-13: completed 5,550, failed 77, still running 15.
  /^Script (?:completed|failed)$/u,
  /^Script running with cell ID \S+$/u,
];

/** The CADRE-owned metadata the converter hangs on a call part. See `convert.ts`. */
export interface ToolCallMeta {
  exitCode?: number;
  /** The vendor's own measure of the call, off the wire. */
  durationMs?: number;
  /** The gap between the call's and the result's event stamps: an estimate, used last. */
  elapsedMs?: number;
}

/** Read {@link ToolCallMeta} off a part's `providerMetadata`, tolerating anything else there. */
export function toolCallMeta(providerMetadata: unknown): ToolCallMeta {
  const cadre = record(record(providerMetadata)?.["cadre"]);
  if (!cadre) return {};
  const exitCode = cadre["exitCode"];
  const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const durationMs = cadre["durationMs"];
  const elapsedMs = cadre["elapsedMs"];
  return {
    ...(typeof exitCode === "number" && Number.isInteger(exitCode) ? { exitCode } : {}),
    ...(ms(durationMs) ? { durationMs } : {}),
    ...(ms(elapsedMs) ? { elapsedMs } : {}),
  };
}

/**
 * The outcome of one call, from its part's fields. Shared by the row and by the run header, so the
 * two cannot disagree about whether something failed.
 */
export function toolOutcome(
  kind: ToolKind,
  result: unknown,
  isError: boolean | undefined,
  providerMetadata: unknown,
  toolName?: string,
): ToolOutcome {
  let structured = record(result);
  if (!structured && typeof result === "string") {
    try { structured = record(JSON.parse(codexExecOutput(result))); } catch { /* Plain output stays verbatim. */ }
  }
  // Codex wrappers serialize the host command result, including its measured wall time.
  const commandResult = typeof structured?.chunk_id === "string" && typeof structured.output === "string"
    && typeof structured.wall_time_seconds === "number" && Number.isFinite(structured.wall_time_seconds)
    && structured.wall_time_seconds >= 0 ? structured : undefined;
  const raw = commandResult ? commandResult.output as string : resultText(result);
  const meta = toolCallMeta(providerMetadata);
  // Codex's header block is matched field by field, so it is safe to look for on any call — an
  // `apply_patch` result carries one too. Claude's bare `Exit code N` line is only a shell's.
  const nativeOutput = (providerMetadata as { cadre?: { nativeOutput?: unknown } } | undefined)?.cadre?.nativeOutput === true;
  const parsed = nativeOutput ? { output: raw } : parseShellOutput(raw, kind === "shell" && isError === true);
  const exit = commandResult?.exit_code;
  const exitCode = meta.exitCode ?? (typeof exit === "number" && Number.isInteger(exit) ? exit : undefined) ?? parsed.exitCode;
  const durationMs = meta.durationMs ?? (commandResult ? Math.round((commandResult.wall_time_seconds as number) * 1000) : undefined) ?? parsed.durationMs ?? meta.elapsedMs;
  const agyBackgroundRunning = !nativeOutput && toolName === "run_command"
    && extractAntigravityBackgroundTaskId(raw) !== undefined;
  const running = result === undefined || (exitCode === undefined && !isError
    && (commandResult?.session_id !== undefined || parsed.processSessionId !== undefined || agyBackgroundRunning));
  return {
    running,
    // A parsed "Script failed" only when nothing better is known: an exit code off the wire or out of
    // the header outranks a line that output could have printed itself.
    failed: !running && (isError === true || (exitCode === undefined ? parsed.failed === true : exitCode !== 0)),
    output: parsed.output,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/**
 * A duration for the footer: `850ms`, `4.2s`, `3m 05s`. `undefined` below 1ms, where there is
 * nothing to report (a replayed batch whose events share one timestamp).
 */
export function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/**
 * Whether output is long enough to be capped behind a "Show full output" control. Measured in
 * lines and characters rather than pixels, because jsdom has no layout and the cap has to be
 * testable; the CSS cap (`max-h`) is what bounds it on screen either way.
 */
export const OUTPUT_CAP_LINES = 12;
export const OUTPUT_CAP_CHARS = 1_600;

export function isLongOutput(output: string): boolean {
  if (output.length > OUTPUT_CAP_CHARS) return true;
  let lines = 1;
  for (let index = 0; index < output.length; index += 1) {
    if (output.charCodeAt(index) === 10) lines += 1;
    if (lines > OUTPUT_CAP_LINES) return true;
  }
  return false;
}

/**
 * The target as the collapsed header draws it.
 *
 * CSS `truncate` can only cut the **end** of a line, which is right for a command and wrong for a
 * path: `packages/client/src/comp…` names nothing. So a `tail` target is clipped here from the head,
 * to a length the pane rarely has to cut again, and the full value stays in the `title` and the card.
 * Code points rather than UTF-16 units, so an emoji is never split into a lone surrogate.
 */
export const TAIL_LIMIT = 80;

export function headerTarget(description: ToolDescription): string | undefined {
  const { target, keep } = description;
  if (target === undefined) return undefined;
  if (description.filePath !== undefined && description.files === undefined) return description.filePath.split(/[/\\]/u).pop() || target;
  const flat = target.replace(/\s+/gu, " ");
  if (keep === "head" || flat.length <= TAIL_LIMIT) return flat;
  const points = Array.from(flat);
  return points.length <= TAIL_LIMIT ? flat : `…${points.slice(points.length - (TAIL_LIMIT - 1)).join("")}`;
}

/** A tool-call part as `summarizeRun` reads it: structurally, like the selectors in `rounds.ts`. */
interface RawToolPart {
  toolName?: unknown;
  argsText?: unknown;
  result?: unknown;
  isError?: unknown;
  providerMetadata?: unknown;
}

/** What a run's group header needs to know about the calls under it. */
export interface RunSummary {
  /** Number of operations, including those inside a wrapper call. */
  count: number;
  /**
   * How many calls of each **verb** the run holds (#1094) — the same verb each call's own row shows,
   * so the header and the rows under it never disagree about what happened. Keyed on the verb rather
   * than on `ToolKind` because a kind is coarser than what a reader needs: `edit` covers `wrote` as
   * well as `edited`, and `web` covers a fetch as well as a search, so a kind-keyed header would call
   * two `WebFetch` calls "2 web searches". A verb that is absent is **absent**, not zero: the header
   * names only what happened, and a zero entry would be a phrase about nothing.
   */
  counts: Partial<Record<ToolVerb, number>>;
  /** First appearance of each verb in the group, for mixed-summary ordering. */
  order?: readonly ToolVerb[];
  /** Every call ran a command, so the header can say "commands" rather than "tools". */
  allShell: boolean;
  /** Some call has no result yet. */
  inFlight: boolean;
  /** Some call failed — by the vendor's flag or by a non-zero exit code. */
  failed: boolean;
}

/**
 * The order a run's groups are named in when their counts tie.
 *
 * Fixed, rather than "however the calls arrived": {@link runGroups} sorts by size, and a tie broken by
 * arrival would make the same set of calls read two ways depending on the order they streamed in.
 * The header is a function of the counts and nothing else.
 */
export const VERB_ORDER: readonly ToolVerb[] = [
  "ran",
  "read",
  "viewed",
  "edited",
  "created",
  "deleted",
  "wrote",
  "searched",
  "searchedWeb",
  "fetched",
  "called",
  "delegated",
  "used",
];

/**
 * How many groups a header names before it summarises the rest.
 *
 * Two, because the header is one line and its job is to say what the burst *was*: "Ran 3 commands,
 * edited 2 files" is a sentence, and a comma-separated list of five is a table. The remainder is counted
 * rather than dropped — see {@link runGroups}.
 */
export const RUN_SUMMARY_CAP = 2;

/** A run's groups, in first-appearance order, and how many did not fit on the header's line. */
export interface RunGroups {
  /** The groups to name. At most {@link RUN_SUMMARY_CAP}, which is all of them for a uniform run. */
  groups: { verb: ToolVerb; count: number }[];
  /** How many groups are left unnamed. `0` when every group is named. */
  more: number;
}

/**
 * Which groups a run's header names, and in what order.
 *
 * **First appearance decides the order.** The sentence follows the operations the reader sees, and a
 * later call of an existing verb cannot move that verb's clause while a turn streams.
 */
export function runGroups({ counts, order = VERB_ORDER }: RunSummary): RunGroups {
  const seen = new Set<ToolVerb>();
  const completeOrder = [...order, ...VERB_ORDER].filter((verb) => !seen.has(verb) && seen.add(verb));
  const present = completeOrder.filter((verb) => (counts[verb] ?? 0) > 0)
    .map((verb) => ({ verb, count: counts[verb]! }));
  return { groups: present.slice(0, RUN_SUMMARY_CAP), more: Math.max(0, present.length - RUN_SUMMARY_CAP) };
}

/**
 * The verbs whose header phrase counts **files** ("Edited 2 files"), so two calls on one file are one.
 *
 * Counting calls would make "Edited 2 files" out of two edits to the same file, and "Edited 1 file"
 * out of one `apply_patch` across three. A call whose path is unknown still counts once, as a file of
 * its own: under-reporting what a run touched is worse than a count that cannot dedupe one call.
 */
const FILE_VERBS: ReadonlySet<ToolVerb> = new Set(["read", "viewed", "edited", "created", "deleted", "wrote"]);

export function summarizeRun(parts: readonly unknown[]): RunSummary {
  const counts: Partial<Record<ToolVerb, number>> = {};
  const files = new Map<ToolVerb, Set<string>>();
  let allShell = parts.length > 0;
  let inFlight = false;
  let failed = false;
  let count = 0;
  const order: ToolVerb[] = [];
  for (const [index, part] of parts.entries()) {
    const raw = (part ?? {}) as RawToolPart;
    const name = typeof raw.toolName === "string" ? raw.toolName : "";
    const argsText = typeof raw.argsText === "string" ? raw.argsText : "";
    let input: unknown = undefined;
    if (argsText.length > 0) {
      try {
        input = JSON.parse(argsText) as unknown;
      } catch {
        input = argsText;
      }
    }
    const description = describeTool(name, input, raw.providerMetadata, raw.result);
    const operations = (description.activities ?? [description]).flatMap((activity) => activity.fileChanges?.map((file) => ({ ...activity, filePath: file.path, files: undefined, verb: file.verb })) ?? [activity]);
    count += operations.length;
    for (const [activityIndex, activity] of operations.entries()) {
      const { kind, verb } = activity;
      if (FILE_VERBS.has(verb)) {
        const seen = files.get(verb) ?? new Set<string>();
        const paths = activity.files ?? (activity.filePath === undefined ? [] : [activity.filePath]);
        // A NUL can be in no path, so the placeholder cannot collide with a real file.
        for (const path of paths.length > 0 ? paths : [`\u0000call:${index}:${activityIndex}`]) seen.add(path);
        files.set(verb, seen);
        counts[verb] = seen.size;
      } else {
        counts[verb] = (counts[verb] ?? 0) + 1;
      }
      if (!order.includes(verb)) order.push(verb);
      if (kind !== "shell" || verb !== "ran") allShell = false;
    }
    const outcome = toolOutcome(description.activities ? "other" : description.kind, raw.result, raw.isError === true, raw.providerMetadata, name);
    if (outcome.running) inFlight = true;
    if (outcome.failed) failed = true;
    if (description.activities) {
      const calls = codexExecCalls(input);
      const results = codexExecResults(raw.result, calls.length, calls.every((call, index) => call.outputIndex === index));
      const outcomes = results.map((result, index) => toolOutcome(describeTool(calls[index]!.name, calls[index]!.input).kind, result.result, result.isError, undefined));
      if (outcomes.some((item) => item.failed) || codexExecOperations(input, raw.providerMetadata).some((operation) => operation.execution?.isError)) failed = true;
      if (outcomes.some((item) => item.running)) inFlight = true;
    }
  }
  return { count, counts, order, allShell, inFlight, failed };
}
