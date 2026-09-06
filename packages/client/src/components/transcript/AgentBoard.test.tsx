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

  /** A background shell is a row too, and always a button: its output is a file the daemon can read. */
  it("draws a background shell as a button that opens it, and counts it in the summary", () => {
    const onOpenShell = vi.fn();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s-parent")] });
    const events: SessionEventMsg[] = [
      evt(1, "tool_call", { toolCallId: "toolu_b", name: "Bash", input: { command: "pnpm test", description: "Run the suite", run_in_background: true } }),
      evt(2, "tool_result", { toolCallId: "toolu_b", output: "Command running in background with ID: bn0zrmlgx.", backgroundTaskId: "bn0zrmlgx" }),
    ];
    render(
      <AppProvider value={{ store, controller }}>
        <AgentBoard sessionId="s-parent" events={events} onOpenShell={onOpenShell} />
      </AppProvider>,
    );
    expect(screen.getByTestId("agent-board").textContent).toContain("1 shell running");
    fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);
    const row = screen.getByTestId("agent-board-shell");
    expect(row.getAttribute("data-task-id")).toBe("bn0zrmlgx");
    expect(row.textContent).toContain("Run the suite");
    fireEvent.click(row);
    expect(onOpenShell).toHaveBeenCalledWith("s-parent", "bn0zrmlgx");
  });
});
