import type { NormalizedEvent } from "../types.js";

/**
 * The structured tool items a rollout persists, as the tool calls a live session already draws —
 * the TypeScript twin of `crates/cadre-adapter/src/codex_tail/items.rs`, and kept in step with it
 * for the reason this package exists: a browser renders an end-to-end encrypted archive with this
 * code, where no Rust runs.
 *
 * A current Codex runs its tools inside one code-mode `exec` cell and persists that as a
 * `custom_tool_call` named `exec`, so an archive drew every edit as "Used exec": no diff, no
 * "Edited N files" card. Codex also writes an `item_completed` event per tool that ran, carrying the
 * same item the app-server sends live, and this turns each into the call and result the live driver
 * emits — under the same names, so the client needs no Codex-specific path. The Rust file has the
 * measurements and the full argument; the behaviour here must match it.
 */

type Json = Record<string, unknown>;

function obj(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Minted by Codex for a tool run inside a code-mode cell, rather than a call the rollout drew. */
function nested(id: string): boolean {
  return id.startsWith("exec-");
}

/** One persisted tool item as tool events, or `undefined` when the item is not a tool. */
export function toolItem(raw: unknown): NormalizedEvent[] | undefined {
  const item = obj(raw);
  const id = str(item?.id);
  if (!item || id === undefined) return undefined;
  switch (item.type) {
    case "FileChange":
      return fileChange(id, item);
    case "CommandExecution":
      return commandExecution(id, item);
    case "ImageView":
      return imageView(id, item);
    case "WebSearch":
      return [{ kind: "tool_result", data: { toolCallId: id, output: "", isError: false } }];
    default:
      return undefined;
  }
}

/** An `apply_patch` that ran, as a `fileChange` pair. A direct call's id is suffixed; see the Rust. */
function fileChange(id: string, item: Json): NormalizedEvent[] {
  const status = str(item.status) ?? "completed";
  const changes = changesOf(item.changes);
  const toolCallId = nested(id) ? id : `${id}:fileChange`;
  return [
    { kind: "tool_call", data: { toolCallId, name: "fileChange", input: { changes } } },
    {
      kind: "tool_result",
      data: { toolCallId, output: status, isError: status === "failed" || status === "declined", changes },
    },
  ];
}

function changesOf(raw: unknown): Json[] {
  const byPath = obj(raw);
  if (!byPath) return [];
  return Object.entries(byPath).map(([path, value]) => {
    const change = obj(value) ?? {};
    const type = str(change.type) ?? "update";
    const diff = str(change.unified_diff) ?? str(change.content) ?? "";
    const kind: Json = { type };
    if (type === "update") kind.move_path = change.move_path ?? null;
    return { path, kind, diff };
  });
}

function commandExecution(id: string, item: Json): NormalizedEvent[] {
  if (!nested(id)) return [];
  const input: Json = { command: commandLine(item.command) };
  const cwd = str(item.cwd);
  if (cwd !== undefined) input.cwd = cwd.startsWith("file://") ? cwd.slice("file://".length) : cwd;
  const actions = commandActions(item.parsed_cmd);
  if (actions) input.commandActions = actions;
  const exitCode = typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : undefined;
  const result: Json = {
    toolCallId: id,
    output: str(item.aggregated_output) ?? "",
    // Not a success unless the item says so: no exit code and no `completed` status (`declined`, or a
    // build that wrote neither) must not let attribution claim a sha. Twin of the Rust `command_failed`.
    isError: exitCode !== undefined ? exitCode !== 0 || item.status === "failed" : item.status !== "completed",
  };
  if (exitCode !== undefined) result.exitCode = exitCode;
  if (typeof item.process_id === "string") result.processId = item.process_id;
  const ms = durationMs(item.duration);
  if (ms !== undefined) result.durationMs = ms;
  return [
    { kind: "tool_call", data: { toolCallId: id, name: "commandExecution", input } },
    { kind: "tool_result", data: result },
  ];
}

function commandLine(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw ?? null;
  const argv = raw.filter((part): part is string => typeof part === "string");
  const shell = argv[0]?.split("/").pop();
  if (argv.length === 3 && (shell === "bash" || shell === "sh" || shell === "zsh") && (argv[1] === "-lc" || argv[1] === "-c")) {
    return argv[2];
  }
  return argv.join(" ");
}

function commandActions(raw: unknown): Json[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((entry) => {
    const action = obj(entry);
    if (!action) return [];
    const { cmd, ...rest } = action;
    const out: Json = { ...rest };
    if (cmd !== undefined) out.command = cmd;
    if (out.type === "list_files") out.type = "listFiles";
    return [out];
  });
}

/**
 * Rust's `{secs, nanos}` as whole milliseconds, read exactly as `items.rs::duration_ms` reads it:
 * `secs` must be a non-negative integer; `nanos` that is not an integer counts as `0`, and a negative
 * integer one makes the whole duration unknown.
 */
function durationMs(raw: unknown): number | undefined {
  const duration = obj(raw);
  const secs = duration?.secs;
  if (typeof secs !== "number" || !Number.isInteger(secs) || secs < 0) return undefined;
  const rawNanos = duration?.nanos;
  const nanos = typeof rawNanos === "number" && Number.isInteger(rawNanos) ? rawNanos : 0;
  if (nanos < 0) return undefined;
  return secs * 1000 + Math.floor(nanos / 1_000_000);
}

function imageView(id: string, item: Json): NormalizedEvent[] {
  if (!nested(id)) return [];
  const raw = str(item.path) ?? "";
  const path = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
  return [
    { kind: "tool_call", data: { toolCallId: id, name: "view_image", input: { path } } },
    { kind: "tool_result", data: { toolCallId: id, output: "", isError: false } },
  ];
}
