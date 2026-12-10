import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { normalizeCodexRollout } from "@cadre/adapter";

import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";
import { ToolRowExtensionsProvider, type ToolRowExtension } from "./toolRowSlots.js";

/**
 * The tool row and its group (#1029): one quiet line per call, a wrapped card when opened, the
 * "Ran N commands" group, and the two extension slots other features plug into.
 */
function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts = "2026-06-08T10:00:00Z"): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data } };
}

function mount(events: SessionEventMsg[], extensions?: readonly ToolRowExtension[], settled = false) {
  const thread = (
    <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
      <TranscriptThread settled={settled} />
    </TranscriptRuntimeProvider>
  );
  return render(extensions ? <ToolRowExtensionsProvider extensions={extensions}>{thread}</ToolRowExtensionsProvider> : thread);
}

/**
 * Open every finished group of tool calls. A group folds once its calls are done, so a case about the
 * rows inside one opens it first, as a reader would.
 */
function openRuns<T extends { container: HTMLElement }>(mounted: T): T {
  for (const run of mounted.container.querySelectorAll<HTMLButtonElement>("[data-tool-run] > button[data-tool-toggle='false']")) {
    fireEvent.click(run);
  }
  return mounted;
}

function bash(seq: number, id: string, command: string): SessionEventMsg {
  return evt(seq, "tool_call", { toolCallId: id, name: "Bash", input: { command } });
}

function result(seq: number, id: string, output: string, extra: Record<string, unknown> = {}, ts?: string): SessionEventMsg {
  return evt(seq, "tool_result", { toolCallId: id, output, ...extra }, ts);
}

function header(container: HTMLElement, id = "Bash"): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(`[data-tool-call="${id}"] button[data-tool-toggle]`)!;
}

describe("a tool row", () => {
  it("settles an unfinished command and tool group when their round ends", () => {
    const events = [
      evt(0, "user_message", { text: "Run checks" }),
      evt(1, "tool_call", { toolCallId: "command", name: "exec_command", input: { cmd: "background check" } }),
      result(2, "command", "Chunk ID: run\nWall time: 1 seconds\nProcess running with session ID 12\nOutput:\nCheck started"),
      bash(3, "other", "second check"),
    ];
    const view = mount(events);
    expect(view.container.querySelector('[data-tool-call="exec_command"]')?.getAttribute("data-tool-state")).toBe("running");
    view.unmount();
    const completed = mount([
      ...events, evt(4, "assistant_text", { text: "Checks initiated." }),
      evt(5, "status", { phase: "turn/completed", detail: { turn: { durationMs: 82_000, status: "completed" } } }, "2026-06-08T10:05:00Z"),
      evt(6, "status", { phase: "task_complete" }, "2026-06-08T10:05:00Z"),
      evt(7, "status", { phase: "thread_goal_updated" }, "2026-06-08T10:08:00Z"),
    ], undefined, true);
    fireEvent.click(completed.container.querySelector("[data-round-header] button")!);
    openRuns(completed);
    expect(completed.container.querySelector("[data-tool-run-label]")?.textContent).toBe("Ran 2 commands");
    expect(completed.container.querySelector("[data-tool-spinner]")).toBeNull();
    expect(completed.container.querySelector('[data-tool-call="exec_command"]')?.getAttribute("data-tool-state")).toBe("finished");
    expect(completed.container.querySelector('[data-tool-call="Bash"]')?.getAttribute("data-tool-state")).toBe("finished");
    expect(completed.container.querySelector("[data-round-header]")?.textContent).toContain("1m 22s");
    fireEvent.click(header(completed.container, "exec_command"));
    expect(completed.container.querySelector("[data-tool-result]")?.textContent).toContain("Check started");
  });

  it("uses a JavaScript title as the row and keeps the actual tool and code in its card", () => {
    const view = openRuns(mount([
      evt(0, "tool_call", { toolCallId: "a", name: "js", input: { title: "Reading the window", code: "await readWindow()" } }),
      result(1, "a", "window result"),
      evt(2, "tool_call", { toolCallId: "b", name: "mcp__node_repl__js", input: { title: "Checking the result", code: "console.log(result)" } }),
      result(3, "b", "ok"),
    ]));
    expect(view.container.querySelector("[data-tool-run-label]")?.textContent).toBe("Ran 2 commands");
    expect(view.container.querySelector('[data-tool-call="js"] [data-tool-activity]')?.textContent).toBe("Reading the window");
    const js = header(view.container, "mcp__node_repl__js");
    expect(js.querySelector("[data-tool-activity]")?.textContent).toBe("Checking the result");
    expect(screen.queryByText("console.log(result)", { exact: false })).toBeNull();
    fireEvent.click(js);
    expect(js.querySelector("[data-tool-activity]")?.textContent).toBe("Checking the result");
    const card = view.container.querySelector('[data-tool-call="mcp__node_repl__js"] [data-tool-card]');
    expect(card?.textContent).toContain("mcp__node_repl__js");
    expect(card?.textContent).toContain("console.log(result)");
  });
  it("folds polling and sent input into the original command across assistant messages", () => {
    const running = (id: number, output: string) =>
      "Chunk ID: run\nWall time: 1 seconds\nProcess running with session ID " + id + "\nOutput:\n" + output;
    const direct = (seq: number, id: string, name: string, input: unknown) => evt(seq, "tool_call", { toolCallId: id, name, input });
    const view = openRuns(mount([
      direct(0, "a", "functions.exec_command", { cmd: "first command" }), result(1, "a", running(17, "first start\n")),
      direct(2, "b", "exec_command", { cmd: "second command" }), result(3, "b", running(18, "second start")),
      evt(4, "assistant_text", { text: "Waiting for commands." }),
      direct(5, "poll", "functions.write_stdin", { session_id: 17, chars: "" }), result(6, "poll", running(17, "first pro")),
      direct(7, "input", "write_stdin", { session_id: 17, chars: "yes\n" }),
      result(8, "input", "Chunk ID: run\nWall time: 2 seconds\nProcess exited with code 2\nFinal output:\ngress\nfirst finish"),
    ]));
    expect(screen.queryByText(/Checked command output|Sent input to command/)).toBeNull();
    expect(view.container.querySelectorAll('[data-tool-call$="write_stdin"]')).toHaveLength(0);
    expect(view.container.querySelectorAll("[data-tool-run]")).toHaveLength(1);
    expect(view.container.querySelector("[data-tool-run-label]")?.textContent).toContain("2 commands");
    const first = view.container.querySelector('[data-tool-call="functions.exec_command"]')!;
    const second = view.container.querySelector('[data-tool-call="exec_command"]')!;
    expect(first.getAttribute("data-tool-state")).toBe("failed");
    expect(second.getAttribute("data-tool-state")).toBe("running");
    fireEvent.click(first.querySelector("button")!);
    expect(first.querySelector("[data-tool-result]")?.textContent).toContain("first start\nfirst progress\nfirst finish");
    expect(first.textContent).not.toContain("second start");
    expect(first.textContent).toContain("Exit code 2");
  });

  it("folds a later polling wrapper into the right command in a batch", () => {
    const payload = (slot: number, output: string, state: { session_id: number } | { exit_code: number }) =>
      JSON.stringify({ i: slot, status: "fulfilled", value: { chunk_id: "cmd", wall_time_seconds: 1, output, ...state } });
    const cell = (seq: number, id: string, input: string) => evt(seq, "tool_call", { toolCallId: id, name: "exec", input: { input } });
    const view = openRuns(mount([
      cell(0, "batch", 'text(await tools.exec_command({cmd: "first command"})); text(await tools.exec_command({cmd: "second command"})); text(await tools.write_stdin({session_id: 12}));'),
      result(1, "batch", [payload(0, "first start\n", { session_id: 11 }), payload(1, "second start\n", { session_id: 12 }), payload(2, "second output", { exit_code: 0 })].join("\n")),
      evt(2, "assistant_text", { text: "Waiting for the first command." }),
      cell(3, "poll", 'text(await tools.write_stdin({session_id: 11, chars: ""}));'),
      result(4, "poll", "Script completed\nWall time: 1 seconds\nOutput:\n" + payload(0, "first finish", { exit_code: 0 })),
    ]));
    expect(view.container.querySelectorAll('[data-tool-call="exec"]')).toHaveLength(1);
    const commands = view.container.querySelectorAll('[data-tool-call="exec_command"]');
    expect(commands).toHaveLength(2);
    fireEvent.click(commands[0]!.querySelector("button")!);
    fireEvent.click(commands[1]!.querySelector("button")!);
    expect(commands[0]!.querySelector("[data-tool-result]")?.textContent).toContain("first start\nfirst finish");
    expect(commands[1]!.querySelector("[data-tool-result]")?.textContent).toContain("second output");
    expect(commands[1]!.querySelector("[data-tool-result]")?.textContent).toContain("second start\nsecond output");
  });

  it("renders native rollout commands once, in completion order, across a yielding cell", () => {
    const wrapped = (seq: number, script: string) =>
      evt(seq, "tool_call", { toolCallId: "cell", name: "exec", input: { input: script } });
    const native = (seq: number, id: number, cmd: string, output: string) => [
      evt(seq, "tool_call", { toolCallId: `exec-${id}`, name: "commandExecution", input: { command: cmd, cwd: "/D:/work" } }),
      result(seq + 1, `exec-${id}`, output, { processId: String(id), exitCode: 0, durationMs: 750 }),
    ];
    const envelope = (id: number, output: string, running = false) => JSON.stringify({
      status: "fulfilled", value: { chunk_id: String(id), output, wall_time_seconds: 0.5, ...(running ? { session_id: id } : { exit_code: 0 }) },
    });
    const script = 'const w = "D:\\\\work"; (await Promise.allSettled([tools.exec_command({cmd:"slow",workdir:w}),tools.exec_command({cmd:"fast",workdir:w})])).forEach(text);';
    const view = openRuns(mount([
      wrapped(0, script),
      result(1, "cell", "Script running with cell ID example:1\nWall time: 0.1 seconds\nOutput:\n"),
      ...native(2, 17, "fast", "fast output"),
      evt(4, "tool_call", { toolCallId: "wait", name: "wait", input: { cell_id: "example:1" } }),
      result(5, "wait", "Script completed\nWall time: 0.2 seconds\nOutput:\n" + [envelope(18, "", true), envelope(17, "fast output")].join("\n")),
      ...native(6, 18, "slow", "slow output"),
      evt(8, "tool_call", { toolCallId: "external", name: "wait", input: { id: "external-job" } }),
      result(9, "external", "external result"),
    ]));
    expect(view.container.querySelectorAll('[data-tool-call="exec"]')).toHaveLength(0);
    expect(view.container.querySelectorAll('[data-tool-call="wait"]')).toHaveLength(1);
    const rows = [...view.container.querySelectorAll('[data-tool-call="commandExecution"]')];
    expect(rows.map((row) => row.querySelector("[data-tool-target]")?.textContent)).toEqual(["fast", "slow"]);
    fireEvent.click(rows[1]!.querySelector("button")!);
    expect(rows[1]!.querySelector("[data-tool-result]")?.textContent).toContain("slow output");
  });

  it("retains polling output when the originating command is outside the loaded history", () => {
    const view = mount([
      evt(0, "tool_call", { toolCallId: "poll", name: "write_stdin", input: { session_id: 99, chars: "" } }),
      result(1, "poll", "available output"),
    ]);
    const poll = view.container.querySelector('[data-tool-call="write_stdin"]')!;
    expect(poll.querySelector("[data-tool-activity]")?.textContent).toBe("Used");
    fireEvent.click(poll.querySelector("button")!);
    expect(poll.querySelector("[data-tool-result]")?.textContent).toContain("available output");
  });

  /**
   * A `codex_command_completed` status, as a daemon built from the recovered work recorded it. No
   * normalizer emits it any more (#1246 draws a nested command as a tool call), so these events are
   * fed in as stored rather than produced from a rollout.
   */
  it("uses recorded native commands for reversed, unprinted parallel results and separates input from CLI output", () => {
    const script = 'await Promise.all([tools.exec_command({cmd: "first", workdir: "/one"}), tools.exec_command({cmd: "second", workdir: "/two"})]);';
    const completed = (seq: number, id: string, cmd: string, cwd: string, output: string, durationMs: number, exitCode: number) =>
      evt(seq, "status", { phase: "codex_command_completed", detail: {
        id, command: ["/bin/zsh", "-lc", cmd], cwd, output, exitCode, durationMs, isError: exitCode !== 0,
      } });
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "native-batch", name: "exec", input: script }),
      completed(1, "second-id", "second", "file:///two", "second output", 2300, 1),
      completed(2, "first-id", "first", "file:///one", "first output", 1200, 0),
      result(3, "native-batch", "Script completed\nWall time: 2.4 seconds\nOutput:\n\n"),
    ]);
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    expect(group.textContent).toContain("Ran 2 commands");
    if (group.getAttribute("data-tool-toggle") === "false") fireEvent.click(group);
    const rows = container.querySelectorAll('[data-tool-call="commandExecution"]');
    expect(rows).toHaveLength(2);
    for (const row of rows) fireEvent.click(row.querySelector("button")!);
    expect(rows[0]?.textContent).toContain("Ran command in 2.3s");
    expect(rows[0]?.querySelector("[data-tool-input]")?.textContent).toContain("Agent input$ secondArguments");
    expect(rows[0]?.querySelector("[data-tool-input]")?.textContent).toContain("/two");
    expect(rows[0]?.querySelector("[data-tool-result]")?.textContent).toBe("CLI outputsecond output");
    expect(rows[0]?.textContent).not.toContain("first output");
    expect(rows[1]?.querySelector("[data-tool-result]")?.textContent).toBe("CLI outputfirst output");
    expect(rows[1]?.textContent).not.toContain("second output");
    expect(rows[0]?.getAttribute("data-tool-state")).toBe("failed");
    expect(container.querySelector("[data-tool-combined-output]")).toBeNull();
  });

  /**
   * The current wire (#1246): a command Codex ran inside an `exec` cell is a `commandExecution` call
   * and result of its own, and whether the cell is drawn too is decided from the cell alone
   * (`drawnExecCells`). Whichever way that goes, no command's output may be lost.
   */
  describe("a command Codex ran inside an exec cell", () => {
    const nested = (id: string, cmd: string, output: string, exitCode: number) => ({
      type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id,
        command: ["/bin/zsh", "-lc", cmd], cwd: "file:///repo", aggregated_output: output, exit_code: exitCode,
        duration: { secs: 1, nanos: 200_000_000 }, status: "completed" } },
    });
    const rollout = (cellOutput: string) => [
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "cell", name: "exec", input: 'text(await tools.exec_command({cmd: "pnpm test"}));' } },
      nested("exec-1", "pnpm test", "all green", 0),
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "cell", output: cellOutput } },
    ].flatMap((line) => normalizeCodexRollout(JSON.stringify(line)));
    const mountRollout = (cellOutput: string) =>
      openRuns(mount(rollout(cellOutput).map((record, index) => evt(index, record.kind, record.data))));

    it("keeps the command and its output when the cell is drawn by its tools", () => {
      // The cell says its command exited, so `drawnExecCells` hides it: the command row is all there is.
      const exited = JSON.stringify({ chunk_id: "c1", output: "all green", wall_time_seconds: 1.2, exit_code: 0 });
      const { container } = mountRollout(`Script completed\nWall time: 1.2 seconds\nOutput:\n\n${exited}`);
      const rows = container.querySelectorAll('[data-tool-call="commandExecution"]');
      expect(rows).toHaveLength(1);
      fireEvent.click(rows[0]!.querySelector("button")!);
      expect(rows[0]!.textContent).toContain("all green");
    });

    it("keeps the command and its output when the cell is kept", () => {
      // Nothing in the cell's output shows the command exited, so the cell stays drawn — and the
      // command's own row must still carry what it printed.
      const { container } = mountRollout("Script completed\nWall time: 1.2 seconds\nOutput:\n\n");
      const rows = container.querySelectorAll('[data-tool-call="commandExecution"]');
      expect(rows).toHaveLength(1);
      fireEvent.click(rows[0]!.querySelector("button")!);
      expect(rows[0]!.textContent).toContain("all green");
    });

    it("shows one row per actual or outstanding command in a mixed PowerShell cell", () => {
      const command = "$file='src/App.tsx'; Get-Content -Raw $file";
      const pending = "npm run check";
      const script = [command, command, pending].map((cmd) => `text(await tools.exec_command(${JSON.stringify({ cmd })}));`).join("\n");
      const completed = (id: string, output: string) => {
        const record = nested(id, command, output, 0);
        record.payload.item.command = ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", command];
        return record;
      };
      const records = [
        { type: "response_item", payload: { type: "custom_tool_call", call_id: "powershell-cell", name: "exec", input: script } },
        completed("exec-first", "first output"),
        completed("exec-second", "second output"),
        { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "powershell-cell", output: "Script completed\nWall time 10 seconds\nOutput:\n\n" + [
          { chunk_id: "first", exit_code: 0, output: "first output" },
          { chunk_id: "second", exit_code: 0, output: "second output" },
          { chunk_id: "still-running", session_id: 42, output: "waiting for check" },
        ].map((item) => JSON.stringify(item)).join("\n") } },
      ].flatMap((line) => normalizeCodexRollout(JSON.stringify(line)));
      const { container } = openRuns(mount(records.map((record, index) => evt(index, record.kind, record.data))));
      const targets = [...container.querySelectorAll("[data-tool-target]")].map((target) => target.textContent);
      expect(targets.sort()).toEqual([command, command, pending].sort());
      const calls = [...container.querySelectorAll('[data-tool-call="commandExecution"], [data-tool-call="exec_command"]')];
      expect(calls).toHaveLength(3);
      for (const call of calls) fireEvent.click(call.querySelector("button")!);
      expect(container.querySelector('[data-tool-call="exec_command"] [data-tool-result]')?.textContent).toContain("waiting for check");
      expect(calls.filter((call) => call.getAttribute("data-tool-call") === "commandExecution").map((call) => call.querySelector("[data-tool-result]")?.textContent)).toEqual([
        "CLI outputfirst output", "CLI outputsecond output",
      ]);
    });
  });

  /** The user's rule: a group whose calls have finished is folded to its one summary line. */
  it("collapses a finished group by default and keeps a running one open", () => {
    const finished = mount([bash(0, "a", "ls"), result(1, "a", "x"), bash(2, "b", "pwd"), result(3, "b", "y")]);
    const group = finished.container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    expect(group.textContent).toContain("Ran 2 commands");
    expect(group.getAttribute("data-tool-toggle")).toBe("false");
    finished.unmount();

    const running = mount([bash(0, "a", "ls"), result(1, "a", "x"), bash(2, "b", "sleep 9")]);
    expect(running.container.querySelector("[data-tool-run] > button")!.getAttribute("data-tool-toggle")).toBe("true");
  });

  /**
   * In a running round, the latest group stays open between two calls of one burst — else it would
   * fold the moment one call finished and reopen as the next streamed in. It folds once something
   * follows it: the agent's next words, here.
   */
  it("keeps a running round's latest group open between calls, and folds it once the agent moves on", () => {
    const calls = [bash(0, "a", "ls"), result(1, "a", "x"), bash(2, "b", "pwd"), result(3, "b", "y")];
    const view = (events: SessionEventMsg[]) => (
      <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
        <TranscriptThread running={true} />
      </TranscriptRuntimeProvider>
    );
    const between = render(view(calls));
    const group = (root: HTMLElement) => root.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    expect(group(between.container).getAttribute("data-tool-toggle")).toBe("true");
    between.unmount();

    const movedOn = render(view([...calls, evt(4, "assistant_text", { text: "Both commands worked." })]));
    expect(movedOn.container.textContent).toContain("Both commands worked.");
    expect(group(movedOn.container).getAttribute("data-tool-toggle")).toBe("false");
  });

  it("groups a lone parallel batch and puts each ordinary Promise result in its own card", () => {
    const script = 'const results = await Promise.allSettled([tools.exec_command({cmd: "first"}), tools.exec_command({cmd: "second"})]); results.forEach(text);';
    const values = [
      { status: "fulfilled", value: { chunk_id: "a", output: "first output", wall_time_seconds: 1.2, exit_code: 0 } },
      { status: "fulfilled", value: { chunk_id: "b", output: "second output", wall_time_seconds: 2.3, exit_code: 1 } },
    ];
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "batch", name: "exec", input: { input: script } }),
      result(1, "batch", `Script completed\nWall time: 2.4 seconds\nOutput:\n\n${values.map((value) => JSON.stringify(value)).join("\n")}`),
    ]);
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    expect(group).not.toBeNull();
    expect(group.textContent).toContain("Ran 2 commands");
    if (group.getAttribute("data-tool-toggle") === "false") fireEvent.click(group);
    const rows = container.querySelectorAll('[data-tool-call="exec_command"]');
    expect(rows).toHaveLength(2);
    rows.forEach((row) => fireEvent.click(row.querySelector("button")!));
    expect(rows[0]!.textContent).toContain("Ran command in 1.2s");
    expect(rows[0]!.textContent).toContain("first output");
    expect(rows[0]!.textContent).not.toContain("second output");
    expect(rows[1]!.textContent).toContain("Ran command in 2.3s");
    expect(rows[1]!.textContent).toContain("second output");
    expect(rows[1]!.textContent).not.toContain("first output");
    expect(rows[1]!.getAttribute("data-tool-state")).toBe("failed");
    expect(container.querySelector("[data-codex-execution-details]")).toBeNull();
  });
  it("gives every contained operation its own row without hiding the third operation", () => {
    const script = 'await tools.exec_command({cmd: "pnpm test"}); await tools.exec_command({cmd: "pnpm lint"}); await tools.write_stdin({session_id: 1, chars: ""});';
    const { container } = openRuns(mount([
      evt(0, "tool_call", { toolCallId: "batch", name: "exec", input: { input: script } }),
      result(1, "batch", "finished"),
    ]));
    const batch = container.querySelector("[data-codex-batch]")!;
    const lines = batch.querySelectorAll("[data-tool-activity-row]");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.textContent).toContain("Ranpnpm test");
    expect(lines[1]?.textContent).toBe("Ranpnpm lint");
    const commands = batch.querySelectorAll('[data-tool-call="exec_command"]');
    fireEvent.click(commands[0]!.querySelector("button")!);
    expect(commands[0]!.querySelector("[data-tool-card]")).not.toBeNull();
    expect(commands[1]!.querySelector("[data-tool-card]")).toBeNull();
    expect(commands[0]!.textContent).toContain("Ran command");
    expect(commands[0]!.querySelector("[data-tool-card]")?.textContent).toContain(script);
    expect(commands[0]!.querySelector("[data-tool-combined-output]")?.textContent).toContain("finished");
    expect(batch.querySelector("[data-codex-execution-details]")).toBeNull();
  });
  it("renders a real Codex custom-tool record after rollout normalization", () => {
    const script = 'await tools.apply_patch("*** Update File: src/a.ts"); await tools.exec_command({cmd: "pnpm test"});';
    const events = normalizeCodexRollout(JSON.stringify({ type: "response_item", payload: {
      type: "custom_tool_call", call_id: "codex-raw", name: "exec", input: script,
    } }));
    expect(events[0]?.data).toMatchObject({ input: { input: script } });
    const { container } = openRuns(mount([
      ...events.map((event, index) => evt(index, event.kind, event.data)),
      result(events.length, "codex-raw", "Patch and tests passed."),
    ]));
    expect(header(container, "exec").title).toBe("");
    fireEvent.click(header(container, "exec"));
    fireEvent.click(header(container, "exec_command"));
    expect(container.querySelector("[data-tool-card]")?.textContent).toContain(script);
    expect(container.querySelector("[data-tool-combined-output]")?.textContent).toContain("Patch and tests passed.");
  });
  it("shows mixed Codex exec activities and preserves the original script and result", () => {
    const script = 'await tools.apply_patch("*** Update File: src/a.ts");\ntext(await tools.exec_command({cmd: "pnpm test"}));';
    const { container } = openRuns(mount([
      evt(0, "tool_call", { toolCallId: "wrapped", name: "exec", input: script }),
      result(1, "wrapped", "patch applied; tests passed"),
    ]));
    const button = header(container, "exec");
    expect(button.title).toBe("");
    expect(button.textContent).not.toContain("Used exec");
    expect(container.querySelector("[data-codex-batch]")?.querySelectorAll("[data-tool-activity]")).toHaveLength(2);
    fireEvent.click(button);
    fireEvent.click(header(container, "exec_command"));
    expect(container.querySelector("[data-tool-card]")?.textContent).toContain(script);
    expect(container.querySelector("[data-tool-combined-output]")?.textContent).toContain("patch applied; tests passed");
    expect(container.querySelector("[data-tool-card] a")).toBeNull();
  });

  it("keeps a wrapper's raw input even when an extension replaces normal inputs", () => {
    const script = 'await tools.apply_patch("*** Update File: src/a.ts");';
    const extension: ToolRowExtension = { id: "replace", matches: () => true, replacesInput: true, Body: () => <p>Extra view</p> };
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "wrapped", name: "exec", input: script }), result(1, "wrapped", "applied"),
    ], [extension]);
    fireEvent.click(header(container, "apply_patch"));
    expect(container.querySelector("[data-tool-card]")?.textContent).toContain(script);
    expect(container.querySelector("[data-tool-card]")?.textContent).toContain("Extra view");
  });
  it("is one line with a verb and the command, opening into a Shell card", () => {
    const { container } = mount([bash(0, "t1", "cargo test --workspace"), result(1, "t1", "test result: ok", {}, "2026-06-08T10:00:01Z")]);
    const button = header(container);
    expect(button.getAttribute("data-tool-toggle")).toBe("false");
    expect(button.textContent).toContain("Ran");
    expect(button.querySelector("[data-tool-target]")?.className).toContain("truncate");
    // The whole command is on hover even though the line truncates.
    expect(button.title).toBe("");
    expect(button.hasAttribute("aria-label")).toBe(false);
    expect(container.querySelector("[data-tool-card]")).toBeNull();

    fireEvent.click(button);
    expect(button.getAttribute("data-tool-toggle")).toBe("true");
    expect(button.textContent).toContain("Ran command in 1.0s");
    expect(button.querySelector("[data-tool-target]")).toBeNull();
    const card = container.querySelector("[data-tool-card]")!;
    expect(button.hasAttribute("aria-controls")).toBe(false);
    expect(card.textContent).toContain("Shell");
    expect(card.textContent).toContain("$ cargo test --workspace");
    expect(card.textContent).toContain("test result: ok");

    fireEvent.click(button);
    expect(container.querySelector("[data-tool-card]")).toBeNull();
  });

  it("is a real button, so the keyboard reaches and toggles it", () => {
    const { container } = mount([bash(0, "t1", "ls"), result(1, "t1", "a")]);
    const button = header(container);
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.className).toContain("outline-none");
    expect(button.className).toContain("focus-visible:bg-row-hover");
    expect(button.className).not.toContain("[outline:");
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it("spins while the call is in flight and says so in present tense", () => {
    const { container } = mount([bash(0, "t1", "sleep 5")]);
    const row = container.querySelector('[data-tool-call="Bash"]')!;
    expect(row.getAttribute("data-tool-state")).toBe("running");
    expect(row.querySelector("[data-tool-spinner]")).not.toBeNull();
    expect(row.textContent).toContain("Running");
    fireEvent.click(header(container));
    expect(container.querySelector("[data-tool-footer]")?.textContent).toContain("Running…");
  });

  it("shows a non-zero exit code as a failure, in words, on the line and in the card", () => {
    const { container } = mount([
      bash(0, "t1", "git status"),
      result(1, "t1", "Exit code 128\nfatal: not a git repository", { isError: true }, "2026-06-08T10:00:02Z"),
    ]);
    const row = container.querySelector('[data-tool-call="Bash"]')!;
    expect(row.getAttribute("data-tool-state")).toBe("failed");
    expect(row.querySelector("[data-tool-failed]")?.textContent).toBe("Exit code 128");
    fireEvent.click(header(container));
    const card = container.querySelector("[data-tool-card]")!;
    // The exit code is the only red (#1064): not the card's border, not the output, not the header.
    expect(card.className).not.toContain("destructive");
    expect(card.querySelector("[data-tool-output]")!.className).not.toContain("destructive");
    expect(header(container).className).not.toContain("destructive");
    const exit = card.querySelector("[data-tool-exit]")!;
    expect(exit.textContent).toBe("Exit code 128");
    expect(exit.className).toContain("text-destructive");
    // The exit verdict stays in the footer, and elapsed time is in the expanded header.
    expect(card.querySelector("[data-tool-output]")?.textContent).toBe("fatal: not a git repository");
    // The two event stamps are two seconds apart, and that is the duration.
    expect(header(container).textContent).toContain("Ran command in 2.0s");
  });

  /**
   * The fold's control outlives the fold, and that is measured rather than counted (#1064).
   *
   * A block can be "long" only by measurement - short lines that wrap past the cap in a narrow pane -
   * and then the control exists solely because the folded box was seen to be cut. If unfolding makes
   * the block re-measure itself (an uncapped box "fits"), the control disappears under the pointer
   * that just used it and the block is stranded open. jsdom has no layout, so the two heights are
   * faked for the prototype: every element reports 400 over 100.
   */
  it("keeps the fold's control after unfolding, when only the measurement made it long", () => {
    // Both live on `Element.prototype` in jsdom, which is where the real getters have to go back.
    // The cap is what makes a box clip, so the fake `clientHeight` answers the class the block wears:
    // content is 400 tall, a capped box shows 100 of it, an uncapped one is as tall as its content.
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(Element.prototype, "clientHeight", {
      configurable: true,
      get(this: Element) {
        return this.className.includes("max-h-64") ? 100 : 400;
      },
    });
    try {
      const { container } = mount([evt(0, "tool_call", { toolCallId: "t1", name: "Read", input: { file_path: "a.ts" } }), result(1, "t1", "ok")]);
      fireEvent.click(header(container, "Read"));
      const toggle = () => container.querySelector<HTMLButtonElement>("[data-tool-result] [data-tool-output-toggle]");
      // Short by count, so this control is here on the strength of the measurement alone.
      expect(toggle()).not.toBeNull();
      fireEvent.click(toggle()!);
      expect(toggle()?.getAttribute("data-tool-toggle")).toBe("true");
      expect(container.querySelector("[data-tool-result] [data-tool-output]")?.className).not.toContain("max-h-64");
      fireEvent.click(toggle()!);
      expect(toggle()?.getAttribute("data-tool-toggle")).toBe("false");
      expect(container.querySelector("[data-tool-result] [data-tool-output]")?.className).toContain("max-h-64");
    } finally {
      Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
      Object.defineProperty(Element.prototype, "clientHeight", clientHeight);
    }
  });

  it("reads a Codex exec_command result's exit code out of its header block", () => {
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "c1", name: "exec_command", input: { cmd: "python gen.py" } }),
      result(1, "c1", "Chunk ID: 1\nWall time: 0.3000 seconds\nProcess exited with code 1\nOriginal token count: 9\nOutput:\nPython was not found\n"),
    ]);
    const row = container.querySelector('[data-tool-call="exec_command"]')!;
    expect(row.getAttribute("data-tool-kind")).toBe("shell");
    expect(row.getAttribute("data-tool-state")).toBe("failed");
    fireEvent.click(header(container, "exec_command"));
    expect(container.querySelector("[data-tool-output]")?.textContent).toBe("Python was not found");
    expect(header(container, "exec_command").textContent).toContain("Ran command in 300ms");
  });
});

describe("a shell card's parameters", () => {
  it("keeps the call's other parameters beside `$ command`", () => {
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "c1", name: "shell_command", input: { command: "ls", workdir: "/srv/app" } }),
      result(1, "c1", "Exit code: 0\nWall time: 0.2 seconds\nOutput:\nok"),
    ]);
    fireEvent.click(header(container, "shell_command"));
    const card = container.querySelector("[data-tool-card]")!;
    expect(card.textContent).toContain("$ ls");
    expect(card.querySelector('[data-tool-input] [data-tool-output]')?.textContent).toContain('"workdir": "/srv/app"');
    expect(card.querySelector('[data-tool-input] [data-tool-output]')?.textContent).not.toContain('"command"');
    expect(card.querySelector("[data-tool-exit]")?.textContent).toBe("Exit code 0");
  });

  it("keeps a result's exit code when it arrived before its call", () => {
    const { container } = mount([
      result(0, "c1", "", { exitCode: 3 }),
      evt(1, "tool_call", { toolCallId: "c1", name: "commandExecution", input: { command: "make" } }),
    ]);
    expect(container.querySelector('[data-tool-call="commandExecution"] [data-tool-failed]')?.textContent).toBe("Exit code 3");
  });
});

describe("a run of tool calls", () => {
  it("draws no group header for a lone call", () => {
    const { container } = mount([bash(0, "t1", "ls"), result(1, "t1", "a")]);
    const run = container.querySelector("[data-tool-run]")!;
    expect(run.hasAttribute("data-tool-run-grouped")).toBe(false);
    expect(run.querySelector(":scope > button")).toBeNull();
  });

  /*
    A mixed run used to read "Used 2 tools", which says how many calls there were and nothing about
    what they did. It names each kind now (#1094) — the rule itself is `runSummary.test.ts`'s; this is
    the same rule reaching the screen through the real transcript.
  */
  it("groups consecutive commands under 'Ran N commands', and names each kind in a mixed run", () => {
    const { container } = mount([
      bash(0, "t1", "ls"),
      result(1, "t1", "a"),
      bash(2, "t2", "pwd"),
      result(3, "t2", "/"),
      evt(4, "assistant_text", { text: "Now the file." }),
      bash(5, "t3", "cat a"),
      result(6, "t3", "x"),
      evt(7, "tool_call", { toolCallId: "t4", name: "Read", input: { file_path: "a.ts" } }),
      result(8, "t4", "y"),
    ]);
    const labels = [...container.querySelectorAll("[data-tool-run-label]")].map((node) => node.textContent);
    expect(labels).toEqual(["Ran 2 commands", "Ran 1 command, read 1 file"]);
  });

  it("names a uniform run of edits by what it did, not by the count of tools", () => {
    const editCall = (seq: number, id: string, path: string) =>
      evt(seq, "tool_call", { toolCallId: id, name: "Edit", input: { file_path: path, old_string: "a", new_string: "b" } });
    const { container } = mount([editCall(0, "e1", "a.ts"), result(1, "e1", "ok"), editCall(2, "e2", "b.ts"), result(3, "e2", "ok")]);
    expect(container.querySelector("[data-tool-run-label]")?.textContent).toBe("Edited 2 files");
  });

  /**
   * **The header follows the stream** — re-rendered as each call joins, and re-worded only when the
   * counts change. Driven through the real transcript with `rerender`, because the claim is about what
   * a reader sees while the turn runs, not about the pure function behind it.
   */
  it("updates the summary as calls stream into the group, and settles its tense when they finish", async () => {
    const editCall = (seq: number, id: string) =>
      evt(seq, "tool_call", { toolCallId: id, name: "Edit", input: { file_path: `${id}.ts`, old_string: "a", new_string: "b" } });
    const thread = (events: SessionEventMsg[]) => (
      <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
        <TranscriptThread settled={false} />
      </TranscriptRuntimeProvider>
    );
    const label = (root: HTMLElement) => root.querySelector("[data-tool-run-label]")?.textContent;

    // Two finished commands: a group of one kind.
    const base = [bash(0, "t1", "ls"), result(1, "t1", "a"), bash(2, "t2", "pwd"), result(3, "t2", "/")];
    const { container, rerender } = render(thread(base));
    expect(label(container)).toBe("Ran 2 commands");

    /*
      An edit joins while still in flight: the second kind appears, and the whole line is in progress.
      `waitFor`, as the opened-thought case below does: the runtime applies a new events array on its
      own tick, so the header is read once it has caught up rather than in the same frame.
    */
    const streaming = [...base, editCall(4, "e1")];
    rerender(thread(streaming));
    await waitFor(() => expect(label(container)).toBe("Running 2 commands, editing 1 file"));

    // It finishes: only the tense changes, the structure holds.
    rerender(thread([...streaming, result(5, "e1", "ok")]));
    await waitFor(() => expect(label(container)).toBe("Ran 2 commands, edited 1 file"));
  });

  it("folds and unfolds the calls under its header", () => {
    const { container } = mount([bash(0, "t1", "ls"), result(1, "t1", "a"), bash(2, "t2", "pwd"), result(3, "t2", "/")]);
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    const before = group.getAttribute("data-tool-toggle");
    fireEvent.click(group);
    expect(group.getAttribute("data-tool-toggle")).not.toBe(before);
    expect(container.querySelectorAll("[data-tool-call]").length).toBe(before === "true" ? 0 : 2);
  });

  it("says a call failed, in words, outside the truncated label", () => {
    const { container } = mount([bash(0, "t1", "ls"), result(1, "t1", "a"), bash(2, "t2", "false"), result(3, "t2", "", { isError: true })]);
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    const failure = [...group.querySelectorAll("span")].find((node) => node.textContent?.includes("something failed"));
    expect(failure).toBeDefined();
    expect(failure!.closest(".truncate")).toBeNull();
  });
});

describe("the tool row's extension slots", () => {
  const diff: ToolRowExtension = {
    id: "test-diff",
    matches: (call) => call.kind === "edit",
    Body: ({ call }) => <div data-testid="slot-body">{`diff of ${call.filePath}`}</div>,
    replacesInput: true,
    HeaderActions: ({ call }) => (
      <button type="button" aria-label={`Open diff for ${call.filePath}`}>
        open
      </button>
    ),
  };

  it("puts header actions on the line, outside the toggle, and a body inside the open card", () => {
    const { container } = mount(
      [evt(0, "tool_call", { toolCallId: "e1", name: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" } }), result(1, "e1", "ok")],
      [diff],
    );
    const action = screen.getByRole("button", { name: "Open diff for a.ts" });
    // Outside the toggle: a button inside a button is invalid, and clicking it must not fold the row.
    expect(action.closest("button[data-tool-toggle]")).toBeNull();
    fireEvent.click(action);
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    // The body is drawn only while open.
    expect(screen.queryByTestId("slot-body")).toBeNull();

    fireEvent.click(header(container, "Edit"));
    expect(screen.getByTestId("slot-body").textContent).toBe("diff of a.ts");
    // `replacesInput`: the raw JSON the diff is a better view of is left out.
    expect(container.querySelector('[data-tool-card] [data-tool-input]')).toBeNull();
    expect(container.querySelector('[data-tool-result] [data-tool-output]')?.textContent).toBe("ok");
  });

  it("leaves a call it does not match, and today's edit rendering, untouched", () => {
    const { container } = mount(
      [evt(0, "tool_call", { toolCallId: "e1", name: "Edit", input: { file_path: "a.ts", old_string: "x" } }), result(1, "e1", "ok")],
      // Explicitly none: the app now ships a diff extension for edits (`diff/toolRowDiff.tsx`), and
      // this case is about the row's own rendering when nothing is registered.
      [],
    );
    fireEvent.click(header(container, "Edit"));
    // No extension registered: the input is drawn as JSON, as it was before the slots existed.
    expect(container.querySelector('[data-tool-input] [data-tool-output]')?.textContent).toContain('"old_string": "x"');
    expect(container.querySelector("[data-tool-header-actions]")).toBeNull();
  });
});

describe("live reasoning between tool runs", () => {
  it("keeps reasoning out of the transcript and groups calls throughout the round", () => {
    const events = [
      evt(0, "status", { phase: "thinking", detail: "**Locating the bundled runtime**" }),
      bash(1, "t1", "where python"),
      result(2, "t1", "not found"),
      evt(3, "agent_thought_chunk", { text: "Checking the bundled version." }),
      bash(4, "t2", "python --version"),
      result(5, "t2", "ok"),
    ];
    const thread = (running: boolean) => (
      <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
        <TranscriptThread running={running} />
      </TranscriptRuntimeProvider>
    );
    const view = render(thread(true));
    expect(view.container.querySelectorAll("[data-tool-run]")).toHaveLength(1);
    expect(screen.queryByText(/Thinking|bundled runtime|bundled version/)).toBeNull();

    view.rerender(thread(false));
    expect(view.container.querySelectorAll("[data-tool-run]")).toHaveLength(1);
    const group = view.container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    expect(group.querySelector("[data-tool-run-label]")?.textContent).toBe("Ran 2 commands");
    if (group.getAttribute("data-tool-toggle") === "false") fireEvent.click(group);
    expect(view.container.querySelectorAll('[data-tool-call="Bash"]')).toHaveLength(2);
    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.queryByText(/bundled runtime|bundled version/)).toBeNull();
  });

  it("renders Antigravity run_command, read_file, search_web, call_mcp_tool, and invoke_subagent in CADRE format", () => {
    const view = openRuns(mount([
      evt(0, "tool_call", {
        toolCallId: "agy-step-2",
        name: "run_command",
        input: { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "Check status" },
      }),
      result(1, "agy-step-2", "On branch main\n", { exitCode: 0, durationMs: 1200 }),
      evt(2, "tool_call", {
        toolCallId: "agy-step-3",
        name: "read_file",
        input: { Path: "D:\\cadre\\AGENTS.md", StartLine: 1, EndLine: 50 },
      }),
      result(3, "agy-step-3", "Showing lines 1-50 of 451\n1: # AGENTS.md"),
      evt(4, "tool_call", {
        toolCallId: "agy-step-4",
        name: "search_web",
        input: { query: "cadre protocol" },
      }),
      result(5, "agy-step-4", "Summary"),
      evt(6, "tool_call", {
        toolCallId: "agy-step-5",
        name: "call_mcp_tool",
        input: { ServerName: "overleaf", ToolName: "list_files", Arguments: {} },
      }),
      result(7, "agy-step-5", '["main.tex"]'),
      evt(8, "tool_call", {
        toolCallId: "agy-step-6",
        name: "invoke_subagent",
        input: { Role: "Codebase Researcher", TypeName: "research", Prompt: "Find tool usages" },
      }),
      result(9, "agy-step-6", "Created the following subagent:\n{}"),
    ]));

    const cmdRow = view.container.querySelector('[data-tool-call="run_command"]')!;
    expect(cmdRow.getAttribute("data-tool-kind")).toBe("shell");
    expect(cmdRow.querySelector("[data-tool-activity]")?.textContent).toBe("Ran");
    expect(cmdRow.querySelector("[data-tool-target]")?.textContent).toBe("git status");
    fireEvent.click(cmdRow.querySelector("button[data-tool-toggle]")!);
    const cmdCard = cmdRow.querySelector("[data-tool-card]")!;
    expect(cmdCard.textContent).toContain("Shell");
    expect(cmdCard.textContent).toContain("git status");
    expect(cmdCard.textContent).toContain("On branch main");
    // CommandLine is drawn as the shell command, not duplicated in the Arguments JSON block.
    expect(cmdCard.querySelector("[data-tool-input]")?.textContent).not.toContain('"CommandLine"');

    const readRow = view.container.querySelector('[data-tool-call="read_file"]')!;
    expect(readRow.getAttribute("data-tool-kind")).toBe("read");
    expect(readRow.querySelector("[data-tool-activity]")?.textContent).toBe("Read");
    expect(readRow.querySelector("[data-tool-target]")?.textContent).toBe("AGENTS.md");

    const webRow = view.container.querySelector('[data-tool-call="search_web"]')!;
    expect(webRow.getAttribute("data-tool-kind")).toBe("web");
    expect(webRow.querySelector("[data-tool-target]")?.textContent).toBe("cadre protocol");

    const mcpRow = view.container.querySelector('[data-tool-call="call_mcp_tool"]')!;
    expect(mcpRow.getAttribute("data-tool-kind")).toBe("mcp");
    expect(mcpRow.querySelector("[data-tool-activity]")?.textContent).toBe("Called");
    expect(mcpRow.querySelector("[data-tool-target]")?.textContent).toBe("overleaf.list_files");

    const agentRow = view.container.querySelector('[data-tool-call="invoke_subagent"]')!;
    expect(agentRow.getAttribute("data-tool-kind")).toBe("agent");
    expect(agentRow.querySelector("[data-tool-activity]")?.textContent).toBe("Created an agent");
    expect(agentRow.querySelector("[data-tool-target]")?.textContent).toBe("Codebase Researcher");
  });
});
