import type { SessionEventMsg } from "@cadre/protocol";
import { codexExecCalls, codexExecResults, type ContainedToolResult } from "./codexExec.js";
import { parseShellOutput } from "./tool-kind.js";

type ProcessResult = {
  chunk_id: string;
  output: string;
  wall_time_seconds: number;
  session_id?: string;
  exit_code?: number;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function processId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === "string" && /^\d+$/u.test(value) ? value : undefined;
}

function processResult(value: unknown): ProcessResult | undefined {
  if (typeof value === "string") {
    try { return processResult(JSON.parse(value) as unknown); } catch { /* Function calls can return a text envelope. */ }
    const parsed = parseShellOutput(value, false);
    if (parsed.durationMs === undefined || (parsed.processSessionId === undefined && parsed.exitCode === undefined)) return undefined;
    const id = processId(parsed.processSessionId);
    return {
      chunk_id: "", output: parsed.output, wall_time_seconds: parsed.durationMs / 1000,
      ...(id === undefined ? {} : { session_id: id }),
      ...(parsed.exitCode === undefined ? {} : { exit_code: parsed.exitCode }),
    };
  }
  const fields = record(value);
  if (!fields || typeof fields.chunk_id !== "string" || typeof fields.output !== "string"
    || typeof fields.wall_time_seconds !== "number" || !Number.isFinite(fields.wall_time_seconds) || fields.wall_time_seconds < 0) return undefined;
  const id = processId(fields.session_id);
  const exit = typeof fields.exit_code === "number" && Number.isInteger(fields.exit_code) ? fields.exit_code : undefined;
  if (id === undefined && exit === undefined) return undefined;
  return {
    chunk_id: fields.chunk_id, output: fields.output, wall_time_seconds: fields.wall_time_seconds,
    ...(id === undefined ? {} : { session_id: id }), ...(exit === undefined ? {} : { exit_code: exit }),
  };
}

type Operation = { name: string; input: unknown; outputIndex?: number };
type Call = { index: number; wrapper: boolean; operations: readonly Operation[]; targets: readonly (Process | undefined)[] };
type Process = { result: ProcessResult; lastPoll: number; publish: (result: ProcessResult, failed: boolean) => void };
const nameOf = (name: string) => name.replace(/^functions\./u, "");
const isPoll = (operation: Operation) => nameOf(operation.name) === "write_stdin";
const pollId = (operation: Operation) => isPoll(operation) ? processId(record(operation.input)?.session_id) : undefined;

function readProcessResult(result: ContainedToolResult | undefined, directData?: Record<string, unknown>): ProcessResult | undefined {
  const value = processResult(result?.result);
  if (!value) return undefined;
  const exit = directData?.exitCode;
  const duration = directData?.durationMs;
  return {
    ...value,
    ...(typeof exit === "number" && Number.isInteger(exit) ? { exit_code: exit } : {}),
    ...(typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? { wall_time_seconds: duration / 1000 } : {}),
  };
}

/** Fold proven continuations across separate tool calls without rewriting the stored transcript. */
export function planCodexProcessRows(events: readonly SessionEventMsg[], cellOutput?: ReadonlyMap<number, string>) {
  const callCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  for (const { event } of events) {
    const id = record(event.data)?.toolCallId;
    if (typeof id !== "string") continue;
    const counts = event.kind === "tool_call" ? callCounts : event.kind === "tool_result" ? resultCounts : undefined;
    if (counts) counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const hidden = new Set<number>();
  const results = new Map<number, ContainedToolResult>();
  const calls = new Map<string, Call>();
  const active = new Map<string, Process>();
  for (const [index, { event }] of events.entries()) {
    const data = record(event.data);
    const id = data?.toolCallId;
    if (!data || typeof id !== "string" || callCounts.get(id) !== 1 || (resultCounts.get(id) ?? 0) > 1) continue;
    if (event.kind === "tool_call" && typeof data.name === "string") {
      const name = nameOf(data.name);
      if (name !== "exec_command" && name !== "write_stdin" && name !== "exec") continue;
      const wrapper = name === "exec";
      const operations = wrapper ? codexExecCalls(data.input) : [{ name, input: data.input }];
      if (operations.length === 0) continue;
      const targets = operations.map((operation) => active.get(pollId(operation) ?? ""));
      // Hide a direct poll while it streams; a wrapper may still produce unrelated output.
      if (!wrapper && targets[0]) hidden.add(index);
      calls.set(id, { index, wrapper, operations, targets });
    } else if (event.kind === "tool_result") {
      const call = calls.get(id);
      if (!call) continue;
      calls.delete(id);
      const { operations, targets, wrapper } = call;
      const outputs = wrapper ? codexExecResults(cellOutput?.get(index) ?? data.output, operations.length,
        operations.length === 1 || operations.every((operation, slot) => operation.outputIndex === slot))
        : [{ result: data.output, isError: data.isError === true }];
      hidden.delete(call.index);
      if (outputs.length !== operations.length || (wrapper && (data.isError === true || data.attachments !== undefined))) continue;
      const projected = outputs.slice();
      const publish = () => results.set(index, wrapper && operations.length > 1 ? {
        result: projected.map((item, i) => item.isError
          ? { i, status: "rejected", reason: item.result }
          : { i, status: "fulfilled", value: item.result }),
        isError: false,
      } : projected[0]!);
      const local = new Map<string, Process>();
      const chunks = operations.map((operation, slot) => {
        const pid = pollId(operation);
        const next = readProcessResult(outputs[slot], wrapper ? undefined : data);
        if (!pid || !next || (next.session_id !== undefined && next.session_id !== pid)) return undefined;
        if ((outputs[slot]?.isError || data.isError === true) && next.exit_code === undefined) return undefined;
        return { pid, next, failed: outputs[slot]?.isError === true || data.isError === true };
      });
      const mergeable = (target: Process | undefined): target is Process =>
        target !== undefined && target.result.exit_code === undefined && target.lastPoll <= call.index;
      const pollsOnly = operations.every(isPoll);
      // A pure polling wrapper has no other visible operation to carry a fallback result.
      const finished = new Set<Process>();
      if (pollsOnly && (data.attachments !== undefined || !chunks.every((chunk, slot) => {
        const target = targets[slot];
        if (!chunk || !mergeable(target) || finished.has(target)) return false;
        if (chunk.next.exit_code !== undefined) finished.add(target);
        return true;
      }))) continue;

      for (const [slot, operation] of operations.entries()) {
        const chunk = chunks[slot];
        if (chunk) {
          const { pid, next, failed } = chunk;
          const target = local.get(pid) ?? targets[slot];
          if (!mergeable(target)) continue;
          target.lastPoll = call.index;
          target.result = {
            ...next,
            output: target.result.output + next.output,
            wall_time_seconds: target.result.wall_time_seconds + next.wall_time_seconds,
          };
          // The existing batch renderer also folds inline polls. Give it an empty result for a
          // consumed slot so it does not append that chunk a second time.
          projected[slot] = { result: null, isError: false };
          target.publish(target.result, failed || (next.exit_code !== undefined && next.exit_code !== 0));
          if (next.exit_code !== undefined && active.get(pid) === target) active.delete(pid);
          if (!pollsOnly) publish();
          continue;
        }
        if (nameOf(operation.name) !== "exec_command") continue;
        const initial = readProcessResult(outputs[slot], wrapper ? undefined : data);
        if (initial?.session_id === undefined || initial.exit_code !== undefined || outputs[slot]?.isError) continue;
        const update = (value: ProcessResult, failed: boolean) => {
          projected[slot] = { result: value, isError: failed };
          publish();
        };
        const target = { result: initial, lastPoll: call.index, publish: update };
        local.set(initial.session_id, target);
        active.set(initial.session_id, target);
        // Normalize a running result immediately so direct calls display their in-flight state.
        if (!wrapper) update(initial, false);
      }
      if (pollsOnly) hidden.add(call.index);
    }
  }
  return { hidden, results };
}
