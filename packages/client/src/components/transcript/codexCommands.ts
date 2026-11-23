import type { SessionEventMsg } from "@cadre/protocol";
import { codexExecCalls, codexExecOutput, codexExecResults, type ContainedToolCall } from "./codexExec.js";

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
export function linkCodexCommands(
  events: readonly SessionEventMsg[],
  waits: { outputs: ReadonlyMap<number, string>; settledAt: ReadonlyMap<number, number> } = { outputs: new Map(), settledAt: new Map() },
) {
  type Cell = { index: number; input: unknown; turn: number; end?: number; output?: unknown; safe?: boolean };
  const pending = new Map<string, Cell>();
  const cells: Cell[] = [];
  const items = new Map<string, { index: number; turn: number; cwd: unknown; script: string; result?: Record<string, unknown> }>();
  const commands = new Map<string, { command: CodexCommand; owner?: number; index: number }>();
  let turn = 0;
  events.forEach((event, index) => {
    const raw = event.event.data;
    const data = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
    if (event.event.kind === "user_message") {
      turn += 1;
      pending.clear();
    }
    if (event.event.kind === "tool_call" && typeof data.toolCallId === "string") {
      if (data.name === "exec" || data.name === "functions.exec") {
        const cell = { index, input: data.input, turn };
        pending.set(data.toolCallId, cell);
        cells.push(cell);
      }
      const native = data.input as { command?: unknown; cwd?: unknown } | undefined;
      if (data.name === "commandExecution" && data.toolCallId.startsWith("exec-")
        && !items.has(data.toolCallId) && typeof native?.command === "string") {
        items.set(data.toolCallId, { index, turn, script: unwrapPowerShell(native.command), cwd: native.cwd });
      }
    }
    if (event.event.kind === "tool_result" && typeof data.toolCallId === "string") {
      const item = items.get(data.toolCallId);
      if (item && !item.result) item.result = data;
      const cell = pending.get(data.toolCallId);
      if (cell) {
        pending.delete(data.toolCallId);
        cell.end = waits.settledAt.get(index) ?? index;
        cell.output = waits.outputs.get(index) ?? data.output;
        cell.safe = data.isError !== true && data.attachments === undefined;
      }
    }
    const owner = pending.size === 1 ? pending.values().next().value : undefined;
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
  return { byCall, independent, ...coverRolloutCommands(cells, items.values()) };
}

/** Native completions can land after their wrapper returns a process ID. Match within the turn
 * using command/workdir and result evidence, retaining the native row in completion order. */
function coverRolloutCommands(
  cells: readonly { index: number; input: unknown; turn: number; end?: number; output?: unknown; safe?: boolean }[],
  items: Iterable<{ index: number; turn: number; cwd: unknown; script: string; result?: Record<string, unknown> }>,
) {
  const slots = new Map<number, Map<string, {
    cell: number; slot: number; start: number; end: number; cwd: unknown;
    emitted?: Record<string, unknown>; stdout?: string;
  }[]>>();
  const counts = new Map<number, number>();
  for (const cell of cells) {
    if (cell.end === undefined || !cell.safe) continue;
    const calls = codexExecCalls(cell.input);
    if (calls.length === 0) continue;
    counts.set(cell.index, calls.length);
    const results = codexExecResults(cell.output, calls.length, calls.length === 1 || calls.every((call, index) => call.outputIndex === index));
    const body = typeof cell.output === "string" && /^Script completed\r?\n/u.test(cell.output) ? codexExecOutput(cell.output) : undefined;
    calls.forEach((call, slot) => {
      const args = call.input as { cmd?: unknown; workdir?: unknown; work_dir?: unknown } | undefined;
      if (call.name.replace(/^functions\./u, "") !== "exec_command" || typeof args?.cmd !== "string") return;
      const emitted = results[slot];
      const value = emitted?.result as Record<string, unknown> | undefined;
      const commandResult = !emitted?.isError && typeof value?.chunk_id === "string" && typeof value.output === "string" ? value : undefined;
      const stdout = calls.length === 1 ? body : undefined;
      if (!commandResult && stdout === undefined) return;
      const byScript = slots.get(cell.turn) ?? new Map();
      slots.set(cell.turn, byScript);
      const key = lines(args.cmd);
      const candidates = byScript.get(key) ?? [];
      byScript.set(key, candidates);
      candidates.push({ cell: cell.index, slot, start: cell.index, end: cell.end!, cwd: args.workdir ?? args.work_dir,
        ...(commandResult === undefined ? {} : { emitted: commandResult }), ...(stdout === undefined ? {} : { stdout }) });
    });
  }
  const coveredByCall = new Map<number, number[]>();
  const claimed = new Map<number, Set<number>>();
  const nativeByTurn = new Map<number, Map<string, number>>();
  const native = [...items];
  for (const item of native) {
    const scripts = nativeByTurn.get(item.turn) ?? new Map<string, number>();
    const script = lines(item.script);
    scripts.set(script, (scripts.get(script) ?? 0) + 1);
    nativeByTurn.set(item.turn, scripts);
  }
  for (const item of native) {
    const result = item.result;
    if (typeof result?.output !== "string") continue;
    const output = lines(result.output).trimEnd();
    const script = lines(item.script);
    const candidates = slots.get(item.turn)?.get(script) ?? [];
    const matches = candidates.filter((candidate) => {
      if (candidate.start >= item.index || !sameWorkdir(candidate.cwd, item.cwd)) return false;
      const emitted = candidate.emitted;
      if (emitted?.session_id !== undefined) {
        // Older normalized events did not retain the process ID. In that case require a unique
        // command in the turn and corroborate it using the initial chunk of process output.
        if (result.processId !== undefined) return String(emitted.session_id) === String(result.processId);
        return candidates.length === 1 && nativeByTurn.get(item.turn)?.get(script) === 1
          && typeof emitted.output === "string" && output.startsWith(lines(emitted.output).trimEnd());
      }
      if (item.index >= candidate.end) return false;
      if (emitted) return emitted.exit_code === result.exitCode && lines(String(emitted.output)).trimEnd() === output;
      return candidate.stdout !== undefined && lines(candidate.stdout) === output.trimStart();
    });
    if (matches.length !== 1) continue;
    const { cell, slot } = matches[0]!;
    const set = claimed.get(cell) ?? new Set<number>();
    set.add(slot);
    claimed.set(cell, set);
  }
  const hidden = new Set<number>();
  for (const [cell, set] of claimed) {
    if (set.size === counts.get(cell)) hidden.add(cell);
    else coveredByCall.set(cell, [...set]);
  }
  return { hidden, coveredByCall };
}

const lines = (value: string) => value.replaceAll("\r\n", "\n");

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
