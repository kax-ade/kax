import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";

import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";
import { ToolRowExtensionsProvider, type ToolRowExtension } from "./toolRowSlots.js";

/**
 * The tool row and its group (#1029): one quiet line per call, a wrapped card when opened, the
 * "Ran N commands" group, and the two extension slots other features plug into.
 */
function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts = "2026-06-08T10:00:00Z"): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data } };
}

function mount(events: SessionEventMsg[], extensions?: readonly ToolRowExtension[]) {
  const thread = (
    <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
      <TranscriptThread />
    </TranscriptRuntimeProvider>
  );
  return render(extensions ? <ToolRowExtensionsProvider extensions={extensions}>{thread}</ToolRowExtensionsProvider> : thread);
}

function bash(seq: number, id: string, command: string): SessionEventMsg {
  return evt(seq, "tool_call", { toolCallId: id, name: "Bash", input: { command } });
}

function result(seq: number, id: string, output: string, extra: Record<string, unknown> = {}, ts?: string): SessionEventMsg {
  return evt(seq, "tool_result", { toolCallId: id, output, ...extra }, ts);
}

function header(container: HTMLElement, id = "Bash"): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(`[data-tool-call="${id}"] button[aria-expanded]`)!;
}

describe("a tool row", () => {
  it("is one line with a verb and the command, opening into a Shell card", () => {
    const { container } = mount([bash(0, "t1", "cargo test --workspace"), result(1, "t1", "test result: ok")]);
    const button = header(container);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.textContent).toContain("Ran");
    expect(button.querySelector("[data-tool-target]")?.className).toContain("truncate");
    // The whole command is on hover even though the line truncates.
    expect(button.title).toBe("Ran cargo test --workspace");
    expect(container.querySelector("[data-tool-card]")).toBeNull();

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const card = container.querySelector("[data-tool-card]")!;
    expect(button.getAttribute("aria-controls")).toBe(card.id);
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
    expect(button.className).toContain("focus-visible:[outline");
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
    // The bookkeeping line is the footer's now, not the output's first line.
    expect(card.querySelector("[data-tool-output]")?.textContent).toBe("fatal: not a git repository");
    // The two event stamps are two seconds apart, and that is the duration.
    expect(card.querySelector("[data-tool-footer]")?.textContent).toContain("2.0s");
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
      const { container } = mount([bash(0, "t1", "ls"), result(1, "t1", "ok")]);
      fireEvent.click(header(container));
      const toggle = () => container.querySelector<HTMLButtonElement>("[data-tool-output-toggle]");
      // Short by count, so this control is here on the strength of the measurement alone.
      expect(toggle()).not.toBeNull();
      fireEvent.click(toggle()!);
      expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector("[data-tool-output]")?.className).not.toContain("max-h-64");
      fireEvent.click(toggle()!);
      expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector("[data-tool-output]")?.className).toContain("max-h-64");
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
    expect(container.querySelector("[data-tool-footer]")?.textContent).toContain("300ms");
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
    expect(card.querySelector('[aria-label="Input"]')?.textContent).toContain('"workdir": "/srv/app"');
    expect(card.querySelector('[aria-label="Input"]')?.textContent).not.toContain('"command"');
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
        <TranscriptThread />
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
    const before = group.getAttribute("aria-expanded");
    fireEvent.click(group);
    expect(group.getAttribute("aria-expanded")).not.toBe(before);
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
    expect(action.closest("button[aria-expanded]")).toBeNull();
    fireEvent.click(action);
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    // The body is drawn only while open.
    expect(screen.queryByTestId("slot-body")).toBeNull();

    fireEvent.click(header(container, "Edit"));
    expect(screen.getByTestId("slot-body").textContent).toBe("diff of a.ts");
    // `replacesInput`: the raw JSON the diff is a better view of is left out.
    expect(container.querySelector('[data-tool-card] [aria-label="Input"]')).toBeNull();
    expect(container.querySelector('[data-tool-card] [aria-label="Output"]')?.textContent).toBe("ok");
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
    expect(container.querySelector('[data-tool-card] [aria-label="Input"]')?.textContent).toContain('"old_string": "x"');
    expect(container.querySelector("[data-tool-header-actions]")).toBeNull();
  });
});

describe("thinking in the group header (#1029)", () => {
  const label = (container: HTMLElement) => container.querySelector("[data-tool-run-label]")?.textContent;

  it("shows Codex's latest reasoning summary in place of 'Ran N commands'", () => {
    // How both mirror normalizers and the app-server driver carry a reasoning summary.
    const { container } = mount([
      evt(0, "status", { phase: "thinking", detail: "**Locating the bundled runtime**" }),
      bash(1, "t1", "where python"),
      result(2, "t1", "not found"),
      evt(3, "status", { phase: "thinking", detail: "**Installing openai into it**\n\nThe runtime lacks the package." }),
      bash(4, "t2", "pip install openai"),
      result(5, "t2", "ok"),
      evt(6, "assistant_text", { text: "Installed." }),
    ]);
    // One group, not two runs of one split by the reasoning between them.
    expect(container.querySelectorAll("[data-tool-run]")).toHaveLength(1);
    expect(label(container)).toBe("Installing openai into it");
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    // The count is still there, beside it, and the whole thought is on hover.
    expect(group.textContent).toContain("Ran 2 commands");
    expect(group.title).toContain("The runtime lacks the package.");
  });

  it("shows Claude's thinking the same way", () => {
    const { container } = mount([
      evt(0, "agent_thought_chunk", { text: "The ack lands before the flush, so I should read forward.ts first." }),
      evt(1, "tool_call", { toolCallId: "r1", name: "Read", input: { file_path: "forward.ts" } }),
      result(2, "r1", "markDelivered(seq)"),
    ]);
    // A lone call gets a header when there is a thought to put in it.
    expect(label(container)).toBe("The ack lands before the flush, so I should read forward.ts first.");
    const group = container.querySelector<HTMLButtonElement>("[data-tool-run] > button")!;
    if (group.getAttribute("aria-expanded") === "false") fireEvent.click(group);
    // Opened, the thought is drawn among the calls, in document order before the call it led to.
    const body = container.querySelector("[data-tool-run]")!.textContent ?? "";
    expect(body).toContain("so I should read forward.ts first.");
    expect(body.indexOf("so I should read forward.ts first.")).toBeLessThan(body.indexOf("Read"));
  });

  it("falls back to the count when there is no readable thinking", () => {
    const { container } = mount([
      evt(0, "status", { phase: "thinking", detail: "   " }),
      bash(1, "t1", "ls"),
      result(2, "t1", "a"),
      bash(3, "t2", "pwd"),
      result(4, "t2", "/"),
    ]);
    expect(label(container)).toBe("Ran 2 commands");
    expect(container.querySelector("[data-tool-run-label]")?.className).not.toContain("italic");
  });
});

describe("an opened thought as a turn streams in", () => {
  it("stays open when a tool call arrives after it and it moves into the call's run", async () => {
    const thought = evt(0, "agent_thought_chunk", { text: "Weighing where the ack should move." });
    const view = render(
      <TranscriptRuntimeProvider events={[thought]} sessionId="s-1" logLevel="trace">
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    const toggle = () => screen.getByRole("button", { name: /Thinking/ });
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    view.rerender(
      <TranscriptRuntimeProvider events={[thought, bash(1, "t1", "ls")]} sessionId="s-1" logLevel="trace">
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    // It is inside the run now, and still open.
    await waitFor(() => expect(document.querySelector('[data-tool-call="Bash"]')).not.toBeNull());
    expect(toggle().closest("[data-tool-run]")).not.toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });
});
