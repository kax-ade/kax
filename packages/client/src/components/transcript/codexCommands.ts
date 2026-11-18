import type { SessionEventMsg } from "@cadre/protocol";
import { codexExecCalls, codexExecResults, type ContainedToolCall } from "./codexExec.js";

export type CodexCommand = {
  id: string;
  command: string[];
  output: string;
  cwd?: string;
  exitCode?: number;
  durationMs?: number;
  isError: boolean;
};

export function readCodexCommand(value: unknown): CodexCommand | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  if (typeof fields.id !== "string" || !Array.isArray(fields.command) || fields.command.length === 0
    || !fields.command.every((part): part is string => typeof part === "string") || typeof fields.output !== "string") return undefined;
  let cwd = typeof fields.cwd === "string" ? fields.cwd : undefined;
  if (cwd?.startsWith("file:")) {
    try { cwd = decodeURIComponent(new URL(cwd).pathname); } catch { /* Preserve an unrecognized vendor path. */ }
  }
  return {
    id: fields.id, command: fields.command, output: fields.output,
    isError: fields.isError === true || (typeof fields.exitCode === "number" && Number.isInteger(fields.exitCode) && fields.exitCode !== 0),
    ...(cwd === undefined ? {} : { cwd }),
    ...(typeof fields.exitCode === "number" && Number.isInteger(fields.exitCode) ? { exitCode: fields.exitCode } : {}),
    ...(typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs) && fields.durationMs >= 0 ? { durationMs: fields.durationMs } : {}),
  };
}

/** Native command items occur inside an exec call's lifetime. Ambiguous items stay independent. */
export function linkCodexCommands(events: readonly SessionEventMsg[]) {
  type NestedCommand = { script: string; cwd: unknown; result?: Record<string, unknown> };
  const pending = new Map<string, { index: number; input: unknown; nested: NestedCommand[] }>();
  const coveredByCall = new Map<number, number[]>();
  const nestedById = new Map<string, NestedCommand>();
  const commands = new Map<string, { command: CodexCommand; owner?: number; index: number }>();
  events.forEach((event, index) => {
    const raw = event.event.data;
    const data = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    if (event.event.kind === "user_message") pending.clear();
    if (event.event.kind === "tool_call" && (data.name === "exec" || data.name === "functions.exec") && typeof data.toolCallId === "string") {
      pending.set(data.toolCallId, { index, input: data.input, nested: [] });
    }
    if (event.event.kind === "tool_result" && typeof data.toolCallId === "string") {
      const nested = nestedById.get(data.toolCallId);
      if (nested && !nested.result) nested.result = data;
      const cell = pending.get(data.toolCallId);
      if (cell) {
        pending.delete(data.toolCallId);
        const covered = coveredCommandIndexes(cell.input, data.output, cell.nested);
        if (covered.length > 0) coveredByCall.set(cell.index, covered);
      }
    }
    const owner = pending.size === 1 ? pending.values().next().value : undefined;
    if (event.event.kind === "tool_call" && data.name === "commandExecution"
      && typeof data.toolCallId === "string" && data.toolCallId.startsWith("exec-") && !nestedById.has(data.toolCallId)) {
      const native = data.input as { command?: unknown; cwd?: unknown } | undefined;
      if (owner && typeof native?.command === "string") {
        const nested = { script: unwrapPowerShell(native.command), cwd: native.cwd };
        nestedById.set(data.toolCallId, nested);
        owner.nested.push(nested);
      }
    }
    if (event.event.kind !== "status" || data.phase !== "codex_command_completed") return;
    const command = readCodexCommand(data.detail);
    if (!command) return;
    const previous = commands.get(command.id);
    commands.set(command.id, { command, index, owner: previous ? previous.owner : owner?.index });
  });
  const byCall = new Map<number, CodexCommand[]>();
  const independent = new Map<number, CodexCommand>();
  for (const { command, owner, index } of commands.values()) {
    if (owner === undefined) independent.set(index, command);
    else byCall.set(owner, [...(byCall.get(owner) ?? []), command]);
  }
  return { byCall, independent, coveredByCall };
}

/** Suppress only indexed results already represented by an unambiguous, completed native item. */
function coveredCommandIndexes(input: unknown, output: unknown, native: readonly {
  script: string; cwd: unknown; result?: Record<string, unknown>;
}[]): number[] {
  if (native.length === 0) return [];
  const calls = codexExecCalls(input);
  const results = codexExecResults(output, calls.length, calls.every((call, index) => call.outputIndex === index));
  const matches = new Map<number, number>();
  for (const item of native) {
    const result = item.result;
    if (!result || typeof result.exitCode !== "number") continue;
    const candidates = calls.flatMap((call, index) => {
      const args = call.input as { cmd?: unknown; workdir?: unknown; work_dir?: unknown } | undefined;
      const emitted = results[index];
      const value = emitted?.result as Record<string, unknown> | undefined;
      if (!COMMAND_TOOLS.has(call.name.replace(/^functions\./u, "")) || args?.cmd !== item.script
        || !sameWorkdir(args.workdir ?? args.work_dir, item.cwd) || typeof value?.chunk_id !== "string"
        || value.session_id !== undefined || value.exit_code !== result.exitCode || value.output !== result.output
        || emitted?.isError || (result.isError === true) !== (result.exitCode !== 0)) return [];
      return [index];
    });
    if (candidates.length === 1) {
      const index = candidates[0]!;
      matches.set(index, (matches.get(index) ?? 0) + 1);
    }
  }
  return [...matches].flatMap(([index, count]) => count === 1 ? [index] : []);
}

function sameWorkdir(requested: unknown, observed: unknown): boolean {
  if (typeof requested !== "string") return true;
  if (typeof observed !== "string") return false;
  const windows = (path: string) => path.replace(/^\/(?=[a-z]:)/iu, "").replaceAll("\\", "/").toLowerCase();
  return /^\/?[a-z]:[\\/]/iu.test(observed) ? windows(requested) === windows(observed) : requested === observed;
}

/** Older rollout adapters flatten the native PowerShell argv into a single string. */
export function unwrapPowerShell(line: string): string {
  return line.replace(/^(?:(?:[a-z]:[\\/]|\\\\)[^\r\n]*?[\\/])?(?:pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+)?-(?:Command|c)\s/iu, "");
}

export function shellScript(argv: readonly string[]): string | undefined {
  const shell = argv[0]?.split(/[\\/]/u).pop()?.toLowerCase();
  if (argv.length === 3 && ["bash", "sh", "zsh"].includes(shell ?? "") && /^-l?c$/u.test(argv[1] ?? "")) return argv[2];
  if (!/^(?:pwsh|powershell)(?:\.exe)?$/u.test(shell ?? "")) return undefined;
  const args = argv.slice(1);
  if (args[0]?.toLowerCase() === "-noprofile") args.shift();
  return args.length === 2 && /^-(?:command|c)$/iu.test(args[0] ?? "") ? args[1] : undefined;
}

export function codexCommands(providerMetadata: unknown): CodexCommand[] {
  const items = (providerMetadata as { cadre?: { codexCommands?: unknown } } | undefined)?.cadre?.codexCommands;
  return Array.isArray(items) ? items.flatMap((item) => readCodexCommand(item) ?? []) : [];
}

export function commandInput(command: CodexCommand) {
  return { command: command.command, ...(command.cwd === undefined ? {} : { workdir: command.cwd }) };
}

export function commandMetadata(command: CodexCommand) {
  return { cadre: { nativeOutput: true, ...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
    ...(command.durationMs === undefined ? {} : { durationMs: command.durationMs }) } };
}

export type CodexOperation = ContainedToolCall & { resultIndex: number; execution?: CodexCommand };
const COMMAND_TOOLS = new Set(["exec_command", "shell", "shell_command", "local_shell", "commandExecution"]);

/** Actual executions replace inferred commands, including commands a branch never executed. */
export function codexExecOperations(input: unknown, providerMetadata: unknown): CodexOperation[] {
  const covered = (providerMetadata as { cadre?: { coveredCodexCalls?: number[] } } | undefined)?.cadre?.coveredCodexCalls;
  const calls = codexExecCalls(input).map((call, resultIndex) => ({ ...call, resultIndex }))
    .filter((call) => !covered?.includes(call.resultIndex));
  const native = codexCommands(providerMetadata).map((execution) => {
    const cmd = shellScript(execution.command);
    const matching = calls.filter((call) => {
      if (typeof call.input !== "object" || call.input === null) return false;
      const fields = call.input as Record<string, unknown>;
      return COMMAND_TOOLS.has(call.name.replace(/^functions\./u, "")) && typeof fields.cmd === "string"
        && fields.cmd === cmd && (fields.workdir === undefined || fields.workdir === execution.cwd);
    });
    // Matching only restores agent parameters. The command, output and verdict always come from
    // this native item's own ID, even when identical commands make the parameters ambiguous.
    const parameters = matching.length === 1 ? matching[0]!.input as Record<string, unknown> : {};
    return { name: "commandExecution", input: { ...parameters, ...commandInput(execution) }, execution, resultIndex: -1 };
  });
  if (native.length === 0) return calls;
  let inserted = false;
  const operations = calls.flatMap<CodexOperation>((call) => {
    if (!COMMAND_TOOLS.has(call.name.replace(/^functions\./u, ""))) return [call];
    if (inserted) return [];
    inserted = true;
    return native;
  });
  return inserted ? operations : [...operations, ...native];
}
