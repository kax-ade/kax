import type { SessionEventMsg } from "@cadre/protocol";
import { diffLines, diffStats, splitLines, type DiffLine, type DiffStats } from "./lineDiff.js";
import { uniqueToolCallId } from "../components/transcript/convert.js";
import { isSubagentEvent } from "../store/subagents.js";
import { netEditStats } from "./netEditStats.js";

/**
 * Which files an agent edited, read off the session's own events.
 *
 * # Why events and not the working tree
 *
 * Every edit tool call already carries what it changed: Claude's `Edit` / `MultiEdit` / `Write`
 * inputs (plus, since the adapter forwards it, the `structuredPatch` Claude reports on the result,
 * which has the file's real line numbers), Codex's `apply_patch` text, and the app-server's
 * `fileChange` items with a unified diff per file. Reading them here means a diff is visible to
 * exactly the people who can read the session — a viewer on a shared machine receives every event
 * of a session they may read and nothing of any other (#867), while an `fs` read of the working tree
 * can be refused to that same viewer. It also means the diff of turn 3 is still turn 3's after turn
 * 7 rewrote the file, which no snapshot of the working tree could say.
 *
 * Positioned Codex updates can be composed to count the net changed lines. Other edits may not
 * have enough information to compose, so those counts remain the sum of the recorded operations.
 * Individual tool diffs always show each operation as it ran.
 */

export type FileChangeKind = "modified" | "added" | "deleted" | "renamed";

/** Where a tool call stands, as far as the transcript says. */
export type EditStatus = "applied" | "failed" | "pending";

export interface DiffHunk {
  lines: DiffLine[];
  /**
   * The line numbers are the file's own. False for an edit reported only as strings (`old_string`
   * → `new_string`, a Codex patch chunk): the lines are right but where they sit is unknown, so the
   * viewer shows no numbers rather than invented ones.
   */
  positioned: boolean;
  /** For a positioned hunk: where it starts, so the gap to the next hunk can be counted. */
  oldStart?: number;
  oldLines?: number;
}

/** One file, as one tool call changed it. */
export interface ToolFileEdit {
  toolCallId: string;
  toolName: string;
  path: string;
  /** The path before a rename. */
  oldPath?: string;
  change: FileChangeKind;
  /** A binary file: counted as changed, never diffed. */
  binary: boolean;
  hunks: DiffHunk[];
  stats: DiffStats;
  status: EditStatus;
  /**
   * A whole-file `Write` whose earlier contents nobody reported: the hunks are the new contents as
   * context lines, and the counts are zero, because "every line added" would be invented.
   */
  rewritten?: boolean;
}

/** One file, as a set of tool calls (a turn, a session) changed it. */
export interface FileDiff {
  path: string;
  oldPath?: string;
  change: FileChangeKind;
  binary: boolean;
  /** Some edit rewrote it whole without saying what it replaced (see `ToolFileEdit.rewritten`). */
  rewritten: boolean;
  added: number;
  removed: number;
  /** The edits that make it up, in the order they ran. */
  edits: ToolFileEdit[];
}

export interface TurnEdits {
  /**
   * The turn's identity for the Review panel: the `toolCallId` of its first edit. A turn without
   * an edit has nothing to review, and a tool call id is the one key both the transcript's rounds
   * and this event pass can see.
   */
  key: string;
  /** 1-based position among every turn of the session, edited or not. */
  number: number;
  /** The prompt that opened the turn, when one did. */
  prompt: string;
  /** The prompt's position in the events read, as `CadreRoundSpan.promptIndex` has it. */
  promptIndex?: number;
  files: FileDiff[];
  /** Every applied edit of the turn, in the order it ran - what a wider scope aggregates. */
  edits: ToolFileEdit[];
  added: number;
  removed: number;
  toolCallIds: string[];
}

export interface SessionEdits {
  /**
   * Every edit of every tool call, failed and pending ones included, by tool call id - the id the
   * transcript gives the call, which is the wire id except for a repeated one (see `sessionEdits`).
   */
  byToolCall: Map<string, ToolFileEdit[]>;
  /** Turns whose applied edits changed at least one file, in order. */
  turns: TurnEdits[];
  /** The same turns by their prompt's event index, for a round to find its own in O(1). */
  turnByPromptIndex: Map<number, TurnEdits>;
  /** And by each of their tool call ids, for a round with no prompt. */
  turnByToolCall: Map<string, TurnEdits>;
}

/** The tool names this module reads. Anything else is not an edit. */
export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Edit",
  "MultiEdit",
  "Write",
  "apply_patch",
  "fileChange",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

export function isEditToolName(name: string): boolean {
  return EDIT_TOOL_NAMES.has(name);
}

interface CallRecord {
  toolCallId: string;
  name: string;
  input: unknown;
  turn: number;
  /** The `tool_call` event's data, which the store never rebuilds - the cache key below. */
  data: Record<string, unknown>;
  result?: Record<string, unknown>;
}

/**
 * One call's edits, remembered on the event objects it was read from.
 *
 * A live session re-derives its edits on every event, and a turn card per round asks for them too,
 * so without this every token of output would re-diff every `Edit` of the whole session. The store
 * keeps an event's data object as it arrived, so identity is a sound key: a call is re-read only
 * when its result arrives (a new result object) and never otherwise.
 */
const callCache = new WeakMap<object, { result: object | undefined; edits: ToolFileEdit[] }>();

function cachedEditsOfCall(call: CallRecord): ToolFileEdit[] {
  const hit = callCache.get(call.data);
  if (hit && hit.result === call.result) return hit.edits;
  const edits = editsOfCall(call);
  callCache.set(call.data, { result: call.result, edits });
  return edits;
}

interface TurnRecord {
  number: number;
  prompt: string;
  promptIndex?: number;
  calls: string[];
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Read every edit out of a session's events. Pure; memoise it on the events array. */
export function sessionEdits(allEvents: readonly SessionEventMsg[]): SessionEdits {
  // Exactly the events the transcript builds its rows from (`eventsToMessages` drops a subagent's,
  // #1033): the ids minted below and each prompt's index must be the ones the rows carry, or a
  // parent's row could show a child's edit and a round could find another's turn.
  const events = allEvents.filter((event) => !isSubagentEvent(event));
  const calls = new Map<string, CallRecord>();
  const turns: TurnRecord[] = [{ number: 0, prompt: "", calls: [] }];
  /*
    Ids minted exactly as the transcript mints them (`convert.ts`, pass 1): every tool call, edit or
    not, in event order, so a wire id the vendor reused gets the same `#<seq>` suffix here as on the
    row - and the tool row, the turn card and the Review name the same call. Results pair with the
    earliest unanswered call under their wire id, which is `takeCall`'s answer whenever the calls are
    in separate runs.
  */
  const usedIds = new Set<string>();
  const unanswered = new Map<string, (CallRecord | undefined)[]>();
  events.forEach((message, index) => {
    const { kind, data } = message.event;
    const d = record(data);
    if (!d) return;
    if (kind === "user_message") {
      turns.push({ number: turns.length, prompt: text(d["text"]) ?? "", promptIndex: index, calls: [] });
    } else if (kind === "tool_call") {
      const wire = text(d["toolCallId"]) ?? text(d["id"]);
      if (!wire) return;
      const id = uniqueToolCallId(wire, message.seq, usedIds);
      const name = text(d["name"]);
      const edit = name !== undefined && isEditToolName(name);
      const turn = turns[turns.length - 1]!;
      const call: CallRecord | undefined = edit ? { toolCallId: id, name, input: d["input"], turn: turn.number, data: d } : undefined;
      const queue = unanswered.get(wire);
      if (queue) queue.push(call);
      else unanswered.set(wire, [call]);
      if (!call) return;
      calls.set(id, call);
      turn.calls.push(id);
    } else if (kind === "tool_result") {
      const wire = text(d["toolCallId"]) ?? text(d["id"]);
      const queue = wire ? unanswered.get(wire) : undefined;
      if (!queue || queue.length === 0) return;
      const call = queue.shift();
      if (call) call.result = d;
    }
  });

  const byToolCall = new Map<string, ToolFileEdit[]>();
  for (const call of calls.values()) byToolCall.set(call.toolCallId, cachedEditsOfCall(call));

  const out: TurnEdits[] = [];
  const turnByPromptIndex = new Map<number, TurnEdits>();
  const turnByToolCall = new Map<string, TurnEdits>();
  for (const turn of turns) {
    const applied = turn.calls.flatMap((id) => (byToolCall.get(id) ?? []).filter((e) => e.status === "applied"));
    const files = aggregateEdits(applied);
    // A turn whose edits cancel out (a scratch file created and removed) changed nothing to review.
    if (files.length === 0) continue;
    const edits: TurnEdits = {
      key: applied[0]!.toolCallId,
      // Agent output before any prompt is turn 0; the first prompt opens turn 1.
      number: turn.number,
      prompt: turn.prompt,
      ...(turn.promptIndex !== undefined ? { promptIndex: turn.promptIndex } : {}),
      files,
      edits: applied,
      ...totals(files),
      toolCallIds: [...new Set(applied.map((e) => e.toolCallId))],
    };
    out.push(edits);
    if (turn.promptIndex !== undefined) turnByPromptIndex.set(turn.promptIndex, edits);
    for (const id of edits.toolCallIds) turnByToolCall.set(id, edits);
  }
  return { byToolCall, turns: out, turnByPromptIndex, turnByToolCall };
}

export function totals(files: readonly FileDiff[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    added += file.added;
    removed += file.removed;
  }
  return { added, removed };
}

/**
 * The files a run of edits touched, one entry per file, following renames.
 *
 * A file created and then deleted inside the run has no net existence and is left out; a file
 * created then edited is still "added"; one edited then deleted is "deleted".
 */
export function aggregateEdits(edits: readonly ToolFileEdit[]): FileDiff[] {
  const files = new Map<string, FileDiff>();
  for (const edit of edits) {
    const source = edit.oldPath !== undefined ? files.get(edit.oldPath) : undefined;
    let file = source ?? files.get(edit.path);
    if (source) files.delete(edit.oldPath!);
    if (!file) {
      file = { path: edit.path, change: edit.change, binary: false, rewritten: false, added: 0, removed: 0, edits: [] };
      if (edit.oldPath !== undefined) file.oldPath = edit.oldPath;
    } else {
      file.change = combine(file.change, edit.change);
      if (edit.oldPath !== undefined && file.oldPath === undefined && file.change !== "added") file.oldPath = edit.oldPath;
      file.path = edit.path;
    }
    file.binary ||= edit.binary;
    file.rewritten ||= edit.rewritten === true;
    file.added += edit.stats.added;
    file.removed += edit.stats.removed;
    file.edits.push(edit);
    files.set(file.path, file);
    if (file.change === "deleted" && file.edits[0]!.change === "added") files.delete(file.path);
  }
  for (const file of files.values()) {
    const net = netEditStats(file.edits);
    if (net) {
      file.added = net.added;
      file.removed = net.removed;
    }
  }
  return [...files.values()];
}

function combine(before: FileChangeKind, next: FileChangeKind): FileChangeKind {
  if (next === "deleted") return "deleted";
  if (before === "added") return "added";
  if (before === "deleted") return "modified";
  if (before === "renamed" || next === "renamed") return "renamed";
  return next;
}

function statusOf(call: CallRecord): EditStatus {
  if (!call.result) return "pending";
  return call.result["isError"] === true ? "failed" : "applied";
}

function editsOfCall(call: CallRecord): ToolFileEdit[] {
  const status = statusOf(call);
  const input = record(call.input) ?? {};
  const base = { toolCallId: call.toolCallId, toolName: call.name, status };
  switch (call.name) {
    case "Edit":
    case "MultiEdit":
    case "Write":
      return claudeEdit(call, input, base);
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return agyEdit(call, input, base);
    case "write_file":
    case "write_to_file":
      return agyWrite(call, input, base);
    case "apply_patch": {
      const patch = text(input["input"]) ?? text(input["patch"]) ?? text(call.input);
      return patch ? parseApplyPatch(patch).map((file) => ({ ...base, ...file })) : [];
    }
    case "fileChange": {
      // The completed item's changes are the ones applied; the started item's are the proposal.
      const changes = call.result?.["changes"] ?? input["changes"];
      return Array.isArray(changes) ? changes.flatMap((change) => codexFileChange(change, base)) : [];
    }
    default:
      return [];
  }
}

type EditBase = Pick<ToolFileEdit, "toolCallId" | "toolName" | "status">;

/**
 * One call's edits from what a tool row holds - its name and input, and the result when there is
 * one - for a row drawn with no session behind it (an archive, a unit test). A row inside a live
 * transcript reads `sessionEdits(...).byToolCall` instead, which also has the result's patch.
 */
export function editsOfToolCall(
  toolCallId: string,
  name: string,
  input: unknown,
  result?: Record<string, unknown>,
): ToolFileEdit[] {
  if (!isEditToolName(name)) return [];
  const call: CallRecord = { toolCallId, name, input, turn: 0, data: {}, ...(result ? { result } : {}) };
  return editsOfCall(call);
}

/** Match the Write diff's change kind without constructing a whole-file diff for a summary. */
export function writeChangeKind(input: unknown, result?: Record<string, unknown>): "added" | "modified" {
  const fields = record(input);
  if (isBinary(text(fields?.["content"]) ?? text(fields?.["Content"]) ?? text(fields?.["CodeContent"]) ?? "")) return "added";
  if (fields?.["Append"] === true) return "modified";
  const output = text(result?.["output"]) ?? "";
  return structuredPatch(result?.["patch"]) !== undefined || (/updated/i.test(output) && !/created/i.test(output)) ? "modified" : "added";
}

const AGY_SINGLE_REPLACEMENT_LINE = /\bMade 1 replacement in .* starting at line (\d+)\b/u;

function agyStartLine(pair: Record<string, unknown>, singleResultOutput: string | undefined): number | undefined {
  const fromInput = pair["StartLine"];
  if (typeof fromInput === "number" && Number.isSafeInteger(fromInput) && fromInput >= 1) return fromInput;
  if (singleResultOutput !== undefined) {
    const match = AGY_SINGLE_REPLACEMENT_LINE.exec(singleResultOutput);
    if (match) {
      const line = Number(match[1]);
      if (Number.isSafeInteger(line) && line >= 1) return line;
    }
  }
  return undefined;
}

function agyEdit(call: CallRecord, input: Record<string, unknown>, base: EditBase): ToolFileEdit[] {
  const path = text(input["Path"]) ?? text(input["TargetFile"]) ?? text(input["path"]) ?? text(input["file_path"]);
  if (!path) return [];
  const patch = structuredPatch(call.result?.["patch"]);
  if (patch) return [finish({ ...base, path, change: "modified", binary: false, hunks: patch })];
  const rawPairs = Array.isArray(input["Edits"])
    ? input["Edits"]
    : Array.isArray(input["ReplacementChunks"])
      ? input["ReplacementChunks"]
      : undefined;
  const pairs = rawPairs !== undefined
    ? rawPairs.map(record).filter((e) => e !== undefined)
    : [input];
  const singleResultOutput = rawPairs === undefined ? text(call.result?.["output"]) : undefined;
  const hunks = pairs.map((pair): DiffHunk => {
    const oldText = text(pair["Target"]) ?? text(pair["TargetContent"]) ?? text(pair["old_string"]) ?? "";
    const newText = text(pair["Replacement"]) ?? text(pair["ReplacementContent"]) ?? text(pair["new_string"]) ?? "";
    const startLine = agyStartLine(pair, singleResultOutput);
    if (startLine !== undefined) {
      return {
        lines: diffLines(oldText, newText, { oldStart: startLine, newStart: startLine }),
        positioned: true,
        oldStart: startLine,
        oldLines: splitLines(oldText).length,
      };
    }
    return {
      lines: unpositioned(diffLines(oldText, newText)),
      positioned: false,
    };
  });
  return [finish({ ...base, path, change: "modified", binary: false, hunks })];
}

function agyWrite(call: CallRecord, input: Record<string, unknown>, base: EditBase): ToolFileEdit[] {
  const path = text(input["Path"]) ?? text(input["TargetFile"]) ?? text(input["path"]) ?? text(input["file_path"]);
  if (!path) return [];
  const content = text(input["Content"]) ?? text(input["CodeContent"]) ?? text(input["content"]) ?? "";
  if (isBinary(content)) return [finish({ ...base, path, change: "added", binary: true, hunks: [] })];
  const patch = structuredPatch(call.result?.["patch"]);
  if (patch) return [finish({ ...base, path, change: "modified", binary: false, hunks: patch })];
  if (input["Append"] === true) {
    const lines = splitLines(content).map((line): DiffLine => ({ kind: "add", text: line }));
    return [finish({ ...base, path, change: "modified", binary: false, hunks: [{ lines, positioned: false }] })];
  }
  if (writeChangeKind(input, call.result) === "modified") {
    const lines = splitLines(content).map((line, i): DiffLine => ({ kind: "context", text: line, oldNo: i + 1, newNo: i + 1 }));
    return [{ ...finish({ ...base, path, change: "modified", binary: false, hunks: [{ lines, positioned: true }] }), rewritten: true }];
  }
  const lines = splitLines(content).map((line, i): DiffLine => ({ kind: "add", text: line, newNo: i + 1 }));
  return [finish({ ...base, path, change: "added", binary: false, hunks: [{ lines, positioned: true }] })];
}

function claudeEdit(call: CallRecord, input: Record<string, unknown>, base: EditBase): ToolFileEdit[] {
  const path = text(input["file_path"]);
  if (!path) return [];
  const patch = structuredPatch(call.result?.["patch"]);
  if (call.name === "Write") {
    const content = text(input["content"]) ?? "";
    if (isBinary(content)) return [finish({ ...base, path, change: "added", binary: true, hunks: [] })];
    if (patch) return [finish({ ...base, path, change: "modified", binary: false, hunks: patch })];
    // No patch: either the file was new, or the report predates the adapter carrying one. Claude
    // says which in the result's words, and "created" is the only one it uses for a new file.
    if (writeChangeKind(input, call.result) === "modified") {
      // An existing file, rewritten, and what it held before was not reported (an older event, or
      // a patch too large for the adapter to forward). Show what it holds now; count nothing.
      const lines = splitLines(content).map((line, i): DiffLine => ({ kind: "context", text: line, oldNo: i + 1, newNo: i + 1 }));
      return [{ ...finish({ ...base, path, change: "modified", binary: false, hunks: [{ lines, positioned: true }] }), rewritten: true }];
    }
    const lines = splitLines(content).map((line, i): DiffLine => ({ kind: "add", text: line, newNo: i + 1 }));
    return [finish({ ...base, path, change: "added", binary: false, hunks: [{ lines, positioned: true }] })];
  }
  if (patch) return [finish({ ...base, path, change: "modified", binary: false, hunks: patch })];
  const pairs =
    call.name === "MultiEdit"
      ? (Array.isArray(input["edits"]) ? input["edits"] : []).map(record).filter((e) => e !== undefined)
      : [input];
  const hunks = pairs.map((pair): DiffHunk => ({
    lines: unpositioned(diffLines(text(pair["old_string"]) ?? "", text(pair["new_string"]) ?? "")),
    positioned: false,
  }));
  return [finish({ ...base, path, change: "modified", binary: false, hunks })];
}

function structuredPatch(value: unknown): DiffHunk[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const hunks: DiffHunk[] = [];
  for (const raw of value) {
    const h = record(raw);
    const lines = h?.["lines"];
    const oldStart = h?.["oldStart"];
    const newStart = h?.["newStart"];
    if (!h || !Array.isArray(lines) || typeof oldStart !== "number" || typeof newStart !== "number") return undefined;
    const oldLines = typeof h["oldLines"] === "number" ? h["oldLines"] : undefined;
    hunks.push({
      lines: numberHunk(lines.filter((l): l is string => typeof l === "string"), oldStart, newStart),
      positioned: true,
      oldStart,
      ...(oldLines !== undefined ? { oldLines } : {}),
    });
  }
  return hunks;
}

/** Number the ` `/`-`/`+` lines of one unified-diff hunk from its header's starts. */
function numberHunk(lines: readonly string[], oldStart: number, newStart: number): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = oldStart;
  let newNo = newStart;
  for (const line of lines) {
    const mark = line[0];
    const body = line.slice(1);
    if (mark === "-") out.push({ kind: "del", text: body, oldNo: oldNo++ });
    else if (mark === "+") out.push({ kind: "add", text: body, newNo: newNo++ });
    else if (mark === " " || line === "") out.push({ kind: "context", text: body, oldNo: oldNo++, newNo: newNo++ });
    // `\ No newline at end of file`, and anything else, is not a line of the file.
  }
  return out;
}

function unpositioned(lines: DiffLine[]): DiffLine[] {
  return lines.map(({ kind, text }) => ({ kind, text }));
}

function finish(edit: Omit<ToolFileEdit, "stats">): ToolFileEdit {
  let added = 0;
  let removed = 0;
  for (const hunk of edit.hunks) {
    const s = diffStats(hunk.lines);
    added += s.added;
    removed += s.removed;
  }
  return { ...edit, stats: { added, removed } };
}

function isBinary(content: string): boolean {
  return content.includes("\u0000");
}

const BINARY_DIFF = /^(Binary files .* differ|GIT binary patch)$/m;

function codexFileChange(raw: unknown, base: EditBase): ToolFileEdit[] {
  const change = record(raw);
  const path = text(change?.["path"]);
  if (!change || !path) return [];
  const kind = record(change["kind"]);
  const type = text(kind?.["type"]) ?? "update";
  const diff = text(change["diff"]) ?? "";
  const binary = isBinary(diff) || BINARY_DIFF.test(diff);
  if (type === "add" || type === "delete") {
    const add = type === "add";
    const lines = binary
      ? []
      : splitLines(diff).map((line, i): DiffLine => (add ? { kind: "add", text: line, newNo: i + 1 } : { kind: "del", text: line, oldNo: i + 1 }));
    return [finish({ ...base, path, change: add ? "added" : "deleted", binary, hunks: binary ? [] : [{ lines, positioned: true }] })];
  }
  const movePath = text(kind?.["move_path"]);
  const renamed = movePath !== undefined && movePath !== path;
  return [
    finish({
      ...base,
      path: renamed ? movePath : path,
      ...(renamed ? { oldPath: path } : {}),
      change: renamed ? "renamed" : "modified",
      binary,
      hunks: binary ? [] : parseUnifiedDiff(diff),
    }),
  ];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,\d+)? @@/;

/** The hunks of one file's unified diff. File headers (`---`, `+++`, `diff --git`) are skipped. */
export function parseUnifiedDiff(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: { lines: string[]; oldStart: number; newStart: number; oldLines: number } | undefined;
  const flush = () => {
    if (current) {
      hunks.push({
        lines: numberHunk(current.lines, current.oldStart, current.newStart),
        positioned: true,
        oldStart: current.oldStart,
        oldLines: current.oldLines,
      });
    }
    current = undefined;
  };
  for (const line of diff.split(/\r?\n/)) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      flush();
      current = {
        lines: [],
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("-") || line.startsWith("+") || line.startsWith(" ") || line.startsWith("\\")) current.lines.push(line);
  }
  flush();
  // A diff with no hunk header at all is not a unified diff; show its lines as they are.
  if (hunks.length === 0 && diff.trim() !== "") {
    return [{ lines: unpositioned(numberHunk(splitLines(diff), 1, 1)), positioned: false }];
  }
  return hunks;
}

type PatchFile = Pick<ToolFileEdit, "path" | "oldPath" | "change" | "binary" | "hunks" | "stats">;

/**
 * Codex's `apply_patch` envelope, one entry per file:
 *
 * ```text
 * *** Begin Patch
 * *** Add File: path       (then `+` lines)
 * *** Delete File: path
 * *** Update File: path
 * *** Move to: new/path    (optional)
 * @@ optional context
 *  context / -removed / +added
 * *** End of File          (optional)
 * *** End Patch
 * ```
 *
 * Its chunks carry no line numbers, so the hunks are unpositioned.
 */
export function parseApplyPatch(patch: string): PatchFile[] {
  const files: Omit<PatchFile, "stats">[] = [];
  let file: Omit<PatchFile, "stats"> | undefined;
  let chunk: DiffLine[] | undefined;
  const closeChunk = () => {
    if (file && chunk && chunk.length > 0) file.hunks.push({ lines: chunk, positioned: file.change === "added" });
    chunk = undefined;
  };
  const closeFile = () => {
    closeChunk();
    if (file) files.push(file);
    file = undefined;
  };
  let addedLine = 0;
  for (const line of patch.split(/\r?\n/)) {
    const directive = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
    if (directive) {
      closeFile();
      const verb = directive[1];
      file = {
        path: directive[2]!.trim(),
        change: verb === "Add" ? "added" : verb === "Delete" ? "deleted" : "modified",
        binary: false,
        hunks: [],
      };
      addedLine = 0;
      continue;
    }
    if (!file) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) {
      file.oldPath = file.path;
      file.path = move[1]!.trim();
      file.change = "renamed";
      continue;
    }
    if (line.startsWith("*** ")) {
      // `*** End of File`, `*** End Patch`.
      closeChunk();
      if (line.startsWith("*** End Patch")) closeFile();
      continue;
    }
    if (line.startsWith("@@")) {
      closeChunk();
      continue;
    }
    const mark = line[0];
    if (mark !== "+" && mark !== "-" && mark !== " ") continue;
    chunk ??= [];
    const body = line.slice(1);
    if (file.change === "added") chunk.push({ kind: "add", text: body, newNo: ++addedLine });
    else chunk.push({ kind: mark === "+" ? "add" : mark === "-" ? "del" : "context", text: body });
  }
  closeFile();
  return files.map((f) => {
    const binary = f.hunks.some((h) => h.lines.some((l) => isBinary(l.text)));
    return finish({ toolCallId: "", toolName: "", status: "pending", ...f, binary, hunks: binary ? [] : f.hunks });
  }).map(({ path, oldPath, change, binary, hunks, stats }) => ({ path, ...(oldPath !== undefined ? { oldPath } : {}), change, binary, hunks, stats }));
}

/** A path as the chat should show it: relative to the session's folder when it lies inside it. */
export function displayPath(path: string, cwd: string | undefined): string {
  if (!cwd) return path;
  const norm = (p: string) => p.replace(/\\/g, "/");
  const root = norm(cwd).replace(/\/+$/, "");
  const full = norm(path);
  const caseless = /^[a-z]:\//i.test(root);
  const [a, b] = caseless ? [full.toLowerCase(), root.toLowerCase()] : [full, root];
  if (a.startsWith(`${b}/`)) return full.slice(root.length + 1);
  return path;
}

/** Split a display path into the folder part (muted) and the file name (emphasised). */
export function splitDisplayPath(path: string): { dir: string; name: string } {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}
