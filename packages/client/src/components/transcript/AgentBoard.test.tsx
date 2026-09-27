import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { AgentBoard } from "./AgentBoard.js";

const controller = {} as unknown as Controller;

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-02T10:00:00Z", lastSeq: -1, state: "dead", ...extra,
  };
}

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-parent", seq, ts: `2026-09-02T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}

const EVENTS: SessionEventMsg[] = [
  evt(1, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "Map the UI" } }),
  evt(2, "tool_result", { toolCallId: "toolu_a", output: "done", agentId: "aaa" }),
  evt(3, "tool_call", { toolCallId: "toolu_x", name: "Agent", input: { description: "Not adopted yet" } }),
];

function mount(sessions: SessionSummary[], onOpen = vi.fn()) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions });
  render(
    <AppProvider value={{ store, controller }}>
      <AgentBoard sessionId="s-parent" events={EVENTS} onOpen={onOpen} />
    </AppProvider>,
  );
  fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);
  return onOpen;
}

describe("AgentBoard", () => {
  it("makes a delegation whose child the roster holds a button that opens it", () => {
    const onOpen = mount([summary("s-parent"), summary("agent-aaa", { parentSessionId: "s-parent" })]);

    const rows = screen.getAllByTestId("agent-board-subagent");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["agent-aaa"]);
    fireEvent.click(rows[0]!);
    expect(onOpen).toHaveBeenCalledWith("agent-aaa");
    // The other delegation is still drawn, as a line: nothing to open until discovery adopts it.
    expect(screen.getByText("Not adopted yet")).toBeDefined();
  });

  it("draws every delegation as a line when no child is in the roster", () => {
    mount([summary("s-parent")]);

    expect(screen.queryAllByTestId("agent-board-subagent")).toEqual([]);
    expect(screen.getByText("Map the UI")).toBeDefined();
  });

  /**
   * The other half of the boundary the strip draws. A running child the roster holds is the strip's
   * row, and drawing it here as well is what put the same delegation - and the same count - on
   * screen twice.
   */
  it("leaves a running delegation the roster has adopted to the strip", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [summary("s-parent"), summary("agent-rrr", { parentSessionId: "s-parent" })],
    });
    const events: SessionEventMsg[] = [
      evt(1, "tool_call", { toolCallId: "toolu_r", name: "Agent", input: { description: "Still running" } }),
      // `async: true` is Claude's launch-only result: the row stays open until the notification.
      evt(2, "tool_result", { toolCallId: "toolu_r", output: "launched", agentId: "rrr", async: true }),
      evt(3, "tool_call", { toolCallId: "toolu_u", name: "Agent", input: { description: "Running, not adopted" } }),
    ];
    render(
      <AppProvider value={{ store, controller }}>
        <AgentBoard sessionId="s-parent" events={events} />
      </AppProvider>,
    );

    // One row left, not two, and the count says so: the adopted one is the strip's.
    expect(screen.getByTestId("agent-board").textContent).toContain("1 agent running");
    fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);
    expect(screen.queryByText("Still running")).toBeNull();
    // The one discovery has not adopted stays here rather than falling off both surfaces.
    expect(screen.getByText("Running, not adopted")).toBeDefined();
  });

  /** A background shell is a row too, and always a button: its output is a file the daemon can read. */
  it("draws a finished background shell as a button that opens it, and leaves a running one to the strip", () => {
    const onOpenShell = vi.fn();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s-parent")] });
    const started: SessionEventMsg[] = [
      evt(1, "tool_call", { toolCallId: "toolu_b", name: "Bash", input: { command: "pnpm test", description: "Run the suite", run_in_background: true } }),
      evt(2, "tool_result", { toolCallId: "toolu_b", output: "Command running in background with ID: bn0zrmlgx.", backgroundTaskId: "bn0zrmlgx" }),
    ];
    const { rerender } = render(
      <AppProvider value={{ store, controller }}>
        <AgentBoard sessionId="s-parent" events={started} onOpenShell={onOpenShell} />
      </AppProvider>,
    );
    // While it runs it belongs to the strip, and this session has nothing else to show.
    expect(screen.queryByTestId("agent-board")).toBeNull();

    rerender(
      <AppProvider value={{ store, controller }}>
        <AgentBoard
          sessionId="s-parent"
          events={[
            ...started,
            evt(3, "status", { phase: "task_notification", task: { toolUseId: "toolu_b", status: "completed", summary: "completed (exit code 0)" } }),
          ]}
          onOpenShell={onOpenShell}
        />
      </AppProvider>,
    );

    expect(screen.getByTestId("agent-board").textContent).toContain("1 shell finished");
    fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);
    const row = screen.getByTestId("agent-board-shell");
    expect(row.getAttribute("data-task-id")).toBe("bn0zrmlgx");
    expect(row.textContent).toContain("Run the suite");
    fireEvent.click(row);
    expect(onOpenShell).toHaveBeenCalledWith("s-parent", "bn0zrmlgx");
  });
});

// The drawn [x] / [~] / [ ] mark is aria-hidden and the strike-through is styling, so each task
// says its state in words to a screen reader.
describe("AgentBoard plan", () => {
  it("says each task's state in words beside the drawn mark", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s-parent")] });
    const plan = evt(1, "plan", { entries: [
      { content: "Read the spec", status: "completed" },
      { content: "Write the fix", status: "in_progress" },
      { content: "Open the PR", status: "pending" },
      { content: "Something new", status: "blocked" },
    ] });
    render(
      <AppProvider value={{ store, controller }}>
        <AgentBoard sessionId="s-parent" events={[plan]} onOpen={vi.fn()} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);
    const words = [...screen.getByTestId("agent-board").querySelectorAll("li .sr-only")].map((node) => node.textContent);
    // A status this build does not know is drawn `[?]` and said as unknown, not guessed as "to do".
    expect(words).toEqual(["done:", "in progress:", "to do:", "status unknown:"]);
  });
});
