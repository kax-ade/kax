import { describe, expect, it } from "vitest";

import { mergeCodexPollResults, type ContainedToolCall } from "./codexExec.js";

const call = (name: string, input: unknown, outputIndex: number): ContainedToolCall => ({ name, input, outputIndex });

describe("mergeCodexPollResults", () => {
  it("folds a poll's output and completion into the command result", () => {
    const calls = [
      call("exec_command", { cmd: "pnpm test" }, 0),
      call("write_stdin", { session_id: 42, chars: "" }, 1),
    ];
    const merged = mergeCodexPollResults(calls, [
      { result: { session_id: 42, output: "starting" }, isError: false },
      { result: { output: "finished", exit_code: 0 }, isError: false },
    ]);
    expect(merged[0]).toEqual({ result: { output: "starting\nfinished", exit_code: 0 }, isError: false });
    expect(merged[1]).toEqual({ result: { output: "finished", exit_code: 0 }, isError: false });
  });

  it("keeps a poll running when the process returns another session id", () => {
    const merged = mergeCodexPollResults(
      [call("exec_command", { cmd: "cargo test" }, 0), call("write_stdin", { session_id: 7 }, 1)],
      [{ result: { session_id: 7, output: "one" }, isError: false }, { result: { session_id: 7, output: "two" }, isError: false }],
    );
    expect(merged[0]?.result).toEqual({ session_id: 7, output: "one\ntwo" });
  });
});
