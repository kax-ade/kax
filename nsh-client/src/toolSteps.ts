import { LocalDaemon } from "kax-native";
import { codexExecOperations, commandMetadata } from "../../packages/client/src/components/transcript/codexCommands";
import { codexExecCalls, codexExecOutput, mergeCodexPollResults, type ContainedToolResult } from "../../packages/client/src/components/transcript/codexExec";
import type { TranscriptEntry } from "./types";
import type { ToolResultDetail } from "./transcript";

const identities = new WeakMap<object, Map<string, object>>();

// The source script is inspected by the same non-executing syntax parser
// used for browser archives. The native bridge validates result indexes.
export function toolSteps(entry: TranscriptEntry, result?: ToolResultDetail) {
  const single = [{ entry, result }];
  if (entry.toolName !== "exec" && entry.toolName !== "functions.exec") return single;
  let args: unknown;
  try { args = JSON.parse(entry.text); } catch { args = entry.text; }
  const calls = codexExecCalls(args);
  const operations = codexExecOperations(args, entry.providerMetadata)
    .filter(op => op.name.replace(/^functions\./, "") !== "write_stdin");
  if (!operations.length) return single;
  const decoded: ContainedToolResult[] = result && calls.length > 1
    ? JSON.parse(LocalDaemon.batchResults(codexExecOutput(result.text), calls.length,
        calls.every((call, i) => call.outputIndex === i))) : [];
  const outcomes = mergeCodexPollResults(calls, decoded);
  const source = entry.disclosureKey ?? entry;
  const keys = identities.get(source) ?? new Map<string, object>();
  identities.set(source, keys);
  const fallback = operations.findIndex(op => !op.execution && !outcomes[op.resultIndex]);
  return operations.map((op, index) => {
    const key = op.execution ? "native-" + op.execution.id : String(op.resultIndex);
    if (!keys.has(key)) keys.set(key, {});
    const step: TranscriptEntry = {
      ...entry, id: entry.id + "-" + key, toolName: op.name,
      text: JSON.stringify(op.input) ?? "", disclosureKey: keys.get(key),
      providerMetadata: op.execution ? commandMetadata(op.execution) : undefined,
      filePath: undefined, fileLine: undefined,
    };
    const outcome = outcomes[op.resultIndex];
    const output = op.execution?.output ?? outcome?.result;
    if (op.execution || outcome) return { entry: step, result: {
      text: typeof output === "string" ? output : JSON.stringify(output) ?? "",
      isError: op.execution?.isError ?? outcome?.isError ?? false,
    }};
    if (calls.length === 1) return { entry: step, result };
    return { entry: step, result: result ? {
      text: index === fallback ? result.text : "", isError: index === fallback && result.isError,
      batch: index === fallback ? "combined" as const : "shared" as const,
    } : undefined };
  });
}
