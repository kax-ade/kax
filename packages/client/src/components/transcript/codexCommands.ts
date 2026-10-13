import type { SessionEventMsg } from "@cadre/protocol";
import { codexExecCalls, type ContainedToolCall } from "./codexExec.js";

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
  const pending = new Map<string, number>();
  const commands = new Map<string, { command: CodexCommand; owner?: number; index: number }>();
  events.forEach((event, index) => {
    const raw = event.event.data;
    const data = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    if (event.event.kind === "user_message") pending.clear();
    if (event.event.kind === "tool_call" && (data.name === "exec" || data.name === "functions.exec") && typeof data.toolCallId === "string") {
      pending.set(data.toolCallId, index);
    }
    if (event.event.kind === "tool_result" && typeof data.toolCallId === "string") pending.delete(data.toolCallId);
    if (event.event.kind !== "status" || data.phase !== "codex_command_completed") return;
    const command = readCodexCommand(data.detail);
    if (!command) return;
    const previous = commands.get(command.id);
    commands.set(command.id, { command, index, owner: previous ? previous.owner : (pending.size === 1 ? pending.values().next().value : undefined) });
  });
  const byCall = new Map<number, CodexCommand[]>();
  const independent = new Map<number, CodexCommand>();
  for (const { command, owner, index } of commands.values()) {
    if (owner === undefined) independent.set(index, command);
    else byCall.set(owner, [...(byCall.get(owner) ?? []), command]);
  }
  return { byCall, independent };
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
  const calls = codexExecCalls(input).map((call, resultIndex) => ({ ...call, resultIndex }));
  const native = codexCommands(providerMetadata).map((execution) => {
    const shell = execution.command[0]?.split(/[\\/]/u).pop();
    const cmd = execution.command.length === 3 && ["bash", "sh", "zsh"].includes(shell ?? "")
      && /^-l?c$/u.test(execution.command[1] ?? "") ? execution.command[2] : undefined;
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
