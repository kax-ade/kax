import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { codexExecOperations, linkCodexCommands, readCodexCommand } from "./codexCommands.js";
import { describeTool, summarizeRun, toolOutcome } from "./tool-kind.js";

const command = (id: string, cmd = id, output = `${id} output`) => ({ id, command: ["/bin/zsh", "-lc", cmd], output, isError: false });
const event = (seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg => ({
  type: "session.event", sessionId: "s", seq, ts: "2026-10-12T10:00:00Z", event: { kind, data },
});
const call = (seq: number, id: string) => event(seq, "tool_call", { toolCallId: id, name: "exec", input: "script" });
const completed = (seq: number, item: ReturnType<typeof command>) => event(seq, "status", { phase: "codex_command_completed", detail: item });

describe("native Codex commands", () => {
  it("keeps the native command and output together when completion order differs from source order", () => {
    const script = 'await Promise.all([tools.exec_command({cmd: "first"}), tools.exec_command({cmd: "second"})]);';
    const metadata = { cadre: { codexCommands: [command("second"), command("first")] } };
    const operations = codexExecOperations(script, metadata);
    expect(operations.map((op) => [describeTool(op.name, op.input).command, op.execution?.output])).toEqual([
      ["second", "second output"], ["first", "first output"],
    ]);
    expect(summarizeRun([{ toolName: "exec", argsText: JSON.stringify(script), result: "no printed results", providerMetadata: metadata }])).toMatchObject({ count: 2, counts: { ran: 2 } });
  });
  it("counts executed commands instead of every branch in the source, retaining non-command activities", () => {
    const script = 'if (false) await tools.exec_command({cmd: "unused"}); await tools.exec_command({cmd: "real"}); await tools.apply_patch("*** Update File: a.ts");';
    const operations = codexExecOperations(script, { cadre: { codexCommands: [command("actual", "real")] } });
    expect(operations.map((op) => op.name)).toEqual(["commandExecution", "apply_patch"]);
    expect(operations[1]?.resultIndex).toBe(2);
  });
  it("links only an unambiguous open wrapper, preserves independent items and deduplicates native IDs", () => {
    const events = [call(0, "a"), completed(1, command("one")), completed(2, command("one", "one", "updated")),
      event(3, "tool_result", { toolCallId: "a", output: "done" }), completed(4, command("outside")),
      call(5, "b"), call(6, "c"), completed(7, command("ambiguous")),
      event(8, "user_message", { text: "next" }), completed(9, command("after-user"))];
    const links = linkCodexCommands(events);
    expect(links.byCall.get(0)).toEqual([command("one", "one", "updated")]);
    expect([...links.independent.keys()]).toEqual([4, 7, 9]);
    expect(links.byCall.has(5)).toBe(false);
    expect(links.byCall.has(6)).toBe(false);
  });
  it("uses structured path decoding and preserves CLI text that resembles host bookkeeping", () => {
    const item = readCodexCommand({ ...command("one"), cwd: "file:///Users/liu/a%20folder", durationMs: 1200, exitCode: 1 });
    expect(item?.cwd).toBe("/Users/liu/a folder");
    const output = "Chunk ID: actual-cli-text\nWall time: 2 seconds\nProcess exited with code 0\nOutput:\nactual text";
    expect(toolOutcome("shell", output, false, { cadre: { nativeOutput: true, exitCode: 1, durationMs: 1200 } })).toMatchObject({ output, durationMs: 1200, exitCode: 1, failed: true });
    expect(readCodexCommand({ ...command("one"), command: [null] })).toBeUndefined();
  });
  it("restores unique agent parameters while identical commands retain their own native outputs", () => {
    const script = 'await tools.exec_command({cmd: "same", max_output_tokens: 100}); await tools.exec_command({cmd: "same", max_output_tokens: 200});';
    const operations = codexExecOperations(script, { cadre: { codexCommands: [command("a", "same", "one"), command("b", "same", "two")] } });
    expect(operations.map((op) => op.execution?.output)).toEqual(["one", "two"]);
    expect(operations[0]?.input).not.toHaveProperty("max_output_tokens");
    const unique = codexExecOperations('await tools.exec_command({cmd: "unique", max_output_tokens: 1500});', { cadre: { codexCommands: [command("c", "unique")] } });
    expect(unique[0]?.input).toHaveProperty("max_output_tokens", 1500);
  });
});
